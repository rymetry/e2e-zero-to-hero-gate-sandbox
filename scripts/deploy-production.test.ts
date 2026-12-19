import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDeployProductionCli,
  parseTargetDeploymentId,
} from './deploy-production.mjs';
import {
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  formatSuccessStatusDescription,
  PHASE_CF_DISPATCH_STARTED,
  PHASE_PRE_FENCE,
} from './lib/deploy-gate.mjs';

const REPO = 'rymetry/e2e-zero-to-hero';
const SHA_LIVE = '1'.repeat(40);
const SHA_PREV = '2'.repeat(40);
const SHA_NEW = '3'.repeat(40);
const SHA_OTHER = '4'.repeat(40);
const CF_VER_LIVE = 'ver-live-111';
const CF_VER_PREV = 'ver-prev-222';
const CF_VER_NEW = 'ver-new-333';
const CF_DEP_LIVE = 'cfdep-live-111';
const CF_DEP_PREV = 'cfdep-prev-222';
const CF_DEP_NEW = 'cfdep-new-333';

/** @type {string[]} */
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeHoldIssueResponse(
  kind: 'OPEN' | 'RELEASED' | 'CLOSED_UNTRUSTED' | 'UNAVAILABLE',
  holdEventId = 'CE_HOLD_10',
) {
  if (kind === 'UNAVAILABLE') {
    return { data: { repository: { nameWithOwner: REPO, issue: null } } };
  }
  if (kind === 'OPEN') {
    return {
      data: {
        repository: {
          nameWithOwner: REPO,
          issue: {
            number: 99,
            state: 'OPEN',
            stateReason: null,
            author: { login: 'rymetry' },
            timelineItems: { nodes: [] },
          },
        },
      },
    };
  }
  if (kind === 'CLOSED_UNTRUSTED') {
    return {
      data: {
        repository: {
          nameWithOwner: REPO,
          issue: {
            number: 99,
            state: 'CLOSED',
            stateReason: 'NOT_PLANNED',
            author: { login: 'rymetry' },
            timelineItems: {
              nodes: [
                {
                  id: holdEventId,
                  createdAt: '2026-12-19T02:00:00Z',
                  actor: { login: 'rymetry' },
                  closer: null,
                },
              ],
            },
          },
        },
      },
    };
  }
  return {
    data: {
      repository: {
        nameWithOwner: REPO,
        issue: {
          number: 99,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: holdEventId,
                createdAt: '2026-12-19T02:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
      },
    },
  };
}

function makeGraphqlDeploymentNode({
  databaseId,
  sha,
  deployMode = 'forward',
  deployRequestId = `fwd-${databaseId}`,
  latestState = 'SUCCESS',
  latestDescription = formatSuccessStatusDescription({
    cfDeployedAt: '2026-12-19T01:00:00Z',
    cfVersionId: CF_VER_LIVE,
    cfDeploymentId: CF_DEP_LIVE,
  }),
  claimedAt = '2026-12-19T00:59:00Z',
  sourceRunId = 500,
}: {
  databaseId: number;
  sha: string;
  deployMode?: string;
  deployRequestId?: string;
  latestState?: string | null;
  latestDescription?: string | null;
  claimedAt?: string;
  sourceRunId?: number;
}) {
  return {
    databaseId,
    environment: DEPLOY_RECORD_ENVIRONMENT,
    createdAt: claimedAt,
    payload: JSON.stringify({
      schema: DEPLOY_RECORD_SCHEMA,
      deployMode,
      deployRequestId,
      targetSha: sha,
      claimedAt,
      sourceRunId,
    }),
    commit: { oid: sha },
    latestStatus:
      latestState === null
        ? null
        : {
            state: latestState,
            description: latestDescription,
            createdAt: claimedAt,
          },
  };
}

function makeDeploymentsGraphqlResponse(
  nodes: ReturnType<typeof makeGraphqlDeploymentNode>[],
) {
  return {
    data: {
      repository: {
        deployments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes,
        },
      },
    },
  };
}

function prepareBundleAndGateDirs({
  bundleSubdir = 'deploy-bundle',
  targetSha = SHA_NEW,
  deployMode = 'early-deploy',
  deployRequestId = 'early-700-1-333333333333',
  tamperAsset = false,
}: {
  bundleSubdir?: string;
  targetSha?: string;
  deployMode?: string;
  deployRequestId?: string;
  tamperAsset?: boolean;
} = {}) {
  const root = makeTempDir('deploy-prod-test-');
  const bundleDir = join(root, bundleSubdir);
  const distDir = join(bundleDir, 'dist');
  const gateDir = join(root, '.gate');
  mkdirSync(distDir, { recursive: true });
  mkdirSync(gateDir, { recursive: true });

  const indexHtml = '<!doctype html><html><body>ok</body></html>\n';
  writeFileSync(join(distDir, 'index.html'), indexHtml, 'utf8');

  const manifestObj = {
    schema: DEPLOY_RECORD_SCHEMA,
    targetSha,
    deployMode,
    deployRequestId,
    files: [
      {
        path: 'index.html',
        sha256: sha256Hex(indexHtml),
        size: Buffer.byteLength(indexHtml),
      },
    ],
  };
  const manifestRaw = `${JSON.stringify(manifestObj, null, 2)}\n`;
  writeFileSync(join(bundleDir, 'deploy-manifest.json'), manifestRaw, 'utf8');
  const manifestSha256 = sha256Hex(manifestRaw);

  if (tamperAsset) {
    writeFileSync(join(distDir, 'index.html'), 'tampered', 'utf8');
  }

  writeFileSync(
    join(gateDir, 'wrangler.jsonc'),
    JSON.stringify({
      name: 'e2e-zero-to-hero',
      assets: { directory: './dist' },
    }),
    'utf8',
  );

  return { root, bundleDir, distDir, gateDir, manifestSha256 };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('parseTargetDeploymentId', () => {
  it('parses empty input as null and valid positive integers as numbers', () => {
    expect(parseTargetDeploymentId(undefined)).toBeNull();
    expect(parseTargetDeploymentId('')).toBeNull();
    expect(parseTargetDeploymentId('   ')).toBeNull();
    expect(parseTargetDeploymentId('1')).toBe(1);
    expect(parseTargetDeploymentId(' 4201 ')).toBe(4201);
  });

  it('rejects zero, negative, non-integer, and non-numeric values', () => {
    expect(() => parseTargetDeploymentId('0')).toThrow(/TARGET_DEPLOYMENT_ID/);
    expect(() => parseTargetDeploymentId('-12')).toThrow(
      /TARGET_DEPLOYMENT_ID/,
    );
    expect(() => parseTargetDeploymentId('12.5')).toThrow(
      /TARGET_DEPLOYMENT_ID/,
    );
    expect(() => parseTargetDeploymentId('abc')).toThrow(
      /TARGET_DEPLOYMENT_ID/,
    );
  });
});

describe('Finding 4: fetchCloudflareState validation', () => {
  it('parses valid Cloudflare deployments and versions lists', async () => {
    const cli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const href = String(url);
        if (href.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: CF_DEP_NEW,
                  created_on: '2026-12-19T03:00:00Z',
                  annotations: {
                    'workers/message': 'deployRequestId=req-1',
                  },
                  versions: [{ version_id: CF_VER_NEW, percentage: 100 }],
                },
              ],
            },
          });
        }
        return makeJsonResponse({
          success: true,
          result: {
            items: [
              {
                id: CF_VER_NEW,
                annotations: { 'workers/tag': 'req-1' },
              },
            ],
          },
        });
      },
    });

    const state = await cli.fetchCloudflareState({
      accountId: 'acc-1',
      apiToken: 'tok-1',
      workerName: 'e2e-zero-to-hero',
    });

    expect(state.cfDeployments).toEqual([
      {
        id: CF_DEP_NEW,
        createdOn: '2026-12-19T03:00:00Z',
        message: 'deployRequestId=req-1',
        versions: [{ versionId: CF_VER_NEW, percentage: 100 }],
      },
    ]);
    expect(state.cfVersions).toEqual([{ id: CF_VER_NEW, tag: 'req-1' }]);
  });

  it('throws instead of falling back to empty array on unexpected Cloudflare response shapes', async () => {
    const badDepsCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        if (String(url).endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: { unexpected_key: [] },
          });
        }
        return makeJsonResponse({ success: true, result: { items: [] } });
      },
    });

    await expect(
      badDepsCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/result\.deployments/);

    const badVersCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        if (String(url).endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: { deployments: [] },
          });
        }
        return makeJsonResponse({
          success: true,
          result: { wrong_items: [] },
        });
      },
    });

    await expect(
      badVersCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/result\.items/);
  });
});

describe('Finding 4: cmdReconcile pagination, single-target override, and conflict protection', () => {
  it('paginates all status pages and refuses pre-dispatch clear when dispatch marker appears on page 2', async () => {
    const sent: Array<{ method: string; path: string; payload: unknown }> = [];
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    const queriedUrls: string[] = [];

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '900',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 201,
              sha: SHA_NEW,
              deployRequestId: 'fwd-500-1-333333333333',
              latestState: 'QUEUED',
              latestDescription: `v1 phase=${PHASE_PRE_FENCE}`,
              claimedAt: '2026-12-19T02:00:00Z',
              sourceRunId: 500,
            }),
          ]);
        }
        const url = args[1] ?? '';
        queriedUrls.push(url);
        if (
          url === `repos/${REPO}/deployments/201/statuses?per_page=100&page=1`
        ) {
          return Array.from({ length: 100 }, () => ({
            state: 'queued',
            description: `v1 phase=${PHASE_PRE_FENCE}`,
          }));
        }
        if (
          url === `repos/${REPO}/deployments/201/statuses?per_page=100&page=2`
        ) {
          return [
            {
              state: 'in_progress',
              description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
            },
          ];
        }
        if (url === `repos/${REPO}/actions/runs/500`) {
          return { status: 'completed' };
        }
        throw new Error(`Unexpected ghJson call: ${args.join(' ')}`);
      },
      ghSend: (method, path, payload) => {
        sent.push({ method, path, payload });
        return {};
      },
      fetchCloudflareState: async () => ({ cfDeployments: [], cfVersions: [] }),
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: (lines) => summary.push(...lines),
      errorLog: () => {},
    });

    await expect(cli.cmdReconcile()).rejects.toThrow(/1 件残っている/);
    expect(queriedUrls).toContain(
      `repos/${REPO}/deployments/201/statuses?per_page=100&page=1`,
    );
    expect(queriedUrls).toContain(
      `repos/${REPO}/deployments/201/statuses?per_page=100&page=2`,
    );
    expect(sent).toEqual([]);
    expect(outputs.outcome).toBe('indeterminate');
    expect(summary.join('\n')).toContain('DISPATCH_STARTED_OUTCOME_UNKNOWN');
  });

  it('clears pre-dispatch deployment when page 1 has 100 pre-fence statuses and page 2 is empty', async () => {
    const sent: Array<{ method: string; path: string; payload: unknown }> = [];
    const outputs: Record<string, string> = {};

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '901',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 202,
              sha: SHA_NEW,
              deployRequestId: 'fwd-501-1-333333333333',
              latestState: 'QUEUED',
              latestDescription: `v1 phase=${PHASE_PRE_FENCE}`,
              claimedAt: '2026-12-19T02:00:00Z',
              sourceRunId: 501,
            }),
          ]);
        }
        const url = args[1] ?? '';
        if (
          url === `repos/${REPO}/deployments/202/statuses?per_page=100&page=1`
        ) {
          return Array.from({ length: 100 }, () => ({
            state: 'queued',
            description: `v1 phase=${PHASE_PRE_FENCE}`,
          }));
        }
        if (
          url === `repos/${REPO}/deployments/202/statuses?per_page=100&page=2`
        ) {
          return [];
        }
        if (url === `repos/${REPO}/actions/runs/501`) {
          return { status: 'completed' };
        }
        throw new Error(`Unexpected ghJson call: ${args.join(' ')}`);
      },
      ghSend: (method, path, payload) => {
        sent.push({ method, path, payload });
        return {};
      },
      fetchCloudflareState: async () => ({ cfDeployments: [], cfVersions: [] }),
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: () => {},
    });

    await cli.cmdReconcile();
    expect(outputs.outcome).toBe('cleared');
    expect(sent).toEqual([
      {
        method: 'POST',
        path: `repos/${REPO}/deployments/202/statuses`,
        payload: {
          state: 'failure',
          auto_inactive: false,
          description: 'v1 reconciled=not-started-pre-dispatch run=901',
        },
      },
    ]);
  });

  it('passes statusHistoryFetchError when a deployment status page returns non-array or throws on page 2', async () => {
    const runStatusFailureCase = async (
      failMode: 'non-array' | 'page2-throw',
    ) => {
      const sent: Array<{ method: string; path: string; payload: unknown }> =
        [];
      const summary: string[] = [];

      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          CLOUDFLARE_ACCOUNT_ID: 'acc-1',
          CLOUDFLARE_API_TOKEN: 'tok-1',
          GITHUB_RUN_ID: '902',
        },
        ghJson: (args) => {
          if (args[1] === 'graphql') {
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({
                databaseId: 203,
                sha: SHA_NEW,
                deployRequestId: 'fwd-502-1-333333333333',
                latestState: 'QUEUED',
                latestDescription: `v1 phase=${PHASE_PRE_FENCE}`,
                claimedAt: '2026-12-19T02:00:00Z',
                sourceRunId: 502,
              }),
            ]);
          }
          const url = args[1] ?? '';
          if (
            url === `repos/${REPO}/deployments/203/statuses?per_page=100&page=1`
          ) {
            if (failMode === 'non-array') {
              return { message: 'unexpected non-array response' };
            }
            return Array.from({ length: 100 }, () => ({
              state: 'queued',
              description: `v1 phase=${PHASE_PRE_FENCE}`,
            }));
          }
          if (
            url === `repos/${REPO}/deployments/203/statuses?per_page=100&page=2`
          ) {
            throw new Error('HTTP 502 Bad Gateway');
          }
          if (url === `repos/${REPO}/actions/runs/502`) {
            return { status: 'completed' };
          }
          throw new Error(`Unexpected ghJson call: ${args.join(' ')}`);
        },
        ghSend: (method, path, payload) => {
          sent.push({ method, path, payload });
          return {};
        },
        fetchCloudflareState: async () => ({
          cfDeployments: [],
          cfVersions: [],
        }),
        writeOutputs: () => {},
        appendSummary: (lines) => summary.push(...lines),
        errorLog: () => {},
      });

      await expect(cli.cmdReconcile()).rejects.toThrow(/1 件残っている/);
      expect(sent).toEqual([]);
      expect(summary.join('\n')).toContain('STATUS_HISTORY_FETCH_ERROR');
    };

    await runStatusFailureCase('non-array');
    await runStatusFailureCase('page2-throw');
  });

  it('refuses manual override in cmdReconcile when Cloudflare API returns malformed response shape', async () => {
    const sent: Array<{ path: string; payload: unknown }> = [];
    const summary: string[] = [];

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '906',
        CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE: 'true',
        TARGET_DEPLOYMENT_ID: '204',
        DEPLOY_REASON: 'Trying override during CF schema drift',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 204,
              sha: SHA_NEW,
              deployRequestId: 'fwd-504-1-333333333333',
              latestState: 'IN_PROGRESS',
              latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
              claimedAt: '2026-12-19T02:00:00Z',
              sourceRunId: 504,
            }),
          ]);
        }
        const url = args[1] ?? '';
        if (url.includes('/statuses?per_page=100&page=1')) {
          return [
            {
              state: 'in_progress',
              description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
            },
          ];
        }
        if (url.includes('/actions/runs/504')) {
          return { status: 'completed' };
        }
        throw new Error(`Unexpected ghJson: ${url}`);
      },
      ghSend: (_m, path, payload) => {
        sent.push({ path, payload });
        return {};
      },
      fetchImpl: async () =>
        makeJsonResponse({ success: true, result: { broken: true } }),
      writeOutputs: () => {},
      appendSummary: (lines) => summary.push(...lines),
      errorLog: () => {},
    });

    await expect(cli.cmdReconcile()).rejects.toThrow(/1 件残っている/);
    expect(sent).toEqual([]);
    expect(summary.join('\n')).toContain('CF_API_ERROR');
  });

  it('refuses bulk manual override without TARGET_DEPLOYMENT_ID and clears only matching target when specified', async () => {
    const unresolvedNodes = [
      makeGraphqlDeploymentNode({
        databaseId: 301,
        sha: SHA_NEW,
        deployRequestId: 'fwd-601-1-333333333333',
        latestState: 'IN_PROGRESS',
        latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
        claimedAt: '2026-12-19T02:00:00Z',
        sourceRunId: 601,
      }),
      makeGraphqlDeploymentNode({
        databaseId: 302,
        sha: SHA_OTHER,
        deployRequestId: 'fwd-602-1-444444444444',
        latestState: 'IN_PROGRESS',
        latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
        claimedAt: '2026-12-19T02:05:00Z',
        sourceRunId: 602,
      }),
    ];

    const makeGhJson = () => (args: string[]) => {
      if (args[1] === 'graphql') {
        return makeDeploymentsGraphqlResponse(unresolvedNodes);
      }
      const url = args[1] ?? '';
      if (url.includes('/statuses?per_page=100&page=1')) {
        return [
          {
            state: 'in_progress',
            description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
          },
        ];
      }
      if (url.includes('/actions/runs/')) {
        return { status: 'completed' };
      }
      throw new Error(`Unexpected ghJson call: ${args.join(' ')}`);
    };

    // 1) TARGET_DEPLOYMENT_ID omitted -> refuses bulk clear
    const sentWithoutTarget: Array<{ path: string; payload: unknown }> = [];
    const summaryWithoutTarget: string[] = [];
    const cliNoTarget = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '903',
        CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE: 'true',
        DEPLOY_REASON: 'Confirmed absent on CF',
      },
      ghJson: makeGhJson(),
      ghSend: (_m, path, payload) => {
        sentWithoutTarget.push({ path, payload });
        return {};
      },
      fetchCloudflareState: async () => ({ cfDeployments: [], cfVersions: [] }),
      writeOutputs: () => {},
      appendSummary: (lines) => summaryWithoutTarget.push(...lines),
    });

    await expect(cliNoTarget.cmdReconcile()).rejects.toThrow(/2 件残っている/);
    expect(sentWithoutTarget).toEqual([]);
    expect(summaryWithoutTarget.join('\n')).toContain(
      'TARGET_DEPLOYMENT_ID_MISMATCH',
    );

    // 2) TARGET_DEPLOYMENT_ID=301 -> clears ONLY #301, keeps #302 unresolved
    const sentWithTarget: Array<{ path: string; payload: unknown }> = [];
    const cliSingleTarget = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '904',
        CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE: 'true',
        TARGET_DEPLOYMENT_ID: '301',
        DEPLOY_REASON: 'Confirmed #301 absent on CF',
      },
      ghJson: makeGhJson(),
      ghSend: (_m, path, payload) => {
        sentWithTarget.push({ path, payload });
        return {};
      },
      fetchCloudflareState: async () => ({ cfDeployments: [], cfVersions: [] }),
      writeOutputs: () => {},
      appendSummary: () => {},
    });

    await expect(cliSingleTarget.cmdReconcile()).rejects.toThrow(
      /1 件残っている/,
    );
    expect(sentWithTarget).toEqual([
      {
        path: `repos/${REPO}/deployments/301/statuses`,
        payload: {
          state: 'failure',
          auto_inactive: false,
          description: 'v1 reconciled=manual-not-deployed run=904',
        },
      },
    ]);
  });

  it('never clears CONFLICT_MULTIPLE_MATCHES even with confirm_not_deployed and matching TARGET_DEPLOYMENT_ID', async () => {
    const sent: Array<{ path: string; payload: unknown }> = [];
    const summary: string[] = [];
    const requestId = 'fwd-701-1-333333333333';

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '905',
        CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE: 'true',
        TARGET_DEPLOYMENT_ID: '401',
        DEPLOY_REASON: 'Trying to override conflict',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 401,
              sha: SHA_NEW,
              deployRequestId: requestId,
              latestState: 'IN_PROGRESS',
              latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
              claimedAt: '2026-12-19T02:00:00Z',
              sourceRunId: 701,
            }),
          ]);
        }
        const url = args[1] ?? '';
        if (url.includes('/statuses?per_page=100&page=1')) {
          return [
            {
              state: 'in_progress',
              description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
            },
          ];
        }
        if (url.includes('/actions/runs/701')) {
          return { status: 'completed' };
        }
        throw new Error(`Unexpected ghJson call: ${args.join(' ')}`);
      },
      ghSend: (_m, path, payload) => {
        sent.push({ path, payload });
        return {};
      },
      fetchCloudflareState: async () => ({
        cfDeployments: [
          {
            id: 'cf-dup-1',
            createdOn: '2026-12-19T02:01:00Z',
            message: `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
            versions: [{ versionId: CF_VER_NEW, percentage: 100 }],
          },
          {
            id: 'cf-dup-2',
            createdOn: '2026-12-19T02:02:00Z',
            message: `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
            versions: [{ versionId: CF_VER_NEW, percentage: 100 }],
          },
        ],
        cfVersions: [{ id: CF_VER_NEW, tag: requestId }],
      }),
      writeOutputs: () => {},
      appendSummary: (lines) => summary.push(...lines),
    });

    await expect(cli.cmdReconcile()).rejects.toThrow(/1 件残っている/);
    expect(sent).toEqual([]);
    expect(summary.join('\n')).toContain('CONFLICT_MULTIPLE_MATCHES');
    expect(summary.join('\n')).toContain('MULTIPLE_CF_MATCHES');
  });
});

describe('Finding 5 & Finding 1: early-deploy hold validation at all 3 checkpoints and BUNDLE_DIR', () => {
  it('cmdVerifyAndBuild allows early-deploy only when Hold Issue is OPEN and rejects RELEASED, CLOSED_UNTRUSTED, and UNAVAILABLE', async () => {
    const runManualVerify = async (
      holdKind: 'OPEN' | 'RELEASED' | 'CLOSED_UNTRUSTED' | 'UNAVAILABLE',
    ) => {
      const outputs: Record<string, string> = {};
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          DEPLOY_MODE: 'early-deploy',
          TARGET_SHA: SHA_NEW,
          DEPLOY_REASON: 'Urgent doc fix during hold',
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          GITHUB_RUN_ID: '800',
          GITHUB_RUN_ATTEMPT: '1',
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:')) {
            return makeHoldIssueResponse(holdKind);
          }
          if (query.includes('deployments(')) {
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
            ]);
          }
          throw new Error(`Unexpected ghJson: ${query}`);
        },
        git: () => SHA_NEW,
        checkIsAncestor: () => true,
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: () => {},
      });
      await cli.cmdVerifyAndBuild();
      return outputs;
    };

    const okOut = await runManualVerify('OPEN');
    expect(okOut.should_deploy).toBe('true');
    expect(okOut.deploy_mode).toBe('early-deploy');
    expect(okOut.pre_release_decision).toBe('公開保留');

    await expect(runManualVerify('RELEASED')).rejects.toThrow(
      /EARLY_DEPLOY_NOT_ON_HOLD/,
    );
    await expect(runManualVerify('CLOSED_UNTRUSTED')).rejects.toThrow(
      /HOLD_CLOSED_UNTRUSTED/,
    );
    await expect(runManualVerify('UNAVAILABLE')).rejects.toThrow(
      /HOLD_ISSUE_UNAVAILABLE/,
    );
  });

  it('cmdDeploy aborts early-deploy before Phase 1 when Hold Issue is not OPEN', async () => {
    const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
      bundleSubdir: 'custom-bundle',
      targetSha: SHA_NEW,
      deployMode: 'early-deploy',
      deployRequestId: 'early-801-1-333333333333',
    });
    const sent: Array<{ path: string; payload: unknown }> = [];
    const wranglerCalls: string[][] = [];
    const outputs: Record<string, string> = {};
    const summary: string[] = [];

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        TARGET_SHA: SHA_NEW,
        DEPLOY_MODE: 'early-deploy',
        DEPLOY_REQUEST_ID: 'early-801-1-333333333333',
        BASE_DEPLOYED_SHA: SHA_LIVE,
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開保留',
        GITHUB_RUN_ID: '801',
        SELF_JOB_NAME: 'deploy',
        BUNDLE_DIR: bundleDir,
        GATE_DIR: gateDir,
      },
      ghJson: (args) => {
        const query = args.join(' ');
        if (query.includes('issue(number:')) {
          return makeHoldIssueResponse('RELEASED');
        }
        if (query.includes('deployments(')) {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
          ]);
        }
        throw new Error(`Unexpected ghJson: ${query}`);
      },
      ghSend: (_m, path, payload) => {
        sent.push({ path, payload });
        return {};
      },
      git: () => SHA_NEW,
      checkIsAncestor: () => false,
      execWrangler: (args) => {
        wranglerCalls.push(args);
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: (lines) => summary.push(...lines),
    });

    await cli.cmdDeploy();
    expect(outputs.outcome).toBe('aborted');
    expect(summary.join('\n')).toContain('EARLY_DEPLOY_NOT_ON_HOLD');
    expect(sent).toEqual([]);
    expect(wranglerCalls).toEqual([]);
  });

  it('cmdDeploy aborts early-deploy at Dekker fence with ABORTED_BY_HOLD_STATE_CHANGE before Phase 2 when hold state changes', async () => {
    const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
      bundleSubdir: 'deploy-bundle',
      targetSha: SHA_NEW,
      deployMode: 'early-deploy',
      deployRequestId: 'early-802-1-333333333333',
    });
    const sent: Array<{ path: string; payload: unknown }> = [];
    const wranglerCalls: string[][] = [];
    const outputs: Record<string, string> = {};
    let holdReads = 0;

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        TARGET_SHA: SHA_NEW,
        DEPLOY_MODE: 'early-deploy',
        DEPLOY_REQUEST_ID: 'early-802-1-333333333333',
        BASE_DEPLOYED_SHA: SHA_LIVE,
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開保留',
        GITHUB_RUN_ID: '802',
        SELF_JOB_NAME: 'deploy',
        BUNDLE_DIR: bundleDir,
        GATE_DIR: gateDir,
      },
      ghJson: (args) => {
        const query = args.join(' ');
        if (query.includes('issue(number:')) {
          holdReads += 1;
          return makeHoldIssueResponse(
            holdReads === 1 ? 'OPEN' : 'CLOSED_UNTRUSTED',
          );
        }
        if (query.includes('deployments(')) {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
          ]);
        }
        if (
          args[1] === `repos/${REPO}/actions/runs/802/jobs?per_page=100&page=1`
        ) {
          return {
            jobs: [{ id: 8021, name: 'deploy', status: 'in_progress' }],
          };
        }
        throw new Error(`Unexpected ghJson: ${query}`);
      },
      ghSend: (_m, path, payload) => {
        sent.push({ path, payload });
        if (path === `repos/${REPO}/deployments`) {
          return { id: 555, sha: SHA_NEW };
        }
        return {};
      },
      git: () => SHA_NEW,
      checkIsAncestor: () => false,
      execWrangler: (args) => {
        wranglerCalls.push(args);
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: () => {},
      now: () => '2026-12-19T03:00:00Z',
    });

    await cli.cmdDeploy();
    expect(holdReads).toBe(2);
    expect(outputs.outcome).toBe('aborted');
    expect(wranglerCalls).toEqual([]);
    expect(sent.map((s) => s.path)).toEqual([
      `repos/${REPO}/deployments`,
      `repos/${REPO}/deployments/555/statuses`,
      `repos/${REPO}/deployments/555/statuses`,
    ]);
    expect(sent[1].payload).toEqual({
      state: 'queued',
      auto_inactive: false,
      description: `v1 phase=${PHASE_PRE_FENCE}`,
    });
    expect(sent[2].payload).toEqual({
      state: 'failure',
      auto_inactive: false,
      description: 'ABORTED_BY_HOLD_STATE_CHANGE',
    });
  });

  it('cmdDeploy uses BUNDLE_DIR/dist for wrangler deploy assets and defaults to non-hidden deploy-bundle when BUNDLE_DIR is unset', async () => {
    const requestId = 'early-803-1-333333333333';
    const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
      bundleSubdir: 'my-non-hidden-bundle',
      targetSha: SHA_NEW,
      deployMode: 'early-deploy',
      deployRequestId: requestId,
    });
    const wranglerCalls: string[][] = [];
    const outputs: Record<string, string> = {};

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        TARGET_SHA: SHA_NEW,
        DEPLOY_MODE: 'early-deploy',
        DEPLOY_REQUEST_ID: requestId,
        BASE_DEPLOYED_SHA: SHA_LIVE,
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開保留',
        GITHUB_RUN_ID: '803',
        SELF_JOB_NAME: 'deploy',
        BUNDLE_DIR: bundleDir,
        GATE_DIR: gateDir,
      },
      ghJson: (args) => {
        const query = args.join(' ');
        if (query.includes('issue(number:')) {
          return makeHoldIssueResponse('OPEN');
        }
        if (query.includes('deployments(')) {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
          ]);
        }
        if (
          args[1] === `repos/${REPO}/actions/runs/803/jobs?per_page=100&page=1`
        ) {
          return {
            jobs: [{ id: 8031, name: 'deploy', status: 'in_progress' }],
          };
        }
        throw new Error(`Unexpected ghJson: ${query}`);
      },
      ghSend: (_m, path) => {
        if (path === `repos/${REPO}/deployments`) {
          return { id: 556, sha: SHA_NEW };
        }
        return {};
      },
      git: () => SHA_NEW,
      checkIsAncestor: () => false,
      execWrangler: (args) => {
        wranglerCalls.push(args);
      },
      fetchCloudflareState: async () => ({
        cfDeployments: [
          {
            id: CF_DEP_NEW,
            createdOn: '2026-12-19T03:01:00Z',
            message: `deployRequestId=${requestId} mode=early-deploy targetSha=${SHA_NEW}`,
            versions: [{ versionId: CF_VER_NEW, percentage: 100 }],
          },
        ],
        cfVersions: [{ id: CF_VER_NEW, tag: requestId }],
      }),
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: () => {},
      now: () => '2026-12-19T03:00:00Z',
    });

    await cli.cmdDeploy();
    expect(outputs.outcome).toBe('success');
    expect(wranglerCalls).toHaveLength(1);
    expect(wranglerCalls[0]).toContain(join(bundleDir, 'dist'));
    expect(wranglerCalls[0].join(' ')).not.toContain('.bundle');

    // Verify unset BUNDLE_DIR attempts non-hidden deploy-bundle/deploy-manifest.json rather than .bundle
    const defaultCli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        TARGET_SHA: SHA_NEW,
        DEPLOY_MODE: 'early-deploy',
        DEPLOY_REQUEST_ID: requestId,
        EXPECTED_MANIFEST_SHA256: manifestSha256,
      },
    });
    await expect(defaultCli.cmdDeploy()).rejects.toThrow(
      /deploy-bundle\/deploy-manifest\.json/,
    );
  });
});

describe('Finding 6: cmdRollback pair verification, CF version check, and post-rollback live SHA observation', () => {
  const historyDeployments = [
    makeGraphqlDeploymentNode({
      databaseId: 101,
      sha: SHA_PREV,
      deployRequestId: 'fwd-101',
      latestState: 'SUCCESS',
      latestDescription: formatSuccessStatusDescription({
        cfDeployedAt: '2026-12-19T01:00:00Z',
        cfVersionId: CF_VER_PREV,
        cfDeploymentId: CF_DEP_PREV,
      }),
    }),
    makeGraphqlDeploymentNode({
      databaseId: 102,
      sha: SHA_LIVE,
      deployRequestId: 'fwd-102',
      latestState: 'SUCCESS',
      latestDescription: formatSuccessStatusDescription({
        cfDeployedAt: '2026-12-19T02:00:00Z',
        cfVersionId: CF_VER_LIVE,
        cfDeploymentId: CF_DEP_LIVE,
      }),
    }),
  ];

  function makeRollbackBaseGhJson() {
    return (args: string[]) => {
      const query = args.join(' ');
      if (query.includes('issue(number:')) {
        return makeHoldIssueResponse('OPEN');
      }
      if (query.includes('deployments(')) {
        return makeDeploymentsGraphqlResponse(historyDeployments);
      }
      if (
        args[1] ===
        `repos/${REPO}/actions/runs?status=in_progress&per_page=100&page=1`
      ) {
        return {
          workflow_runs: [
            {
              id: 850,
              path: '.github/workflows/deploy-production-manual.yml',
            },
          ],
        };
      }
      if (
        args[1] === `repos/${REPO}/actions/runs/850/jobs?per_page=100&page=1`
      ) {
        return {
          jobs: [{ id: 8501, name: 'rollback', status: 'in_progress' }],
        };
      }
      throw new Error(`Unexpected ghJson: ${query}`);
    };
  }

  it('rejects mismatched (targetSha, rollbackVersionId) pair before creating Deployment or running wrangler rollback', async () => {
    const sent: Array<{ path: string; payload: unknown }> = [];
    const wranglerCalls: string[][] = [];

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        TARGET_SHA: SHA_PREV,
        ROLLBACK_VERSION_ID: CF_VER_LIVE, // belongs to SHA_LIVE, not SHA_PREV
        DEPLOY_REASON: 'Rollback test',
        GITHUB_RUN_ID: '850',
        SELF_JOB_NAME: 'rollback',
      },
      ghJson: makeRollbackBaseGhJson(),
      ghSend: (_m, path, payload) => {
        sent.push({ path, payload });
        return {};
      },
      execWrangler: (args) => {
        wranglerCalls.push(args);
      },
      fetchCloudflareState: async () => ({
        cfDeployments: [],
        cfVersions: [
          { id: CF_VER_PREV, tag: 'fwd-101' },
          { id: CF_VER_LIVE, tag: 'fwd-102' },
        ],
      }),
    });

    await expect(cli.cmdRollback()).rejects.toThrow(
      /ROLLBACK_TARGET_PAIR_NOT_IN_HISTORY/,
    );
    expect(sent).toEqual([]);
    expect(wranglerCalls).toEqual([]);
  });

  it('rejects rollback when rollbackVersionId is missing from Cloudflare Versions before creating Deployment', async () => {
    const sent: Array<{ path: string; payload: unknown }> = [];
    const wranglerCalls: string[][] = [];

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        TARGET_SHA: SHA_PREV,
        ROLLBACK_VERSION_ID: CF_VER_PREV,
        DEPLOY_REASON: 'Rollback test',
        GITHUB_RUN_ID: '850',
        SELF_JOB_NAME: 'rollback',
      },
      ghJson: makeRollbackBaseGhJson(),
      ghSend: (_m, path, payload) => {
        sent.push({ path, payload });
        return {};
      },
      execWrangler: (args) => {
        wranglerCalls.push(args);
      },
      fetchCloudflareState: async () => ({
        cfDeployments: [],
        cfVersions: [{ id: CF_VER_LIVE, tag: 'fwd-102' }],
      }),
    });

    await expect(cli.cmdRollback()).rejects.toThrow(
      /ROLLBACK_VERSION_NOT_FOUND_ON_CLOUDFLARE/,
    );
    expect(sent).toEqual([]);
    expect(wranglerCalls).toEqual([]);
  });

  it('emits live_sha mismatch warning when post-rollback /build-info.json differs from targetSha, and clean match when equal', async () => {
    const runRollbackWithLiveSha = async (publicSha: string | null) => {
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      const wranglerCalls: string[][] = [];
      let cfCalls = 0;

      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          CLOUDFLARE_ACCOUNT_ID: 'acc-1',
          CLOUDFLARE_API_TOKEN: 'tok-1',
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          TARGET_SHA: SHA_PREV,
          ROLLBACK_VERSION_ID: CF_VER_PREV,
          DEPLOY_REASON: 'Rollback to known good version',
          GITHUB_RUN_ID: '850',
          GITHUB_RUN_ATTEMPT: '1',
          SELF_JOB_NAME: 'rollback',
          SITE_URL: 'https://example.test/',
        },
        ghJson: makeRollbackBaseGhJson(),
        ghSend: (_m, path) => {
          if (path === `repos/${REPO}/deployments`) {
            return { id: 600, sha: SHA_PREV };
          }
          return {};
        },
        execWrangler: (args) => {
          wranglerCalls.push(args);
        },
        fetchCloudflareState: async () => {
          cfCalls += 1;
          if (cfCalls === 1) {
            return {
              cfDeployments: [],
              cfVersions: [
                { id: CF_VER_PREV, tag: 'fwd-101' },
                { id: CF_VER_LIVE, tag: 'fwd-102' },
              ],
            };
          }
          return {
            cfDeployments: [
              {
                id: 'cfdep-rb-600',
                createdOn: '2026-12-19T03:05:00Z',
                message: `deployRequestId=rb-850-1-${SHA_PREV.slice(0, 12)} mode=rollback targetSha=${SHA_PREV} fromSha=${SHA_LIVE}`,
                versions: [{ versionId: CF_VER_PREV, percentage: 100 }],
              },
            ],
            cfVersions: [
              { id: CF_VER_PREV, tag: 'fwd-101' },
              { id: CF_VER_LIVE, tag: 'fwd-102' },
            ],
          };
        },
        fetchImpl: async () => {
          if (publicSha === null) {
            throw new Error('network error');
          }
          return makeJsonResponse({ sha: publicSha });
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: (lines) => summary.push(...lines),
        now: () => '2026-12-19T03:04:00Z',
      });

      await cli.cmdRollback();
      return { outputs, summary: summary.join('\n'), wranglerCalls };
    };

    const mismatch = await runRollbackWithLiveSha(SHA_LIVE);
    expect(mismatch.wranglerCalls).toHaveLength(1);
    expect(mismatch.outputs.outcome).toBe('success');
    expect(mismatch.outputs.live_sha).toBe(SHA_LIVE);
    expect(mismatch.outputs.live_sha_matches_target).toBe('false');
    expect(mismatch.summary).toContain('警告');
    expect(mismatch.summary).toContain(SHA_LIVE);

    const matched = await runRollbackWithLiveSha(SHA_PREV);
    expect(matched.outputs.live_sha).toBe(SHA_PREV);
    expect(matched.outputs.live_sha_matches_target).toBe('true');
    expect(matched.summary).not.toContain('警告');

    const probeFailed = await runRollbackWithLiveSha(null);
    expect(probeFailed.outputs.outcome).toBe('success');
    expect(probeFailed.outputs.live_sha).toBe('');
    expect(probeFailed.outputs.live_sha_matches_target).toBe('unknown');
  });
});

describe('Finding 9: fetchActiveDeployJobs pagination and fail-closed cmdHoldStatus', () => {
  it('paginates both in_progress runs and jobs pages and throws on non-array responses', () => {
    const cli = createDeployProductionCli({
      ghJson: (args) => {
        const url = args[1] ?? '';
        if (
          url ===
          `repos/${REPO}/actions/runs?status=in_progress&per_page=100&page=1`
        ) {
          return {
            workflow_runs: Array.from({ length: 100 }, (_, i) => ({
              id: 1000 + i,
              path: '.github/workflows/ci.yml',
            })),
          };
        }
        if (
          url ===
          `repos/${REPO}/actions/runs?status=in_progress&per_page=100&page=2`
        ) {
          return {
            workflow_runs: [
              {
                id: 2001,
                path: '.github/workflows/deploy-production-manual.yml',
              },
            ],
          };
        }
        if (
          url === `repos/${REPO}/actions/runs/2001/jobs?per_page=100&page=1`
        ) {
          return {
            jobs: Array.from({ length: 100 }, (_, i) => ({
              id: 3000 + i,
              name: `verify-${i}`,
              status: 'completed',
            })),
          };
        }
        if (
          url === `repos/${REPO}/actions/runs/2001/jobs?per_page=100&page=2`
        ) {
          return {
            jobs: [{ id: 4001, name: 'rollback', status: 'in_progress' }],
          };
        }
        throw new Error(`Unexpected ghJson: ${url}`);
      },
    });

    const jobs = cli.fetchActiveDeployJobs(REPO);
    expect(jobs).toHaveLength(101);
    expect(jobs.at(-1)).toEqual({
      workflowPath: '.github/workflows/deploy-production-manual.yml',
      runId: 2001,
      jobId: 4001,
      jobName: 'rollback',
      status: 'in_progress',
    });

    const brokenRunsCli = createDeployProductionCli({
      ghJson: () => ({ workflow_runs: null }),
    });
    expect(() => brokenRunsCli.fetchActiveDeployJobs(REPO)).toThrow(
      /配列ではありません/,
    );

    const brokenJobsCli = createDeployProductionCli({
      ghJson: (args) => {
        const url = args[1] ?? '';
        if (url.includes('/actions/runs?status=in_progress')) {
          return {
            workflow_runs: [
              { id: 2002, path: '.github/workflows/deploy-production.yml' },
            ],
          };
        }
        return { jobs: 'invalid' };
      },
    });
    expect(() => brokenJobsCli.fetchActiveDeployJobs(REPO)).toThrow(
      /配列ではありません/,
    );
  });

  it('cmdHoldStatus posts STOP_INDETERMINATE on deployments or jobs fetch error, and STOP_PENDING_IN_FLIGHT for page-2 active job', () => {
    const postComments = (
      mode: 'jobs_error' | 'deployments_error' | 'page2_active_job',
    ) => {
      const comments: string[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          ISSUE_EVENT_ACTION: 'reopened',
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:')) {
            return makeHoldIssueResponse('OPEN');
          }
          if (query.includes('deployments(')) {
            if (mode === 'deployments_error') {
              throw new Error('deployments API unavailable');
            }
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
            ]);
          }
          if (mode === 'jobs_error') {
            return { workflow_runs: 'not-an-array' };
          }
          const url = args[1] ?? '';
          if (url.endsWith('status=in_progress&per_page=100&page=1')) {
            return {
              workflow_runs: Array.from({ length: 100 }, (_, i) => ({
                id: 1000 + i,
                path: '.github/workflows/ci.yml',
              })),
            };
          }
          if (url.endsWith('status=in_progress&per_page=100&page=2')) {
            return {
              workflow_runs: [
                {
                  id: 2100,
                  path: '.github/workflows/deploy-production-manual.yml',
                },
              ],
            };
          }
          if (
            url === `repos/${REPO}/actions/runs/2100/jobs?per_page=100&page=1`
          ) {
            return {
              jobs: [{ id: 2101, name: 'rollback', status: 'in_progress' }],
            };
          }
          throw new Error(`Unexpected ghJson: ${url}`);
        },
        ghSend: (_m, path, payload) => {
          expect(path).toBe(`repos/${REPO}/issues/99/comments`);
          comments.push(String((payload as { body: string }).body));
          return {};
        },
        now: () => '2026-12-19T03:10:00Z',
        errorLog: () => {},
      });
      cli.cmdHoldStatus();
      return comments;
    };

    const jobsErrComments = postComments('jobs_error');
    expect(jobsErrComments).toHaveLength(1);
    expect(jobsErrComments[0]).toContain('STOP_INDETERMINATE');
    expect(jobsErrComments[0]).toContain('STATE_FETCH_ERROR');

    const depsErrComments = postComments('deployments_error');
    expect(depsErrComments).toHaveLength(1);
    expect(depsErrComments[0]).toContain('STOP_INDETERMINATE');
    expect(depsErrComments[0]).toContain('STATE_FETCH_ERROR');

    const activeJobComments = postComments('page2_active_job');
    expect(activeJobComments).toHaveLength(1);
    expect(activeJobComments[0]).toContain('STOP_PENDING_IN_FLIGHT');
    expect(activeJobComments[0]).toContain('1 件');
  });

  it('cmdHoldStatus on workflow_run exits cleanly without commenting when RELEASED and comments when OPEN or invalid', () => {
    const runWorkflowTrigger = (
      holdKind: 'RELEASED' | 'OPEN' | 'UNAVAILABLE',
    ) => {
      const comments: string[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          HOLD_STATUS_TRIGGER: 'workflow_run',
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:')) {
            return makeHoldIssueResponse(holdKind);
          }
          if (query.includes('deployments(')) {
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
            ]);
          }
          if (query.includes('status=in_progress')) {
            return { workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${query}`);
        },
        ghSend: (_m, path, payload) => {
          expect(path).toBe(`repos/${REPO}/issues/99/comments`);
          comments.push(String((payload as { body: string }).body));
          return {};
        },
        now: () => '2026-12-19T03:15:00Z',
        log: () => {},
      });
      cli.cmdHoldStatus();
      return comments;
    };

    expect(runWorkflowTrigger('RELEASED')).toEqual([]);

    const openComments = runWorkflowTrigger('OPEN');
    expect(openComments).toHaveLength(1);
    expect(openComments[0]).toContain('STOP_CONFIRMED');

    const invalidComments = runWorkflowTrigger('UNAVAILABLE');
    expect(invalidComments).toHaveLength(1);
    expect(invalidComments[0]).toContain('STOP_INDETERMINATE');
    expect(invalidComments[0]).toContain('HOLD_ISSUE_UNAVAILABLE');
  });

  it('cmdHoldStatus on workflow_run posts STOP_INDETERMINATE when Hold Issue is OPEN and active jobs fetch fails', () => {
    const comments: string[] = [];
    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        HOLD_STATUS_TRIGGER: 'workflow_run',
      },
      ghJson: (args) => {
        const query = args.join(' ');
        if (query.includes('issue(number:')) {
          return makeHoldIssueResponse('OPEN');
        }
        if (query.includes('deployments(')) {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
          ]);
        }
        if (query.includes('status=in_progress')) {
          throw new Error('Actions API 500');
        }
        throw new Error(`Unexpected ghJson: ${query}`);
      },
      ghSend: (_m, path, payload) => {
        expect(path).toBe(`repos/${REPO}/issues/99/comments`);
        comments.push(String((payload as { body: string }).body));
        return {};
      },
      now: () => '2026-12-19T03:20:00Z',
      errorLog: () => {},
    });

    cli.cmdHoldStatus();
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain('STOP_INDETERMINATE');
    expect(comments[0]).toContain('STATE_FETCH_ERROR');
  });
});
