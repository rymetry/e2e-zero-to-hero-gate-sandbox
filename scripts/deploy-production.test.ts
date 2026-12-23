import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDeployProductionCli,
  formatSuccessStatusDescriptionWithProbe,
  parseTargetDeploymentId,
  verifyBundleManifest,
} from './deploy-production.mjs';
import {
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  deriveLiveDeploymentState,
  EXPECTED_WORKER_NAME,
  formatSuccessStatusDescription,
  PHASE_CF_DISPATCH_STARTED,
  PHASE_PRE_FENCE,
  selectPendingBaseline,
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

function makeReopenedHold() {
  const response = makeHoldIssueResponse('OPEN');
  return {
    data: {
      repository: {
        nameWithOwner: REPO,
        issue: {
          ...response.data.repository.issue,
          timelineItems: {
            totalCount: 1,
            nodes: [{ id: 'CE_NEW', createdAt: '2026-12-19T02:30:00Z' }],
          },
        },
      },
    },
  };
}

function makeHoldIssueResponse(
  kind:
    | 'OPEN'
    | 'RELEASED'
    | 'MISSING_CLOSER'
    | 'CLOSED_UNTRUSTED'
    | 'UNAVAILABLE',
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
            timelineItems: { totalCount: 0, nodes: [] },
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
              totalCount: 1,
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
            totalCount: 1,
            nodes: [
              {
                id: holdEventId,
                createdAt: '2026-12-19T02:00:00Z',
                actor: { login: 'rymetry' },
                ...(kind === 'MISSING_CLOSER' ? {} : { closer: null }),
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
  payloadTargetSha = sha,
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
  payloadTargetSha?: string;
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
      targetSha: payloadTargetSha,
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
      name: EXPECTED_WORKER_NAME,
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

async function runRollbackWithClock(
  cli: ReturnType<typeof createDeployProductionCli>,
) {
  vi.useFakeTimers({ now: 0 });
  try {
    const result = cli.cmdRollback();
    await vi.runAllTimersAsync();
    await result;
  } finally {
    vi.useRealTimers();
  }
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

describe('fetchCloudflareState validation', () => {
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

  it('looks up an omitted list tag on a referenced version without replacing an explicit tag or adding duplicate versions', async () => {
    const requestedUrls: string[] = [];
    const cli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const pathname = new URL(String(url)).pathname;
        requestedUrls.push(pathname);
        if (pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: CF_DEP_NEW,
                  annotations: {
                    'workers/message': 'deployRequestId=req-new mode=forward',
                  },
                  versions: [{ version_id: CF_VER_NEW, percentage: 100 }],
                },
                {
                  id: CF_DEP_LIVE,
                  annotations: {
                    'workers/message': 'deployRequestId=req-live mode=forward',
                  },
                  versions: [{ version_id: CF_VER_LIVE, percentage: 100 }],
                },
                {
                  id: CF_DEP_PREV,
                  annotations: {
                    'workers/message': 'deployRequestId=req-prev mode=forward',
                  },
                  versions: [{ version_id: CF_VER_PREV, percentage: 100 }],
                },
                {
                  id: 'dep-rollback',
                  annotations: {
                    'workers/message':
                      'deployRequestId=req-rollback mode=rollback',
                  },
                  versions: [{ version_id: 'ver-rollback', percentage: 100 }],
                },
              ],
            },
          });
        }
        if (pathname.endsWith('/versions')) {
          return makeJsonResponse({
            success: true,
            result: {
              items: [
                { id: CF_VER_NEW },
                { id: CF_VER_LIVE, annotations: { 'workers/tag': 'wrong' } },
                { id: CF_VER_PREV },
                { id: 'ver-rollback' },
              ],
            },
          });
        }
        if (pathname.endsWith(`/versions/${CF_VER_NEW}`)) {
          return makeJsonResponse({
            success: true,
            result: {
              id: CF_VER_NEW,
              annotations: { 'workers/tag': 'req-new' },
            },
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      },
    });

    const state = await cli.fetchCloudflareState({
      accountId: 'acc-1',
      apiToken: 'tok-1',
      workerName: 'e2e-zero-to-hero',
      targetDeployRequestIds: ['req-new', 'req-live', 'req-rollback'],
    });

    expect(state.cfVersions).toEqual([
      { id: CF_VER_NEW, tag: 'req-new' },
      { id: CF_VER_LIVE, tag: 'wrong' },
      { id: CF_VER_PREV, tag: null },
      { id: 'ver-rollback', tag: null },
    ]);
    expect(requestedUrls.filter((url) => url.includes('/versions/'))).toEqual([
      `/client/v4/accounts/acc-1/workers/scripts/e2e-zero-to-hero/versions/${CF_VER_NEW}`,
    ]);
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

describe('cmdReconcile record identity', () => {
  const request = 'fwd-500-1-333333333333';
  const pending = makeGraphqlDeploymentNode({
    databaseId: 201,
    sha: SHA_NEW,
    deployRequestId: request,
    latestState: 'QUEUED',
    latestDescription: 'v1 phase=pre-fence',
  });
  const success = makeGraphqlDeploymentNode({
    databaseId: 202,
    sha: SHA_NEW,
    deployRequestId: request,
  });

  function reconcile(
    records: (typeof pending)[],
    { runId = 500, status = 'completed', override = false, match = true } = {},
  ) {
    const sent: unknown[] = [];
    const summary: string[] = [];
    const outputs: Record<string, string> = {};
    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        GITHUB_RUN_ID: '900',
        CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE: String(override),
        TARGET_DEPLOYMENT_ID: override ? '201' : '',
        DEPLOY_REASON: '手動で確認',
      },
      ghJson: ([, url]) => {
        if (url === 'graphql') return makeDeploymentsGraphqlResponse(records);
        if (url.includes('/statuses?')) return [];
        if (url === `repos/${REPO}/actions/runs/500`) {
          if (runId === 0) throw new Error('HTTP 503');
          return { id: runId, status };
        }
        throw new Error(url);
      },
      fetchCloudflareState: async () => ({
        cfDeployments: match
          ? [
              {
                id: CF_DEP_NEW,
                createdOn: '2026-12-19T02:01:00Z',
                message: `deployRequestId=${request} mode=forward targetSha=${SHA_NEW}`,
                versions: [{ versionId: CF_VER_NEW, percentage: 100 }],
              },
            ]
          : [],
        cfVersions: [{ id: CF_VER_NEW, tag: request }],
      }),
      ghSend: (_method, path, payload) => sent.push({ path, payload }),
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: (lines) => summary.push(...lines),
    });
    return { result: cli.cmdReconcile(), summary, outputs, sent };
  }

  it.each([
    {
      second: { ...pending, databaseId: 202 },
      override: false,
      match: true,
      count: 2,
    },
    {
      second: { ...pending, databaseId: 202 },
      override: true,
      match: false,
      count: 2,
    },
    { second: success, override: true, match: true, count: 1 },
    {
      second: makeGraphqlDeploymentNode({
        databaseId: 202,
        sha: SHA_LIVE,
        latestDescription:
          'v1 at=2026-12-19T02:01:00Z ver=ver-new-333 dep=cfdep-new-333',
      }),
      override: false,
      match: true,
      count: 1,
    },
  ])(
    'never reuses an ambiguous request or a recorded Cloudflare deployment %#',
    async ({ second, override, match, count }) => {
      const { result, summary, outputs, sent } = reconcile([pending, second], {
        override,
        match,
      });
      await expect(result).rejects.toThrow(`未確定の配信が ${count} 件`);
      expect(sent).toEqual([]);
      expect(outputs).toEqual({ outcome: 'indeterminate' });
      expect(summary.join('\n')).toContain('AMBIGUOUS_DEPLOYMENT_IDENTITY');
    },
  );

  it('still reconciles an unrelated claim when another request is ambiguous', async () => {
    const other = makeGraphqlDeploymentNode({
      databaseId: 203,
      sha: SHA_OTHER,
      deployRequestId: 'other',
      latestState: null,
    });
    const { result, sent, outputs } = reconcile([pending, success, other]);
    await expect(result).rejects.toThrow('未確定の配信が 1 件');
    expect(sent).toEqual([
      {
        path: `repos/${REPO}/deployments/203/statuses`,
        payload: {
          state: 'failure',
          auto_inactive: false,
          description: 'v1 reconciled=not-started-pre-dispatch run=900',
        },
      },
    ]);
    expect(outputs).toEqual({ outcome: 'indeterminate' });
  });

  it.each([
    { runId: 501, override: false, reason: 'SOURCE_RUN_ID_MISMATCH' },
    { runId: 501, override: true, reason: 'SOURCE_RUN_ID_MISMATCH' },
    { runId: 0, override: true, reason: 'SOURCE_RUN_UNAVAILABLE' },
    {
      runId: 500,
      status: 'in_progress',
      override: true,
      reason: 'SOURCE_RUN_NOT_COMPLETED_OR_UNPROVEN',
    },
  ])(
    'keeps pre-dispatch claims pending on $reason (override=$override)',
    async ({ runId, status, override, reason }) => {
      const { result, summary, sent, outputs } = reconcile([pending], {
        runId,
        status,
        override,
        match: false,
      });
      await expect(result).rejects.toThrow('未確定の配信が 1 件');
      expect(sent).toEqual([]);
      expect(outputs).toEqual({ outcome: 'indeterminate' });
      expect(summary.join('\n')).toContain(reason);
    },
  );
});

describe('cmdReconcile pagination, single-target override, and conflict protection', () => {
  it.each(['queued', 'empty'])(
    'keeps a dispatch observed in GraphQL unresolved when REST history is %s',
    async (history) => {
      const sent: unknown[] = [];
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      const cli = createDeployProductionCli({
        env: { GH_REPO: REPO },
        ghJson: ([, url]) => {
          if (url === 'graphql') {
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({
                databaseId: 201,
                sha: SHA_NEW,
                latestState: 'IN_PROGRESS',
                latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
                sourceRunId: 500,
              }),
            ]);
          }
          if (
            url === `repos/${REPO}/deployments/201/statuses?per_page=100&page=1`
          ) {
            return history === 'empty'
              ? []
              : [
                  {
                    state: 'queued',
                    description: `v1 phase=${PHASE_PRE_FENCE}`,
                  },
                ];
          }
          if (url === `repos/${REPO}/actions/runs/500`) {
            return { id: 500, status: 'completed' };
          }
          throw new Error(`Unexpected ghJson: ${url}`);
        },
        ghSend: (_method, _path, payload) => {
          sent.push(payload);
          return {};
        },
        fetchCloudflareState: async () => ({
          cfDeployments: [],
          cfVersions: [],
        }),
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: (lines) => summary.push(...lines),
      });

      await expect(cli.cmdReconcile()).rejects.toThrow(/1 件残っている/);
      expect(sent).toEqual([]);
      expect(outputs.outcome).toBe('indeterminate');
      expect(summary.join('\n')).toContain('DISPATCH_STARTED_OUTCOME_UNKNOWN');
    },
  );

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
          return { id: 500, status: 'completed' };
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
          return { id: 501, status: 'completed' };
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
            return { id: 502, status: 'completed' };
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
          return { id: 504, status: 'completed' };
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
        return { id: Number(url.split('/').at(-1)), status: 'completed' };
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
          return { id: 701, status: 'completed' };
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

it('reports a sanitized hold API failure and denies automatic deployment', async () => {
  const errors: string[] = [];
  const log = vi.fn();
  const summary: string[] = [];
  const outputs: Record<string, string> = {};
  const writes: unknown[] = [];
  await createDeployProductionCli({
    env: { GH_REPO: REPO, RELEASE_HOLD_ISSUE_NUMBER: '99' },
    ghJson: (args) => {
      if (args.join(' ').includes('issue(number:')) {
        throw Object.assign(new Error('private response'), {
          stderr: 'gh: Bad Gateway (HTTP 502)',
        });
      }
      if (args.join(' ').includes('deployments('))
        return makeDeploymentsGraphqlResponse([]);
      throw new Error(args.join(' '));
    },
    git: () => SHA_NEW,
    writeOutputs: (out) => Object.assign(outputs, out),
    ghSend: (...args) => writes.push(args),
    log,
    appendSummary: (lines) => summary.push(...lines),
    errorLog: (message) => errors.push(String(message)),
  }).cmdVerifyAndBuild();
  expect(outputs.should_deploy).toBe('false');
  expect(log.mock.calls).toEqual([
    ['[deploy] outcome=skipped reason=HOLD_ISSUE_UNAVAILABLE'],
  ]);
  expect(summary.join('\n')).toContain('HOLD_ISSUE_UNAVAILABLE');
  expect(writes).toEqual([]);
  expect(errors).toEqual(['保留管理 Issue #99 の取得失敗（HTTP 502）']);
});

describe('manual deployment hold validation and BUNDLE_DIR', () => {
  it.each([
    ['early-deploy', false],
    ['early-deploy', null],
    ['catch-up', false],
    ['catch-up', null],
  ] as const)(
    'requires proven live ancestry for %s at selection (%j)',
    async (mode, ancestor) => {
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          DEPLOY_MODE: mode,
          TARGET_SHA: SHA_NEW,
          DEPLOY_REASON: '確認',
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
        },
        ghJson: (args) => {
          if (args.join(' ').includes('issue(number:'))
            return makeHoldIssueResponse(
              mode === 'early-deploy' ? 'OPEN' : 'RELEASED',
            );
          if (args.join(' ').includes('deployments('))
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({ databaseId: 101, sha: SHA_LIVE }),
            ]);
          throw new Error(args.join(' '));
        },
        git: () => SHA_OTHER,
        checkIsAncestor: (a: string, b: string) =>
          a === SHA_NEW && b === SHA_OTHER ? true : ancestor,
        writeOutputs: () => {},
        appendSummary: () => {},
      });
      await expect(cli.cmdVerifyAndBuild()).rejects.toThrow(
        /MANUAL_TARGET_NOT_FORWARD/,
      );
    },
  );

  const initial = { totalCount: 0, nodes: [] };
  const reopened = {
    totalCount: 1,
    nodes: [{ id: 'CE_1', createdAt: '2026-12-19T02:00:00Z' }],
  };
  const next = {
    totalCount: 2,
    nodes: [{ id: 'CE_2', createdAt: '2026-12-19T02:01:00Z' }],
  };
  const incomplete = { totalCount: 1, nodes: [] };

  const runManualVerify = async (
    mode: 'early-deploy' | 'catch-up',
    holdKind: 'OPEN' | 'RELEASED' | 'CLOSED_UNTRUSTED' | 'UNAVAILABLE',
    history: unknown = initial,
    requested?: string,
  ) => {
    const outputs: Record<string, string> = {};
    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        DEPLOY_MODE: mode,
        TARGET_SHA: SHA_NEW,
        DEPLOY_REASON: 'Manual operation',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        GITHUB_RUN_ID: '800',
        GITHUB_RUN_ATTEMPT: requested ? '2' : '1',
      },
      ghJson: (args) => {
        const query = args.join(' ');
        if (query.includes('/actions/runs/800'))
          return { created_at: requested };
        if (query.includes('issue(number:')) {
          const response = makeHoldIssueResponse(holdKind);
          if (holdKind === 'OPEN' && response.data.repository.issue)
            Object.assign(response.data.repository.issue, {
              timelineItems: history,
            });
          return response;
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

  it('selects catch-up only after a trusted release and records that event', async () => {
    await expect(
      runManualVerify('catch-up', 'RELEASED'),
    ).resolves.toMatchObject({
      should_deploy: 'true',
      deploy_mode: 'catch-up',
      hold_event_id: 'CE_HOLD_10',
      pre_release_decision: '公開可能',
    });
    await expect(runManualVerify('catch-up', 'OPEN')).rejects.toThrow(
      /HOLD_OPEN/,
    );
    await expect(
      runManualVerify('catch-up', 'CLOSED_UNTRUSTED'),
    ).rejects.toThrow(/HOLD_CLOSED_UNTRUSTED/);
    await expect(runManualVerify('catch-up', 'UNAVAILABLE')).rejects.toThrow(
      /HOLD_ISSUE_UNAVAILABLE/,
    );
  });

  it('cmdVerifyAndBuild allows early-deploy only when Hold Issue is OPEN and rejects RELEASED, CLOSED_UNTRUSTED, and UNAVAILABLE', async () => {
    const okOut = await runManualVerify('early-deploy', 'OPEN');
    expect(okOut.should_deploy).toBe('true');
    expect(okOut.deploy_mode).toBe('early-deploy');
    expect(okOut.base_deployment_id).toBe('100');
    expect(okOut.hold_event_id).toBe('open:99:initial');
    expect(okOut.pre_release_decision).toBe('公開保留');

    await expect(
      runManualVerify('early-deploy', 'OPEN', reopened, '2026-12-19T02:00:01Z'),
    ).resolves.toMatchObject({ hold_event_id: 'open:99:after:CE_1' });
    await expect(
      runManualVerify('early-deploy', 'OPEN', reopened, '2026-12-19T02:00:00Z'),
    ).rejects.toThrow(/HOLD_EVENT_ID_MISMATCH/);
    for (const history of [
      null,
      {},
      { nodes: [] },
      { totalCount: 0, nodes: [null] },
      incomplete,
      { totalCount: 1, nodes: [null] },
      { totalCount: 1, nodes: [{ id: 'CE_1' }] },
      { totalCount: 1, nodes: [{ ...reopened.nodes[0], id: '' }] },
    ]) {
      await expect(
        runManualVerify('early-deploy', 'OPEN', history),
      ).rejects.toThrow(/HOLD_ISSUE_UNAVAILABLE/);
    }
    await expect(runManualVerify('early-deploy', 'RELEASED')).rejects.toThrow(
      /EARLY_DEPLOY_NOT_ON_HOLD/,
    );
    await expect(
      runManualVerify('early-deploy', 'CLOSED_UNTRUSTED'),
    ).rejects.toThrow(/HOLD_CLOSED_UNTRUSTED/);
    await expect(
      runManualVerify('early-deploy', 'UNAVAILABLE'),
    ).rejects.toThrow(/HOLD_ISSUE_UNAVAILABLE/);
  });

  it.each([
    {
      selected: initial,
      before: reopened,
      after: reopened,
      reason: 'HOLD_EVENT_ID_MISMATCH',
    },
    {
      selected: reopened,
      before: next,
      after: next,
      reason: 'HOLD_EVENT_ID_MISMATCH',
    },
    {
      selected: initial,
      before: initial,
      after: reopened,
      reason: 'HOLD_EVENT_ID_MISMATCH',
    },
    {
      selected: reopened,
      before: reopened,
      after: next,
      reason: 'HOLD_EVENT_ID_MISMATCH',
    },
    { selected: reopened, before: reopened, after: reopened, reason: null },
    {
      selected: initial,
      before: initial,
      after: initial,
      missing: true,
      reason: 'HOLD_EVENT_ID_MISMATCH',
    },
    {
      selected: initial,
      before: incomplete,
      after: initial,
      reason: 'HOLD_ISSUE_UNAVAILABLE',
    },
    {
      selected: initial,
      before: initial,
      after: incomplete,
      reason: 'HOLD_ISSUE_UNAVAILABLE',
    },
  ])(
    'binds early-deploy to one open period %#',
    async ({ selected, before, after, missing, reason }) => {
      const requestId = 'early-700-1-333333333333';
      const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
        deployRequestId: requestId,
      });
      const env: NodeJS.ProcessEnv = {
        GH_REPO: REPO,
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        DEPLOY_MODE: 'early-deploy',
        TARGET_SHA: SHA_NEW,
        DEPLOY_REASON: '先行配信',
        GITHUB_RUN_ID: '700',
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        BUNDLE_DIR: bundleDir,
        GATE_DIR: gateDir,
        EXPECTED_MANIFEST_SHA256: manifestSha256,
      };
      const outputs: Record<string, string> = {};
      const statuses: string[] = [];
      const summary: string[] = [];
      const wrangler: string[][] = [];
      const cli = createDeployProductionCli({
        env,
        git: () => SHA_NEW,
        checkIsAncestor: (a, b) =>
          b === SHA_NEW && (a === SHA_NEW || a === SHA_LIVE),
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:')) {
            const response = makeHoldIssueResponse('OPEN');
            const history = !outputs.should_deploy
              ? selected
              : statuses.length
                ? after
                : before;
            if (response.data.repository.issue)
              Object.assign(response.data.repository.issue, {
                timelineItems: query.includes('totalCount')
                  ? history
                  : { nodes: history.nodes },
              });
            return response;
          }
          if (query.includes('deployments('))
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({ databaseId: 101, sha: SHA_LIVE }),
            ]);
          if (query.includes('/jobs?'))
            return {
              total_count: 1,
              jobs: [{ id: 7001, name: 'deploy', status: 'in_progress' }],
            };
          throw new Error(query);
        },
        ghSend: (_m, path, payload) => {
          if (path.endsWith('/deployments')) {
            statuses.push('created');
            return { id: 555, sha: SHA_NEW };
          }
          statuses.push((payload as { state: string }).state);
          return {};
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: (lines) => summary.push(...lines),
        execWrangler: (args) => wrangler.push(args),
        now: () => '2026-12-19T03:00:00Z',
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
      });
      await cli.cmdVerifyAndBuild();
      env.EXPECTED_HOLD_EVENT_ID = missing ? '' : outputs.hold_event_id;
      env.BASE_DEPLOYMENT_ID = outputs.base_deployment_id;
      env.BASE_DEPLOYED_SHA = outputs.base_deployed_sha;
      env.DEPLOY_REQUEST_ID = outputs.deploy_request_id;
      await cli.cmdDeploy();
      if (reason) {
        expect(outputs.outcome).toBe('aborted');
        expect(summary.join('\n')).toContain(reason);
        expect(statuses).toEqual(
          !missing && before === selected
            ? ['created', 'queued', 'failure']
            : [],
        );
        expect(wrangler).toEqual([]);
      } else {
        expect(outputs.outcome).toBe('success');
        expect(statuses).toEqual([
          'created',
          'queued',
          'in_progress',
          'success',
        ]);
        expect(wrangler).toHaveLength(1);
      }
    },
  );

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
        BASE_DEPLOYMENT_ID: '100',
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開保留',
        EXPECTED_HOLD_EVENT_ID: 'open:99:initial',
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
      checkIsAncestor: (a: string, b: string) =>
        a === SHA_LIVE && b === SHA_NEW,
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
        BASE_DEPLOYMENT_ID: '100',
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開保留',
        EXPECTED_HOLD_EVENT_ID: 'open:99:initial',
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
            total_count: 1,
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
      checkIsAncestor: (a: string, b: string) =>
        a === SHA_LIVE && b === SHA_NEW,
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
        BASE_DEPLOYMENT_ID: '100',
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開保留',
        EXPECTED_HOLD_EVENT_ID: 'open:99:initial',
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
            total_count: 1,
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
      checkIsAncestor: (a: string, b: string) =>
        a === SHA_LIVE && b === SHA_NEW,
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

describe('cmdRollback pair verification, CF version check, and post-rollback live SHA observation', () => {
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
          total_count: 1,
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
          total_count: 1,
          jobs: [{ id: 8501, name: 'rollback', status: 'in_progress' }],
        };
      }
      throw new Error(`Unexpected ghJson: ${query}`);
    };
  }

  it.each([0, -1, 1.5, '601', Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid deployment ID %j before posting status or invoking Wrangler',
    async (id) => {
      const effects: string[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          CLOUDFLARE_ACCOUNT_ID: 'acc-1',
          CLOUDFLARE_API_TOKEN: 'tok-1',
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          TARGET_SHA: SHA_PREV,
          ROLLBACK_VERSION_ID: CF_VER_PREV,
          DEPLOY_REASON: 'Rollback test',
          GITHUB_RUN_ID: '850',
          SELF_JOB_NAME: 'rollback',
        },
        ghJson: makeRollbackBaseGhJson(),
        ghSend: (method, path) => {
          effects.push(`${method} ${path}`);
          return { id, sha: SHA_PREV };
        },
        fetchCloudflareState: async () => ({
          cfDeployments: [],
          cfVersions: [{ id: CF_VER_PREV, tag: 'fwd-101' }],
        }),
        execWrangler: () => effects.push('rollback'),
      });
      await expect(cli.cmdRollback()).rejects.toThrow(/INVALID_DEPLOYMENT_ID/);
      expect(effects).toEqual([`POST repos/${REPO}/deployments`]);
    },
  );

  it('aborts rollback if a new hold begins after the stop check', async () => {
    const gh = makeRollbackBaseGhJson();
    const effects: string[] = [];
    let queued = false;
    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        TARGET_SHA: SHA_PREV,
        ROLLBACK_VERSION_ID: CF_VER_PREV,
        DEPLOY_REASON: 'Rollback test',
        GITHUB_RUN_ID: '850',
        SELF_JOB_NAME: 'rollback',
      },
      ghJson: (args) =>
        queued && args.join(' ').includes('issue(number:')
          ? makeReopenedHold()
          : gh(args),
      ghSend: (_method, path, payload) => {
        if (path.endsWith('/deployments')) {
          queued = true;
          return { id: 600, sha: SHA_PREV };
        }
        effects.push(String((payload as { state: string }).state));
        return {};
      },
      fetchCloudflareState: async () => ({
        cfDeployments: [],
        cfVersions: [
          { id: CF_VER_PREV, tag: 'fwd-101' },
          { id: CF_VER_LIVE, tag: 'fwd-102' },
        ],
      }),
      execWrangler: () => {
        effects.push('rollback');
      },
    });
    await expect(cli.cmdRollback()).rejects.toThrow(/HOLD_EVENT_ID_MISMATCH/);
    expect(effects).toContain('failure');
    expect(effects).not.toContain('rollback');
    expect(effects).not.toContain('in_progress');
  });

  it('rejects a new hold during the stop observation before claiming rollback', async () => {
    const gh = makeRollbackBaseGhJson();
    const effects: string[] = [];
    let observedDeployments = false;
    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        TARGET_SHA: SHA_PREV,
        ROLLBACK_VERSION_ID: CF_VER_PREV,
        DEPLOY_REASON: 'Rollback test',
        GITHUB_RUN_ID: '850',
        SELF_JOB_NAME: 'rollback',
      },
      ghJson: (args) => {
        const query = args.join(' ');
        if (query.includes('deployments(')) observedDeployments = true;
        if (observedDeployments && query.includes('issue(number:'))
          return makeReopenedHold();
        return gh(args);
      },
      ghSend: (_method, path, payload) => {
        effects.push(
          path.endsWith('/deployments')
            ? 'created'
            : String((payload as { state: string }).state),
        );
        return { id: 600, sha: SHA_PREV };
      },
      fetchCloudflareState: async () => {
        effects.push('cloudflare');
        return { cfDeployments: [], cfVersions: [{ id: CF_VER_PREV }] };
      },
      execWrangler: () => effects.push('rollback'),
    });
    await expect(cli.cmdRollback()).rejects.toThrow(
      /STOP_INDETERMINATE.*HOLD_EVENT_ID_MISMATCH/,
    );
    expect(effects).toEqual([]);
  });

  it('blocks rollback before contacting Cloudflare if a queued record cannot be identified', async () => {
    const effects: string[] = [];
    const gh = makeRollbackBaseGhJson();
    const queued = makeGraphqlDeploymentNode({
      databaseId: 103,
      sha: SHA_NEW,
      latestState: 'QUEUED',
    });
    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        TARGET_SHA: SHA_PREV,
        ROLLBACK_VERSION_ID: CF_VER_PREV,
        DEPLOY_REASON: 'Rollback test',
        GITHUB_RUN_ID: '850',
        SELF_JOB_NAME: 'rollback',
      },
      ghJson: (args) =>
        args.join(' ').includes('deployments(')
          ? makeDeploymentsGraphqlResponse([
              ...historyDeployments,
              { ...queued, payload: 'null' },
            ])
          : gh(args),
      ghSend: () => effects.push('write'),
      execWrangler: () => effects.push('rollback'),
      fetchCloudflareState: async () => {
        effects.push('fetch');
        return { cfDeployments: [], cfVersions: [{ id: CF_VER_PREV }] };
      },
    });
    await expect(cli.cmdRollback()).rejects.toThrow(
      /停止確認.*sandbox-step4-3224b27/,
    );
    expect(effects).toEqual([]);
  });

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

  async function runRollbackWithLiveSha(
    publicShas: (string | null)[],
    siteUrl = 'https://example.test/',
  ) {
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    const log = vi.fn();
    const probeTimes: number[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    const wranglerCalls: string[][] = [];
    const sent: Array<{ method: string; path: string; payload: unknown }> = [];
    const eventOrder: string[] = [];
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
        SITE_URL: siteUrl,
      },
      ghJson: makeRollbackBaseGhJson(),
      ghSend: (method, path, payload) => {
        sent.push({ method, path, payload });
        if (
          path === `repos/${REPO}/deployments/600/statuses` &&
          (payload as { state?: string }).state === 'success'
        ) {
          eventOrder.push('post-success-status');
        }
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
              message: wranglerCalls[0].at(-1),
              versions: [{ versionId: CF_VER_PREV, percentage: 100 }],
            },
          ],
          cfVersions: [
            { id: CF_VER_PREV, tag: 'fwd-101' },
            { id: CF_VER_LIVE, tag: 'fwd-102' },
          ],
        };
      },
      log,
      fetchImpl: async (_url, options) => {
        eventOrder.push('probe-public-build-info');
        signals.push(options?.signal);
        const publicSha = publicShas[probeTimes.length];
        probeTimes.push(Date.now());
        if (publicSha === null) {
          throw new Error('network error');
        }
        return makeJsonResponse({ sha: publicSha });
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: (lines) => summary.push(...lines),
      now: () => '2026-12-19T03:04:00Z',
    });

    await runRollbackWithClock(cli);
    const successStatus = sent.find(
      (s) =>
        s.path === `repos/${REPO}/deployments/600/statuses` &&
        (s.payload as { state?: string }).state === 'success',
    )?.payload as { state: string; description: string } | undefined;
    return {
      outputs,
      summary: summary.join('\n'),
      wranglerCalls,
      successStatus,
      eventOrder,
      probeTimes,
      signals,
      logs: log.mock.calls,
    };
  }

  it.each([
    [SHA_OTHER, SHA_PREV],
    [null, SHA_PREV],
  ])(
    'stops observing when the second public SHA matches after %s',
    async (first, second) => {
      const result = await runRollbackWithLiveSha([first, second]);
      expect(result.probeTimes).toEqual([0, 3000]);
      expect(result.wranglerCalls).toHaveLength(1);
      expect(result.outputs).toMatchObject({
        outcome: 'success',
        live_sha: SHA_PREV,
        live_sha_matches_target: 'true',
      });
      expect(result.successStatus?.description).toMatch(/ probe=match$/);
      const initial = first ? 'mismatch' : 'unknown';
      expect(result.summary).toContain(`${initial} → match`);
      expect(result.logs).toEqual([
        [`[rollback] attempt=1 probe=${initial}`],
        ['[rollback] attempt=2 probe=match'],
      ]);
    },
  );

  it('keeps earlier mismatch evidence when the last rollback probe fails', async () => {
    const result = await runRollbackWithLiveSha([SHA_OTHER, null, null]);
    expect(result.probeTimes).toEqual([0, 3000, 6000]);
    expect(result.wranglerCalls).toHaveLength(1);
    expect(result.outputs).toMatchObject({
      outcome: 'success_live_unverified',
      live_sha: '',
      live_sha_matches_target: 'unknown',
    });
    expect(result.successStatus?.description).toMatch(/ probe=unknown$/);
    expect(result.summary).toContain('mismatch → unknown → unknown');
    expect(result.summary).toContain(SHA_OTHER);
    expect(result.logs).toEqual([
      ['[rollback] attempt=1 probe=mismatch'],
      ['[rollback] attempt=2 probe=unknown'],
      ['[rollback] attempt=3 probe=unknown'],
    ]);
  });

  it('accepts a match on the last rollback probe without dispatching again', async () => {
    const result = await runRollbackWithLiveSha([null, SHA_LIVE, SHA_PREV]);
    expect(result.probeTimes).toEqual([0, 3000, 6000]);
    expect(result.wranglerCalls).toHaveLength(1);
    expect(result.outputs.outcome).toBe('success');
    expect(result.successStatus?.description).toMatch(/ probe=match$/);
    expect(result.summary).toContain('unknown → mismatch → match');
    expect(new Set(result.signals).size).toBe(3);
    for (const signal of result.signals)
      expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('does not copy invalid build metadata into rollback logs or outputs', async () => {
    const invalid = 'private text\noutcome=success';
    const result = await runRollbackWithLiveSha([invalid, invalid, invalid]);
    expect(result.outputs.live_sha_matches_target).toBe('unknown');
    expect(result.outputs.live_sha).toBe('');
    expect(result.summary).not.toContain('private text');
    expect(JSON.stringify(result.logs)).not.toContain('private text');
  });

  it('emits live_sha mismatch warning when post-rollback /build-info.json differs from targetSha, and clean match when equal', async () => {
    const mismatch = await runRollbackWithLiveSha([
      SHA_OTHER,
      SHA_OTHER,
      SHA_LIVE,
    ]);
    expect(mismatch.wranglerCalls).toHaveLength(1);
    const rollbackArgs = mismatch.wranglerCalls[0];
    const message = rollbackArgs[rollbackArgs.indexOf('--message') + 1];
    expect(message.length).toBeLessThanOrEqual(120);
    expect(message).toBe(
      `deployRequestId=rb-850-1-${SHA_PREV.slice(0, 12)} mode=rollback targetSha=${SHA_PREV}`,
    );
    expect(mismatch.eventOrder).toEqual([
      'probe-public-build-info',
      'probe-public-build-info',
      'probe-public-build-info',
      'post-success-status',
    ]);
    expect(mismatch.successStatus?.state).toBe('success');
    expect(mismatch.successStatus?.description).toBe(
      `v1 at=2026-12-19T03:05:00Z ver=${CF_VER_PREV} dep=cfdep-rb-600 probe=mismatch`,
    );
    expect(
      mismatch.successStatus?.description.length ?? 999,
    ).toBeLessThanOrEqual(140);
    expect(mismatch.outputs.outcome).toBe('success_live_unverified');
    expect(mismatch.outputs.live_sha).toBe(SHA_LIVE);
    expect(mismatch.outputs.live_sha_matches_target).toBe('false');
    expect(mismatch.summary).toContain(
      '### Production Rollback: Cloudflare 反映済み（公開 SHA 未確認・要確認）',
    );
    expect(mismatch.summary).not.toContain('### Production Rollback 完了');
    expect(mismatch.summary).toContain('警告');
    expect(mismatch.summary).toContain(SHA_LIVE);
    expect(mismatch.summary).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);

    const matched = await runRollbackWithLiveSha([SHA_PREV]);
    expect(matched.probeTimes).toEqual([0]);
    expect(matched.eventOrder).toEqual([
      'probe-public-build-info',
      'post-success-status',
    ]);
    expect(matched.successStatus?.state).toBe('success');
    expect(matched.successStatus?.description).toBe(
      `v1 at=2026-12-19T03:05:00Z ver=${CF_VER_PREV} dep=cfdep-rb-600 probe=match`,
    );
    expect(matched.outputs.outcome).toBe('success');
    expect(matched.outputs.live_sha).toBe(SHA_PREV);
    expect(matched.outputs.live_sha_matches_target).toBe('true');
    expect(matched.summary).toContain(
      '### Production Rollback 完了 (Deployment #600)',
    );
    expect(matched.summary).not.toContain('警告');

    const probeFailed = await runRollbackWithLiveSha([null, null, null]);
    expect(probeFailed.eventOrder).toEqual([
      'probe-public-build-info',
      'probe-public-build-info',
      'probe-public-build-info',
      'post-success-status',
    ]);
    expect(probeFailed.successStatus?.state).toBe('success');
    expect(probeFailed.successStatus?.description).toBe(
      `v1 at=2026-12-19T03:05:00Z ver=${CF_VER_PREV} dep=cfdep-rb-600 probe=unknown`,
    );
    expect(probeFailed.outputs.outcome).toBe('success_live_unverified');
    expect(probeFailed.outputs.live_sha).toBe('');
    expect(probeFailed.outputs.live_sha_matches_target).toBe('unknown');
    expect(probeFailed.summary).toContain(
      '### Production Rollback: Cloudflare 反映済み（公開 SHA 未確認・要確認）',
    );
    expect(probeFailed.summary).not.toContain('### Production Rollback 完了');
    expect(probeFailed.summary).toContain('取得できませんでした');
    expect(probeFailed.summary).not.toContain('SITE_URL が未設定');

    for (const emptySiteUrl of ['', '   ']) {
      const noSiteUrl = await runRollbackWithLiveSha([], emptySiteUrl);
      expect(noSiteUrl.logs).toEqual([]);
      expect(noSiteUrl.eventOrder, JSON.stringify(emptySiteUrl)).toEqual([
        'post-success-status',
      ]);
      expect(noSiteUrl.successStatus?.state, JSON.stringify(emptySiteUrl)).toBe(
        'success',
      );
      expect(
        noSiteUrl.successStatus?.description,
        JSON.stringify(emptySiteUrl),
      ).toBe(
        `v1 at=2026-12-19T03:05:00Z ver=${CF_VER_PREV} dep=cfdep-rb-600 probe=unknown`,
      );
      expect(noSiteUrl.outputs.outcome, JSON.stringify(emptySiteUrl)).toBe(
        'success_live_unverified',
      );
      expect(noSiteUrl.outputs.live_sha, JSON.stringify(emptySiteUrl)).toBe('');
      expect(
        noSiteUrl.outputs.live_sha_matches_target,
        JSON.stringify(emptySiteUrl),
      ).toBe('unknown');
      expect(noSiteUrl.summary, JSON.stringify(emptySiteUrl)).toContain(
        '### Production Rollback: Cloudflare 反映済み（公開 SHA 未確認・要確認） (Deployment #600)',
      );
      expect(noSiteUrl.summary, JSON.stringify(emptySiteUrl)).not.toContain(
        '### Production Rollback 完了',
      );
      expect(noSiteUrl.summary, JSON.stringify(emptySiteUrl)).toContain(
        'SITE_URL が未設定のため、切り戻し後の公開 URL `/build-info.json` を照合できませんでした。',
      );
      expect(noSiteUrl.summary, JSON.stringify(emptySiteUrl)).not.toContain(
        '取得できませんでした',
      );
      expect(noSiteUrl.summary, JSON.stringify(emptySiteUrl)).not.toMatch(
        /\u2014|(?<=\s)\u2013(?=\s)/,
      );
    }
  });
});

describe('fetchActiveDeployJobs pagination and fail-closed cmdHoldStatus', () => {
  it.each([
    ['workflow_dispatch', '', true],
    ['workflow_dispatch', '0', true],
    ['workflow_dispatch', '2e1', true],
    ['workflow_run', 'abc', true],
    ['workflow_run', '', false],
  ] as const)(
    'reports invalid hold issue without API writes (%s, %j)',
    (trigger, value, report) => {
      const calls: unknown[] = [];
      const errors: string[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          HOLD_STATUS_TRIGGER: trigger,
          RELEASE_HOLD_ISSUE_NUMBER: value,
        },
        ghJson: (...args) => calls.push(args),
        ghSend: (...args) => calls.push(args),
        errorLog: (message) => errors.push(String(message)),
      });
      cli.cmdHoldStatus();
      expect(calls).toEqual([]);
      expect(errors).toEqual(
        report ? [expect.stringContaining('STOP_INDETERMINATE')] : [],
      );
    },
  );

  it('never confirms a stop across the handoff from a running job to a pending deployment', () => {
    let active = true;
    const comments: string[] = [];
    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        HOLD_STATUS_TRIGGER: 'workflow_dispatch',
      },
      ghJson: (args) => {
        const query = args.join(' ');
        if (query.includes('issue(number:'))
          return makeHoldIssueResponse('OPEN');
        if (query.includes('/actions/runs?'))
          return {
            total_count: Number(active),
            workflow_runs: active
              ? [
                  {
                    id: 5,
                    path: '.github/workflows/deploy-production-manual.yml',
                  },
                ]
              : [],
          };
        if (query.includes('/jobs?'))
          return {
            total_count: 1,
            jobs: [{ id: 6, name: 'deploy', status: 'in_progress' }],
          };
        if (query.includes('deployments(')) {
          const before = active
            ? []
            : [
                makeGraphqlDeploymentNode({
                  databaseId: 101,
                  sha: SHA_NEW,
                  latestState: 'QUEUED',
                  deployMode: 'early-deploy',
                }),
              ];
          active = false;
          return makeDeploymentsGraphqlResponse(before);
        }
        throw new Error(query);
      },
      ghSend: (_method, _path, payload) =>
        comments.push((payload as { body: string }).body),
    });
    cli.cmdHoldStatus();
    cli.cmdHoldStatus();
    expect(comments).toEqual([
      expect.stringContaining('STOP_PENDING_IN_FLIGHT'),
      expect.stringContaining('STOP_PENDING_IN_FLIGHT'),
    ]);
  });

  it.each([
    { run: { path: undefined } },
    { run: { path: ' ' } },
    { run: { path: '.github/workflows/deploy-production.yml ' } },
    { job: { name: undefined } },
    { job: { name: ' ' } },
    { job: { name: 'deploy ', status: 'in_progress' } },
    { job: { status: undefined } },
    { job: { status: 'unknown' } },
    { record: { databaseId: 0 } },
    { record: { environment: undefined } },
    { record: { payload: null } },
    { record: { payload: '{}' } },
    { record: { commit: { oid: SHA_OTHER } } },
    { record: { latestStatus: { state: 'UNKNOWN' } } },
    { record: { databaseId: 101 } },
    { job: { status: 'waiting' }, expected: 'STOP_CONFIRMED' },
    { job: { status: 'queued' }, expected: 'STOP_CONFIRMED' },
    { job: { status: 'in_progress' }, expected: 'STOP_PENDING_IN_FLIGHT' },
    { record: { latestStatus: null }, expected: 'STOP_PENDING_IN_FLIGHT' },
  ])(
    'checks stop status against live job and deployment data %j',
    ({ run, job, record, expected = 'STOP_INDETERMINATE' }) => {
      const comments: string[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          HOLD_STATUS_TRIGGER: 'workflow_dispatch',
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:'))
            return makeHoldIssueResponse('OPEN');
          if (query.includes('deployments(')) {
            const node = makeGraphqlDeploymentNode({
              databaseId: 100,
              sha: SHA_LIVE,
            });
            return makeDeploymentsGraphqlResponse([
              Object.assign(node, record),
              makeGraphqlDeploymentNode({
                databaseId: 101,
                sha: SHA_PREV,
                latestState: 'FAILURE',
              }),
            ]);
          }
          if (query.includes('/actions/runs?'))
            return {
              total_count: 1,
              workflow_runs: [
                {
                  id: 5,
                  path: '.github/workflows/deploy-production.yml',
                  ...run,
                },
              ],
            };
          if (query.includes('/jobs?'))
            return {
              total_count: 1,
              jobs: [{ id: 6, name: 'deploy', status: 'completed', ...job }],
            };
          throw new Error(query);
        },
        ghSend: (_method, _path, payload) =>
          comments.push((payload as { body: string }).body),
        errorLog: () => {},
      });
      cli.cmdHoldStatus();
      expect(comments).toEqual([expect.stringContaining(expected)]);
    },
  );

  it.each(['workflow_runs', 'jobs'] as const)(
    'rejects incomplete Actions %s list when confirming hold',
    (key) => {
      const item = {
        id: 801,
        path: '.github/workflows/ci.yml',
        name: 'verify',
        status: 'completed',
      };
      const fullPage = Array.from({ length: 100 }, (_, i) => ({
        ...item,
        id: i + 1,
      }));
      const responses = [
        [{ [key]: [] }],
        [{ total_count: 1, [key]: [] }],
        [{ total_count: 0, [key]: [item] }],
        [{ total_count: '0', [key]: [] }],
        [{ total_count: 1, [key]: [{ ...item, id: undefined }] }],
        [{ total_count: 1, [key]: [{ ...item, id: 0 }] }],
        [{ total_count: 2, [key]: [item, item] }],
        [1, 2].map(() => ({ total_count: 200, [key]: fullPage })),
        [
          { total_count: 101, [key]: fullPage },
          { total_count: 100, [key]: [] },
        ],
      ];
      for (const pages of responses) {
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
            if (query.includes('issue(number:'))
              return makeHoldIssueResponse('OPEN');
            if (query.includes('deployments('))
              return makeDeploymentsGraphqlResponse([]);
            const page = Number(query.match(/&page=(\d+)$/)?.[1]);
            if (key === 'jobs' && query.includes('runs?status=')) {
              return {
                total_count: 1,
                workflow_runs: [
                  { id: 802, path: '.github/workflows/deploy-production.yml' },
                ],
              };
            }
            return pages[page - 1];
          },
          ghSend: (_method, path, payload) => {
            expect(path).toBe(`repos/${REPO}/issues/99/comments`);
            comments.push(String((payload as { body: string }).body));
            return {};
          },
          errorLog: () => {},
        });
        cli.cmdHoldStatus();
        expect(comments).toHaveLength(1);
        expect(comments[0]).toContain('STOP_INDETERMINATE');
        expect(comments[0]).toContain('STATE_FETCH_ERROR');
        expect(comments[0]).not.toContain('STOP_CONFIRMED');
      }
    },
  );

  it.each([
    [1, 'STOP_CONFIRMED'],
    [2, 'STOP_CONFIRMED'],
    [3, 'STOP_INDETERMINATE'],
  ] as const)(
    'confirms a hold only after a complete read following %i mismatches',
    (failures, expected) => {
      const comments: string[] = [];
      const logs: string[] = [];
      let reads = 0;
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          HOLD_STATUS_TRIGGER: 'workflow_dispatch',
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:'))
            return makeHoldIssueResponse('OPEN');
          if (query.includes('deployments('))
            return makeDeploymentsGraphqlResponse([]);
          if (query.includes('runs?status=in_progress')) {
            reads++;
            return {
              total_count: reads <= failures ? 3 : 0,
              workflow_runs: [],
            };
          }
          throw new Error(query);
        },
        ghSend: (_method, _path, payload) =>
          comments.push((payload as { body: string }).body),
        errorLog: (line) => logs.push(String(line)),
      });
      cli.cmdHoldStatus();
      expect(reads).toBe(Math.min(failures + 1, 3));
      expect(logs).toEqual(
        Array.from({ length: failures }, (_, index) =>
          expect.stringMatching(
            new RegExp(`page=1.*expected=3.*actual=0.*attempt=${index + 1}/3`),
          ),
        ),
      );
      expect(comments).toEqual([expect.stringContaining(expected)]);
    },
  );

  it('paginates both in_progress runs and jobs pages and throws on non-array responses', () => {
    const cli = createDeployProductionCli({
      ghJson: (args) => {
        const url = args[1] ?? '';
        if (
          url ===
          `repos/${REPO}/actions/runs?status=in_progress&per_page=100&page=1`
        ) {
          return {
            total_count: 101,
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
            total_count: 101,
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
            total_count: 101,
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
            total_count: 101,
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
      ghJson: () => ({ total_count: 0, workflow_runs: null }),
    });
    expect(() => brokenRunsCli.fetchActiveDeployJobs(REPO)).toThrow(
      /配列ではありません/,
    );

    const brokenJobsCli = createDeployProductionCli({
      ghJson: (args) => {
        const url = args[1] ?? '';
        if (url.includes('/actions/runs?status=in_progress')) {
          return {
            total_count: 1,
            workflow_runs: [
              { id: 2002, path: '.github/workflows/deploy-production.yml' },
            ],
          };
        }
        return { total_count: 0, jobs: 'invalid' };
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
            return { total_count: 0, workflow_runs: 'not-an-array' };
          }
          const url = args[1] ?? '';
          if (url.endsWith('status=in_progress&per_page=100&page=1')) {
            return {
              total_count: 101,
              workflow_runs: Array.from({ length: 100 }, (_, i) => ({
                id: 1000 + i,
                path: '.github/workflows/ci.yml',
              })),
            };
          }
          if (url.endsWith('status=in_progress&per_page=100&page=2')) {
            return {
              total_count: 101,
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
              total_count: 1,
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
    expect(jobsErrComments[0]).toContain('HOLD_REQUESTED');
    expect(jobsErrComments[0]).toContain('STOP_INDETERMINATE');
    expect(jobsErrComments[0]).toContain('STATE_FETCH_ERROR');

    const depsErrComments = postComments('deployments_error');
    expect(depsErrComments).toHaveLength(1);
    expect(depsErrComments[0]).toContain('STOP_INDETERMINATE');
    expect(depsErrComments[0]).toContain('STATE_FETCH_ERROR');

    const activeJobComments = postComments('page2_active_job');
    expect(activeJobComments).toHaveLength(1);
    expect(activeJobComments[0]).toContain('HOLD_REQUESTED');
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
            return { total_count: 0, workflow_runs: [] };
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

describe('strict artifact manifest, hold-status, and cmdDeploy fail-closed guards', () => {
  function createUnixSocket(socketPath: string): Promise<() => Promise<void>> {
    return new Promise((resolvePromise, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(socketPath, () => {
        resolvePromise(
          () =>
            new Promise<void>((closeResolve) => {
              server.close(() => closeResolve());
            }),
        );
      });
    });
  }

  it('cmdDeploy rejects unmanifested extra files (e.g. _headers) and symlinks in bundle dist without side effects', async () => {
    const requestId = 'early-901-1-333333333333';
    const cases: Array<{
      label: string;
      mutateDist: (distDir: string) => void;
      expectedError: RegExp;
    }> = [
      {
        label: 'extra _headers file',
        mutateDist: (distDir) => {
          writeFileSync(
            join(distDir, '_headers'),
            '/*\n  X-Injected: 1\n',
            'utf8',
          );
        },
        expectedError: /余剰ファイル|_headers/,
      },
      {
        label: 'injected nested symlink',
        mutateDist: (distDir) => {
          const nested = join(distDir, 'assets');
          mkdirSync(nested, { recursive: true });
          symlinkSync(join(distDir, 'index.html'), join(nested, 'evil.html'));
        },
        expectedError: /シンボリックリンク/,
      },
    ];
    expect(cases.length).toBe(2);

    for (const testCase of cases) {
      const { bundleDir, distDir, gateDir, manifestSha256 } =
        prepareBundleAndGateDirs({
          bundleSubdir: 'deploy-bundle',
          targetSha: SHA_NEW,
          deployMode: 'early-deploy',
          deployRequestId: requestId,
        });
      testCase.mutateDist(distDir);

      const sent: Array<{ path: string; payload: unknown }> = [];
      const wranglerCalls: string[][] = [];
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
          BASE_DEPLOYMENT_ID: '100',
          EXPECTED_MANIFEST_SHA256: manifestSha256,
          PRE_RELEASE_DECISION: '公開保留',
          GITHUB_RUN_ID: '901',
          SELF_JOB_NAME: 'deploy',
          BUNDLE_DIR: bundleDir,
          GATE_DIR: gateDir,
        },
        ghJson: () => {
          throw new Error('ghJson must not be called when manifest fails');
        },
        ghSend: (_m, path, payload) => {
          sent.push({ path, payload });
          return {};
        },
        execWrangler: (args) => {
          wranglerCalls.push(args);
        },
      });

      await expect(cli.cmdDeploy()).rejects.toThrow(testCase.expectedError);
      expect(sent).toEqual([]);
      expect(wranglerCalls).toEqual([]);
    }
  });

  it('cmdWriteArtifactManifest rejects symlinks and non-regular special files (unix socket) in DIST_DIR', async () => {
    const root = makeTempDir('manifest-special-');
    const distDir = join(root, 'dist');
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<p>ok</p>', 'utf8');
    const wranglerPath = join(root, 'wrangler.jsonc');
    writeFileSync(
      wranglerPath,
      JSON.stringify({
        name: EXPECTED_WORKER_NAME,
        assets: { directory: './dist' },
      }),
      'utf8',
    );
    const outPath = join(root, 'deploy-manifest.json');

    const runWrite = () => {
      const cli = createDeployProductionCli({
        env: {
          DIST_DIR: distDir,
          MANIFEST_OUT: outPath,
          WRANGLER_CONFIG: wranglerPath,
          TARGET_SHA: SHA_NEW,
          DEPLOY_MODE: 'forward',
          DEPLOY_REQUEST_ID: 'fwd-1-1-333333333333',
        },
        writeOutputs: () => {},
        log: () => {},
      });
      cli.cmdWriteArtifactManifest();
    };

    // 1) symlink inside distDir
    const linkPath = join(distDir, 'link.html');
    symlinkSync(join(distDir, 'index.html'), linkPath);
    expect(() => runWrite()).toThrow(/シンボリックリンク/);
    rmSync(linkPath);

    // 2) special file (unix domain socket) inside distDir
    const sockPath = join(distDir, 'probe.sock');
    const closeSocket = await createUnixSocket(sockPath);
    try {
      expect(() => runWrite()).toThrow(/通常ファイル・ディレクトリ以外/);
    } finally {
      await closeSocket();
    }

    // 3) empty distDir rejected
    const emptyDist = join(root, 'empty-dist');
    mkdirSync(emptyDist, { recursive: true });
    const emptyCli = createDeployProductionCli({
      env: {
        DIST_DIR: emptyDist,
        MANIFEST_OUT: outPath,
        WRANGLER_CONFIG: wranglerPath,
        TARGET_SHA: SHA_NEW,
        DEPLOY_MODE: 'forward',
        DEPLOY_REQUEST_ID: 'fwd-1-1-333333333333',
      },
      writeOutputs: () => {},
      log: () => {},
    });
    expect(() => emptyCli.cmdWriteArtifactManifest()).toThrow(
      /ファイルが存在しません/,
    );

    // 4) valid nested distDir succeeds and passes verifyBundleManifest
    const nestedDir = join(distDir, 'assets');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, 'app.js'), 'console.log(1);\n', 'utf8');
    const outputs: Record<string, string> = {};
    const okCli = createDeployProductionCli({
      env: {
        DIST_DIR: distDir,
        MANIFEST_OUT: outPath,
        WRANGLER_CONFIG: wranglerPath,
        TARGET_SHA: SHA_NEW,
        DEPLOY_MODE: 'forward',
        DEPLOY_REQUEST_ID: 'fwd-1-1-333333333333',
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      log: () => {},
    });
    okCli.cmdWriteArtifactManifest();
    expect(outputs.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);
    const writtenManifest = JSON.parse(readFileSync(outPath, 'utf8'));
    expect(() => verifyBundleManifest(distDir, writtenManifest)).not.toThrow();
  });

  it('verifyBundleManifest accepts exact multi-file nested match including 0-byte file and rejects every schema, path, mismatch, symlink, and special-file violation', async () => {
    const root = makeTempDir('verify-manifest-');
    const distDir = join(root, 'dist');
    const assetsDir = join(distDir, 'assets');
    mkdirSync(assetsDir, { recursive: true });

    const htmlBody = '<!doctype html><title>ok</title>\n';
    const jsBody = 'export const v = 1;\n';
    const emptyBody = '';
    writeFileSync(join(distDir, 'index.html'), htmlBody, 'utf8');
    writeFileSync(join(assetsDir, 'app.js'), jsBody, 'utf8');
    writeFileSync(join(distDir, 'empty.txt'), emptyBody, 'utf8');

    const validFiles = [
      {
        path: 'assets/app.js',
        sha256: sha256Hex(jsBody),
        size: Buffer.byteLength(jsBody),
      },
      {
        path: 'empty.txt',
        sha256: sha256Hex(emptyBody),
        size: 0,
      },
      {
        path: 'index.html',
        sha256: sha256Hex(htmlBody),
        size: Buffer.byteLength(htmlBody),
      },
    ];

    // Valid exact 1-to-1 match (including 0-byte boundary file)
    expect(() =>
      verifyBundleManifest(distDir, { files: validFiles }),
    ).not.toThrow();

    // Missing / empty / non-array files
    expect(() => verifyBundleManifest(distDir, null)).toThrow(/空または配列/);
    expect(() => verifyBundleManifest(distDir, {})).toThrow(/空または配列/);
    expect(() => verifyBundleManifest(distDir, { files: [] })).toThrow(
      /空または配列/,
    );
    expect(() =>
      verifyBundleManifest(distDir, { files: 'invalid' as unknown }),
    ).toThrow(/空または配列/);

    // Invalid paths (traversal, absolute, backslash, NUL, dot, empty segment)
    const badPaths = [
      '',
      '/index.html',
      '../escape.html',
      'assets/../index.html',
      './index.html',
      'assets/./app.js',
      'assets\\app.js',
      'index.html\0.txt',
      'assets//app.js',
      'assets/',
    ];
    expect(badPaths.length).toBe(10);
    for (const badPath of badPaths) {
      expect(() =>
        verifyBundleManifest(distDir, {
          files: [{ path: badPath, sha256: sha256Hex(htmlBody), size: 1 }],
        }),
      ).toThrow(/path/);
    }

    // Duplicate path
    expect(() =>
      verifyBundleManifest(distDir, {
        files: [validFiles[2], validFiles[2]],
      }),
    ).toThrow(/重複/);

    // Invalid sha256 formats (uppercase, 63 chars, 65 chars, non-hex)
    const badHashes = [
      'A'.repeat(64),
      'a'.repeat(63),
      'a'.repeat(65),
      `g${'a'.repeat(63)}`,
      123 as unknown as string,
    ];
    expect(badHashes.length).toBe(5);
    for (const badHash of badHashes) {
      expect(() =>
        verifyBundleManifest(distDir, {
          files: [{ path: 'index.html', sha256: badHash, size: 1 }],
        }),
      ).toThrow(/sha256/);
    }

    // Invalid sizes (negative boundary -1, float, NaN, Infinity, string)
    const badSizes: unknown[] = [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '10',
    ];
    expect(badSizes.length).toBe(5);
    for (const badSize of badSizes) {
      expect(() =>
        verifyBundleManifest(distDir, {
          files: [
            {
              path: 'index.html',
              sha256: sha256Hex(htmlBody),
              size: badSize,
            },
          ],
        }),
      ).toThrow(/size/);
    }

    // Extra unmanifested file (_redirects)
    writeFileSync(join(distDir, '_redirects'), '/* /evil 302\n', 'utf8');
    expect(() => verifyBundleManifest(distDir, { files: validFiles })).toThrow(
      /余剰ファイル検知: _redirects/,
    );
    rmSync(join(distDir, '_redirects'));

    // Missing manifested file
    expect(() =>
      verifyBundleManifest(distDir, {
        files: [
          ...validFiles,
          {
            path: 'missing.html',
            sha256: sha256Hex('missing'),
            size: 7,
          },
        ],
      }),
    ).toThrow(/欠落検知: missing\.html/);

    // Size mismatch (same path, different byte length)
    expect(() =>
      verifyBundleManifest(distDir, {
        files: [
          validFiles[0],
          validFiles[1],
          { ...validFiles[2], size: validFiles[2].size + 1 },
        ],
      }),
    ).toThrow(/サイズ不一致: index\.html/);

    // SHA-256 mismatch with identical byte length (1 character flipped)
    const flippedHtml = htmlBody.replace('ok', 'no');
    expect(Buffer.byteLength(flippedHtml)).toBe(Buffer.byteLength(htmlBody));
    expect(() =>
      verifyBundleManifest(distDir, {
        files: [
          validFiles[0],
          validFiles[1],
          {
            path: 'index.html',
            sha256: sha256Hex(flippedHtml),
            size: Buffer.byteLength(flippedHtml),
          },
        ],
      }),
    ).toThrow(/改ざん検知: index\.html/);

    // Symlink to directory inside distDir
    const outsideDir = join(root, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const dirLink = join(distDir, 'linked-dir');
    symlinkSync(outsideDir, dirLink);
    expect(() => verifyBundleManifest(distDir, { files: validFiles })).toThrow(
      /シンボリックリンク/,
    );
    rmSync(dirLink);

    // Symlink as bundleDistDir root itself
    const rootLink = join(root, 'dist-symlink');
    symlinkSync(distDir, rootLink);
    expect(() => verifyBundleManifest(rootLink, { files: validFiles })).toThrow(
      /シンボリックリンク/,
    );
    rmSync(rootLink);

    // Special file (unix domain socket) inside distDir
    const sockPath = join(distDir, 'nested.sock');
    const closeSocket = await createUnixSocket(sockPath);
    try {
      expect(() =>
        verifyBundleManifest(distDir, { files: validFiles }),
      ).toThrow(/通常ファイル・ディレクトリ以外/);
    } finally {
      await closeSocket();
    }
  });

  it.each([
    ['OPEN', 'STOP_CONFIRMED'],
    ['RELEASED', 'NOT_ON_HOLD'],
    ['UNAVAILABLE', 'STOP_INDETERMINATE'],
    ['REOPENED', 'STOP_INDETERMINATE'],
  ] as const)(
    'checks the hold after reading jobs and deployments (%s)',
    (end, expected) => {
      let readDeployments = false;
      const comments: string[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          HOLD_STATUS_TRIGGER: 'issues',
          ISSUE_EVENT_ACTION: 'reopened',
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:')) {
            if (!readDeployments) return makeHoldIssueResponse('OPEN');
            return end === 'REOPENED'
              ? makeReopenedHold()
              : makeHoldIssueResponse(end);
          }
          if (query.includes('status=in_progress'))
            return { total_count: 0, workflow_runs: [] };
          if (query.includes('deployments(')) {
            readDeployments = true;
            return makeDeploymentsGraphqlResponse([]);
          }
          throw new Error(query);
        },
        ghSend: (_method, _path, payload) => {
          comments.push((payload as { body: string }).body);
          return {};
        },
        log: () => {},
      });
      cli.cmdHoldStatus();
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain(expected);
      if (end !== 'OPEN') expect(comments[0]).not.toContain('STOP_CONFIRMED');
      if (end === 'RELEASED') expect(comments[0]).toContain('CE_HOLD_10');
    },
  );

  it('cmdHoldStatus on workflow_dispatch reports all 4 stop.status values accurately including NOT_ON_HOLD', () => {
    const runDispatch = (
      mode: 'confirmed' | 'pending' | 'not_on_hold' | 'indeterminate',
    ) => {
      const comments: string[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          HOLD_STATUS_TRIGGER: 'workflow_dispatch',
          ISSUE_EVENT_ACTION: '',
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:')) {
            if (mode === 'not_on_hold')
              return makeHoldIssueResponse('RELEASED');
            if (mode === 'indeterminate') {
              return makeHoldIssueResponse('CLOSED_UNTRUSTED');
            }
            return makeHoldIssueResponse('OPEN');
          }
          if (query.includes('deployments(')) {
            if (mode === 'pending') {
              return makeDeploymentsGraphqlResponse([
                makeGraphqlDeploymentNode({
                  databaseId: 777,
                  sha: SHA_NEW,
                  latestState: 'IN_PROGRESS',
                  latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
                }),
              ]);
            }
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
            ]);
          }
          if (query.includes('status=in_progress')) {
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${query}`);
        },
        ghSend: (_m, path, payload) => {
          expect(path).toBe(`repos/${REPO}/issues/99/comments`);
          comments.push(String((payload as { body: string }).body));
          return {};
        },
        now: () => '2026-12-19T04:00:00Z',
        log: () => {},
      });
      cli.cmdHoldStatus();
      return comments;
    };

    const confirmed = runDispatch('confirmed');
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]).toContain('### 停止確認済み (STOP_CONFIRMED)');

    const pending = runDispatch('pending');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toContain('### 停止確認待機中 (STOP_PENDING_IN_FLIGHT)');
    expect(pending[0]).toContain('#777');

    const notOnHold = runDispatch('not_on_hold');
    expect(notOnHold).toHaveLength(1);
    expect(notOnHold[0]).toContain('### 公開可能状態 (NOT_ON_HOLD)');
    expect(notOnHold[0]).not.toContain('STOP_INDETERMINATE');
    expect(notOnHold[0]).toContain('CE_HOLD_10');
    expect(notOnHold[0]).toContain(SHA_LIVE);

    const indeterminate = runDispatch('indeterminate');
    expect(indeterminate).toHaveLength(1);
    expect(indeterminate[0]).toContain(
      '### 停止確認未確定 (STOP_INDETERMINATE)',
    );
    expect(indeterminate[0]).toContain('HOLD_CLOSED_UNTRUSTED');
  });

  it('cmdHoldStatus on reopened reports NOT_ON_HOLD instead of STOP_INDETERMINATE when hold issue is already closed', () => {
    const comments: string[] = [];
    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        HOLD_STATUS_TRIGGER: 'issues',
        ISSUE_EVENT_ACTION: 'reopened',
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
        if (query.includes('status=in_progress')) {
          return { total_count: 0, workflow_runs: [] };
        }
        throw new Error(`Unexpected ghJson: ${query}`);
      },
      ghSend: (_m, _path, payload) => {
        comments.push(String((payload as { body: string }).body));
        return {};
      },
      now: () => '2026-12-19T04:01:00Z',
    });

    cli.cmdHoldStatus();
    expect(comments).toHaveLength(1);
    expect(comments[0]).not.toContain('HOLD_REQUESTED');
    expect(comments[0]).toContain('### 公開可能状態 (NOT_ON_HOLD)');
    expect(comments[0]).not.toContain('STOP_INDETERMINATE');
  });

  it('cmdHoldStatus on workflow_run skips comment spam when triggering run had no non-skipped deploy/rollback job, and posts when one ran or job lookup fails', () => {
    const runWorkflowRunCase = (
      mode:
        | 'cron_deploy_skipped'
        | 'cron_no_deploy_job'
        | 'rollback_skipped'
        | 'deploy_ran_success'
        | 'rollback_ran_page2'
        | 'trigger_jobs_error'
        | 'released_skips_jobs_lookup',
    ) => {
      const comments: string[] = [];
      const logs: string[] = [];
      const errors: string[] = [];
      const queriedUrls: string[] = [];

      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          HOLD_STATUS_TRIGGER: 'workflow_run',
          TRIGGER_WORKFLOW_RUN_ID: '55500',
        },
        ghJson: (args) => {
          const query = args.join(' ');
          const url = args[1] ?? '';
          queriedUrls.push(url);

          if (query.includes('issue(number:')) {
            return makeHoldIssueResponse(
              mode === 'released_skips_jobs_lookup' ? 'RELEASED' : 'OPEN',
            );
          }
          if (
            url === `repos/${REPO}/actions/runs/55500/jobs?per_page=100&page=1`
          ) {
            if (mode === 'trigger_jobs_error') {
              throw new Error('Actions jobs API 503');
            }
            if (mode === 'cron_deploy_skipped') {
              return {
                total_count: 3,
                jobs: [
                  {
                    id: 1,
                    name: 'verify-and-build',
                    status: 'completed',
                    conclusion: 'success',
                  },
                  {
                    id: 2,
                    name: 'deploy',
                    status: 'completed',
                    conclusion: 'skipped',
                  },
                  {
                    id: 3,
                    name: 'readonly-reconcile',
                    status: 'completed',
                    conclusion: 'success',
                  },
                ],
              };
            }
            if (mode === 'cron_no_deploy_job') {
              return {
                total_count: 1,
                jobs: [
                  {
                    id: 1,
                    name: 'verify-and-build',
                    status: 'completed',
                    conclusion: 'success',
                  },
                ],
              };
            }
            if (mode === 'rollback_skipped') {
              return {
                total_count: 1,
                jobs: [
                  {
                    id: 1,
                    name: 'rollback',
                    status: 'completed',
                    conclusion: 'skipped',
                  },
                ],
              };
            }
            if (mode === 'deploy_ran_success') {
              return {
                total_count: 2,
                jobs: [
                  {
                    id: 1,
                    name: 'verify-and-build',
                    status: 'completed',
                    conclusion: 'success',
                  },
                  {
                    id: 2,
                    name: 'deploy',
                    status: 'completed',
                    conclusion: 'success',
                  },
                ],
              };
            }
            if (mode === 'rollback_ran_page2') {
              return {
                total_count: 101,
                jobs: Array.from({ length: 100 }, (_, i) => ({
                  id: 100 + i,
                  name: `step-${i}`,
                  status: 'completed',
                  conclusion: 'success',
                })),
              };
            }
          }
          if (
            url ===
              `repos/${REPO}/actions/runs/55500/jobs?per_page=100&page=2` &&
            mode === 'rollback_ran_page2'
          ) {
            return {
              total_count: 101,
              jobs: [
                {
                  id: 201,
                  name: 'rollback',
                  status: 'completed',
                  conclusion: 'failure',
                },
              ],
            };
          }
          if (query.includes('deployments(')) {
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
            ]);
          }
          if (query.includes('status=in_progress')) {
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${query}`);
        },
        ghSend: (_m, _path, payload) => {
          comments.push(String((payload as { body: string }).body));
          return {};
        },
        now: () => '2026-12-19T04:05:00Z',
        log: (msg) => logs.push(String(msg)),
        errorLog: (msg) => errors.push(String(msg)),
      });

      cli.cmdHoldStatus();
      return { comments, logs, errors, queriedUrls };
    };

    const skippedCron = runWorkflowRunCase('cron_deploy_skipped');
    expect(skippedCron.comments).toEqual([]);
    expect(skippedCron.logs.join('\n')).toContain('55500');

    const noDeployJob = runWorkflowRunCase('cron_no_deploy_job');
    expect(noDeployJob.comments).toEqual([]);

    const skippedRollback = runWorkflowRunCase('rollback_skipped');
    expect(skippedRollback.comments).toEqual([]);

    const releasedRun = runWorkflowRunCase('released_skips_jobs_lookup');
    expect(releasedRun.comments).toEqual([]);
    expect(
      releasedRun.queriedUrls.some((u) => u.includes('/actions/runs/55500')),
    ).toBe(false);

    const deployRan = runWorkflowRunCase('deploy_ran_success');
    expect(deployRan.comments).toHaveLength(1);
    expect(deployRan.comments[0]).toContain(
      '### 停止確認済み (STOP_CONFIRMED)',
    );

    const rollbackPage2 = runWorkflowRunCase('rollback_ran_page2');
    expect(rollbackPage2.comments).toHaveLength(1);
    expect(rollbackPage2.comments[0]).toContain(
      '### 停止確認済み (STOP_CONFIRMED)',
    );

    const jobsLookupFailed = runWorkflowRunCase('trigger_jobs_error');
    expect(jobsLookupFailed.comments).toHaveLength(1);
    expect(jobsLookupFailed.comments[0]).toContain(
      '### 停止確認済み (STOP_CONFIRMED)',
    );
    expect(jobsLookupFailed.errors.join('\n')).toContain('55500');

    // Non-positive / invalid TRIGGER_WORKFLOW_RUN_ID proceeds conservatively without querying run jobs
    for (const invalidRunId of ['0', '-5', 'abc']) {
      const comments: string[] = [];
      const queried: string[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          HOLD_STATUS_TRIGGER: 'workflow_run',
          TRIGGER_WORKFLOW_RUN_ID: invalidRunId,
        },
        ghJson: (args) => {
          const query = args.join(' ');
          queried.push(args[1] ?? '');
          if (query.includes('issue(number:')) {
            return makeHoldIssueResponse('OPEN');
          }
          if (query.includes('deployments(')) {
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
            ]);
          }
          if (query.includes('status=in_progress')) {
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${query}`);
        },
        ghSend: (_m, _path, payload) => {
          comments.push(String((payload as { body: string }).body));
          return {};
        },
        now: () => '2026-12-19T04:06:00Z',
      });
      cli.cmdHoldStatus();
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain('### 停止確認済み (STOP_CONFIRMED)');
      expect(queried.some((u) => u.includes('/jobs'))).toBe(false);
    }
  });

  it('cmdDeploy checks all gate-watched paths when targetSha differs from gate HEAD', async () => {
    const requestId = 'early-902-1-333333333333';
    const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
      bundleSubdir: 'deploy-bundle',
      targetSha: SHA_NEW,
      deployMode: 'early-deploy',
      deployRequestId: requestId,
    });
    const gitCalls: string[][] = [];
    const sent: Array<{ path: string; payload: unknown }> = [];
    const wranglerCalls: string[][] = [];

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
        BASE_DEPLOYMENT_ID: '100',
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開保留',
        GITHUB_RUN_ID: '902',
        SELF_JOB_NAME: 'deploy',
        BUNDLE_DIR: bundleDir,
        GATE_DIR: gateDir,
      },
      git: (args) => {
        gitCalls.push(args);
        if (args[0] === 'rev-parse') return SHA_OTHER;
        if (args[0] === 'diff') {
          throw new Error('diff found');
        }
        throw new Error(`Unexpected git args: ${args.join(' ')}`);
      },
      ghSend: (_m, path, payload) => {
        sent.push({ path, payload });
        return {};
      },
      execWrangler: (args) => {
        wranglerCalls.push(args);
      },
    });

    await expect(cli.cmdDeploy()).rejects.toThrow(/配信設定\/スクリプト変更/);
    expect(sent).toEqual([]);
    expect(wranglerCalls).toEqual([]);

    const diffCall = gitCalls.find((args) => args[0] === 'diff');
    expect(diffCall).toEqual([
      'diff',
      '--quiet',
      `${SHA_NEW}..HEAD`,
      '--',
      'wrangler.jsonc',
      'scripts/deploy-production.mjs',
      'scripts/actions-list.mjs',
      'scripts/deployment-history.mjs',
      'scripts/release-github.mjs',
      'scripts/lib/deploy-gate.mjs',
      'scripts/lib/release-hold.mjs',
      'scripts/lib/release-shared.mjs',
      'scripts/lib/dependabot-policy.mjs',
      'scripts/dependabot-fetch.mjs',
      'scripts/yaml-safe.mjs',
      'scripts/lib/skill-sync-manifest.mjs',
      'scripts/lib/skill-sync-manifest.json',
      'tools/wrangler',
    ]);
  });

  it('cmdDeploy fails closed with GIT_HISTORY_UNAVAILABLE when checkIsAncestor returns null', async () => {
    const requestId = 'early-903-1-333333333333';
    const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
      bundleSubdir: 'deploy-bundle',
      targetSha: SHA_NEW,
      deployMode: 'early-deploy',
      deployRequestId: requestId,
    });
    const sent: Array<{ path: string; payload: unknown }> = [];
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
        BASE_DEPLOYMENT_ID: '100',
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開保留',
        GITHUB_RUN_ID: '903',
        SELF_JOB_NAME: 'deploy',
        BUNDLE_DIR: bundleDir,
        GATE_DIR: gateDir,
      },
      ghJson: (args) => {
        const query = args.join(' ');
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
      checkIsAncestor: () => null,
      execWrangler: (args) => {
        wranglerCalls.push(args);
      },
      writeOutputs: (out) => Object.assign(outputs, out),
    });

    await expect(cli.cmdDeploy()).rejects.toThrow(/GIT_HISTORY_UNAVAILABLE/);
    expect(outputs).toEqual({});
    expect(sent).toEqual([]);
    expect(wranglerCalls).toEqual([]);
  });

  it('cmdDeploy fails closed for forward normal-pr when PR_NUMBER is missing, zero, negative, float, or non-numeric', async () => {
    const requestId = 'fwd-904-1-333333333333';
    const invalidValues = [undefined, '', '0', '-1', '1.5', 'abc'];
    expect(invalidValues.length).toBe(6);

    for (const rawPrNumber of invalidValues) {
      const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
        bundleSubdir: 'deploy-bundle',
        targetSha: SHA_NEW,
        deployMode: 'forward',
        deployRequestId: requestId,
      });
      const sent: Array<{ path: string; payload: unknown }> = [];
      const wranglerCalls: string[][] = [];

      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          CLOUDFLARE_ACCOUNT_ID: 'acc-1',
          CLOUDFLARE_API_TOKEN: 'tok-1',
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          TARGET_SHA: SHA_NEW,
          DEPLOY_MODE: 'forward',
          DEPLOY_REQUEST_ID: requestId,
          BASE_DEPLOYED_SHA: SHA_LIVE,
          BASE_DEPLOYMENT_ID: '100',
          CANDIDATE_KIND: 'normal-pr',
          PR_NUMBER: rawPrNumber,
          EXPECTED_HOLD_EVENT_ID: 'CE_HOLD_10',
          EXPECTED_MANIFEST_SHA256: manifestSha256,
          PRE_RELEASE_DECISION: '公開可能',
          GITHUB_RUN_ID: '904',
          SELF_JOB_NAME: 'deploy',
          BUNDLE_DIR: bundleDir,
          GATE_DIR: gateDir,
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:')) {
            return makeHoldIssueResponse('RELEASED', 'CE_HOLD_10');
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
      });

      await expect(cli.cmdDeploy()).rejects.toThrow(/PR_NUMBER/);
      expect(sent).toEqual([]);
      expect(wranglerCalls).toEqual([]);
    }

    // Positive pairing: valid positive PR_NUMBER enters live PR re-verification and detects body tamper
    const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
      bundleSubdir: 'deploy-bundle',
      targetSha: SHA_NEW,
      deployMode: 'forward',
      deployRequestId: requestId,
    });
    const queriedQueries: string[] = [];
    const cliValidPr = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        TARGET_SHA: SHA_NEW,
        DEPLOY_MODE: 'forward',
        DEPLOY_REQUEST_ID: requestId,
        BASE_DEPLOYED_SHA: SHA_LIVE,
        BASE_DEPLOYMENT_ID: '100',
        CANDIDATE_KIND: 'normal-pr',
        PR_NUMBER: '42',
        EXPECTED_HOLD_EVENT_ID: 'CE_HOLD_10',
        EXPECTED_PR_BODY_SHA256: sha256Hex('original body'),
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開可能',
        GITHUB_RUN_ID: '904',
        SELF_JOB_NAME: 'deploy',
        BUNDLE_DIR: bundleDir,
        GATE_DIR: gateDir,
      },
      ghJson: (args) => {
        const query = args.join(' ');
        queriedQueries.push(query);
        if (query.includes('issue(number:')) {
          return makeHoldIssueResponse('RELEASED', 'CE_HOLD_10');
        }
        if (query.includes('deployments(')) {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
          ]);
        }
        if (query.includes('pullRequest(number:')) {
          return {
            data: {
              repository: {
                pullRequest: {
                  number: 42,
                  body: 'mutated body after verify-and-build',
                  createdAt: '2026-12-19T02:30:00Z',
                  lastEditedAt: '2026-12-19T02:35:00Z',
                  mergedAt: '2026-12-19T02:40:00Z',
                  mergedBy: { login: 'rymetry' },
                  baseRefOid: SHA_LIVE,
                  headRefOid: SHA_NEW,
                  mergeCommit: { oid: SHA_NEW },
                  author: { login: 'rymetry' },
                  editor: { login: 'rymetry' },
                  userContentEdits: { totalCount: 0, nodes: [] },
                },
              },
            },
          };
        }
        if (query.includes('/git/commits/')) {
          return { tree: { sha: 'a'.repeat(40) } };
        }
        if (query.includes('/check-runs')) {
          return { total_count: 0, check_runs: [] };
        }
        throw new Error(`Unexpected ghJson: ${query}`);
      },
      git: () => SHA_NEW,
      checkIsAncestor: () => false,
    });

    await expect(cliValidPr.cmdDeploy()).rejects.toThrow(
      /PR #42 本文が verify-and-build 後から変化/,
    );
    expect(queriedQueries.some((q) => q.includes('pr=42'))).toBe(true);
  });

  it('cmdDeploy marks outcome superseded when checkIsAncestor returns true and allows clean gate diff when targetSha differs from gate HEAD', async () => {
    const log = vi.fn();
    const summary: string[] = [];
    const requestId = 'early-905-1-333333333333';
    const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
      bundleSubdir: 'deploy-bundle',
      targetSha: SHA_NEW,
      deployMode: 'early-deploy',
      deployRequestId: requestId,
    });
    const outputs: Record<string, string> = {};
    const sent: Array<{ path: string; payload: unknown }> = [];
    const wranglerCalls: string[][] = [];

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
        BASE_DEPLOYMENT_ID: '100',
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開保留',
        GITHUB_RUN_ID: '905',
        SELF_JOB_NAME: 'deploy',
        BUNDLE_DIR: bundleDir,
        GATE_DIR: gateDir,
      },
      ghJson: (args) => {
        const query = args.join(' ');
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
      git: (args) => {
        if (args[0] === 'rev-parse') return SHA_OTHER;
        if (args[0] === 'diff') return '';
        throw new Error(`Unexpected git args: ${args.join(' ')}`);
      },
      checkIsAncestor: () => true,
      execWrangler: (args) => {
        wranglerCalls.push(args);
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      log,
      appendSummary: (lines) => summary.push(...lines),
    });

    await cli.cmdDeploy();
    expect(outputs).toEqual({ outcome: 'superseded' });
    expect(log.mock.calls).toEqual([
      ['[deploy] outcome=superseded reason=ALREADY_SUPERSEDED'],
    ]);
    expect(summary.join('\n')).toContain('ALREADY_SUPERSEDED');
    expect(sent).toEqual([]);
    expect(wranglerCalls).toEqual([]);
  });
});

describe('corrupt SUCCESS deployment record handling in cmdReconcile and cmdReadonlyReconcile', () => {
  it.each(['wrong-sha', 'missing-schema', 'duplicate'])(
    'rejects an unidentifiable pending deployment before recovery (%s)',
    async (kind) => {
      const pending = makeGraphqlDeploymentNode({
        databaseId: 201,
        sha: SHA_LIVE,
        payloadTargetSha: kind === 'wrong-sha' ? SHA_OTHER : SHA_LIVE,
        latestState: 'IN_PROGRESS',
      });
      if (kind === 'missing-schema') pending.payload = '{}';
      const sent: unknown[] = [];
      const summary: string[] = [];
      const outputs: Record<string, string> = {};
      const cli = createDeployProductionCli({
        env: { GH_REPO: REPO, GITHUB_RUN_ID: '910' },
        ghJson: (args) => {
          if (!args.join(' ').includes('deployments('))
            throw new Error(args.join(' '));
          return makeDeploymentsGraphqlResponse(
            kind === 'duplicate' ? [pending, pending] : [pending],
          );
        },
        ghSend: (...args) => sent.push(args),
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: (lines) => summary.push(...lines),
        log: () => {},
      });
      await expect(cli.cmdReconcile()).rejects.toThrow(
        /sandbox-step4-3224b27.*配信記録が不正/,
      );
      expect(outputs).toEqual({ outcome: 'indeterminate' });
      await expect(cli.cmdReadonlyReconcile()).rejects.toThrow(
        /sandbox-step4-3224b27.*配信記録が不正/,
      );
      expect(summary.join('\n')).toContain('未確定 Deployment 件数: 取得不可');
      expect(sent).toEqual([]);
    },
  );

  it.each(['SUCCESS', 'FAILURE'])(
    'reports a structurally corrupt finalized %s record even when another valid success exists',
    async (latestState) => {
      const corrupted = makeGraphqlDeploymentNode({
        databaseId: 301,
        sha: SHA_OTHER,
        latestState,
      });
      corrupted.payload = JSON.stringify({
        ...JSON.parse(corrupted.payload),
        schema: 'unknown-schema',
      });
      const nodes = [
        corrupted,
        makeGraphqlDeploymentNode({ databaseId: 300, sha: SHA_LIVE }),
      ];
      const sent: unknown[] = [];
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      const cli = createDeployProductionCli({
        env: { GH_REPO: REPO, SITE_URL: 'https://example.test' },
        ghJson: (args) => {
          if (args.join(' ').includes('deployments(')) {
            return makeDeploymentsGraphqlResponse(nodes);
          }
          throw new Error(args.join(' '));
        },
        fetchImpl: async () => makeJsonResponse({ sha: SHA_LIVE }),
        ghSend: (...args) => sent.push(args),
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: (lines) => summary.push(...lines),
        log: () => {},
      });
      await expect(cli.cmdReadonlyReconcile()).rejects.toThrow(
        /sandbox-step4-3224b27.*配信記録が不正/,
      );
      expect(summary.join('\n')).toContain('不正な確定済みレコード');
      expect(summary.join('\n')).toContain(
        'GitHub 記録の最新稼働 SHA: `取得不可',
      );
      summary.length = 0;
      await expect(cli.cmdReconcile()).rejects.toThrow(
        /sandbox-step4-3224b27.*配信記録が不正/,
      );
      expect(outputs).toEqual({ outcome: 'indeterminate' });
      expect(summary.join('\n')).toContain('不正な確定済みレコード');
      expect(summary.join('\n')).not.toContain('未確定の配信はありません');
      expect(sent).toEqual([]);
    },
  );

  it('backfills a uniquely identified pending deployment but reports structurally corrupt finalized history as indeterminate', async () => {
    const corrupt = makeGraphqlDeploymentNode({
      databaseId: 302,
      sha: SHA_LIVE,
    });
    corrupt.payload = '{}';
    const requestId = 'fwd-303-1-333333333333';
    const pending = makeGraphqlDeploymentNode({
      databaseId: 303,
      sha: SHA_NEW,
      deployRequestId: requestId,
      sourceRunId: 900,
      latestState: 'IN_PROGRESS',
      latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
    });
    const sent: unknown[] = [];
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    const cli = createDeployProductionCli({
      env: { GH_REPO: REPO, GITHUB_RUN_ID: '901' },
      ghJson: (args) => {
        if (args.join(' ').includes('deployments(')) {
          return makeDeploymentsGraphqlResponse([corrupt, pending]);
        }
        if (
          args[1] ===
          `repos/${REPO}/deployments/303/statuses?per_page=100&page=1`
        ) {
          return [
            {
              state: 'in_progress',
              description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
            },
          ];
        }
        if (args[1] === `repos/${REPO}/actions/runs/900`) {
          return { id: 900, status: 'completed' };
        }
        throw new Error(args.join(' '));
      },
      fetchCloudflareState: async () => ({
        cfDeployments: [
          {
            id: CF_DEP_NEW,
            createdOn: '2026-12-19T02:00:00Z',
            message: `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
            versions: [{ versionId: CF_VER_NEW, percentage: 100 }],
          },
        ],
        cfVersions: [{ id: CF_VER_NEW, tag: requestId }],
      }),
      ghSend: (...args) => sent.push(args),
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: (lines) => summary.push(...lines),
    });
    await expect(cli.cmdReconcile()).rejects.toThrow(
      /sandbox-step4-3224b27.*配信記録が不正/,
    );
    expect(sent).toEqual([
      [
        'POST',
        `repos/${REPO}/deployments/303/statuses`,
        {
          state: 'success',
          auto_inactive: false,
          description: formatSuccessStatusDescription({
            cfDeployedAt: '2026-12-19T02:00:00Z',
            cfVersionId: CF_VER_NEW,
            cfDeploymentId: CF_DEP_NEW,
          }),
        },
      ],
    ]);
    expect(outputs).toEqual({ outcome: 'indeterminate' });
    expect(summary.join('\n')).toContain('#303');
    expect(summary.join('\n')).toContain('不正な確定済みレコード');
  });

  it('cmdReconcile fails closed with outcome indeterminate when corrupt SUCCESS exists with 0 unresolved deployments, and returns noop when healthy', async () => {
    const corruptCases = [
      {
        reason: 'MISSING_OR_INVALID_CF_DEPLOYED_AT',
        node: makeGraphqlDeploymentNode({
          databaseId: 200,
          sha: SHA_LIVE,
          latestState: 'SUCCESS',
          latestDescription: 'corrupt description without cfDeployedAt',
        }),
      },
      {
        reason: 'INVALID_SUCCESS_DEPLOYMENT_SHA',
        node: makeGraphqlDeploymentNode({
          databaseId: 201,
          sha: SHA_LIVE,
          payloadTargetSha: SHA_OTHER,
          latestState: 'SUCCESS',
        }),
      },
    ];
    expect(corruptCases.length).toBe(2);

    for (const tc of corruptCases) {
      const sent: Array<{ path: string; payload: unknown }> = [];
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      let cfFetchCalls = 0;

      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          CLOUDFLARE_ACCOUNT_ID: 'acc-1',
          CLOUDFLARE_API_TOKEN: 'tok-1',
          GITHUB_RUN_ID: '910',
        },
        ghJson: (args) => {
          if (args[1] === 'graphql') {
            return makeDeploymentsGraphqlResponse([tc.node]);
          }
          throw new Error(`Unexpected ghJson call: ${args.join(' ')}`);
        },
        ghSend: (_m, path, payload) => {
          sent.push({ path, payload });
          return {};
        },
        fetchCloudflareState: async () => {
          cfFetchCalls += 1;
          return { cfDeployments: [], cfVersions: [] };
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: (lines) => summary.push(...lines),
      });

      await expect(cli.cmdReconcile()).rejects.toThrow(new RegExp(tc.reason));
      expect(outputs).toEqual({ outcome: 'indeterminate' });
      expect(summary.join('\n')).toContain(tc.reason);
      expect(summary.join('\n')).not.toContain('未確定の配信はありません');
      expect(sent).toEqual([]);
      expect(cfFetchCalls).toBe(0);
    }

    // Healthy pairing: valid SUCCESS with 0 unresolved exits cleanly with noop
    const healthyOutputs: Record<string, string> = {};
    const healthySummary: string[] = [];
    const healthySent: Array<{ path: string; payload: unknown }> = [];
    const healthyCli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        GITHUB_RUN_ID: '910',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({ databaseId: 202, sha: SHA_LIVE }),
          ]);
        }
        throw new Error(`Unexpected ghJson call: ${args.join(' ')}`);
      },
      ghSend: (_m, path, payload) => {
        healthySent.push({ path, payload });
        return {};
      },
      writeOutputs: (out) => Object.assign(healthyOutputs, out),
      appendSummary: (lines) => healthySummary.push(...lines),
    });

    await healthyCli.cmdReconcile();
    expect(healthyOutputs).toEqual({ outcome: 'noop' });
    expect(healthySummary.join('\n')).toContain(
      '### Reconcile: 未確定の配信はありません',
    );
    expect(healthySent).toEqual([]);
  });

  it('cmdReconcile still processes older IN_PROGRESS deployment behind a newer corrupt SUCCESS and fails closed reporting corrupt SUCCESS reason', async () => {
    // Subcase A: older #199 is backfilled via Cloudflare, but newer corrupt #200 still fails closed with outcome indeterminate
    const backfillReqId = 'fwd-199-1-333333333333';
    const backfillSent: Array<{
      method: string;
      path: string;
      payload: unknown;
    }> = [];
    const backfillOutputs: Record<string, string> = {};
    const backfillSummary: string[] = [];

    const cliBackfill = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '911',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 200,
              sha: SHA_LIVE,
              latestState: 'SUCCESS',
              latestDescription: 'corrupt-without-cf-meta',
              claimedAt: '2026-12-19T03:00:00Z',
            }),
            makeGraphqlDeploymentNode({
              databaseId: 199,
              sha: SHA_NEW,
              deployRequestId: backfillReqId,
              latestState: 'IN_PROGRESS',
              latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
              claimedAt: '2026-12-19T02:00:00Z',
              sourceRunId: 599,
            }),
          ]);
        }
        const url = args[1] ?? '';
        if (
          url === `repos/${REPO}/deployments/199/statuses?per_page=100&page=1`
        ) {
          return [
            {
              state: 'in_progress',
              description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
            },
          ];
        }
        if (url === `repos/${REPO}/actions/runs/599`) {
          return { id: 599, status: 'completed' };
        }
        throw new Error(`Unexpected ghJson call: ${args.join(' ')}`);
      },
      ghSend: (method, path, payload) => {
        backfillSent.push({ method, path, payload });
        return {};
      },
      fetchCloudflareState: async () => ({
        cfDeployments: [
          {
            id: CF_DEP_NEW,
            createdOn: '2026-12-19T02:01:00Z',
            message: `deployRequestId=${backfillReqId} mode=forward targetSha=${SHA_NEW}`,
            versions: [{ versionId: CF_VER_NEW, percentage: 100 }],
          },
        ],
        cfVersions: [{ id: CF_VER_NEW, tag: backfillReqId }],
      }),
      writeOutputs: (out) => Object.assign(backfillOutputs, out),
      appendSummary: (lines) => backfillSummary.push(...lines),
    });

    await expect(cliBackfill.cmdReconcile()).rejects.toThrow(
      /MISSING_OR_INVALID_CF_DEPLOYED_AT/,
    );
    expect(backfillSent).toEqual([
      {
        method: 'POST',
        path: `repos/${REPO}/deployments/199/statuses`,
        payload: {
          state: 'success',
          auto_inactive: false,
          description: formatSuccessStatusDescription({
            cfDeployedAt: '2026-12-19T02:01:00Z',
            cfVersionId: CF_VER_NEW,
            cfDeploymentId: CF_DEP_NEW,
          }),
        },
      },
    ]);
    expect(backfillOutputs).toEqual({ outcome: 'indeterminate' });
    expect(backfillSummary.join('\n')).toContain('#199');
    expect(backfillSummary.join('\n')).toContain(
      'MISSING_OR_INVALID_CF_DEPLOYED_AT',
    );

    // Subcase B: older #199 remains unresolved (0 CF matches) AND newer corrupt #200 (INVALID_SUCCESS_DEPLOYMENT_SHA) is also reported
    const unresolvedReqId = 'fwd-199-2-333333333333';
    const unresolvedSent: Array<{ path: string; payload: unknown }> = [];
    const unresolvedOutputs: Record<string, string> = {};
    const unresolvedSummary: string[] = [];
    const queriedUrls: string[] = [];

    const cliUnresolved = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '912',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 200,
              sha: SHA_LIVE,
              payloadTargetSha: SHA_OTHER,
              latestState: 'SUCCESS',
              claimedAt: '2026-12-19T03:00:00Z',
            }),
            makeGraphqlDeploymentNode({
              databaseId: 199,
              sha: SHA_NEW,
              deployRequestId: unresolvedReqId,
              latestState: 'IN_PROGRESS',
              latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
              claimedAt: '2026-12-19T02:00:00Z',
              sourceRunId: 598,
            }),
          ]);
        }
        const url = args[1] ?? '';
        queriedUrls.push(url);
        if (
          url === `repos/${REPO}/deployments/199/statuses?per_page=100&page=1`
        ) {
          return [
            {
              state: 'in_progress',
              description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
            },
          ];
        }
        if (url === `repos/${REPO}/actions/runs/598`) {
          return { id: 598, status: 'completed' };
        }
        throw new Error(`Unexpected ghJson call: ${args.join(' ')}`);
      },
      ghSend: (_m, path, payload) => {
        unresolvedSent.push({ path, payload });
        return {};
      },
      fetchCloudflareState: async () => ({ cfDeployments: [], cfVersions: [] }),
      writeOutputs: (out) => Object.assign(unresolvedOutputs, out),
      appendSummary: (lines) => unresolvedSummary.push(...lines),
    });

    await expect(cliUnresolved.cmdReconcile()).rejects.toThrow(
      /1 件.*INVALID_SUCCESS_DEPLOYMENT_SHA|INVALID_SUCCESS_DEPLOYMENT_SHA.*1 件/,
    );
    expect(queriedUrls).toContain(
      `repos/${REPO}/deployments/199/statuses?per_page=100&page=1`,
    );
    expect(unresolvedSent).toEqual([]);
    expect(unresolvedOutputs).toEqual({ outcome: 'indeterminate' });
    expect(unresolvedSummary.join('\n')).toContain('#199');
    expect(unresolvedSummary.join('\n')).toContain(
      'DISPATCH_STARTED_OUTCOME_UNKNOWN',
    );
    expect(unresolvedSummary.join('\n')).toContain(
      'INVALID_SUCCESS_DEPLOYMENT_SHA',
    );

    // Subcase C: older #199 is cleared pre-dispatch, but newer corrupt #200 still fails closed with outcome indeterminate (NOT cleared)
    const clearedSent: Array<{
      method: string;
      path: string;
      payload: unknown;
    }> = [];
    const clearedOutputs: Record<string, string> = {};
    const clearedSummary: string[] = [];

    const cliCleared = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '913',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 200,
              sha: SHA_LIVE,
              latestState: 'SUCCESS',
              latestDescription: 'corrupt-without-cf-meta',
              claimedAt: '2026-12-19T03:00:00Z',
            }),
            makeGraphqlDeploymentNode({
              databaseId: 199,
              sha: SHA_NEW,
              deployRequestId: 'fwd-199-3-333333333333',
              latestState: 'QUEUED',
              latestDescription: `v1 phase=${PHASE_PRE_FENCE}`,
              claimedAt: '2026-12-19T02:00:00Z',
              sourceRunId: 597,
            }),
          ]);
        }
        const url = args[1] ?? '';
        if (
          url === `repos/${REPO}/deployments/199/statuses?per_page=100&page=1`
        ) {
          return [
            {
              state: 'queued',
              description: `v1 phase=${PHASE_PRE_FENCE}`,
            },
          ];
        }
        if (url === `repos/${REPO}/actions/runs/597`) {
          return { id: 597, status: 'completed' };
        }
        throw new Error(`Unexpected ghJson call: ${args.join(' ')}`);
      },
      ghSend: (method, path, payload) => {
        clearedSent.push({ method, path, payload });
        return {};
      },
      fetchCloudflareState: async () => ({ cfDeployments: [], cfVersions: [] }),
      writeOutputs: (out) => Object.assign(clearedOutputs, out),
      appendSummary: (lines) => clearedSummary.push(...lines),
    });

    await expect(cliCleared.cmdReconcile()).rejects.toThrow(
      /MISSING_OR_INVALID_CF_DEPLOYED_AT/,
    );
    expect(clearedSent).toEqual([
      {
        method: 'POST',
        path: `repos/${REPO}/deployments/199/statuses`,
        payload: {
          state: 'failure',
          auto_inactive: false,
          description: 'v1 reconciled=not-started-pre-dispatch run=913',
        },
      },
    ]);
    expect(clearedOutputs).toEqual({ outcome: 'indeterminate' });
    expect(clearedSummary.join('\n')).toContain('#199');
    expect(clearedSummary.join('\n')).toContain(
      'MISSING_OR_INVALID_CF_DEPLOYED_AT',
    );
  });

  it('cmdReadonlyReconcile emits corrupt SUCCESS warning with reason in summary and log instead of silently reporting unregistered SHA', async () => {
    const runReadonly = async (
      nodes: ReturnType<typeof makeGraphqlDeploymentNode>[],
      errorReason?: string,
    ) => {
      const summary: string[] = [];
      const logs: string[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          SITE_URL: 'https://example.test',
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:')) {
            return makeHoldIssueResponse('OPEN');
          }
          if (query.includes('deployments(')) {
            return makeDeploymentsGraphqlResponse(nodes);
          }
          throw new Error(`Unexpected ghJson: ${query}`);
        },
        fetchImpl: async () => makeJsonResponse({ sha: SHA_LIVE }),
        appendSummary: (lines) => summary.push(...lines),
        log: (...args) => logs.push(args.map(String).join(' ')),
      });
      if (errorReason) {
        await expect(cli.cmdReadonlyReconcile()).rejects.toThrow(errorReason);
      } else {
        await cli.cmdReadonlyReconcile();
      }
      return { summaryText: summary.join('\n'), logText: logs.join('\n') };
    };

    // Corrupt SUCCESS (MISSING_OR_INVALID_CF_DEPLOYED_AT) + older unresolved #199
    const corruptWithUnresolved = await runReadonly(
      [
        makeGraphqlDeploymentNode({
          databaseId: 200,
          sha: SHA_LIVE,
          latestState: 'SUCCESS',
          latestDescription: 'corrupt-without-cf-meta',
        }),
        makeGraphqlDeploymentNode({
          databaseId: 199,
          sha: SHA_NEW,
          latestState: 'IN_PROGRESS',
          latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
        }),
      ],
      'MISSING_OR_INVALID_CF_DEPLOYED_AT',
    );
    for (const text of [
      corruptWithUnresolved.summaryText,
      corruptWithUnresolved.logText,
    ]) {
      expect(text).toContain('MISSING_OR_INVALID_CF_DEPLOYED_AT');
      expect(text).toContain('不正な SUCCESS レコード');
      expect(text).toContain('#199');
      expect(text).not.toContain('GitHub 記録の最新稼働 SHA: `未登録`');
    }

    // Corrupt SUCCESS (INVALID_SUCCESS_DEPLOYMENT_SHA) with 0 unresolved
    const corruptSha = await runReadonly(
      [
        makeGraphqlDeploymentNode({
          databaseId: 201,
          sha: SHA_LIVE,
          payloadTargetSha: SHA_OTHER,
          latestState: 'SUCCESS',
        }),
      ],
      'INVALID_SUCCESS_DEPLOYMENT_SHA',
    );
    for (const text of [corruptSha.summaryText, corruptSha.logText]) {
      expect(text).toContain('INVALID_SUCCESS_DEPLOYMENT_SHA');
      expect(text).toContain('不正な SUCCESS レコード');
      expect(text).not.toContain('GitHub 記録の最新稼働 SHA: `未登録`');
    }

    // Healthy unseeded baseline -> reports 未登録 without corrupt warning
    const unseeded = await runReadonly([]);
    for (const text of [unseeded.summaryText, unseeded.logText]) {
      expect(text).toContain('GitHub 記録の最新稼働 SHA: `未登録`');
      expect(text).not.toContain('不正な SUCCESS レコード');
    }

    // Healthy live SUCCESS -> reports live SHA without corrupt warning
    const healthy = await runReadonly([
      makeGraphqlDeploymentNode({ databaseId: 202, sha: SHA_LIVE }),
    ]);
    for (const text of [healthy.summaryText, healthy.logText]) {
      expect(text).toContain(`GitHub 記録の最新稼働 SHA: \`${SHA_LIVE}\``);
      expect(text).not.toContain('不正な SUCCESS レコード');
    }
  });
});

describe('Cloudflare pagination & completeness guarantee', () => {
  it('fetches page 2 of /deployments (11 items, total_pages=2), detects CONFLICT_MULTIPLE_MATCHES, writes zero statuses, and throws', async () => {
    const requestId = 'fwd-1100-1-333333333333';
    const sent: Array<{ method: string; path: string; payload: unknown }> = [];
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    const requestedUrls: string[] = [];

    const unrelatedPage1 = Array.from({ length: 9 }, (_, idx) => ({
      id: `cfdep-unrelated-${idx + 1}`,
      created_on: `2026-12-19T01:0${idx}:00Z`,
      annotations: {
        'workers/message': `deployRequestId=fwd-other-${idx + 1} mode=forward targetSha=${SHA_OTHER}`,
      },
      versions: [{ version_id: CF_VER_LIVE, percentage: 100 }],
    }));

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '1100',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 1101,
              sha: SHA_NEW,
              deployRequestId: requestId,
              latestState: 'IN_PROGRESS',
              latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
              claimedAt: '2026-12-19T02:00:00Z',
              sourceRunId: 1100,
            }),
          ]);
        }
        const url = args[1] ?? '';
        if (
          url === `repos/${REPO}/deployments/1101/statuses?per_page=100&page=1`
        ) {
          return [
            {
              state: 'in_progress',
              description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
            },
          ];
        }
        if (url === `repos/${REPO}/actions/runs/1100`) {
          return { id: 1100, status: 'completed' };
        }
        throw new Error(`Unexpected ghJson: ${url}`);
      },
      ghSend: (method, path, payload) => {
        sent.push({ method, path, payload });
        return {};
      },
      fetchImpl: async (url) => {
        const href = String(url);
        requestedUrls.push(href);
        const parsedUrl = new URL(href);
        if (parsedUrl.pathname.endsWith('/deployments')) {
          const page = parsedUrl.searchParams.get('page');
          if (page === null || page === '1') {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-match-page1',
                    created_on: '2026-12-19T02:02:00Z',
                    annotations: {
                      'workers/message': `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
                    },
                    versions: [{ version_id: CF_VER_NEW, percentage: 100 }],
                  },
                  ...unrelatedPage1,
                ],
              },
              result_info: {
                page: 1,
                per_page: 10,
                total_pages: 2,
                total_count: 11,
              },
            });
          }
          if (page === '2') {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-match-page2',
                    created_on: '2026-12-19T02:01:00Z',
                    annotations: {
                      'workers/message': `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
                    },
                    versions: [{ version_id: CF_VER_NEW, percentage: 100 }],
                  },
                ],
              },
              result_info: {
                page: 2,
                per_page: 10,
                total_pages: 2,
                total_count: 11,
              },
            });
          }
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({
            success: true,
            result: {
              items: [
                { id: CF_VER_NEW, annotations: { 'workers/tag': requestId } },
                { id: CF_VER_LIVE, annotations: { 'workers/tag': 'fwd-live' } },
              ],
            },
            result_info: {
              page: 1,
              per_page: 10,
              total_pages: 1,
              total_count: 2,
            },
          });
        }
        throw new Error(`Unexpected fetch URL: ${href}`);
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: (lines) => summary.push(...lines),
    });

    await expect(cli.cmdReconcile()).rejects.toThrow(/1 件残っている/);
    expect(requestedUrls.some((u) => u.includes('/deployments?page=2'))).toBe(
      true,
    );
    expect(sent).toEqual([]);
    expect(outputs.outcome).toBe('indeterminate');
    expect(summary.join('\n')).toContain('CONFLICT_MULTIPLE_MATCHES');
    expect(summary.join('\n')).toContain('MULTIPLE_CF_MATCHES');
  });

  it('fails closed in cmdReconcile on subsequent page HTTP 500 or success=false and blocks both backfill and manual override', async () => {
    const failureModes: Array<'http-500' | 'success-false'> = [
      'http-500',
      'success-false',
    ];
    expect(failureModes.length).toBe(2);

    for (const failMode of failureModes) {
      const requestId = `fwd-1102-${failMode}-333333333333`;
      const sent: Array<{ method: string; path: string; payload: unknown }> =
        [];
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      const errors: string[] = [];

      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          CLOUDFLARE_ACCOUNT_ID: 'acc-1',
          CLOUDFLARE_API_TOKEN: 'tok-1',
          GITHUB_RUN_ID: '1102',
          CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE: 'true',
          TARGET_DEPLOYMENT_ID: '1102',
          DEPLOY_REASON: 'Attempt override during page 2 error',
        },
        ghJson: (args) => {
          if (args[1] === 'graphql') {
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({
                databaseId: 1102,
                sha: SHA_NEW,
                deployRequestId: requestId,
                latestState: 'IN_PROGRESS',
                latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
                claimedAt: '2026-12-19T02:00:00Z',
                sourceRunId: 1102,
              }),
            ]);
          }
          const url = args[1] ?? '';
          if (
            url ===
            `repos/${REPO}/deployments/1102/statuses?per_page=100&page=1`
          ) {
            return [
              {
                state: 'in_progress',
                description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
              },
            ];
          }
          if (url === `repos/${REPO}/actions/runs/1102`) {
            return { id: 1102, status: 'completed' };
          }
          throw new Error(`Unexpected ghJson: ${url}`);
        },
        ghSend: (method, path, payload) => {
          sent.push({ method, path, payload });
          return {};
        },
        fetchImpl: async (url) => {
          const parsedUrl = new URL(String(url));
          if (parsedUrl.pathname.endsWith('/deployments')) {
            const page = parsedUrl.searchParams.get('page');
            if (page === null || page === '1') {
              return makeJsonResponse({
                success: true,
                result: {
                  deployments: [
                    {
                      id: 'cfdep-page1-match',
                      created_on: '2026-12-19T02:01:00Z',
                      annotations: {
                        'workers/message': `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
                      },
                      versions: [{ version_id: CF_VER_NEW, percentage: 100 }],
                    },
                  ],
                },
                result_info: {
                  page: 1,
                  per_page: 10,
                  total_pages: 2,
                  total_count: 11,
                },
              });
            }
            if (failMode === 'http-500') {
              return makeJsonResponse({ success: false, errors: [] }, 500);
            }
            return makeJsonResponse({
              success: false,
              result: null,
              errors: [{ message: 'transient error' }],
            });
          }
          if (parsedUrl.pathname.endsWith('/versions')) {
            return makeJsonResponse({
              success: true,
              result: {
                items: [
                  { id: CF_VER_NEW, annotations: { 'workers/tag': requestId } },
                ],
              },
            });
          }
          throw new Error(`Unexpected fetch URL: ${String(url)}`);
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: (lines) => summary.push(...lines),
        errorLog: (msg) => errors.push(String(msg)),
      });

      await expect(cli.cmdReconcile(), failMode).rejects.toThrow(
        /1 件残っている/,
      );
      expect(sent, failMode).toEqual([]);
      expect(outputs.outcome, failMode).toBe('indeterminate');
      expect(summary.join('\n'), failMode).toContain('CF_API_ERROR');
      expect(errors.join('\n'), failMode).toContain(
        'CLOUDFLARE_PAGINATION_INCOMPLETE',
      );
    }
  });

  it('resolves referenced version_id missing from page 1 of /versions via page 2 pagination and direct /versions/{versionId} lookup, and fails closed on direct lookup error', async () => {
    const requestIdPage2 = 'fwd-1103-1-333333333333';
    const requestIdDirect = 'fwd-1104-1-333333333333';
    const verOnPage2 = 'ver-page2-999';
    const verDirectOnly = 'ver-archived-888';
    const requestedUrls: string[] = [];

    // 1) Resolved via page 2 of /versions (without deployable=true)
    const page2Cli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const href = String(url);
        requestedUrls.push(href);
        const parsedUrl = new URL(href);
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: 'cfdep-ver-page2',
                  created_on: '2026-12-19T02:01:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=${requestIdPage2} mode=forward targetSha=${SHA_NEW}`,
                  },
                  versions: [{ version_id: verOnPage2, percentage: 100 }],
                },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          const page = parsedUrl.searchParams.get('page');
          if (page === null || page === '1') {
            return makeJsonResponse({
              success: true,
              result: {
                items: [
                  { id: CF_VER_LIVE, annotations: { 'workers/tag': 'old' } },
                ],
              },
              result_info: {
                page: 1,
                per_page: 1,
                total_pages: 2,
                total_count: 2,
              },
            });
          }
          if (page === '2') {
            return makeJsonResponse({
              success: true,
              result: {
                items: [
                  {
                    id: verOnPage2,
                    annotations: { 'workers/tag': requestIdPage2 },
                  },
                ],
              },
              result_info: {
                page: 2,
                per_page: 1,
                total_pages: 2,
                total_count: 2,
              },
            });
          }
        }
        throw new Error(`Unexpected fetch URL: ${href}`);
      },
    });

    const page2State = await page2Cli.fetchCloudflareState({
      accountId: 'acc-1',
      apiToken: 'tok-1',
      workerName: 'e2e-zero-to-hero',
    });
    const versionUrls = requestedUrls.filter((u) =>
      new URL(u).pathname.endsWith('/versions'),
    );
    expect(versionUrls.length).toBe(2);
    expect(
      versionUrls.every((u) => !new URL(u).searchParams.has('deployable')),
    ).toBe(true);
    expect(
      versionUrls.some((u) => new URL(u).searchParams.get('page') === '2'),
    ).toBe(true);
    expect(page2State.cfVersions).toEqual([
      { id: CF_VER_LIVE, tag: 'old' },
      { id: verOnPage2, tag: requestIdPage2 },
    ]);

    // 2) Missing from /versions entirely -> resolved via direct GET /versions/{versionId}
    const directUrls: string[] = [];
    const directSent: Array<{ path: string; payload: unknown }> = [];
    const directOutputs: Record<string, string> = {};

    const directCli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '1104',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 1104,
              sha: SHA_NEW,
              deployRequestId: requestIdDirect,
              latestState: 'IN_PROGRESS',
              latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
              claimedAt: '2026-12-19T02:00:00Z',
              sourceRunId: 1104,
            }),
          ]);
        }
        const url = args[1] ?? '';
        if (
          url === `repos/${REPO}/deployments/1104/statuses?per_page=100&page=1`
        ) {
          return [
            {
              state: 'in_progress',
              description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
            },
          ];
        }
        if (url === `repos/${REPO}/actions/runs/1104`) {
          return { id: 1104, status: 'completed' };
        }
        throw new Error(`Unexpected ghJson: ${url}`);
      },
      ghSend: (_m, path, payload) => {
        directSent.push({ path, payload });
        return {};
      },
      fetchImpl: async (url) => {
        const href = String(url);
        directUrls.push(href);
        const parsedUrl = new URL(href);
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: 'cfdep-direct-ver',
                  created_on: '2026-12-19T02:01:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=${requestIdDirect} mode=forward targetSha=${SHA_NEW}`,
                  },
                  versions: [{ version_id: verDirectOnly, percentage: 100 }],
                },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({
            success: true,
            result: {
              items: [
                { id: CF_VER_LIVE, annotations: { 'workers/tag': 'fwd-live' } },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith(`/versions/${verDirectOnly}`)) {
          return makeJsonResponse({
            success: true,
            result: {
              id: verDirectOnly,
              annotations: { 'workers/tag': requestIdDirect },
            },
          });
        }
        throw new Error(`Unexpected fetch URL: ${href}`);
      },
      writeOutputs: (out) => Object.assign(directOutputs, out),
      appendSummary: () => {},
    });

    await directCli.cmdReconcile();
    expect(
      directUrls.some((u) => u.endsWith(`/versions/${verDirectOnly}`)),
    ).toBe(true);
    expect(directOutputs.outcome).toBe('success');
    expect(directSent).toEqual([
      {
        path: `repos/${REPO}/deployments/1104/statuses`,
        payload: {
          state: 'success',
          auto_inactive: false,
          description: formatSuccessStatusDescription({
            cfDeployedAt: '2026-12-19T02:01:00Z',
            cfVersionId: verDirectOnly,
            cfDeploymentId: 'cfdep-direct-ver',
          }),
        },
      },
    ]);

    // 3) Direct /versions/{versionId} lookup fails -> throws fail-closed CLOUDFLARE_PAGINATION_INCOMPLETE
    const failedLookupCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: 'cfdep-missing-ver',
                  created_on: '2026-12-19T02:01:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=${requestIdDirect} mode=forward targetSha=${SHA_NEW}`,
                  },
                  versions: [{ version_id: verDirectOnly, percentage: 100 }],
                },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({ success: true, result: { items: [] } });
        }
        return makeJsonResponse({ success: false, errors: [] }, 500);
      },
    });

    await expect(
      failedLookupCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE/);
  });

  it('supports cursor pagination with cross-page deduplication and rejects repeated cursors, empty hasMore pages, and incomplete pagination signals', async () => {
    // 1) Cursor pagination deduplicates boundary-shifted deployment id
    const cursorUrls: string[] = [];
    const cursorCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const href = String(url);
        cursorUrls.push(href);
        const parsedUrl = new URL(href);
        if (parsedUrl.pathname.endsWith('/deployments')) {
          const cursor = parsedUrl.searchParams.get('cursor');
          if (cursor === null) {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-c1',
                    created_on: '2026-12-19T02:02:00Z',
                    annotations: { 'workers/message': 'deployRequestId=r1' },
                    versions: [{ version_id: CF_VER_LIVE, percentage: 100 }],
                  },
                  {
                    id: 'cfdep-c2',
                    created_on: '2026-12-19T02:01:00Z',
                    annotations: { 'workers/message': 'deployRequestId=r2' },
                    versions: [{ version_id: CF_VER_LIVE, percentage: 100 }],
                  },
                ],
              },
              result_info: { cursor: 'next-cur-2' },
            });
          }
          if (cursor === 'next-cur-2') {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-c2', // shifted duplicate across page boundary
                    created_on: '2026-12-19T02:01:00Z',
                    annotations: { 'workers/message': 'deployRequestId=r2' },
                    versions: [{ version_id: CF_VER_LIVE, percentage: 100 }],
                  },
                  {
                    id: 'cfdep-c3',
                    created_on: '2026-12-19T02:00:00Z',
                    annotations: { 'workers/message': 'deployRequestId=r3' },
                    versions: [{ version_id: CF_VER_LIVE, percentage: 100 }],
                  },
                ],
              },
              result_info: { cursor: '' },
            });
          }
        }
        return makeJsonResponse({
          success: true,
          result: {
            items: [{ id: CF_VER_LIVE, annotations: { 'workers/tag': 't' } }],
          },
        });
      },
    });

    const cursorState = await cursorCli.fetchCloudflareState({
      accountId: 'acc-1',
      apiToken: 'tok-1',
      workerName: 'e2e-zero-to-hero',
    });
    expect(cursorUrls.some((u) => u.includes('cursor=next-cur-2'))).toBe(true);
    expect(cursorState.cfDeployments.map((d) => d.id)).toEqual([
      'cfdep-c1',
      'cfdep-c2',
      'cfdep-c3',
    ]);

    // 2) Repeated cursor -> CLOUDFLARE_PAGINATION_INCOMPLETE
    const loopCursorCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: `cfdep-${parsedUrl.searchParams.get('cursor') ?? 'p1'}`,
                  created_on: '2026-12-19T02:00:00Z',
                  annotations: {},
                  versions: [],
                },
              ],
            },
            result_info: { cursor: 'loop-cur' },
          });
        }
        return makeJsonResponse({ success: true, result: { items: [] } });
      },
    });
    await expect(
      loopCursorCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE/);

    // 3) 0 items while hasMore=true -> CLOUDFLARE_PAGINATION_INCOMPLETE
    const emptyHasMoreCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: { deployments: [] },
            result_info: { page: 1, total_pages: 2, total_count: 5 },
          });
        }
        return makeJsonResponse({ success: true, result: { items: [] } });
      },
    });
    await expect(
      emptyHasMoreCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE/);

    // 4) TOTAL_COUNT_MISMATCH on last page -> CLOUDFLARE_PAGINATION_INCOMPLETE
    const shortTotalCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: 'cfdep-only-one',
                  created_on: '2026-12-19T02:00:00Z',
                  annotations: {},
                  versions: [],
                },
              ],
            },
            result_info: { page: 1, total_pages: 1, total_count: 5 },
          });
        }
        return makeJsonResponse({ success: true, result: { items: [] } });
      },
    });
    await expect(
      shortTotalCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE.*TOTAL_COUNT_MISMATCH/);

    // 5) PAGE_NUMBER_MISMATCH -> CLOUDFLARE_PAGINATION_INCOMPLETE
    const pageMismatchCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: 'cfdep-p1',
                  created_on: '2026-12-19T02:00:00Z',
                  annotations: {},
                  versions: [],
                },
              ],
            },
            result_info: { page: 99, total_pages: 99, total_count: 1 },
          });
        }
        return makeJsonResponse({ success: true, result: { items: [] } });
      },
    });
    await expect(
      pageMismatchCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE.*PAGE_NUMBER_MISMATCH/);

    // 6) MAX_PAGES_EXCEEDED (> 100 pages) -> CLOUDFLARE_PAGINATION_INCOMPLETE
    const maxPagesCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          const page = Number(parsedUrl.searchParams.get('page') ?? '1');
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: `cfdep-max-${page}`,
                  created_on: '2026-12-19T02:00:00Z',
                  annotations: {},
                  versions: [],
                },
              ],
            },
            result_info: {
              page,
              per_page: 1,
              total_pages: 105,
              total_count: 105,
            },
          });
        }
        return makeJsonResponse({ success: true, result: { items: [] } });
      },
    });
    await expect(
      maxPagesCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE.*MAX_PAGES_EXCEEDED/);

    // 7) Direct /versions/{versionId} returns mismatched ID -> CLOUDFLARE_PAGINATION_INCOMPLETE
    const mismatchedVerIdCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: 'cfdep-id-mismatch',
                  created_on: '2026-12-19T02:00:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=fwd-id-mismatch-1 mode=forward targetSha=${SHA_NEW}`,
                  },
                  versions: [{ version_id: 'ver-expected', percentage: 100 }],
                },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({ success: true, result: { items: [] } });
        }
        return makeJsonResponse({
          success: true,
          result: {
            id: 'ver-wrong-id',
            annotations: { 'workers/tag': 't' },
          },
        });
      },
    });
    await expect(
      mismatchedVerIdCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE.*ID 不一致/);
  });

  it('formatSuccessStatusDescriptionWithProbe enforces valid probe status, keeps probe at 140 chars, falls back to base with warning at 141 chars, and throws if base itself exceeds 140 chars', () => {
    const uuidVer = '12345678-1234-4123-8123-1234567890ab';
    const uuidDep = 'abcdef12-3456-4789-abcd-ef1234567890';
    const warnings: string[] = [];
    const realistic = formatSuccessStatusDescriptionWithProbe({
      cfDeployedAt: '2026-12-19T03:05:00.123456Z',
      cfVersionId: uuidVer,
      cfDeploymentId: uuidDep,
      liveProbeStatus: 'mismatch',
      warn: (msg) => warnings.push(String(msg)),
    });
    expect(realistic).toBe(
      `v1 at=2026-12-19T03:05:00.123456Z ver=${uuidVer} dep=${uuidDep} probe=mismatch`,
    );
    expect(realistic.length).toBeLessThanOrEqual(140);
    expect(warnings).toEqual([]);

    // Exact 140-char boundary keeps probe without warning
    // Base prefix: "v1 at=2026-12-19T03:05:00Z ver=" (31) + " dep=" (5) + " probe=mismatch" (15) = 51 chars
    // Remaining budget for ver + dep = 89 chars (44 + 45 = 89 -> 140 total)
    const exact140 = formatSuccessStatusDescriptionWithProbe({
      cfDeployedAt: '2026-12-19T03:05:00Z',
      cfVersionId: 'v'.repeat(44),
      cfDeploymentId: 'd'.repeat(45),
      liveProbeStatus: 'mismatch',
      warn: (msg) => warnings.push(String(msg)),
    });
    expect(exact140.length).toBe(140);
    expect(exact140.endsWith(' probe=mismatch')).toBe(true);
    expect(warnings).toEqual([]);

    // 141 chars with valid <=140 base: warns and falls back to base without probe
    const over140Ver = 'v'.repeat(45);
    const over140Dep = 'd'.repeat(45);
    const fallbackWarnings: string[] = [];
    const fallbackText = formatSuccessStatusDescriptionWithProbe({
      cfDeployedAt: '2026-12-19T03:05:00Z',
      cfVersionId: over140Ver,
      cfDeploymentId: over140Dep,
      liveProbeStatus: 'mismatch',
      warn: (msg) => fallbackWarnings.push(String(msg)),
    });
    expect(fallbackText).toBe(
      `v1 at=2026-12-19T03:05:00Z ver=${over140Ver} dep=${over140Dep}`,
    );
    expect(fallbackText.length).toBe(126);
    expect(fallbackText).not.toContain('probe=');
    expect(fallbackWarnings).toHaveLength(1);
    expect(fallbackWarnings[0]).toContain('140');

    // Base itself exceeding 140 chars still throws
    expect(() =>
      formatSuccessStatusDescriptionWithProbe({
        cfDeployedAt: '2026-12-19T03:05:00Z',
        cfVersionId: 'v'.repeat(55),
        cfDeploymentId: 'd'.repeat(55),
        liveProbeStatus: 'mismatch',
      }),
    ).toThrow(/140 文字上限/);

    // Invalid base timestamp still throws
    expect(() =>
      formatSuccessStatusDescriptionWithProbe({
        cfDeployedAt: 'not-a-timestamp',
        cfVersionId: CF_VER_PREV,
        cfDeploymentId: CF_DEP_PREV,
        liveProbeStatus: 'match',
      }),
    ).toThrow(/cfDeployedAt/);

    // Invalid probe status still throws
    expect(() =>
      formatSuccessStatusDescriptionWithProbe({
        cfDeployedAt: '2026-12-19T03:05:00Z',
        cfVersionId: CF_VER_PREV,
        cfDeploymentId: CF_DEP_PREV,
        liveProbeStatus: 'invalid' as unknown as 'match',
      }),
    ).toThrow(/liveProbeStatus/);
  });

  it('ignores pruned ancient 404 versions for unrelated deployments while failing closed if a target deployment version returns 404', async () => {
    const activeReqId = 'early-1300-1-333333333333';
    const prunedAncientVerId = 'ver-pruned-ancient-001';
    const unstructuredVerId = 'ver-unstructured-002';
    const targetMissingVerId = 'ver-target-missing-003';

    // 1) cmdDeploy succeeds alongside pruned ancient 404 version and never queries unrelated missing versions
    const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
      bundleSubdir: 'deploy-bundle',
      targetSha: SHA_NEW,
      deployMode: 'early-deploy',
      deployRequestId: activeReqId,
    });
    const deployQueriedUrls: string[] = [];
    const deployOutputs: Record<string, string> = {};
    const deploySent: Array<{
      method: string;
      path: string;
      payload: unknown;
    }> = [];

    const deployCli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        TARGET_SHA: SHA_NEW,
        DEPLOY_MODE: 'early-deploy',
        DEPLOY_REQUEST_ID: activeReqId,
        BASE_DEPLOYED_SHA: SHA_LIVE,
        BASE_DEPLOYMENT_ID: '101',
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開保留',
        EXPECTED_HOLD_EVENT_ID: 'open:99:initial',
        GITHUB_RUN_ID: '1300',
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
            makeGraphqlDeploymentNode({ databaseId: 101, sha: SHA_LIVE }),
          ]);
        }
        if (
          args[1] === `repos/${REPO}/actions/runs/1300/jobs?per_page=100&page=1`
        ) {
          return {
            total_count: 1,
            jobs: [{ id: 13001, name: 'deploy', status: 'in_progress' }],
          };
        }
        throw new Error(`Unexpected ghJson: ${query}`);
      },
      ghSend: (method, path, payload) => {
        deploySent.push({ method, path, payload });
        if (path === `repos/${REPO}/deployments`) {
          return { id: 1305, sha: SHA_NEW };
        }
        return {};
      },
      git: () => SHA_NEW,
      checkIsAncestor: (a: string, b: string) =>
        a === SHA_LIVE && b === SHA_NEW,
      execWrangler: () => {},
      fetchImpl: async (url) => {
        const href = String(url);
        deployQueriedUrls.push(href);
        const parsedUrl = new URL(href);
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: CF_DEP_NEW,
                  created_on: '2026-12-19T03:01:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=${activeReqId} mode=early-deploy targetSha=${SHA_NEW}`,
                  },
                  versions: [{ version_id: CF_VER_NEW, percentage: 100 }],
                },
                {
                  id: 'cfdep-ancient-pruned',
                  created_on: '2025-01-01T00:00:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=fwd-ancient-1 mode=forward targetSha=${SHA_OTHER}`,
                  },
                  versions: [
                    { version_id: prunedAncientVerId, percentage: 100 },
                  ],
                },
                {
                  id: 'cfdep-unstructured-old',
                  created_on: '2024-06-01T00:00:00Z',
                  annotations: { 'workers/message': 'manual wrangler deploy' },
                  versions: [
                    { version_id: unstructuredVerId, percentage: 100 },
                  ],
                },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({
            success: true,
            result: {
              items: [
                { id: CF_VER_NEW, annotations: { 'workers/tag': activeReqId } },
              ],
            },
          });
        }
        if (
          parsedUrl.pathname.endsWith(`/versions/${prunedAncientVerId}`) ||
          parsedUrl.pathname.endsWith(`/versions/${unstructuredVerId}`)
        ) {
          return makeJsonResponse({ success: false, errors: [] }, 404);
        }
        throw new Error(`Unexpected fetch URL: ${href}`);
      },
      writeOutputs: (out) => Object.assign(deployOutputs, out),
      appendSummary: () => {},
      now: () => '2026-12-19T03:00:00Z',
    });

    await deployCli.cmdDeploy();
    expect(deployOutputs.outcome).toBe('success');
    expect(
      deployQueriedUrls.some((u) => new URL(u).searchParams.has('deployable')),
    ).toBe(false);
    expect(deployQueriedUrls.some((u) => u.includes(prunedAncientVerId))).toBe(
      false,
    );
    expect(deployQueriedUrls.some((u) => u.includes(unstructuredVerId))).toBe(
      false,
    );
    expect(
      deploySent.some(
        (s) =>
          s.path === `repos/${REPO}/deployments/1305/statuses` &&
          (s.payload as { state?: string }).state === 'success',
      ),
    ).toBe(true);

    // 2) Target deployment's own missing version returns HTTP 404 -> fails closed with CLOUDFLARE_PAGINATION_INCOMPLETE
    const target404Cli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: 'cfdep-target-404',
                  created_on: '2026-12-19T03:01:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=${activeReqId} mode=forward targetSha=${SHA_NEW}`,
                  },
                  versions: [
                    { version_id: targetMissingVerId, percentage: 100 },
                  ],
                },
                {
                  id: 'cfdep-ancient-404',
                  created_on: '2025-01-01T00:00:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=fwd-ancient-2 mode=forward targetSha=${SHA_OTHER}`,
                  },
                  versions: [
                    { version_id: prunedAncientVerId, percentage: 100 },
                  ],
                },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({ success: true, result: { items: [] } });
        }
        if (parsedUrl.pathname.endsWith(`/versions/${targetMissingVerId}`)) {
          return makeJsonResponse({ success: false, errors: [] }, 404);
        }
        throw new Error(`Unexpected fetch URL: ${String(url)}`);
      },
    });

    await expect(
      target404Cli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
        targetDeployRequestIds: [activeReqId],
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE.*404/);

    // 3) cmdReconcile succeeds with pruned ancient 404 version alongside unresolved target, and fails closed if target's own missing version returns 404
    const reconcileSent: Array<{ path: string; payload: unknown }> = [];
    const reconcileOutputs: Record<string, string> = {};
    const reconcileQueriedUrls: string[] = [];
    const reconcileCli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '1301',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 1301,
              sha: SHA_NEW,
              deployRequestId: activeReqId,
              latestState: 'IN_PROGRESS',
              latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
              claimedAt: '2026-12-19T03:00:00Z',
              sourceRunId: 1301,
            }),
          ]);
        }
        const url = args[1] ?? '';
        if (
          url === `repos/${REPO}/deployments/1301/statuses?per_page=100&page=1`
        ) {
          return [
            {
              state: 'in_progress',
              description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
            },
          ];
        }
        if (url === `repos/${REPO}/actions/runs/1301`) {
          return { id: 1301, status: 'completed' };
        }
        throw new Error(`Unexpected ghJson: ${url}`);
      },
      ghSend: (_m, path, payload) => {
        reconcileSent.push({ path, payload });
        return {};
      },
      fetchImpl: async (url) => {
        const href = String(url);
        reconcileQueriedUrls.push(href);
        const parsedUrl = new URL(href);
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: CF_DEP_NEW,
                  created_on: '2026-12-19T03:01:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=${activeReqId} mode=forward targetSha=${SHA_NEW}`,
                  },
                  versions: [{ version_id: CF_VER_NEW, percentage: 100 }],
                },
                {
                  id: 'cfdep-ancient-pruned-reconcile',
                  created_on: '2025-01-01T00:00:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=fwd-ancient-9 mode=forward targetSha=${SHA_OTHER}`,
                  },
                  versions: [
                    { version_id: prunedAncientVerId, percentage: 100 },
                  ],
                },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({
            success: true,
            result: {
              items: [
                { id: CF_VER_NEW, annotations: { 'workers/tag': activeReqId } },
              ],
            },
          });
        }
        return makeJsonResponse({ success: false, errors: [] }, 404);
      },
      writeOutputs: (out) => Object.assign(reconcileOutputs, out),
      appendSummary: () => {},
    });

    await reconcileCli.cmdReconcile();
    expect(reconcileOutputs.outcome).toBe('success');
    expect(
      reconcileQueriedUrls.some((u) => u.includes(prunedAncientVerId)),
    ).toBe(false);
    expect(reconcileSent).toHaveLength(1);

    // 3b) cmdReconcile fails closed when the unresolved target deployment's own missing version returns HTTP 404
    const reconcileTarget404Sent: Array<{ path: string; payload: unknown }> =
      [];
    const reconcileTarget404Outputs: Record<string, string> = {};
    const reconcileTarget404Summary: string[] = [];
    const reconcileTarget404Errors: string[] = [];
    const reconcileTarget404Cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        GITHUB_RUN_ID: '1302',
      },
      ghJson: (args) => {
        if (args[1] === 'graphql') {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 1302,
              sha: SHA_NEW,
              deployRequestId: activeReqId,
              latestState: 'IN_PROGRESS',
              latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
              claimedAt: '2026-12-19T03:00:00Z',
              sourceRunId: 1302,
            }),
          ]);
        }
        const url = args[1] ?? '';
        if (
          url === `repos/${REPO}/deployments/1302/statuses?per_page=100&page=1`
        ) {
          return [
            {
              state: 'in_progress',
              description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
            },
          ];
        }
        if (url === `repos/${REPO}/actions/runs/1302`) {
          return { id: 1302, status: 'completed' };
        }
        throw new Error(`Unexpected ghJson: ${url}`);
      },
      ghSend: (_m, path, payload) => {
        reconcileTarget404Sent.push({ path, payload });
        return {};
      },
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: 'cfdep-target-missing-reconcile',
                  created_on: '2026-12-19T03:01:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=${activeReqId} mode=forward targetSha=${SHA_NEW}`,
                  },
                  versions: [
                    { version_id: targetMissingVerId, percentage: 100 },
                  ],
                },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({ success: true, result: { items: [] } });
        }
        return makeJsonResponse({ success: false, errors: [] }, 404);
      },
      writeOutputs: (out) => Object.assign(reconcileTarget404Outputs, out),
      appendSummary: (lines) => reconcileTarget404Summary.push(...lines),
      errorLog: (msg) => reconcileTarget404Errors.push(String(msg)),
    });

    await expect(reconcileTarget404Cli.cmdReconcile()).rejects.toThrow(
      /1 件残っている/,
    );
    expect(reconcileTarget404Sent).toEqual([]);
    expect(reconcileTarget404Outputs.outcome).toBe('indeterminate');
    expect(reconcileTarget404Summary.join('\n')).toContain('CF_API_ERROR');
    expect(reconcileTarget404Errors.join('\n')).toContain(
      'CLOUDFLARE_PAGINATION_INCOMPLETE',
    );
    expect(reconcileTarget404Errors.join('\n')).toContain('404');

    // 4) Direct fetchCloudflareState without targetDeployRequestIds:
    //    skips unstructured deployments, skips 404 on structured historical version with log note,
    //    and STILL throws fail-closed on HTTP 403/500
    const directLogs: string[] = [];
    const directQueriedUrls: string[] = [];
    const direct404SkipCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const href = String(url);
        directQueriedUrls.push(href);
        const parsedUrl = new URL(href);
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: CF_DEP_NEW,
                  created_on: '2026-12-19T03:01:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=${activeReqId} mode=forward targetSha=${SHA_NEW}`,
                  },
                  versions: [{ version_id: CF_VER_NEW, percentage: 100 }],
                },
                {
                  id: 'cfdep-ancient-404-direct',
                  created_on: '2025-01-01T00:00:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=fwd-ancient-direct mode=forward targetSha=${SHA_OTHER}`,
                  },
                  versions: [
                    { version_id: prunedAncientVerId, percentage: 100 },
                  ],
                },
                {
                  id: 'cfdep-unstructured-direct',
                  created_on: '2024-01-01T00:00:00Z',
                  annotations: {},
                  versions: [
                    { version_id: unstructuredVerId, percentage: 100 },
                  ],
                },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({
            success: true,
            result: {
              items: [
                { id: CF_VER_NEW, annotations: { 'workers/tag': activeReqId } },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith(`/versions/${prunedAncientVerId}`)) {
          return makeJsonResponse({ success: false, errors: [] }, 404);
        }
        throw new Error(`Unexpected fetch URL: ${href}`);
      },
      log: (...args) => directLogs.push(args.map(String).join(' ')),
    });

    const directState = await direct404SkipCli.fetchCloudflareState({
      accountId: 'acc-1',
      apiToken: 'tok-1',
      workerName: 'e2e-zero-to-hero',
    });
    expect(directState.cfVersions).toEqual([
      { id: CF_VER_NEW, tag: activeReqId },
    ]);
    expect(directQueriedUrls.some((u) => u.includes(unstructuredVerId))).toBe(
      false,
    );
    expect(directQueriedUrls.some((u) => u.includes(prunedAncientVerId))).toBe(
      true,
    );
    expect(directLogs.join('\n')).toContain(prunedAncientVerId);
    expect(directLogs.join('\n')).toContain('404');

    // Non-404 (HTTP 403) on direct call still throws fail-closed
    const direct403Cli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          return makeJsonResponse({
            success: true,
            result: {
              deployments: [
                {
                  id: 'cfdep-ancient-403',
                  created_on: '2025-01-01T00:00:00Z',
                  annotations: {
                    'workers/message': `deployRequestId=fwd-ancient-403 mode=forward targetSha=${SHA_OTHER}`,
                  },
                  versions: [
                    { version_id: prunedAncientVerId, percentage: 100 },
                  ],
                },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({ success: true, result: { items: [] } });
        }
        return makeJsonResponse({ success: false, errors: [] }, 403);
      },
    });
    await expect(
      direct403Cli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE.*403/);
  });

  it('terminates cursor pagination cleanly when page 2 returns default page=1 with empty cursor', async () => {
    const requestedUrls: string[] = [];
    const cli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const href = String(url);
        requestedUrls.push(href);
        const parsedUrl = new URL(href);
        if (parsedUrl.pathname.endsWith('/deployments')) {
          const cursor = parsedUrl.searchParams.get('cursor');
          if (cursor === null) {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-cur-p1',
                    created_on: '2026-12-19T02:02:00Z',
                    annotations: { 'workers/message': 'deployRequestId=r1' },
                    versions: [{ version_id: CF_VER_LIVE, percentage: 100 }],
                  },
                ],
              },
              result_info: { cursor: 'cur-page-2', page: 1, per_page: 1 },
            });
          }
          if (cursor === 'cur-page-2') {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-cur-p2',
                    created_on: '2026-12-19T02:01:00Z',
                    annotations: { 'workers/message': 'deployRequestId=r2' },
                    versions: [{ version_id: CF_VER_LIVE, percentage: 100 }],
                  },
                ],
              },
              result_info: { cursor: '', page: 1, per_page: 1 },
            });
          }
        }
        return makeJsonResponse({
          success: true,
          result: {
            items: [{ id: CF_VER_LIVE, annotations: { 'workers/tag': 't' } }],
          },
        });
      },
    });

    const state = await cli.fetchCloudflareState({
      accountId: 'acc-1',
      apiToken: 'tok-1',
      workerName: 'e2e-zero-to-hero',
    });
    expect(requestedUrls.some((u) => u.includes('cursor=cur-page-2'))).toBe(
      true,
    );
    expect(state.cfDeployments.map((d) => d.id)).toEqual([
      'cfdep-cur-p1',
      'cfdep-cur-p2',
    ]);
  });

  it('cmdRollback preserves state=success when unusual long IDs push probe suffix over 140 chars and succeeds alongside pruned ancient versions', async () => {
    const longVerId = 'v'.repeat(45);
    const longDepId = 'd'.repeat(45);
    const prunedAncientVerId = 'ver-pruned-rollback-001';
    const outputs: Record<string, string> = {};
    const warnings: string[] = [];
    const sent: Array<{ method: string; path: string; payload: unknown }> = [];
    const queriedUrls: string[] = [];
    let wranglerExecuted = false;

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        TARGET_SHA: SHA_PREV,
        ROLLBACK_VERSION_ID: longVerId,
        DEPLOY_REASON: 'Rollback with long IDs and pruned history',
        GITHUB_RUN_ID: '860',
        GITHUB_RUN_ATTEMPT: '1',
        SELF_JOB_NAME: 'rollback',
        SITE_URL: 'https://example.test',
      },
      ghJson: (args) => {
        const query = args.join(' ');
        if (query.includes('issue(number:')) {
          return makeHoldIssueResponse('OPEN');
        }
        if (query.includes('deployments(')) {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 101,
              sha: SHA_PREV,
              deployRequestId: 'fwd-101',
              latestState: 'SUCCESS',
              latestDescription: formatSuccessStatusDescription({
                cfDeployedAt: '2026-12-19T01:00:00Z',
                cfVersionId: longVerId,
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
          ]);
        }
        if (
          args[1] ===
          `repos/${REPO}/actions/runs?status=in_progress&per_page=100&page=1`
        ) {
          return {
            total_count: 1,
            workflow_runs: [
              {
                id: 860,
                path: '.github/workflows/deploy-production-manual.yml',
              },
            ],
          };
        }
        if (
          args[1] === `repos/${REPO}/actions/runs/860/jobs?per_page=100&page=1`
        ) {
          return {
            total_count: 1,
            jobs: [{ id: 8601, name: 'rollback', status: 'in_progress' }],
          };
        }
        throw new Error(`Unexpected ghJson: ${query}`);
      },
      ghSend: (method, path, payload) => {
        sent.push({ method, path, payload });
        if (path === `repos/${REPO}/deployments`) {
          return { id: 8600, sha: SHA_PREV };
        }
        return {};
      },
      execWrangler: () => {
        wranglerExecuted = true;
      },
      fetchImpl: async (url) => {
        const href = String(url);
        queriedUrls.push(href);
        const parsedUrl = new URL(href);
        if (parsedUrl.pathname.endsWith('/build-info.json')) {
          return makeJsonResponse({ sha: SHA_LIVE }); // mismatch triggers probe=mismatch (141 chars total)
        }
        if (parsedUrl.pathname.endsWith('/deployments')) {
          const deps = [
            {
              id: 'cfdep-ancient-rb-404',
              created_on: '2025-01-01T00:00:00Z',
              annotations: {
                'workers/message': `deployRequestId=fwd-ancient-rb mode=forward targetSha=${SHA_OTHER}`,
              },
              versions: [{ version_id: prunedAncientVerId, percentage: 100 }],
            },
          ];
          if (wranglerExecuted) {
            deps.unshift({
              id: longDepId,
              created_on: '2026-12-19T03:05:00Z',
              annotations: {
                'workers/message': `deployRequestId=rb-860-1-${SHA_PREV.slice(0, 12)} mode=rollback targetSha=${SHA_PREV} fromSha=${SHA_LIVE}`,
              },
              versions: [{ version_id: longVerId, percentage: 100 }],
            });
          }
          return makeJsonResponse({
            success: true,
            result: { deployments: deps },
          });
        }
        if (parsedUrl.pathname.endsWith('/versions')) {
          return makeJsonResponse({
            success: true,
            result: {
              items: [
                { id: longVerId, annotations: { 'workers/tag': 'fwd-101' } },
                { id: CF_VER_LIVE, annotations: { 'workers/tag': 'fwd-102' } },
              ],
            },
          });
        }
        if (parsedUrl.pathname.endsWith(`/versions/${prunedAncientVerId}`)) {
          return makeJsonResponse({ success: false, errors: [] }, 404);
        }
        throw new Error(`Unexpected fetch URL: ${href}`);
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: () => {},
      errorLog: (msg) => warnings.push(String(msg)),
      now: () => '2026-12-19T03:04:00Z',
    });

    await runRollbackWithClock(cli);
    expect(wranglerExecuted).toBe(true);
    expect(queriedUrls.some((u) => u.includes(prunedAncientVerId))).toBe(false);
    const successStatus = sent.find(
      (s) =>
        s.path === `repos/${REPO}/deployments/8600/statuses` &&
        (s.payload as { state?: string }).state === 'success',
    )?.payload as { state: string; description: string } | undefined;
    expect(successStatus?.state).toBe('success');
    expect(successStatus?.description).toBe(
      `v1 at=2026-12-19T03:05:00Z ver=${longVerId} dep=${longDepId}`,
    );
    expect(warnings.join('\n')).toContain('140');
    expect(outputs.outcome).toBe('success_live_unverified');
    expect(outputs.live_sha_matches_target).toBe('false');
  });
});

describe('catch-up deployment after approval', () => {
  const released = makeHoldIssueResponse('RELEASED');
  async function deploy({
    includesLive = true as boolean | null,
    before = released,
    after = released,
    baseSha = SHA_PREV,
    expectedHold = 'CE_HOLD_10',
    mode = 'catch-up',
    installedWrangler = false,
  } = {}) {
    const summary: string[] = [];
    const log = vi.fn();
    const wrangler: string[][] = [];
    const cfReads: unknown[] = [];
    const requestId = 'catchup-1200-1-333333333333';
    const { root, bundleDir, gateDir, manifestSha256 } =
      prepareBundleAndGateDirs({
        bundleSubdir: 'deploy-bundle',
        targetSha: SHA_NEW,
        deployMode: mode,
        deployRequestId: requestId,
      });
    const sent: Array<{ method: string; path: string; payload: unknown }> = [];
    const outputs: Record<string, string> = {};

    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        RELEASE_HOLD_ISSUE_NUMBER: '99',
        RELEASE_OWNERS: 'rymetry',
        TARGET_SHA: SHA_NEW,
        DEPLOY_MODE: mode,
        DEPLOY_REQUEST_ID: requestId,
        ...(baseSha && { BASE_DEPLOYED_SHA: baseSha }),
        EXPECTED_HOLD_EVENT_ID: expectedHold,
        EXPECTED_MANIFEST_SHA256: manifestSha256,
        PRE_RELEASE_DECISION: '公開可能',
        GITHUB_RUN_ID: '1200',
        SELF_JOB_NAME: 'deploy',
        BUNDLE_DIR: bundleDir,
        GATE_DIR: gateDir,
      },
      ghJson: (args) => {
        const query = args.join(' ');
        if (query.includes('issue(number:')) {
          return sent.length < 2 ? before : after;
        }
        if (query.includes('deployments(')) {
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({
              databaseId: 102,
              sha: SHA_LIVE,
              latestDescription: formatSuccessStatusDescription({
                cfDeployedAt: '2026-12-19T02:00:00Z',
                cfVersionId: CF_VER_LIVE,
                cfDeploymentId: CF_DEP_LIVE,
              }),
            }),
            makeGraphqlDeploymentNode({
              databaseId: 101,
              sha: SHA_PREV,
              latestDescription: formatSuccessStatusDescription({
                cfDeployedAt: '2026-12-19T01:00:00Z',
                cfVersionId: CF_VER_PREV,
                cfDeploymentId: CF_DEP_PREV,
              }),
            }),
          ]);
        }
        if (
          args[1] === `repos/${REPO}/actions/runs/1200/jobs?per_page=100&page=1`
        ) {
          return {
            total_count: 1,
            jobs: [{ id: 12001, name: 'deploy', status: 'in_progress' }],
          };
        }
        throw new Error(`Unexpected ghJson: ${query}`);
      },
      ghSend: (method, path, payload) => {
        sent.push({ method, path, payload });
        if (path === `repos/${REPO}/deployments`) {
          return { id: 1205, sha: SHA_NEW };
        }
        return {};
      },
      git: () => SHA_NEW,
      checkIsAncestor: (a: string, b: string) =>
        a === SHA_LIVE && b === SHA_NEW ? includesLive : false,
      execWrangler: installedWrangler
        ? undefined
        : (args) => wrangler.push(args),
      fetchCloudflareState: async (query) => {
        cfReads.push(query);
        return {
          cfDeployments: [
            {
              id: CF_DEP_NEW,
              createdOn: '2026-12-19T03:01:00Z',
              message: `deployRequestId=${requestId} mode=catch-up targetSha=${SHA_NEW}`,
              versions: [{ versionId: CF_VER_NEW, percentage: 100 }],
            },
          ],
          cfVersions: [{ id: CF_VER_NEW, tag: requestId }],
        };
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      log,
      appendSummary: (lines) => summary.push(...lines),
      now: () => '2026-12-19T03:00:00Z',
    });

    if (installedWrangler) {
      const bin = join(gateDir, 'tools/wrangler/node_modules/.bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, 'wrangler'),
        '#!/bin/sh\nprintf "%s\\n" "$@" >> invocation\n',
        { mode: 0o755 },
      );
      const cwd = process.cwd();
      try {
        process.chdir(root);
        vi.stubEnv('PATH', '');
        await cli.cmdDeploy();
      } finally {
        vi.unstubAllEnvs();
        process.chdir(cwd);
      }
      wrangler.push(
        readFileSync(join(root, 'invocation'), 'utf8').trimEnd().split('\n'),
      );
    } else {
      await cli.cmdDeploy();
    }
    return {
      outputs,
      sent,
      wrangler,
      cfReads,
      summary: summary.join('\n'),
      logs: log.mock.calls,
      gateDir,
      bundleDir,
    };
  }

  it('executes the Wrangler installed by the deployment workflow', async () => {
    const { wrangler, gateDir, bundleDir, outputs, logs } = await deploy({
      installedWrangler: true,
    });
    expect(wrangler).toEqual([
      [
        'deploy',
        '--config',
        join(gateDir, 'wrangler.jsonc'),
        '--assets',
        join(bundleDir, 'dist'),
        '--tag',
        'catchup-1200-1-333333333333',
        '--message',
        `deployRequestId=catchup-1200-1-333333333333 mode=catch-up targetSha=${SHA_NEW}`,
      ],
    ]);
    expect(outputs.outcome).toBe('success');
    expect(logs).toEqual([]);
  });

  it('rejects rollback mode through the forward deployment command', async () => {
    await expect(
      deploy({
        mode: 'rollback',
        before: makeHoldIssueResponse('OPEN'),
        expectedHold: 'open:99:initial',
      }),
    ).rejects.toThrow('未対応の DEPLOY_MODE です: rollback');
  });

  it.each([false, null])(
    'requires proven live ancestry after approval (%j)',
    async (includesLive) => {
      const result = await deploy({ includesLive });
      expect(result.outputs).toEqual({ outcome: 'aborted' });
      expect(result.summary).toContain('MANUAL_TARGET_NOT_FORWARD');
      expect(result.logs).toEqual([
        ['[deploy] outcome=aborted reason=MANUAL_TARGET_NOT_FORWARD'],
      ]);
      expect(result.sent).toEqual([]);
      expect(result.wrangler).toEqual([]);
      expect(result.cfReads).toEqual([]);
    },
  );

  it.each([SHA_PREV, ''])(
    'records the latest live SHA and preserves the selected base when supplied (%s)',
    async (baseSha) => {
      const { outputs, sent, wrangler, cfReads } = await deploy({ baseSha });
      expect(outputs.outcome).toBe('success');
      expect(wrangler).toHaveLength(1);
      expect(cfReads).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        method: 'POST',
        path: `repos/${REPO}/deployments`,
        payload: {
          payload: {
            deployMode: 'catch-up',
            baseDeployedSha: SHA_LIVE,
            candidateBaseDeployedSha: baseSha || SHA_LIVE,
          },
        },
      });
    },
  );

  function withReleaseTimelineCount(totalCount: unknown) {
    const response = makeHoldIssueResponse('RELEASED');
    Object.assign(response.data.repository.issue?.timelineItems ?? {}, {
      totalCount,
    });
    return response;
  }

  it('accepts only the latest ClosedEvent from multiple previous closes', async () => {
    const response = withReleaseTimelineCount(2);
    const result = await deploy({ before: response, after: response });
    expect(result.outputs.outcome).toBe('success');
    expect(result.wrangler).toHaveLength(1);
  });

  const excessiveNodes = withReleaseTimelineCount(2);
  const excessiveTimeline = excessiveNodes.data.repository.issue?.timelineItems;
  if (excessiveTimeline) {
    Object.assign(excessiveTimeline, {
      nodes: [
        {
          id: 'CE_OLD',
          actor: { login: 'rymetry' },
          createdAt: '2026-12-18T23:00:00Z',
          closer: null,
        },
        ...excessiveTimeline.nodes,
      ],
    });
  }
  const blocked = [
    {
      state: excessiveNodes,
      reason: 'HOLD_ISSUE_UNAVAILABLE',
    },
    {
      state: { ...released, errors: [{ message: 'Partial GraphQL result' }] },
      reason: 'HOLD_ISSUE_UNAVAILABLE',
    },
    {
      state: withReleaseTimelineCount(0),
      reason: 'HOLD_ISSUE_UNAVAILABLE',
    },
    {
      state: withReleaseTimelineCount(undefined),
      reason: 'HOLD_ISSUE_UNAVAILABLE',
    },
    {
      state: makeHoldIssueResponse('MISSING_CLOSER'),
      reason: 'HOLD_CLOSED_UNTRUSTED',
    },
    { state: makeHoldIssueResponse('OPEN'), reason: 'HOLD_OPEN' },
    {
      state: makeHoldIssueResponse('CLOSED_UNTRUSTED'),
      reason: 'HOLD_CLOSED_UNTRUSTED',
    },
    {
      state: makeHoldIssueResponse('UNAVAILABLE'),
      reason: 'HOLD_ISSUE_UNAVAILABLE',
    },
    {
      state: makeHoldIssueResponse('RELEASED', 'CE_HOLD_11'),
      reason: 'HOLD_EVENT_ID_MISMATCH',
    },
  ];

  it('refuses a released issue without the selected hold event ID', async () => {
    const result = await deploy({ expectedHold: '' });
    expect(result.outputs).toEqual({ outcome: 'aborted' });
    expect(result.summary).toContain('HOLD_EVENT_ID_MISMATCH');
    expect(result.sent).toEqual([]);
    expect(result.wrangler).toEqual([]);
    expect(result.cfReads).toEqual([]);
  });
  it.each(blocked)(
    'aborts before claiming a deployment on $reason',
    async (test) => {
      const result = await deploy({ before: test.state });
      expect(result.logs).toEqual([
        [`[deploy] outcome=aborted reason=${test.reason}`],
      ]);
      expect(result.outputs).toEqual({ outcome: 'aborted' });
      expect(result.summary).toContain(test.reason);
      expect(result.sent).toEqual([]);
      expect(result.wrangler).toEqual([]);
      expect(result.cfReads).toEqual([]);
    },
  );

  it.each(blocked)(
    'marks the queued claim as failed before dispatch on $reason',
    async ({ state, reason }) => {
      const result = await deploy({ after: state });
      expect(result.logs).toEqual([
        [`[deploy] outcome=aborted reason=${reason}`],
      ]);
      expect(result.outputs).toEqual({ outcome: 'aborted' });
      expect(result.summary).toContain(reason);
      expect(result.sent).toEqual([
        {
          method: 'POST',
          path: `repos/${REPO}/deployments`,
          payload: expect.objectContaining({ ref: SHA_NEW }),
        },
        {
          method: 'POST',
          path: `repos/${REPO}/deployments/1205/statuses`,
          payload: {
            state: 'queued',
            auto_inactive: false,
            description: 'v1 phase=pre-fence',
          },
        },
        {
          method: 'POST',
          path: `repos/${REPO}/deployments/1205/statuses`,
          payload: {
            state: 'failure',
            auto_inactive: false,
            description: 'ABORTED_BY_CONCURRENT_HOLD',
          },
        },
      ]);
      expect(result.wrangler).toEqual([]);
      expect(result.cfReads).toEqual([]);
    },
  );
});

describe('Initial production baseline', () => {
  const deployedAt = '2024-02-29T12:00:00Z';
  const latest = {
    id: CF_DEP_LIVE,
    createdOn: deployedAt,
    message: null,
    versions: [{ versionId: CF_VER_LIVE, percentage: 100 }],
  };
  function seed({
    input = {},
    records = [] as ReturnType<typeof makeGraphqlDeploymentNode>[],
    deployments = [latest],
    publicSha = SHA_LIVE,
    failStatus = false,
    createdId = 999,
    runStatus = 'completed',
    runError = undefined as Error | undefined,
    restStatuses = undefined as unknown,
    fetchImpl = (async () =>
      makeJsonResponse({ sha: publicSha })) as typeof fetch,
  } = {}) {
    const sent: Array<{ path: string; payload: unknown }> = [];
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    const cli = createDeployProductionCli({
      env: {
        GH_REPO: REPO,
        GITHUB_RUN_ID: '700',
        TARGET_SHA: SHA_LIVE,
        CF_DEPLOYED_AT: deployedAt,
        CF_VERSION_ID: CF_VER_LIVE,
        CF_DEPLOYMENT_ID: CF_DEP_LIVE,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        SITE_URL: 'https://example.test',
        ...input,
      },
      ghJson: (args) => {
        const url = args[1];
        if (url === 'graphql') return makeDeploymentsGraphqlResponse(records);
        if (url === `repos/${REPO}/actions/runs/700`) {
          if (runError) throw runError;
          return { id: 700, status: runStatus };
        }
        const deployment = records.find((record) =>
          url.startsWith(
            `repos/${REPO}/deployments/${record.databaseId}/statuses?`,
          ),
        );
        if (!deployment) throw new Error(`Unexpected request: ${url}`);
        if (restStatuses !== undefined) return restStatuses;
        const status = deployment.latestStatus;
        return status
          ? [
              {
                state: status.state.toLowerCase(),
                description: status.description,
              },
            ]
          : [];
      },
      ghSend: (_m, path, payload) => {
        sent.push({ path, payload });
        if (path.endsWith('/statuses') && failStatus) {
          throw new Error('temporary status API failure');
        }
        return { id: createdId, sha: SHA_LIVE };
      },
      fetchImpl,
      fetchCloudflareState: async () => ({
        cfDeployments: deployments,
        cfVersions: [{ id: CF_VER_LIVE, tag: null }],
      }),
      writeOutputs: (out) => Object.assign(outputs, out),
      appendSummary: (lines) => summary.push(...lines),
      now: () => '2026-12-19T05:00:00Z',
    });
    return { cli, sent, outputs, summary };
  }
  it('records only verified latest deployment and SHA as initial baseline', async () => {
    const { cli, sent, outputs } = seed({
      deployments: [
        latest,
        { ...latest, id: CF_DEP_PREV, createdOn: '2024-02-28T12:00:00Z' },
      ],
    });
    await cli.cmdSeedBaseline();
    expect(outputs).toEqual({ outcome: 'baseline_seeded' });
    expect(sent).toHaveLength(2);
    expect(sent[0].payload).toMatchObject({
      ref: SHA_LIVE,
      payload: {
        deployMode: 'baseline',
        sourceRunId: 700,
        notifyPostDeploy: false,
        cfDeployedAt: deployedAt,
      },
    });
    expect(sent[1]).toEqual({
      path: `repos/${REPO}/deployments/999/statuses`,
      payload: {
        state: 'success',
        auto_inactive: false,
        description: `v1 at=${deployedAt} ver=${CF_VER_LIVE} dep=${CF_DEP_LIVE}`,
      },
    });
  });
  async function interruptedBaseline(options: Parameters<typeof seed>[0] = {}) {
    const { cli, sent } = seed({ ...options, failStatus: true });
    await expect(cli.cmdSeedBaseline()).rejects.toThrow(
      'temporary status API failure',
    );
    const record = {
      ...makeGraphqlDeploymentNode({
        databaseId: options.createdId ?? 999,
        sha: SHA_LIVE,
        latestState: null,
      }),
      payload: JSON.stringify(
        (sent[0].payload as { payload: unknown }).payload,
      ),
    };
    expect(sent).toHaveLength(2);
    return { record, expectedStatus: sent[1] };
  }

  const reconcileInput = {
    TARGET_DEPLOYMENT_ID: '999',
    DEPLOY_REASON: '実行元終了後に登録未成立を確認。稼働版が変わったため再登録',
    GITHUB_RUN_ID: '701',
  };
  const changed = {
    deployments: [
      { ...latest, id: CF_DEP_NEW, createdOn: '2024-03-01T12:00:00Z' },
    ],
    publicSha: SHA_NEW,
  };
  it('retries after two manual failures, completes the third claim once and derives only the success', async () => {
    const records: ReturnType<typeof makeGraphqlDeploymentNode>[] = [];
    for (const id of [999, 1000]) {
      const { record } = await interruptedBaseline({ records, createdId: id });
      const clear = seed({
        ...changed,
        records: [record, ...records],
        input: { ...reconcileInput, TARGET_DEPLOYMENT_ID: String(id) },
      });
      await clear.cli.cmdReconcile();
      expect(clear.outputs).toEqual({ outcome: 'cleared' });
      const description = 'v1 reconciled=baseline-not-registered run=701';
      expect(clear.sent).toEqual([
        {
          path: `repos/${REPO}/deployments/${id}/statuses`,
          payload: { state: 'failure', auto_inactive: false, description },
        },
      ]);
      const text = clear.summary.join('\n');
      for (const evidence of [
        `#${id}`,
        '700',
        'completed',
        CF_DEP_NEW,
        SHA_NEW,
        reconcileInput.DEPLOY_REASON,
      ]) {
        expect(text).toContain(evidence);
      }
      records.push({
        ...record,
        latestStatus: {
          state: 'FAILURE',
          description,
          createdAt: record.createdAt,
        },
      });
    }
    const { record, expectedStatus } = await interruptedBaseline({
      records,
      createdId: 1001,
    });
    records.push(record);
    const retry = seed({ records });
    await retry.cli.cmdSeedBaseline();
    expect(retry.sent).toEqual([expectedStatus]);
    const pending = deriveLiveDeploymentState(
      retry.cli.fetchReleaseDeployments(REPO),
    );
    expect(pending.lastDeployed).toBeNull();
    expect(pending.unresolved.map((d) => d.databaseId)).toEqual([1001]);
    record.latestStatus = {
      state: 'SUCCESS',
      description: (expectedStatus.payload as { description: string })
        .description,
      createdAt: record.createdAt,
    };
    const after = deriveLiveDeploymentState(
      retry.cli.fetchReleaseDeployments(REPO),
    );
    expect(after.succeeded?.map((d) => d.databaseId)).toEqual([1001]);
    expect(after.lastDeployed).toMatchObject({
      databaseId: 1001,
      sha: SHA_LIVE,
    });
    const duplicate = seed({ records });
    await expect(duplicate.cli.cmdSeedBaseline()).rejects.toThrow(
      /BASELINE_ALREADY_REGISTERED/,
    );
    expect(duplicate.sent).toEqual([]);
  });

  it.each([
    { input: {} },
    { input: { ...reconcileInput, TARGET_DEPLOYMENT_ID: '998' } },
    { input: { ...reconcileInput, DEPLOY_REASON: ' ' } },
    { runStatus: 'in_progress' },
    { runStatus: 'unknown' },
    { restStatuses: [{ state: 'success' }] },
    { restStatuses: { unavailable: true } },
    { deployments: [] },
    { fetchImpl: async () => makeJsonResponse({}, 503) },
  ])(
    'keeps the baseline unresolved if manual recovery is unproven %j',
    async (invalid) => {
      const { record } = await interruptedBaseline();
      const attempt = seed({
        ...changed,
        records: [record],
        input: reconcileInput,
        ...invalid,
      });
      await expect(attempt.cli.cmdReconcile()).rejects.toThrow(/BASELINE_/);
      expect(attempt.sent).toEqual([]);
    },
  );

  it.each([
    [404, 'BASELINE_SOURCE_RUN_MISSING'],
    [403, 'BASELINE_SOURCE_RUN_UNAVAILABLE'],
    [502, 'BASELINE_SOURCE_RUN_UNAVAILABLE'],
  ] as const)(
    'keeps an unconfirmed baseline on source run HTTP %i',
    async (status, code) => {
      const { record } = await interruptedBaseline();
      const attempt = seed({
        ...changed,
        input: reconcileInput,
        records: [record],
        runError: Object.assign(new Error('gh'), {
          stderr: `gh: private text (HTTP ${status})`,
        }),
      });
      await expect(attempt.cli.cmdReconcile()).rejects.toThrow(
        new RegExp(
          `^${code}: 基準登録 #999 の実行元 run #700 .*HTTP ${status}.*停止を維持`,
        ),
      );
      expect(attempt.sent).toEqual([]);
      expect(attempt.outputs).toEqual({});
    },
  );

  it('never applies automatic pre-dispatch failure recovery to an interrupted seed', async () => {
    const { record } = await interruptedBaseline();
    record.payload = JSON.stringify({
      ...JSON.parse(record.payload),
      sourceRunId: 700,
    });
    const attempt = seed({
      records: [record],
      input: { GITHUB_RUN_ID: '701' },
    });
    await expect(attempt.cli.cmdReconcile()).rejects.toThrow(/BASELINE_/);
    expect(attempt.sent).toEqual([]);
  });

  it('does not overwrite a status that has yet to reach GraphQL', async () => {
    const { record } = await interruptedBaseline();
    const retry = seed({
      records: [record],
      restStatuses: [{ state: 'success' }],
    });
    await expect(retry.cli.cmdSeedBaseline()).rejects.toThrow(
      /BASELINE_ALREADY_REGISTERED/,
    );
    expect(retry.sent).toEqual([]);
  });

  it.each([
    { schema: 'unknown' },
    { sourceRunId: null },
    { sourceRunId: 0 },
    { claimedAt: 'bad' },
    { claimedAt: 'bad', cfDeployedAt: '1970-01-01T00:00:00Z' },
    { claimedAt: '2024-02-29T11:59:59Z' },
    { baseDeployedSha: SHA_PREV },
    { preReleaseDecision: '公開可能' },
    { legacyBaselineBuildId: 'orphan' },
    { legacyBuildInfoEvidence: 'http-404' },
    { reason: '旧版の記録が混入' },
    { targetSha: SHA_NEW },
    { cfDeployedAt: 'bad' },
    { cfVersionId: '' },
    { cfVersionId: 21 },
    { cfVersionId: ' v' },
    { cfDeploymentId: 'd ' },
    { notifyPostDeploy: true },
    { deployMode: 'forward' },
    { deployRequestId: 'other' },
    { baselineShaVerification: 'unknown' },
  ])(
    'rejects an invalid prior failure even with a recovery marker %j',
    async (invalid) => {
      const { record } = await interruptedBaseline();
      record.payload = JSON.stringify({
        ...JSON.parse(record.payload),
        ...invalid,
      });
      record.latestStatus = {
        state: 'FAILURE',
        description: 'v1 reconciled=baseline-not-registered run=701',
        createdAt: record.createdAt,
      };
      const retry = seed({ records: [record] });
      await expect(retry.cli.cmdSeedBaseline()).rejects.toThrow(
        /BASELINE_ALREADY_REGISTERED/,
      );
      expect(retry.sent).toEqual([]);
    },
  );

  it('accepts only confirmed failures plus at most one statusless baseline across the history', async () => {
    const { record } = await interruptedBaseline();
    const [pending] = seed({ records: [record] }).cli.fetchReleaseDeployments(
      REPO,
    );
    const failed = {
      ...pending,
      databaseId: 88,
      latestState: 'FAILURE',
      latestDescription: 'v1 reconciled=baseline-not-registered run=701',
      payload: { ...pending.payload, claimedAt: deployedAt },
    };
    expect(selectPendingBaseline([failed, pending])).toEqual(pending);
    const invalid = [
      { ...pending, databaseId: 88 },
      { ...pending, databaseId: 87 },
      { ...failed, databaseId: 0 },
      { ...failed, databaseId: 1.2 },
      { ...failed, environment: 'other' },
      { ...failed, payload: null },
      { ...failed, latestState: 'SUCCESS' },
      { ...failed, latestDescription: null },
      { ...failed, latestDescription: `x${failed.latestDescription}` },
      { ...failed, latestDescription: `${failed.latestDescription}x` },
      {
        ...failed,
        sha: SHA_LIVE.slice(0, 39),
        payload: { ...failed.payload, targetSha: SHA_LIVE.slice(0, 39) },
      },
    ];
    expect(invalid.length).toBeGreaterThan(0);
    for (const item of invalid) {
      expect(() => selectPendingBaseline([pending, item])).toThrow(
        /BASELINE_ALREADY_REGISTERED/,
      );
    }
    expect(() =>
      selectPendingBaseline([{ ...failed, latestState: 'SUCCESS' }]),
    ).toThrow(/BASELINE_ALREADY_REGISTERED/);
    expect(() => selectPendingBaseline([failed, failed])).toThrow(
      /BASELINE_ALREADY_REGISTERED/,
    );
  });

  it('requires legacy evidence for failed attempts before retrying a new baseline', async () => {
    const html = '<html>旧版</html>';
    const { record } = await interruptedBaseline({
      input: legacyInput,
      fetchImpl: async () =>
        new Response(html, { headers: { 'content-type': 'text/html' } }),
    });
    const [pending] = seed({ records: [record] }).cli.fetchReleaseDeployments(
      REPO,
    );
    const failed = {
      ...pending,
      latestState: 'FAILURE',
      latestDescription: 'v1 reconciled=baseline-not-registered run=701',
    };
    expect(selectPendingBaseline([failed])).toBeNull();
    for (const invalid of [
      { baselineShaVerification: 'unknown' },
      { legacyBaselineBuildId: 123 },
      { legacyBaselineBuildId: '.id' },
      { legacyBaselineBuildId: 'id.' },
      { legacyBuildInfoEvidence: 'network' },
      { reason: null },
      { reason: ' ' },
    ]) {
      expect(() =>
        selectPendingBaseline([
          { ...failed, payload: { ...failed.payload, ...invalid } },
        ]),
      ).toThrow(/BASELINE_ALREADY_REGISTERED/);
    }
  });

  it('refuses to resolve multiple interrupted baselines or a mixed release history', async () => {
    const { record } = await interruptedBaseline();
    for (const other of [
      { ...record, databaseId: 1000 },
      makeGraphqlDeploymentNode({ databaseId: 1000, sha: SHA_OTHER }),
    ]) {
      const attempt = seed({
        ...changed,
        records: [record, other],
        input: reconcileInput,
      });
      await expect(attempt.cli.cmdReconcile()).rejects.toThrow(
        /BASELINE_ALREADY_REGISTERED/,
      );
      expect(attempt.sent).toEqual([]);
    }
  });
  it('completes an interrupted baseline registration without creating another deployment', async () => {
    const { record, expectedStatus } = await interruptedBaseline();
    const retry = seed({ records: [record] });
    await retry.cli.cmdSeedBaseline();
    expect(retry.outputs).toEqual({ outcome: 'baseline_seeded' });
    expect(retry.sent).toEqual([expectedStatus]);
  });
  it.each([
    { cfDeploymentId: CF_DEP_PREV },
    { cfVersionId: CF_VER_PREV },
    { cfDeployedAt: '2024-02-29T12:00:01Z' },
    { targetSha: SHA_OTHER },
    { notifyPostDeploy: true },
    { deployMode: 'forward' },
    { baselineShaVerification: 'legacy-build-record' },
  ])(
    'refuses to complete a baseline with different recorded identity %j',
    async (differentIdentity) => {
      const { record } = await interruptedBaseline();
      record.payload = JSON.stringify({
        ...JSON.parse(record.payload),
        ...differentIdentity,
      });
      const retry = seed({ records: [record] });
      await expect(retry.cli.cmdSeedBaseline()).rejects.toThrow(
        /BASELINE_ALREADY_REGISTERED/,
      );
      expect(retry.sent).toEqual([]);
    },
  );
  it('revalidates the latest deployment before completing a baseline', async () => {
    const { record } = await interruptedBaseline();
    const retry = seed({
      records: [record],
      deployments: [
        latest,
        { ...latest, id: CF_DEP_NEW, createdOn: '2024-02-29T12:00:01Z' },
      ],
    });
    await expect(retry.cli.cmdSeedBaseline()).rejects.toThrow(
      /BASELINE_CF_DEPLOYMENT_MISMATCH/,
    );
    expect(retry.sent).toEqual([]);
  });
  it('revalidates the public SHA before completing a baseline', async () => {
    const { record } = await interruptedBaseline();
    const retry = seed({ records: [record], publicSha: SHA_OTHER });
    await expect(retry.cli.cmdSeedBaseline()).rejects.toThrow(
      /BASELINE_PUBLIC_SHA_MISMATCH/,
    );
    expect(retry.sent).toEqual([]);
  });
  it('refuses to complete a baseline when more than one record exists', async () => {
    const { record } = await interruptedBaseline();
    const retry = seed({ records: [record, { ...record, databaseId: 998 }] });
    await expect(retry.cli.cmdSeedBaseline()).rejects.toThrow(
      /BASELINE_ALREADY_REGISTERED/,
    );
    expect(retry.sent).toEqual([]);
  });
  it.each([
    '2026-02-30T12:00:00Z',
    '2026-02-29T12:00:00Z',
    '2026-04-31T00:00:00Z',
  ])('rejects impossible calendar date %s', async (date) => {
    const { cli, sent } = seed({ input: { CF_DEPLOYED_AT: date } });
    await expect(async () => cli.cmdSeedBaseline()).rejects.toThrow(
      /ISO 形式 cf_deployed_at/,
    );
    expect(sent).toEqual([]);
  });
  it.each([
    { input: { CF_DEPLOYED_AT: '2027-12-19T10:00:00Z' } },
    {
      input: { CF_DEPLOYED_AT: '2027-12-19T10:00:00Z' },
      deployments: [{ ...latest, createdOn: '2027-12-19T10:00:00Z' }],
    },
    {
      deployments: [
        latest,
        { ...latest, id: CF_DEP_NEW, createdOn: deployedAt },
      ],
    },
    { input: { CF_DEPLOYED_AT: '2024-02-29T12:00:01Z' } },
    { input: { CF_VERSION_ID: CF_VER_PREV } },
    { input: { CF_DEPLOYMENT_ID: CF_DEP_PREV } },
    {
      deployments: [
        latest,
        { ...latest, id: CF_DEP_NEW, createdOn: '2024-02-29T12:00:01Z' },
      ],
    },
    {
      deployments: [
        { ...latest, versions: [{ versionId: CF_VER_LIVE, percentage: 99 }] },
      ],
    },
    {
      deployments: [
        {
          ...latest,
          versions: [
            { versionId: CF_VER_LIVE, percentage: 100 },
            { versionId: CF_VER_PREV, percentage: 0 },
          ],
        },
      ],
    },
    { deployments: [] },
  ])(
    'rejects mismatched or ambiguous Cloudflare baseline %j',
    async (options) => {
      const { cli, sent } = seed(options);
      await expect(async () => cli.cmdSeedBaseline()).rejects.toThrow(
        /BASELINE_CF_DEPLOYMENT_MISMATCH/,
      );
      expect(sent).toEqual([]);
    },
  );
  it('rejects a different public SHA', async () => {
    const { cli, sent } = seed({ publicSha: SHA_OTHER });
    await expect(async () => cli.cmdSeedBaseline()).rejects.toThrow(
      /BASELINE_PUBLIC_SHA_MISMATCH/,
    );
    expect(sent).toEqual([]);
  });
  const legacyInput = {
    LEGACY_BASELINE_BUILD_ID: 'workers-build-123',
    DEPLOY_REASON: '移行時に稼働 SHA と Cloudflare Version の対応を確認',
    GITHUB_RUN_ID: '801',
  };
  it.each([404, 200])(
    'records the migration evidence only for a missing legacy build-info endpoint (%s)',
    async (status) => {
      const html = '<!doctype html><html><body>Site</body></html>';
      const { cli, sent } = seed({
        input: legacyInput,
        fetchImpl: async () =>
          new Response(html, {
            status,
            headers: { 'content-type': 'text/html' },
          }),
      });
      await cli.cmdSeedBaseline();
      expect(sent[0].payload).toMatchObject({
        payload: {
          baselineShaVerification: 'legacy-build-record',
          legacyBaselineBuildId: 'workers-build-123',
          legacyBuildInfoEvidence: status === 404 ? 'http-404' : 'root-html',
          reason: legacyInput.DEPLOY_REASON,
          sourceRunId: 801,
        },
      });
    },
  );
  it('requires the original build ID and reason when completing a legacy claim', async () => {
    const fetchImpl = async () => new Response('', { status: 404 });
    const { record, expectedStatus } = await interruptedBaseline({
      input: legacyInput,
      fetchImpl,
    });
    for (const different of [
      { LEGACY_BASELINE_BUILD_ID: 'other' },
      { DEPLOY_REASON: '根拠の変更' },
    ]) {
      const retry = seed({
        input: { ...legacyInput, ...different },
        records: [record],
        fetchImpl,
      });
      await expect(retry.cli.cmdSeedBaseline()).rejects.toThrow(
        /BASELINE_ALREADY_REGISTERED/,
      );
      expect(retry.sent).toEqual([]);
    }
    const same = seed({
      input: { ...legacyInput, GITHUB_RUN_ID: '802' },
      records: [record],
      fetchImpl,
    });
    await same.cli.cmdSeedBaseline();
    expect(same.sent).toEqual([expectedStatus]);
  });
  it.each([
    { fetchImpl: async () => new Response('', { status: 404 }), input: {} },
    {
      fetchImpl: async () => new Response('', { status: 404 }),
      input: { ...legacyInput, DEPLOY_REASON: '' },
    },
    {
      fetchImpl: async () => new Response('', { status: 403 }),
      error: /BASELINE_PUBLIC_SHA_UNAVAILABLE: .*HTTP 403/,
      input: legacyInput,
    },
    {
      fetchImpl: async () => {
        throw new Error('network error');
      },
      error: /BASELINE_PUBLIC_SHA_UNAVAILABLE: .*通信失敗/,
      input: legacyInput,
    },
    {
      fetchImpl: async () => new Response('broken json'),
      error: /BASELINE_PUBLIC_SHA_INVALID: .*JSON/,
      input: legacyInput,
    },
    {
      fetchImpl: async () => new Response('', { status: 502 }),
      error: /BASELINE_PUBLIC_SHA_UNAVAILABLE: .*HTTP 502/,
      input: legacyInput,
    },
    {
      fetchImpl: async (url: Parameters<typeof fetch>[0]) =>
        String(url).endsWith('/build-info.json')
          ? new Response('<html>home</html>', {
              headers: { 'content-type': 'text/html' },
            })
          : new Response('', { status: 503 }),
      error: /BASELINE_PUBLIC_SHA_UNAVAILABLE: .*HTTP 503/,
      input: legacyInput,
    },
    {
      fetchImpl: async () => makeJsonResponse({ sha: SHA_OTHER }),
      input: legacyInput,
    },
    {
      fetchImpl: async () => makeJsonResponse({ unknown: true }),
      error: /BASELINE_PUBLIC_SHA_INVALID: .*sha/,
      input: legacyInput,
    },
    {
      fetchImpl: async (url: Parameters<typeof fetch>[0]) =>
        new Response(
          String(url).endsWith('/build-info.json')
            ? '<html>redirecting</html>'
            : '<html>home</html>',
          { headers: { 'content-type': 'text/html' } },
        ),
      input: legacyInput,
      error: /BASELINE_PUBLIC_SHA_INVALID: .*HTML/,
    },
  ])(
    'refuses an unverified or mismatched SHA even with a legacy evidence input: %j',
    async (options) => {
      const { cli, sent } = seed(options);
      await expect(cli.cmdSeedBaseline()).rejects.toThrow(
        options.error ?? /BASELINE_PUBLIC_SHA_MISMATCH/,
      );
      expect(sent).toEqual([]);
    },
  );
  it.each(['SUCCESS', 'QUEUED', 'FAILURE'])(
    'rejects a repeated seed with existing %s record',
    async (latestState) => {
      const { cli, sent } = seed({
        records: [
          makeGraphqlDeploymentNode({
            databaseId: 99,
            sha: SHA_LIVE,
            latestState,
          }),
        ],
      });
      await expect(async () => cli.cmdSeedBaseline()).rejects.toThrow(
        /BASELINE_ALREADY_REGISTERED/,
      );
      expect(sent).toEqual([]);
    },
  );
});

describe('Cloudflare pagination without totals', () => {
  const cf = {
    accountId: 'acc-1',
    apiToken: 'tok-1',
    workerName: 'e2e-zero-to-hero',
  };

  it('reads the observed deployment and version envelopes with different totals', async () => {
    // 隔離 Worker で観測した一覧の違い。Versions には total_pages がない。
    const ids = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ id: String(i + 1) }));
    const requests: string[] = [];
    const cli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const { pathname, search } = new URL(String(url));
        requests.push(pathname.split('/').at(-1) + search);
        return makeJsonResponse(
          pathname.endsWith('/deployments')
            ? {
                success: true,
                result: { deployments: ids(8) },
                result_info: {
                  page: 1,
                  per_page: 10,
                  count: 8,
                  total_count: 8,
                  total_pages: 1,
                },
              }
            : {
                success: true,
                result: { items: ids(5) },
                result_info: {
                  page: 1,
                  per_page: 10,
                  count: 5,
                  total_count: 5,
                },
              },
        );
      },
    });
    const { cfDeployments, cfVersions } = await cli.fetchCloudflareState(cf);
    expect(requests.sort()).toEqual(['deployments', 'versions']);
    expect(cfDeployments.map((x) => x.id)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
    ]);
    expect(cfVersions.map((x) => x.id)).toEqual(['1', '2', '3', '4', '5']);
  });

  it.each(['items', 'deployments'])(
    'refuses conflicting copies of the same %s ID',
    async (field) => {
      const cli = createDeployProductionCli({
        fetchImpl: async (url) => {
          const href = new URL(String(url));
          const name = href.pathname.endsWith('/versions')
            ? 'items'
            : 'deployments';
          const page = Number(href.searchParams.get('page') ?? 1);
          return makeJsonResponse(
            name === field
              ? {
                  success: true,
                  result: {
                    [field]: [
                      {
                        id: 'repeat',
                        annotations: {
                          'workers/tag': `v${page}`,
                          'workers/message': `m${page}`,
                        },
                      },
                    ],
                  },
                  result_info: {
                    page,
                    total_pages: 2,
                    count: 1,
                    total_count: 1,
                  },
                }
              : { success: true, result: { [name]: [] } },
          );
        },
      });
      await expect(cli.fetchCloudflareState(cf)).rejects.toThrow(
        /CLOUDFLARE_PAGINATION_INCOMPLETE.*CONFLICTING_ID/,
      );
    },
  );

  it.each([
    { length: 9, pages: [1] },
    { length: 10, pages: [1, 2] },
    { length: 11, pages: [1, 2] },
  ])(
    'reads $length versions without result_info',
    async ({ length, pages }) => {
      const versions = Array.from({ length }, (_, i) => ({ id: `ver-${i}` }));
      const requested: number[] = [];
      const cli = createDeployProductionCli({
        fetchImpl: async (href) => {
          const url = new URL(String(href));
          if (url.pathname.endsWith('/deployments')) {
            return makeJsonResponse({
              success: true,
              result: { deployments: [] },
            });
          }
          const page = Number(url.searchParams.get('page') ?? 1);
          requested.push(page);
          return makeJsonResponse({
            success: true,
            result: { items: versions.slice((page - 1) * 10, page * 10) },
          });
        },
      });
      const state = await cli.fetchCloudflareState(cf);
      expect(requested).toEqual(pages);
      expect(state.cfVersions).toEqual(
        versions.map(({ id }) => ({ id, tag: null })),
      );
    },
  );

  it('rejects repeated full pages even when deduplication stops increasing the total', async () => {
    const cli = createDeployProductionCli({
      fetchImpl: async (href) => {
        if (String(href).endsWith('/versions')) {
          return makeJsonResponse({ success: true, result: { items: [] } });
        }
        return makeJsonResponse({
          success: true,
          result: { deployments: [{ id: 'a' }, { id: 'b' }] },
          result_info: { per_page: 2 },
        });
      },
    });
    await expect(cli.fetchCloudflareState(cf)).rejects.toThrow(
      /CLOUDFLARE_PAGINATION_INCOMPLETE.*MAX_PAGES_EXCEEDED, page=100, fetched=2/,
    );
  });
});

describe('cross-page Cloudflare pagination completeness for /deployments and /versions', () => {
  it('enforces cross-page result_info presence, omitted-total continuation, monotonic totals, and unique ID counts on /deployments during cmdReconcile', async () => {
    const requestId = 'fwd-1301-1-333333333333';

    const makeUnrelatedDep = (id: string, idx: number) => ({
      id,
      created_on: `2026-12-18T12:${String(idx).padStart(2, '0')}:00Z`,
      annotations: {
        'workers/message': `deployRequestId=fwd-other-${idx} mode=forward targetSha=${SHA_OTHER}`,
      },
      versions: [{ version_id: CF_VER_LIVE, percentage: 100 }],
    });

    const page1MatchDep = {
      id: 'cfdep-p1-match',
      created_on: '2026-12-19T02:02:00Z',
      annotations: {
        'workers/message': `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
      },
      versions: [{ version_id: CF_VER_NEW, percentage: 100 }],
    };

    const page3MatchDep = {
      id: 'cfdep-p3-match',
      created_on: '2026-12-19T02:01:00Z',
      annotations: {
        'workers/message': `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
      },
      versions: [{ version_id: CF_VER_NEW, percentage: 100 }],
    };

    const page1Others = Array.from({ length: 9 }, (_, i) =>
      makeUnrelatedDep(`cfdep-p1-other-${i + 1}`, i + 1),
    );
    const page2Others = Array.from({ length: 10 }, (_, i) =>
      makeUnrelatedDep(`cfdep-p2-other-${i + 1}`, i + 11),
    );

    type DepPaginationCase = {
      name: string;
      preDispatchOnly?: boolean;
      page1ResultInfo?: Record<string, unknown> | null;
      page2ResultInfo?: Record<string, unknown>;
      page2Items?: Array<Record<string, unknown>>;
      page3Items?: Array<Record<string, unknown>>;
      page3ResultInfo?: Record<string, unknown>;
      expectPage3Requested: boolean;
      expectedSummaryToken: string;
      expectedErrorToken: string | null;
    };

    const cases: DepPaginationCase[] = [
      {
        name: 'no-totals-conflict-on-eleventh-deployment',
        page1ResultInfo: { page: 1, per_page: 10, count: 10 },
        page2ResultInfo: { page: 2, per_page: 10, count: 1 },
        page2Items: [page3MatchDep],
        expectPage3Requested: false,
        expectedSummaryToken: 'CONFLICT_MULTIPLE_MATCHES',
        expectedErrorToken: null,
      },
      {
        name: 'no-result-info-conflict-on-eleventh-deployment',
        page1ResultInfo: null,
        page2Items: [page3MatchDep],
        expectPage3Requested: false,
        expectedSummaryToken: 'CONFLICT_MULTIPLE_MATCHES',
        expectedErrorToken: null,
      },
      {
        name: 'no-totals-blocks-pre-dispatch-clear-on-page-two-error',
        preDispatchOnly: true,
        page1ResultInfo: { page: 1, per_page: 10, count: 10 },
        page2ResultInfo: undefined,
        expectPage3Requested: false,
        expectedSummaryToken: 'CF_API_ERROR',
        expectedErrorToken: 'RESULT_INFO_DROPPED',
      },
      {
        name: 'page2-drops-result-info',
        page2ResultInfo: undefined,
        expectPage3Requested: false,
        expectedSummaryToken: 'CF_API_ERROR',
        expectedErrorToken: 'RESULT_INFO_DROPPED',
      },
      {
        name: 'page2-omits-totals-continues-to-page3-conflict',
        page2ResultInfo: { page: 2, per_page: 10, count: 10 },
        page3Items: [page3MatchDep],
        page3ResultInfo: { page: 3, per_page: 10, count: 1 },
        expectPage3Requested: true,
        expectedSummaryToken: 'CONFLICT_MULTIPLE_MATCHES',
        expectedErrorToken: null,
      },
      {
        name: 'page2-omits-totals-page3-shortfall',
        page2ResultInfo: { page: 2, per_page: 10, count: 10 },
        page3Items: [],
        page3ResultInfo: { page: 3, per_page: 10, count: 0 },
        expectPage3Requested: true,
        expectedSummaryToken: 'CF_API_ERROR',
        expectedErrorToken: 'TOTAL_COUNT_MISMATCH',
      },
      {
        name: 'page2-shrinks-total-pages-and-count',
        page2ResultInfo: {
          page: 2,
          per_page: 10,
          count: 10,
          total_pages: 2,
          total_count: 20,
        },
        expectPage3Requested: false,
        expectedSummaryToken: 'CF_API_ERROR',
        expectedErrorToken: 'TOTAL_PAGES_SHRANK',
      },
      {
        name: 'page2-shrinks-total-count-only',
        page2ResultInfo: {
          page: 2,
          per_page: 10,
          count: 10,
          total_pages: 3,
          total_count: 20,
        },
        expectPage3Requested: false,
        expectedSummaryToken: 'CF_API_ERROR',
        expectedErrorToken: 'TOTAL_COUNT_SHRANK',
      },
      {
        name: 'page2-contains-idless-filler-item-failing-unique-id-count',
        page2ResultInfo: {
          page: 2,
          per_page: 10,
          count: 10,
          total_pages: 3,
          total_count: 21,
        },
        page2Items: [
          ...page2Others.slice(0, 9),
          {
            id: '   ',
            created_on: '2026-12-18T12:59:00Z',
            annotations: { 'workers/message': 'deployRequestId=filler' },
            versions: [{ version_id: CF_VER_LIVE, percentage: 100 }],
          },
        ],
        page3Items: [page3MatchDep],
        page3ResultInfo: {
          page: 3,
          per_page: 10,
          count: 1,
          total_pages: 3,
          total_count: 21,
        },
        expectPage3Requested: true,
        expectedSummaryToken: 'CF_API_ERROR',
        expectedErrorToken: 'TOTAL_COUNT_MISMATCH',
      },
      {
        name: 'pre-dispatch-refuses-not-deployed-clear-when-page2-drops-result-info',
        preDispatchOnly: true,
        page2ResultInfo: undefined,
        expectPage3Requested: false,
        expectedSummaryToken: 'CF_API_ERROR',
        expectedErrorToken: 'RESULT_INFO_DROPPED',
      },
    ];
    expect(cases.length).toBeGreaterThan(0);

    for (const tc of cases) {
      const sent: Array<{ path: string; payload: unknown }> = [];
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      const errors: string[] = [];
      const requestedUrls: string[] = [];

      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          CLOUDFLARE_ACCOUNT_ID: 'acc-1',
          CLOUDFLARE_API_TOKEN: 'tok-1',
          GITHUB_RUN_ID: '1301',
        },
        ghJson: (args) => {
          if (args[1] === 'graphql') {
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({
                databaseId: 1301,
                sha: SHA_NEW,
                deployRequestId: requestId,
                latestState: tc.preDispatchOnly ? 'QUEUED' : 'IN_PROGRESS',
                latestDescription: tc.preDispatchOnly
                  ? `v1 phase=${PHASE_PRE_FENCE}`
                  : `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
                claimedAt: '2026-12-19T02:00:00Z',
                sourceRunId: 1301,
              }),
            ]);
          }
          const url = args[1] ?? '';
          if (
            url ===
            `repos/${REPO}/deployments/1301/statuses?per_page=100&page=1`
          ) {
            return tc.preDispatchOnly
              ? [
                  {
                    state: 'queued',
                    description: `v1 phase=${PHASE_PRE_FENCE}`,
                  },
                ]
              : [
                  {
                    state: 'in_progress',
                    description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
                  },
                ];
          }
          if (url === `repos/${REPO}/actions/runs/1301`) {
            return { id: 1301, status: 'completed' };
          }
          throw new Error(`Unexpected ghJson: ${url}`);
        },
        ghSend: (_m, path, payload) => {
          sent.push({ path, payload });
          return {};
        },
        fetchImpl: async (url) => {
          const href = String(url);
          requestedUrls.push(href);
          const parsedUrl = new URL(href);
          if (parsedUrl.pathname.endsWith('/deployments')) {
            const page = parsedUrl.searchParams.get('page');
            if (page === null || page === '1') {
              const p1Items = tc.preDispatchOnly
                ? [makeUnrelatedDep('cfdep-p1-other-0', 0), ...page1Others]
                : [page1MatchDep, ...page1Others];
              return makeJsonResponse({
                success: true,
                result: { deployments: p1Items },
                result_info:
                  tc.page1ResultInfo === null
                    ? undefined
                    : (tc.page1ResultInfo ?? {
                        page: 1,
                        per_page: 10,
                        count: 10,
                        total_pages: 3,
                        total_count: 21,
                      }),
              });
            }
            if (page === '2') {
              const body: Record<string, unknown> = {
                success: true,
                result: { deployments: tc.page2Items ?? page2Others },
              };
              if (tc.page2ResultInfo !== undefined) {
                body.result_info = tc.page2ResultInfo;
              }
              return makeJsonResponse(body);
            }
            if (page === '3') {
              const body: Record<string, unknown> = {
                success: true,
                result: { deployments: tc.page3Items ?? [page3MatchDep] },
              };
              if (tc.page3ResultInfo !== undefined) {
                body.result_info = tc.page3ResultInfo;
              }
              return makeJsonResponse(body);
            }
          }
          if (parsedUrl.pathname.endsWith('/versions')) {
            return makeJsonResponse({
              success: true,
              result: {
                items: [
                  { id: CF_VER_NEW, annotations: { 'workers/tag': requestId } },
                  {
                    id: CF_VER_LIVE,
                    annotations: { 'workers/tag': 'fwd-live' },
                  },
                ],
              },
              result_info: {
                page: 1,
                per_page: 10,
                count: 2,
                total_pages: 1,
                total_count: 2,
              },
            });
          }
          throw new Error(`Unexpected fetch URL (${tc.name}): ${href}`);
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: (lines) => summary.push(...lines),
        errorLog: (msg) => errors.push(String(msg)),
      });

      await expect(cli.cmdReconcile(), tc.name).rejects.toThrow(
        /1 件残っている/,
      );
      expect(sent, tc.name).toEqual([]);
      expect(outputs.outcome, tc.name).toBe('indeterminate');
      expect(
        requestedUrls.some(
          (u) =>
            new URL(u).pathname.endsWith('/deployments') &&
            new URL(u).searchParams.get('page') === '3',
        ),
        tc.name,
      ).toBe(tc.expectPage3Requested);
      expect(summary.join('\n'), tc.name).toContain(tc.expectedSummaryToken);
      if (tc.expectedErrorToken !== null) {
        expect(errors.join('\n'), tc.name).toContain(
          'CLOUDFLARE_PAGINATION_INCOMPLETE',
        );
        expect(errors.join('\n'), tc.name).toContain(tc.expectedErrorToken);
      } else {
        expect(errors, tc.name).toEqual([]);
      }
    }
  });

  it('enforces the same 3-page / 21-item pagination monotonicity, omitted-total continuation, and unique ID count on /versions', async () => {
    const requestId = 'fwd-1302-1-333333333333';
    const targetVerId = 'ver-p3-target-21';

    const page1Vers = Array.from({ length: 10 }, (_, i) => ({
      id: `ver-p1-${i + 1}`,
      annotations: { 'workers/tag': `other-p1-${i + 1}` },
    }));
    const page2Vers = Array.from({ length: 10 }, (_, i) => ({
      id: `ver-p2-${i + 1}`,
      annotations: { 'workers/tag': `other-p2-${i + 1}` },
    }));
    const page3TargetVer = {
      id: targetVerId,
      annotations: { 'workers/tag': requestId },
    };

    type VerPaginationCase = {
      name: string;
      page2ResultInfo?: Record<string, unknown>;
      page2Items?: Array<Record<string, unknown>>;
      page3Items?: Array<Record<string, unknown>>;
      page3ResultInfo?: Record<string, unknown>;
      expectPage3Requested: boolean;
      expectSuccess: boolean;
      expectedErrorToken: string | null;
    };

    const cases: VerPaginationCase[] = [
      {
        name: 'versions-page2-drops-result-info',
        page2ResultInfo: undefined,
        expectPage3Requested: false,
        expectSuccess: false,
        expectedErrorToken: 'RESULT_INFO_DROPPED',
      },
      {
        name: 'versions-page2-omits-totals-continues-to-page3-and-resolves',
        page2ResultInfo: { page: 2, per_page: 10, count: 10 },
        page3Items: [page3TargetVer],
        page3ResultInfo: { page: 3, per_page: 10, count: 1 },
        expectPage3Requested: true,
        expectSuccess: true,
        expectedErrorToken: null,
      },
      {
        name: 'versions-page2-omits-totals-page3-shortfall',
        page2ResultInfo: { page: 2, per_page: 10, count: 10 },
        page3Items: [],
        page3ResultInfo: { page: 3, per_page: 10, count: 0 },
        expectPage3Requested: true,
        expectSuccess: false,
        expectedErrorToken: 'TOTAL_COUNT_MISMATCH',
      },
      {
        name: 'versions-page2-shrinks-total-pages-and-count',
        page2ResultInfo: {
          page: 2,
          per_page: 10,
          count: 10,
          total_pages: 2,
          total_count: 20,
        },
        expectPage3Requested: false,
        expectSuccess: false,
        expectedErrorToken: 'TOTAL_PAGES_SHRANK',
      },
      {
        name: 'versions-page2-shrinks-total-count-only',
        page2ResultInfo: {
          page: 2,
          per_page: 10,
          count: 10,
          total_pages: 3,
          total_count: 20,
        },
        expectPage3Requested: false,
        expectSuccess: false,
        expectedErrorToken: 'TOTAL_COUNT_SHRANK',
      },
      {
        name: 'versions-page2-contains-idless-filler-item',
        page2ResultInfo: {
          page: 2,
          per_page: 10,
          count: 10,
          total_pages: 3,
          total_count: 21,
        },
        page2Items: [
          ...page2Vers.slice(0, 9),
          { annotations: { 'workers/tag': 'filler-no-id' } },
        ],
        page3Items: [page3TargetVer],
        page3ResultInfo: {
          page: 3,
          per_page: 10,
          count: 1,
          total_pages: 3,
          total_count: 21,
        },
        expectPage3Requested: true,
        expectSuccess: false,
        expectedErrorToken: 'TOTAL_COUNT_MISMATCH',
      },
    ];
    expect(cases.length).toBeGreaterThan(0);

    for (const tc of cases) {
      const sent: Array<{ path: string; payload: unknown }> = [];
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      const errors: string[] = [];
      const requestedUrls: string[] = [];

      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          CLOUDFLARE_ACCOUNT_ID: 'acc-1',
          CLOUDFLARE_API_TOKEN: 'tok-1',
          GITHUB_RUN_ID: '1302',
        },
        ghJson: (args) => {
          if (args[1] === 'graphql') {
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({
                databaseId: 1302,
                sha: SHA_NEW,
                deployRequestId: requestId,
                latestState: 'IN_PROGRESS',
                latestDescription: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
                claimedAt: '2026-12-19T02:00:00Z',
                sourceRunId: 1302,
              }),
            ]);
          }
          const url = args[1] ?? '';
          if (
            url ===
            `repos/${REPO}/deployments/1302/statuses?per_page=100&page=1`
          ) {
            return [
              {
                state: 'in_progress',
                description: `v1 phase=${PHASE_CF_DISPATCH_STARTED}`,
              },
            ];
          }
          if (url === `repos/${REPO}/actions/runs/1302`) {
            return { id: 1302, status: 'completed' };
          }
          throw new Error(`Unexpected ghJson: ${url}`);
        },
        ghSend: (_m, path, payload) => {
          sent.push({ path, payload });
          return {};
        },
        fetchImpl: async (url) => {
          const href = String(url);
          requestedUrls.push(href);
          const parsedUrl = new URL(href);
          if (parsedUrl.pathname.endsWith('/deployments')) {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-ver-p3-check',
                    created_on: '2026-12-19T02:01:00Z',
                    annotations: {
                      'workers/message': `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
                    },
                    versions: [{ version_id: targetVerId, percentage: 100 }],
                  },
                ],
              },
              result_info: {
                page: 1,
                per_page: 10,
                count: 1,
                total_pages: 1,
                total_count: 1,
              },
            });
          }
          if (parsedUrl.pathname.endsWith('/versions')) {
            const page = parsedUrl.searchParams.get('page');
            if (page === null || page === '1') {
              return makeJsonResponse({
                success: true,
                result: { items: page1Vers },
                result_info: {
                  page: 1,
                  per_page: 10,
                  count: 10,
                  total_pages: 3,
                  total_count: 21,
                },
              });
            }
            if (page === '2') {
              const body: Record<string, unknown> = {
                success: true,
                result: { items: tc.page2Items ?? page2Vers },
              };
              if (tc.page2ResultInfo !== undefined) {
                body.result_info = tc.page2ResultInfo;
              }
              return makeJsonResponse(body);
            }
            if (page === '3') {
              const body: Record<string, unknown> = {
                success: true,
                result: { items: tc.page3Items ?? [page3TargetVer] },
              };
              if (tc.page3ResultInfo !== undefined) {
                body.result_info = tc.page3ResultInfo;
              }
              return makeJsonResponse(body);
            }
          }
          throw new Error(`Unexpected fetch URL (${tc.name}): ${href}`);
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: (lines) => summary.push(...lines),
        errorLog: (msg) => errors.push(String(msg)),
      });

      if (tc.expectSuccess) {
        await cli.cmdReconcile();
        expect(outputs.outcome, tc.name).toBe('success');
        expect(
          requestedUrls.some(
            (u) =>
              new URL(u).pathname.endsWith('/versions') &&
              new URL(u).searchParams.get('page') === '3',
          ),
          tc.name,
        ).toBe(true);
        expect(
          requestedUrls.some((u) =>
            new URL(u).pathname.endsWith(`/versions/${targetVerId}`),
          ),
          tc.name,
        ).toBe(false);
        expect(sent, tc.name).toEqual([
          {
            path: `repos/${REPO}/deployments/1302/statuses`,
            payload: {
              state: 'success',
              auto_inactive: false,
              description: formatSuccessStatusDescription({
                cfDeployedAt: '2026-12-19T02:01:00Z',
                cfVersionId: targetVerId,
                cfDeploymentId: 'cfdep-ver-p3-check',
              }),
            },
          },
        ]);
        expect(errors, tc.name).toEqual([]);
      } else {
        await expect(cli.cmdReconcile(), tc.name).rejects.toThrow(
          /1 件残っている/,
        );
        expect(sent, tc.name).toEqual([]);
        expect(outputs.outcome, tc.name).toBe('indeterminate');
        expect(
          requestedUrls.some(
            (u) =>
              new URL(u).pathname.endsWith('/versions') &&
              new URL(u).searchParams.get('page') === '3',
          ),
          tc.name,
        ).toBe(tc.expectPage3Requested);
        expect(summary.join('\n'), tc.name).toContain('CF_API_ERROR');
        expect(errors.join('\n'), tc.name).toContain(
          'CLOUDFLARE_PAGINATION_INCOMPLETE',
        );
        if (tc.expectedErrorToken !== null) {
          expect(errors.join('\n'), tc.name).toContain(tc.expectedErrorToken);
        }
      }
    }
  });

  it('fails closed with TOTAL_PAGES_MISMATCH when cursor pagination ends before expectedTotalPages', async () => {
    const cli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          const cursor = parsedUrl.searchParams.get('cursor');
          if (cursor === null) {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-cur-early-1',
                    created_on: '2026-12-19T02:02:00Z',
                    annotations: {},
                    versions: [],
                  },
                ],
              },
              result_info: {
                cursor: 'cur-2',
                page: 1,
                per_page: 1,
                total_pages: 3,
              },
            });
          }
          if (cursor === 'cur-2') {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-cur-early-2',
                    created_on: '2026-12-19T02:01:00Z',
                    annotations: {},
                    versions: [],
                  },
                ],
              },
              result_info: { cursor: '', page: 1, per_page: 1 },
            });
          }
        }
        return makeJsonResponse({ success: true, result: { items: [] } });
      },
    });

    await expect(
      cli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE.*TOTAL_PAGES_MISMATCH/);

    // Cursor-only page 1 (no totals) followed by page 2 dropping result_info fails closed via hadResultInfo
    const droppedAfterCursorCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          const cursor = parsedUrl.searchParams.get('cursor');
          if (cursor === null) {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-cur-drop-1',
                    created_on: '2026-12-19T02:02:00Z',
                    annotations: {},
                    versions: [],
                  },
                ],
              },
              result_info: { cursor: 'cur-drop-2' },
            });
          }
          if (cursor === 'cur-drop-2') {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-cur-drop-2',
                    created_on: '2026-12-19T02:01:00Z',
                    annotations: {},
                    versions: [],
                  },
                ],
              },
            });
          }
        }
        return makeJsonResponse({ success: true, result: { items: [] } });
      },
    });

    await expect(
      droppedAfterCursorCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE.*RESULT_INFO_DROPPED/);

    // Monotonic total growth from page 1 to page 2 is retained into page 3
    const grownTotalsCli = createDeployProductionCli({
      fetchImpl: async (url) => {
        const parsedUrl = new URL(String(url));
        if (parsedUrl.pathname.endsWith('/deployments')) {
          const page = parsedUrl.searchParams.get('page');
          if (page === null || page === '1') {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-grow-1',
                    created_on: '2026-12-19T02:03:00Z',
                    annotations: {},
                    versions: [],
                  },
                ],
              },
              result_info: {
                page: 1,
                per_page: 1,
                total_pages: 2,
                total_count: 2,
              },
            });
          }
          if (page === '2') {
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  {
                    id: 'cfdep-grow-2',
                    created_on: '2026-12-19T02:02:00Z',
                    annotations: {},
                    versions: [],
                  },
                ],
              },
              result_info: {
                page: 2,
                per_page: 1,
                total_pages: 3,
                total_count: 3,
              },
            });
          }
          if (page === '3') {
            return makeJsonResponse({
              success: true,
              result: { deployments: [] },
              result_info: { page: 3, per_page: 1, count: 0 },
            });
          }
        }
        return makeJsonResponse({ success: true, result: { items: [] } });
      },
    });

    await expect(
      grownTotalsCli.fetchCloudflareState({
        accountId: 'acc-1',
        apiToken: 'tok-1',
        workerName: 'e2e-zero-to-hero',
      }),
    ).rejects.toThrow(/CLOUDFLARE_PAGINATION_INCOMPLETE.*TOTAL_COUNT_MISMATCH/);
  });

  it('rejects result_info.count mismatch and fetchedCount > total_count on both /deployments and /versions without writing success or failure', async () => {
    const targetSha = 'a'.repeat(40);
    const reqId = 'req-p12-mismatch-01';
    const claimedAt = '2026-12-19T10:00:00Z';
    const matchCreatedAt = '2026-12-19T10:01:00Z';
    const targetVerId = 'ver-p12-target';
    const makePageItems = (
      prefix: string,
      n: number,
      extra?: Record<string, unknown>,
    ) => {
      const list = [];
      for (let i = 0; i < n; i += 1) {
        list.push({
          id: `${prefix}-${i + 1}`,
          created_on: '2026-12-19T09:00:00Z',
          versions: [{ version_id: 'ver-other', percentage: 100 }],
          annotations: { 'workers/message': 'other' },
        });
      }
      if (extra) list.push(extra);
      return list;
    };
    const matchDep = (id: string) => ({
      id,
      created_on: matchCreatedAt,
      versions: [{ version_id: targetVerId, percentage: 100 }],
      annotations: { 'workers/message': `deploy_request_id=${reqId}` },
    });

    const cases: Array<{
      name: string;
      phase: string;
      fetchImpl: (url: string | URL | Request) => Promise<Response>;
      expectedErr: RegExp;
    }> = [
      {
        name: 'deployments-page2-count-10-but-9-items',
        phase: PHASE_CF_DISPATCH_STARTED,
        fetchImpl: async (url) => {
          const href = String(url);
          if (href.includes('/deployments')) {
            const page = Number(new URL(href).searchParams.get('page') ?? '1');
            if (page === 1) {
              return makeJsonResponse({
                success: true,
                result: { deployments: makePageItems('d-p1', 10) },
                result_info: {
                  page: 1,
                  per_page: 10,
                  count: 10,
                  total_pages: 3,
                },
              });
            }
            if (page === 2) {
              return makeJsonResponse({
                success: true,
                result: { deployments: makePageItems('d-p2', 9) },
                result_info: {
                  page: 2,
                  per_page: 10,
                  count: 10,
                  total_pages: 3,
                },
              });
            }
            return makeJsonResponse({
              success: true,
              result: { deployments: [matchDep('d-p3-match')] },
              result_info: { page: 3, per_page: 10, count: 1, total_pages: 3 },
            });
          }
          return makeJsonResponse({
            success: true,
            result: {
              items: [
                {
                  id: targetVerId,
                  annotations: { 'workers/tag': targetSha },
                },
              ],
            },
          });
        },
        expectedErr: /result_info\.count \(10\) と配列件数 \(9\)/,
      },
      {
        name: 'deployments-total-count-21-but-22-unique-ids',
        phase: PHASE_CF_DISPATCH_STARTED,
        fetchImpl: async (url) => {
          const href = String(url);
          if (href.includes('/deployments')) {
            const page = Number(new URL(href).searchParams.get('page') ?? '1');
            if (page === 1) {
              return makeJsonResponse({
                success: true,
                result: { deployments: makePageItems('d2-p1', 10) },
                result_info: {
                  page: 1,
                  per_page: 10,
                  count: 10,
                  total_pages: 3,
                  total_count: 21,
                },
              });
            }
            if (page === 2) {
              return makeJsonResponse({
                success: true,
                result: { deployments: makePageItems('d2-p2', 10) },
                result_info: {
                  page: 2,
                  per_page: 10,
                  count: 10,
                  total_pages: 3,
                  total_count: 21,
                },
              });
            }
            return makeJsonResponse({
              success: true,
              result: {
                deployments: [
                  ...makePageItems('d2-p3', 1),
                  matchDep('d2-p3-m'),
                ],
              },
              result_info: {
                page: 3,
                per_page: 10,
                count: 2,
                total_pages: 3,
                total_count: 21,
              },
            });
          }
          return makeJsonResponse({
            success: true,
            result: {
              items: [
                {
                  id: targetVerId,
                  annotations: { 'workers/tag': targetSha },
                },
              ],
            },
          });
        },
        expectedErr: /TOTAL_COUNT_MISMATCH/,
      },
      {
        name: 'versions-total-count-21-but-22-unique-ids-blocks-pre-dispatch-failure-write',
        phase: PHASE_PRE_FENCE,
        fetchImpl: async (url) => {
          const href = String(url);
          if (href.includes('/deployments')) {
            return makeJsonResponse({
              success: true,
              result: { deployments: [] },
              result_info: {
                page: 1,
                per_page: 10,
                count: 0,
                total_pages: 0,
                total_count: 0,
              },
            });
          }
          const page = Number(new URL(href).searchParams.get('page') ?? '1');
          const items = (p: string, n: number) =>
            Array.from({ length: n }, (_, i) => ({
              id: `${p}-${i + 1}`,
              annotations: { 'workers/tag': targetSha },
            }));
          if (page === 1) {
            return makeJsonResponse({
              success: true,
              result: { items: items('v-p1', 10) },
              result_info: {
                page: 1,
                per_page: 10,
                count: 10,
                total_pages: 3,
                total_count: 21,
              },
            });
          }
          if (page === 2) {
            return makeJsonResponse({
              success: true,
              result: { items: items('v-p2', 10) },
              result_info: {
                page: 2,
                per_page: 10,
                count: 10,
                total_pages: 3,
                total_count: 21,
              },
            });
          }
          return makeJsonResponse({
            success: true,
            result: { items: items('v-p3', 2) },
            result_info: {
              page: 3,
              per_page: 10,
              count: 2,
              total_pages: 3,
              total_count: 21,
            },
          });
        },
        expectedErr: /TOTAL_COUNT_MISMATCH/,
      },
    ];

    for (const tc of cases) {
      const sent: Array<{ method: string; path: string; body: unknown }> = [];
      const outputs: Record<string, string> = {};
      const summaries: string[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          CLOUDFLARE_ACCOUNT_ID: 'acc-1',
          CLOUDFLARE_API_TOKEN: 'tok-1',
          RECONCILE_CLEAR_NOT_STARTED:
            tc.phase === PHASE_PRE_FENCE ? 'true' : 'false',
        },
        ghJson: (args) => {
          const joined = args.join(' ');
          if (joined.includes('graphql') && joined.includes('deployments(')) {
            return {
              data: {
                repository: {
                  deployments: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        databaseId: 801,
                        environment: DEPLOY_RECORD_ENVIRONMENT,
                        createdAt: claimedAt,
                        payload: JSON.stringify({
                          schema: DEPLOY_RECORD_SCHEMA,
                          deployRequestId: reqId,
                          targetSha: targetSha,
                          sourceRunId: 500,
                          claimedAt,
                        }),
                        commit: { oid: targetSha },
                        latestStatus: {
                          state: 'IN_PROGRESS',
                          description: `v1 phase=${tc.phase}`,
                          createdAt: claimedAt,
                        },
                      },
                    ],
                  },
                },
              },
            };
          }
          if (joined.includes('deployments/801/statuses')) {
            return [
              { state: 'in_progress', description: `v1 phase=${tc.phase}` },
            ];
          }
          if (joined.includes('actions/runs/500')) {
            return { id: 500, status: 'completed', conclusion: 'failure' };
          }
          throw new Error(`unexpected ghJson: ${joined}`);
        },
        ghSend: (method, path, body) => {
          sent.push({ method, path, body });
          return {};
        },
        fetchImpl: tc.fetchImpl,
        writeOutputs: (o) => Object.assign(outputs, o),
        appendSummary: (lines) => summaries.push(lines.join('\n')),
        errorLog: () => {},
      });

      await expect(
        cli.fetchCloudflareState({
          accountId: 'acc-1',
          apiToken: 'tok-1',
          workerName: 'e2e-zero-to-hero',
        }),
        tc.name,
      ).rejects.toThrow(tc.expectedErr);
      await expect(cli.cmdReconcile(), tc.name).rejects.toThrow(
        /未確定の配信が 1 件残っているため停止を維持します/,
      );
      expect(sent, tc.name).toEqual([]);
      expect(outputs.outcome, tc.name).toBe('indeterminate');
      expect(summaries.join('\n'), tc.name).toContain('CF_API_ERROR');
    }
  });

  it('cmdHoldStatus reports STOP_INDETERMINATE when GitHub Deployments pageInfo hasNextPage=true lacks endCursor or pageInfo is missing', () => {
    const targetSha = 'a'.repeat(40);
    for (const badPageInfo of [{ hasNextPage: true, endCursor: null }, null]) {
      const sent: Array<{ method: string; path: string; body: unknown }> = [];
      const outputs: Record<string, string> = {};
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '77',
          RELEASE_OWNERS: 'rymetry',
          ISSUE_EVENT_ACTION: 'reopened',
        },
        ghJson: (args) => {
          const joined = args.join(' ');
          if (joined.includes('graphql') && joined.includes('issue(number:')) {
            return {
              data: {
                repository: {
                  nameWithOwner: REPO,
                  issue: {
                    number: 77,
                    state: 'OPEN',
                    stateReason: null,
                    author: { login: 'rymetry' },
                    timelineItems: { totalCount: 0, nodes: [] },
                  },
                },
              },
            };
          }
          if (joined.includes('graphql') && joined.includes('deployments(')) {
            return {
              data: {
                repository: {
                  deployments: {
                    pageInfo: badPageInfo,
                    nodes: [
                      {
                        databaseId: 101,
                        environment: DEPLOY_RECORD_ENVIRONMENT,
                        createdAt: '2026-12-19T09:00:00Z',
                        payload: JSON.stringify({
                          schema: DEPLOY_RECORD_SCHEMA,
                          deployRequestId: 'req-done',
                          targetSha: targetSha,
                        }),
                        commit: { oid: targetSha },
                        latestStatus: {
                          state: 'SUCCESS',
                          description:
                            'v1 cf_deployed_at=2026-12-19T09:00:00Z cf_ver=v1 cf_dep=d1',
                          createdAt: '2026-12-19T09:00:05Z',
                        },
                      },
                    ],
                  },
                },
              },
            };
          }
          if (joined.includes('actions/runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`unexpected ghJson: ${joined}`);
        },
        ghSend: (method, path, body) => {
          sent.push({ method, path, body });
          return {};
        },
        writeOutputs: (o) => Object.assign(outputs, o),
        appendSummary: () => {},
        errorLog: () => {},
      });

      cli.cmdHoldStatus();
      expect(sent).toHaveLength(1);
      const commentBody = String(
        (sent[0].body as { body?: string } | null)?.body ?? '',
      );
      expect(commentBody).toContain('STOP_INDETERMINATE');
      expect(commentBody).toContain('STATE_FETCH_ERROR');
      expect(commentBody).not.toContain('STOP_CONFIRMED');
    }
  });
});

describe('Manual early deployment freshness', () => {
  it.each([
    {
      recordedBaseSha: SHA_PREV,
      recordedId: '101',
      currentId: 102,
      mode: 'rollback',
    },
    {
      recordedBaseSha: SHA_PREV,
      recordedId: '102',
      currentId: 102,
      mode: 'forward',
    },
    {
      recordedBaseSha: SHA_LIVE,
      recordedId: '101',
      currentId: 102,
      mode: 'rollback',
    },
    {
      recordedBaseSha: SHA_LIVE,
      recordedId: '',
      currentId: 102,
      mode: 'forward',
    },
  ])(
    'aborts a candidate whose approved live deployment changed: %j',
    async ({ recordedBaseSha, recordedId, currentId, mode }) => {
      const log = vi.fn();
      const requestId = 'early-801-1-333333333333';
      const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
        deployRequestId: requestId,
      });
      const sent: unknown[] = [];
      const wranglerCalls: unknown[] = [];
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
          DEPLOY_REQUEST_ID: requestId,
          BASE_DEPLOYED_SHA: recordedBaseSha,
          BASE_DEPLOYMENT_ID: recordedId,
          EXPECTED_MANIFEST_SHA256: manifestSha256,
          GITHUB_RUN_ID: '801',
          BUNDLE_DIR: bundleDir,
          GATE_DIR: gateDir,
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:'))
            return makeHoldIssueResponse('OPEN');
          if (query.includes('deployments('))
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({
                databaseId: currentId,
                sha: SHA_LIVE,
                deployMode: mode,
              }),
            ]);
          if (query.includes('/actions/runs/801/jobs?'))
            return {
              total_count: 1,
              jobs: [{ id: 8011, name: 'deploy', status: 'in_progress' }],
            };
          throw new Error(`Unexpected ghJson: ${query}`);
        },
        ghSend: (_m, path, payload) => {
          sent.push({ path, payload });
          return { id: 555, sha: SHA_NEW };
        },
        git: () => SHA_NEW,
        checkIsAncestor: () => false,
        execWrangler: (args) => wranglerCalls.push(args),
        fetchCloudflareState: async () => ({
          cfDeployments: [],
          cfVersions: [],
        }),
        writeOutputs: (out) => Object.assign(outputs, out),
        log,
        appendSummary: (lines) => summary.push(...lines),
      });
      await cli.cmdDeploy();
      expect(outputs).toEqual({ outcome: 'aborted' });
      expect(log.mock.calls).toEqual([
        ['[deploy] outcome=aborted reason=STALE_MANUAL_DEPLOYMENT'],
      ]);
      expect(summary.join('\n')).toContain('STALE_MANUAL_DEPLOYMENT');
      expect(sent).toEqual([]);
      expect(wranglerCalls).toEqual([]);
    },
  );
  it.each([true, false])(
    'revalidates the original early-deploy request time on a full retry; stale=%s',
    async (stale) => {
      const outputs: Record<string, string> = {};
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          DEPLOY_MODE: 'early-deploy',
          TARGET_SHA: SHA_NEW,
          DEPLOY_REASON: 'urgent fix',
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          GITHUB_RUN_ID: '801',
          GITHUB_RUN_ATTEMPT: '2',
        },
        ghJson: (args) => {
          const query = args.join(' ');
          if (query.includes('issue(number:'))
            return makeHoldIssueResponse('OPEN');
          if (query.includes('deployments('))
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({
                databaseId: 102,
                sha: SHA_LIVE,
                deployMode: 'rollback',
              }),
            ]);
          if (query.includes('/actions/runs/801'))
            return {
              created_at: stale
                ? '2026-12-19T00:59:59Z'
                : '2026-12-19T01:00:01Z',
            };
          throw new Error(`Unexpected ghJson: ${query}`);
        },
        git: () => SHA_NEW,
        checkIsAncestor: () => true,
        writeOutputs: (out) => Object.assign(outputs, out),
      });
      if (stale) {
        await expect(cli.cmdVerifyAndBuild()).rejects.toThrow(
          /STALE_MANUAL_DEPLOYMENT/,
        );
        expect(outputs).toEqual({});
      } else {
        await cli.cmdVerifyAndBuild();
        expect(outputs.base_deployment_id).toBe('102');
        expect(outputs.should_deploy).toBe('true');
      }
    },
  );
});

describe('Periodic reconciliation alerts', () => {
  it.each(['in-progress', 'completed', 'completed-after-observation'])(
    'recognizes a deployment that begins between public SHA observations (%s)',
    async (phase) => {
      const summary: string[] = [];
      let probes = 0;
      const writes: unknown[] = [];
      const cli = createDeployProductionCli({
        env: { GH_REPO: REPO, SITE_URL: 'https://example.test' },
        ghJson: (args) => {
          const url = args[1];
          if (url === 'graphql') {
            return makeDeploymentsGraphqlResponse([
              makeGraphqlDeploymentNode({
                databaseId: probes >= 2 && phase !== 'in-progress' ? 101 : 100,
                sha:
                  probes >= 2 && phase !== 'in-progress' ? SHA_NEW : SHA_LIVE,
              }),
            ]);
          }
          if (url.includes('/actions/runs?')) {
            const runs =
              probes >= 2 && phase === 'in-progress'
                ? [
                    {
                      id: 801,
                      path: '.github/workflows/deploy-production.yml',
                    },
                  ]
                : [];
            return { total_count: runs.length, workflow_runs: runs };
          }
          if (url.includes('/actions/runs/801/jobs?'))
            return {
              total_count: 1,
              jobs: [{ id: 802, name: 'deploy', status: 'in_progress' }],
            };
          throw new Error(`Unexpected request: ${url}`);
        },
        ghSend: (...args) => {
          writes.push(args);
          return {};
        },
        fetchImpl: async () => {
          probes += 1;
          return makeJsonResponse({
            sha:
              probes === 1
                ? SHA_OTHER
                : phase === 'completed-after-observation'
                  ? SHA_LIVE
                  : SHA_NEW,
          });
        },
        appendSummary: (lines) => summary.push(...lines),
        log: () => {},
      });
      await cli.cmdReadonlyReconcile();
      const text = summary.join('\n');
      expect(text).not.toMatch(/rollback|保留管理 Issue を再オープン/);
      if (phase !== 'completed') expect(text).toContain('再照合');
      else expect(text).toContain(`GitHub 記録の最新稼働 SHA: \`${SHA_NEW}\``);
      expect(writes).toEqual([]);
    },
  );

  it.each(['automatic', 'manual', 'unresolved', 'completed'])(
    'rechecks a mismatch during a deployment without suggesting rollback (%s)',
    async (phase) => {
      const summary: string[] = [];
      const writes: unknown[] = [];
      let reads = 0;
      const cli = createDeployProductionCli({
        env: { GH_REPO: REPO, SITE_URL: 'https://example.test' },
        ghJson: (args) => {
          const url = args[1];
          if (url === 'graphql') {
            reads++;
            const current = makeGraphqlDeploymentNode({
              databaseId: 100,
              sha: SHA_LIVE,
            });
            if (phase === 'completed' && reads > 1)
              return makeDeploymentsGraphqlResponse([
                makeGraphqlDeploymentNode({ databaseId: 101, sha: SHA_NEW }),
              ]);
            if (phase === 'unresolved')
              return makeDeploymentsGraphqlResponse([
                makeGraphqlDeploymentNode({
                  databaseId: 101,
                  sha: SHA_NEW,
                  latestState: 'IN_PROGRESS',
                }),
                current,
              ]);
            return makeDeploymentsGraphqlResponse([current]);
          }
          if (url.includes('/actions/runs?'))
            return {
              total_count: 1,
              workflow_runs: [
                {
                  id: 801,
                  path:
                    phase === 'manual'
                      ? '.github/workflows/deploy-production-manual.yml'
                      : '.github/workflows/deploy-production.yml',
                },
              ],
            };
          if (url.includes('/actions/runs/801/jobs?'))
            return {
              total_count: 1,
              jobs: [
                {
                  id: 802,
                  name: 'deploy',
                  status:
                    phase === 'automatic' || phase === 'manual'
                      ? 'in_progress'
                      : 'completed',
                },
              ],
            };
          throw new Error(`Unexpected request: ${url}`);
        },
        ghSend: (...args) => {
          writes.push(args);
          return {};
        },
        fetchImpl: async () => makeJsonResponse({ sha: SHA_NEW }),
        appendSummary: (lines) => summary.push(...lines),
        log: () => {},
      });
      await cli.cmdReadonlyReconcile();
      const text = summary.join('\n');
      expect(text).not.toMatch(/rollback|保留管理 Issue を再オープン/);
      if (phase === 'completed')
        expect(text).toContain(`GitHub 記録の最新稼働 SHA: \`${SHA_NEW}\``);
      else expect(text).toContain('再照合');
      expect(writes).toEqual([]);
    },
  );
  it.each([
    { publicSha: SHA_LIVE },
    { publicSha: SHA_OTHER },
    { publicSha: SHA_OTHER, unresolved: SHA_NEW },
    { publicSha: SHA_OTHER, unresolved: SHA_NEW, payloadTargetSha: SHA_OTHER },
    { publicSha: SHA_OTHER, unresolved: SHA_OTHER, payloadTargetSha: SHA_NEW },
  ])(
    'reports drift even with an unrelated unresolved deployment (%j)',
    async ({ publicSha, unresolved, payloadTargetSha }) => {
      const summary: string[] = [];
      const writes: unknown[] = [];
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          SITE_URL: 'https://example.test',
        },
        ghJson: (args) => {
          if (args[1].includes('/actions/runs?'))
            return { total_count: 0, workflow_runs: [] };
          return args.join(' ').includes('issue(number:')
            ? makeHoldIssueResponse('OPEN')
            : makeDeploymentsGraphqlResponse([
                makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
                ...(unresolved
                  ? [
                      makeGraphqlDeploymentNode({
                        databaseId: 101,
                        sha: unresolved,
                        payloadTargetSha,
                        latestState: 'IN_PROGRESS',
                        claimedAt: '2026-12-19T01:10:00Z',
                      }),
                    ]
                  : []),
              ]);
        },
        ghSend: (...args) => {
          writes.push(args);
          return {};
        },
        fetchImpl: async () => makeJsonResponse({ sha: publicSha }),
        appendSummary: (lines) => summary.push(...lines),
        log: () => {},
      });
      if (publicSha === SHA_OTHER) {
        await expect(cli.cmdReadonlyReconcile()).rejects.toThrow(
          /LIVE_SHA_DRIFT/,
        );
        expect(summary.join('\n')).toContain('保留管理 Issue を再オープン');
        if (unresolved) {
          expect(summary.join('\n')).toContain('未確定 Deployment (#101)');
          expect(summary.join('\n')).toContain('reconcile');
          expect(summary.join('\n')).not.toContain('rollback');
        } else
          expect(summary.join('\n')).toContain('未確定 Deployment がない場合');
      } else {
        await cli.cmdReadonlyReconcile();
        expect(summary.join('\n')).not.toContain('保留管理 Issue を再オープン');
      }
      expect(writes).toEqual([]);
    },
  );
});

describe('Forward release', () => {
  it.each([
    'success',
    'dependabot-success',
    'dependabot-side-live',
    'dependabot-before-hold-release',
    'dependabot-gap-on-recheck',
    'dependabot-ci-failed',
    'dependabot-pr-changed',
    'dependabot-stale-target',
    'mismatched-candidate-kind',
    'dependabot-advanced',
    'dependabot-advanced-ci-failed',
    'dependabot-advanced-hold',
    'dependabot-advanced-manual',
    'dependabot-advanced-rollback',
    'dependabot-advanced-unknown-ancestry',
    'dependabot-advanced-outside',
    'dependabot-rewound',
    'dependabot-rewound-unverified',
    'missing-kind',
    'merge-mismatch',
    'ci-failed',
    'wrong-run',
    'deleted',
    'lookup-error',
    'history-error',
    'no-comment-history',
    'no-pr-history',
    'unknown-active-deployment',
    'unreadable-active-deployment',
    'changed-comment',
    'no-hash',
    'held-comment',
  ])('rechecks evidence before calling Cloudflare (%s)', async (scenario) => {
    let selected = false;
    const dependency = scenario.startsWith('dependabot-');
    // 新しい候補の CI が失効し、再選定した旧 PR の番号だけが渡された場合も元の成果物は配信できない。
    const staleTarget = scenario === 'dependabot-stale-target';
    const advanced = scenario.startsWith('dependabot-advanced');
    const rewound = scenario.startsWith('dependabot-rewound');
    const sideLive = '7'.repeat(40);
    const sideMerge = '8'.repeat(40);
    const firstHead = '5'.repeat(40);
    const firstTree = '6'.repeat(40);
    const firstBase =
      scenario === 'dependabot-side-live'
        ? sideLive
        : advanced || staleTarget || scenario === 'dependabot-gap-on-recheck'
          ? SHA_PREV
          : SHA_LIVE;
    const lock = (v: string) => ({
      lockfileVersion: '9.0',
      settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
      importers: {
        '.': { dependencies: { astro: { specifier: `^${v}`, version: v } } },
      },
      packages: {
        [`astro@${v}`]: {
          resolution: {
            integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
          },
        },
      },
      snapshots: {},
    });
    const summary: string[] = [];
    const errors: unknown[] = [];
    const evidence = [
      '| 項目 | 内容 |',
      '| --- | --- |',
      `| head SHA | ${SHA_OTHER} |`,
      '| 公開前必須結果 | 合格 |',
      '| 公開前判定 | 公開可能 |',
      'pnpm test OK',
    ].join('\n');
    const runId = 801;
    const pullNumber = 42;
    const requestId = 'fwd-801-1-333333333333';
    const treeSha = 'a'.repeat(40);
    const body = [
      '### 差分検証メモ',
      '| 項目 | 内容 |',
      '| --- | --- |',
      `| 前回配信 SHA | ${SHA_LIVE} |`,
      `| base SHA | ${SHA_LIVE} |`,
      `| head SHA | ${SHA_OTHER} |`,
      '| 保留解除基準 | CE_HOLD_10 |',
      '| 影響範囲と選定理由 | 運用スクリプトのみ |',
      '| 確認結果・証跡リンク | https://github.com/' +
        REPO +
        '/actions/runs/666 と #issuecomment-111 |',
      '| 公開前必須結果 | 合格 |',
      '| 未検証の必須項目と理由 | なし |',
      '| 公開前判定 | 公開可能 |',
    ].join('\n');
    const outputs: Record<string, string> = {};
    const sent: Array<{ path: string; payload: unknown }> = [];
    const wranglerCalls: string[][] = [];
    const built = prepareBundleAndGateDirs({
      targetSha: SHA_NEW,
      deployMode: 'forward',
      deployRequestId: requestId,
    });
    const config = {
      log: vi.fn(),
      errorLog: (error: unknown) => errors.push(error),
      fetchLiveDependabotPrContext: (_repo: string, number: number) => ({
        resolvedTagShas: {},
        pr: {
          number,
          nodeId: `PR_${number}`,
          headRef: 'dependabot/npm_and_yarn/astro-7.4.14',
          autoMerge: null,
          mergeableState: null,
          changedFilesCount: 2,
          baseSha: number === 41 ? SHA_PREV : SHA_LIVE,
          headSha: number === 41 ? firstHead : SHA_OTHER,
          state: 'closed',
          merged: true,
          draft: false,
          baseRef: 'main',
          headRepoFullName: REPO,
          user: { login: 'dependabot[bot]', type: 'Bot' },
          commitsCount: 1,
        },
        commits: [
          {
            sha: number === 41 ? firstHead : SHA_OTHER,
            authorLogin: 'dependabot[bot]',
            authorType: 'Bot',
            committerLogin: 'web-flow',
            verified: true,
            verificationReason: 'valid',
          },
        ],
        changedFiles: ['package.json', 'pnpm-lock.yaml'],
        diffTruncated: false,
        repoFullName: REPO,
        ecosystemData: {
          basePackageJson: { dependencies: { astro: '^7.4.13' } },
          headPackageJson: { dependencies: { astro: '^7.4.14' } },
          baseLockfile: lock('7.4.13'),
          headLockfile: lock('7.4.14'),
        },
      }),
      ghJson: (args: string[]) => {
        const query = args.join(' ');
        if (query.includes('/actions/runs/666')) {
          if (selected && scenario === 'deleted') throw new Error('HTTP 404');
          if (selected && scenario === 'lookup-error')
            throw new Error('private text (HTTP 502)');
          return {
            repository: { full_name: REPO },
            head_sha: SHA_OTHER,
            path: '.github/workflows/ci.yml',
            event:
              selected && scenario === 'wrong-run' ? 'push' : 'pull_request',
            pull_requests: [],
            status: 'completed',
            conclusion: 'success',
          };
        }
        if (query.includes('/issues/comments/111'))
          return {
            node_id: 'C_111',
            issue_url: `https://api.github.com/repos/${REPO}/issues/${pullNumber}`,
          };
        if (
          query.includes('node(id:') &&
          selected &&
          scenario === 'history-error'
        )
          throw new Error('private text (HTTP 403)');
        if (query.includes('node(id:'))
          return {
            data: {
              node: {
                body:
                  selected && scenario === 'changed-comment'
                    ? `${evidence}!`
                    : selected && scenario === 'held-comment'
                      ? evidence.replace('公開可能', '公開保留')
                      : evidence,
                createdAt: '2026-12-19T02:11:00Z',
                lastEditedAt: null,
                author: { login: 'rymetry' },
                editor: null,
                userContentEdits:
                  selected && scenario === 'no-comment-history'
                    ? null
                    : { totalCount: 0, nodes: [] },
              },
            },
          };
        if (query.includes('issue(number:'))
          return makeHoldIssueResponse(
            'RELEASED',
            selected && scenario === 'dependabot-advanced-hold'
              ? 'CE_HOLD_11'
              : 'CE_HOLD_10',
          );
        if (query.includes('deployments(')) {
          const sha =
            !selected || staleTarget || scenario === 'dependabot-gap-on-recheck'
              ? firstBase
              : rewound
                ? SHA_PREV
                : scenario === 'dependabot-advanced-outside'
                  ? SHA_OTHER
                  : SHA_LIVE;
          const current = makeGraphqlDeploymentNode({ databaseId: 100, sha });
          if (
            scenario === 'dependabot-side-live' ||
            (selected && scenario === 'dependabot-advanced-manual')
          ) {
            current.payload = JSON.stringify({
              ...JSON.parse(current.payload),
              deployMode: 'catch-up',
            });
          }
          if (selected && scenario === 'dependabot-advanced-rollback') {
            current.payload = JSON.stringify({
              ...JSON.parse(current.payload),
              deployMode: 'rollback',
              rollbackFromSha: SHA_NEW,
            });
          }
          if (selected && scenario.endsWith('-active-deployment')) {
            const pending = makeGraphqlDeploymentNode({
              databaseId: 101,
              sha: SHA_NEW,
              latestState: 'IN_PROGRESS',
            });
            pending.payload =
              scenario === 'unreadable-active-deployment' ? '{' : '{}';
            return makeDeploymentsGraphqlResponse([pending, current]);
          }
          return makeDeploymentsGraphqlResponse([current]);
        }
        if (query.includes(`/commits/${sideMerge}/pulls?`)) return [];
        if (query.includes(`/commits/${SHA_LIVE}/pulls?`))
          return selected && scenario === 'dependabot-rewound-unverified'
            ? []
            : [
                {
                  merge_commit_sha: SHA_LIVE,
                  base: { ref: 'main', sha: SHA_PREV },
                  head: { sha: firstHead },
                  merged_at: '2026-12-19T02:15:00Z',
                  user: { login: 'dependabot[bot]', type: 'Bot' },
                  number: 41,
                },
              ];
        if (query.includes(`/commits/${SHA_NEW}/pulls?`))
          return [
            {
              merge_commit_sha: SHA_NEW,
              base: { ref: 'main', sha: SHA_LIVE },
              head: { sha: SHA_OTHER },
              merged_at:
                scenario === 'dependabot-before-hold-release'
                  ? '2026-12-19T01:59:59Z'
                  : '2026-12-19T02:20:00Z',
              user: dependency
                ? { login: 'dependabot[bot]', type: 'Bot' }
                : { login: 'rymetry', type: 'User' },
              number:
                selected && scenario === 'dependabot-pr-changed'
                  ? 43
                  : pullNumber,
            },
          ];
        if (query.includes('pullRequest(number:'))
          return {
            data: {
              repository: {
                pullRequest: {
                  number: pullNumber,
                  body,
                  createdAt: '2026-12-19T02:10:00Z',
                  lastEditedAt: null,
                  mergedAt: '2026-12-19T02:20:00Z',
                  mergedBy: { login: 'rymetry' },
                  baseRefOid: SHA_LIVE,
                  headRefOid: SHA_OTHER,
                  mergeCommit: {
                    oid:
                      selected && scenario === 'merge-mismatch'
                        ? SHA_PREV
                        : SHA_NEW,
                  },
                  author: { login: 'rymetry' },
                  editor: null,
                  userContentEdits:
                    selected && scenario === 'no-pr-history'
                      ? { totalCount: 0 }
                      : { totalCount: 0, nodes: [] },
                },
              },
            },
          };
        if (query.includes(`/git/commits/${firstHead}`))
          return { tree: { sha: firstTree } };
        if (query.includes(`/commits/${firstHead}/check-runs?`))
          return {
            total_count: 1,
            check_runs: [
              {
                id: 497,
                name: 'check',
                app: { id: 15368 },
                head_sha: firstHead,
                status: 'completed',
                conclusion: 'success',
              },
            ],
          };
        if (query.includes(`/git/commits/${SHA_OTHER}`))
          return { tree: { sha: treeSha } };
        if (query.includes(`/commits/${SHA_OTHER}/check-runs?`))
          return {
            total_count: 1,
            check_runs: [
              {
                id: 498,
                name: 'check',
                app: { id: 15368 },
                head_sha: SHA_OTHER,
                status: 'completed',
                conclusion:
                  selected && (staleTarget || scenario.endsWith('ci-failed'))
                    ? 'failure'
                    : 'success',
              },
            ],
          };
        if (query.includes(`/actions/runs/${runId}/jobs?`))
          return {
            total_count: 1,
            jobs: [{ id: 8011, name: 'deploy', status: 'in_progress' }],
          };
        throw new Error(`Unexpected ghJson: ${query}`);
      },
      git: (args: string[]) => {
        if (args[0] === 'rev-list') {
          // 手動配信した sideLive は sideMerge の第二親で、第一親の SHA_NEW には含まれない。
          if (args[2] === `${sideLive}..${sideMerge}`)
            return `${sideMerge}\n${SHA_NEW}`;
          if (selected && scenario === 'dependabot-gap-on-recheck')
            return SHA_NEW;
          if (args[2] === `${SHA_PREV}..${SHA_NEW}`)
            return `${SHA_NEW}\n${SHA_LIVE}`;
          if (args[2] === `${SHA_LIVE}..${SHA_NEW}`) return SHA_NEW;
          if (args[2] === `${SHA_OTHER}..${SHA_NEW}`) return SHA_NEW;
        }
        if (args[1] === `${SHA_LIVE}^1`) return SHA_PREV;
        if (args[1] === `${SHA_LIVE}^{tree}`) return firstTree;
        if (args[1] === 'HEAD')
          return scenario === 'dependabot-side-live' ? sideMerge : SHA_NEW;
        if (args[1] === `${SHA_NEW}^1`) return SHA_LIVE;
        if (args[1] === `${SHA_NEW}^{tree}`) return treeSha;
        throw new Error(`Unexpected git: ${args.join(' ')}`);
      },
      checkIsAncestor: (a: string, b: string) => {
        if (
          a === SHA_PREV &&
          b === SHA_LIVE &&
          selected &&
          scenario === 'dependabot-advanced-unknown-ancestry'
        )
          return null;
        return (
          a === b ||
          (a === sideLive && b === sideMerge) ||
          (a === SHA_LIVE && b === SHA_NEW) ||
          (a === SHA_PREV && [SHA_LIVE, SHA_OTHER, SHA_NEW].includes(b)) ||
          (a === SHA_OTHER && b === SHA_NEW)
        );
      },
      ghSend: (_m: string, path: string, payload: unknown) => {
        sent.push({ path, payload });
        return path === `repos/${REPO}/deployments`
          ? { id: 555, sha: SHA_NEW }
          : {};
      },
      writeOutputs: (out: Record<string, string>) =>
        Object.assign(outputs, out),
      appendSummary: (lines: string[]) => summary.push(...lines),
      execWrangler: (args: string[]) => wranglerCalls.push(args),
      fetchCloudflareState: async () => ({
        cfDeployments: [
          {
            id: CF_DEP_NEW,
            createdOn: '2026-12-19T03:01:00Z',
            message: `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
            versions: [{ versionId: CF_VER_NEW, percentage: 100 }],
          },
        ],
        cfVersions: [{ id: CF_VER_NEW, tag: requestId }],
      }),
      now: () => '2026-12-19T03:00:00Z',
    };
    const sharedEnv = {
      GH_REPO: REPO,
      GITHUB_RUN_ID: String(runId),
      RELEASE_HOLD_ISSUE_NUMBER: '99',
      RELEASE_OWNERS: 'rymetry',
    };
    await createDeployProductionCli({
      ...config,
      env: { ...sharedEnv, DEPLOY_MODE: 'auto' },
    }).cmdVerifyAndBuild();
    if (scenario === 'dependabot-before-hold-release') {
      const reason = 'DEPENDABOT_MERGED_BEFORE_HOLD_RELEASE';
      expect(outputs).toEqual({ should_deploy: 'false', skip_reason: reason });
      expect(summary.join('\n')).toContain(reason);
      expect(config.log.mock.calls).toEqual([
        [`[deploy] outcome=skipped reason=${reason}`],
      ]);
      expect(wranglerCalls).toEqual([]);
      expect(sent).toEqual([]);
      return;
    }
    if (scenario === 'dependabot-side-live') {
      expect(outputs).toEqual({
        should_deploy: 'false',
        skip_reason: 'NOT_A_RELEASABLE_PR_COMMIT',
      });
      expect(summary).toContain(
        '- `3333333` (dependabot-pr #42): `DEPENDABOT_RANGE_DISCONTINUITY`',
      );
      expect(config.log.mock.calls).toEqual([
        ['[deploy] outcome=skipped reason=NOT_A_RELEASABLE_PR_COMMIT'],
        ['[deploy] candidate_reason=DEPENDABOT_RANGE_DISCONTINUITY'],
      ]);
      expect(wranglerCalls).toEqual([]);
      expect(sent).toEqual([]);
      return;
    }
    expect(outputs).toMatchObject({
      should_deploy: 'true',
      target_sha: SHA_NEW,
      deploy_mode: 'forward',
      deploy_request_id: requestId,
      pr_number: String(pullNumber),
      candidate_kind: dependency ? 'dependabot-pr' : 'normal-pr',
      base_deployed_sha: firstBase,
      hold_event_id: 'CE_HOLD_10',
      pre_release_decision: '公開可能',
    });
    selected = true;
    const deploy = createDeployProductionCli({
      ...config,
      env: {
        ...sharedEnv,
        CLOUDFLARE_ACCOUNT_ID: 'acc-1',
        CLOUDFLARE_API_TOKEN: 'tok-1',
        TARGET_SHA: outputs.target_sha,
        DEPLOY_MODE: outputs.deploy_mode,
        DEPLOY_REQUEST_ID: outputs.deploy_request_id,
        BASE_DEPLOYED_SHA: outputs.base_deployed_sha,
        EXPECTED_HOLD_EVENT_ID: outputs.hold_event_id,
        EXPECTED_PR_BODY_SHA256:
          scenario === 'no-hash' ? '' : outputs.pr_body_sha256,
        EXPECTED_COMMENTS_SHA256: outputs.comments_sha256,
        PR_NUMBER: staleTarget ? '41' : outputs.pr_number,
        CANDIDATE_KIND:
          scenario === 'missing-kind'
            ? ''
            : scenario === 'mismatched-candidate-kind'
              ? 'dependabot-pr'
              : outputs.candidate_kind,
        PRE_RELEASE_DECISION: outputs.pre_release_decision,
        EXPECTED_MANIFEST_SHA256: built.manifestSha256,
        BUNDLE_DIR: built.bundleDir,
        GATE_DIR: built.gateDir,
      },
    }).cmdDeploy();
    if (
      !['success', 'dependabot-success', 'dependabot-advanced'].includes(
        scenario,
      )
    ) {
      if (scenario.endsWith('-active-deployment'))
        await expect(deploy).rejects.toThrow(/配信記録が不正/);
      else if (scenario === 'missing-kind')
        await expect(deploy).rejects.toThrow(/CANDIDATE_KIND/);
      else if (scenario === 'merge-mismatch')
        await expect(deploy).rejects.toThrow(/直前再確認/);
      else if (scenario === 'no-hash' || scenario === 'changed-comment')
        await expect(deploy).rejects.toThrow(/本文/);
      else {
        await deploy;
        expect(outputs.outcome).toBe('aborted');
        const reason = (
          {
            'ci-failed': 'REQUIRED_CI_CHECK_NOT_PASSED',
            'dependabot-ci-failed': 'REQUIRED_CI_CHECK_NOT_PASSED',
            'dependabot-pr-changed': 'DEPENDABOT_CANDIDATE_CHANGED',
            'dependabot-stale-target': 'DEPENDABOT_CANDIDATE_CHANGED',
            'mismatched-candidate-kind': 'DEPENDABOT_CANDIDATE_CHANGED',
            'dependabot-advanced-ci-failed': 'REQUIRED_CI_CHECK_NOT_PASSED',
            'dependabot-advanced-hold': 'HOLD_EVENT_ID_MISMATCH',
            'dependabot-advanced-manual': 'DEPENDABOT_CANDIDATE_CHANGED',
            'dependabot-advanced-rollback': 'DEPENDABOT_ROLLED_BACK_RANGE',
            'dependabot-advanced-unknown-ancestry':
              'DEPENDABOT_CANDIDATE_CHANGED',
            'dependabot-advanced-outside': 'DEPENDABOT_RANGE_DISCONTINUITY',
            'dependabot-gap-on-recheck': 'DEPENDABOT_RANGE_DISCONTINUITY',
            'dependabot-rewound': 'DEPENDABOT_CANDIDATE_CHANGED',
            'dependabot-rewound-unverified':
              'UNVERIFIED_NON_DEPENDABOT_IN_RANGE',
            'wrong-run': 'EVIDENCE_RUN_TARGET_MISMATCH',
            'lookup-error': 'EVIDENCE_RUN_UNAVAILABLE',
            'history-error': 'EVIDENCE_COMMENT_UNAVAILABLE',
            'no-pr-history': 'UNPROVABLE_EDIT_HISTORY',
            'no-comment-history': 'EVIDENCE_COMMENT_HISTORY_INCOMPLETE',
            deleted: 'EVIDENCE_RUN_MISSING',
            'held-comment': 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
          } as Record<string, string>
        )[scenario];
        expect(summary.join('\n')).toContain(reason);
        const expectedLogs = [[`[deploy] outcome=aborted reason=${reason}`]];
        if (staleTarget)
          expectedLogs.push([
            '[deploy] candidate_reason=REQUIRED_CI_CHECK_NOT_PASSED',
          ]);
        if (scenario === 'dependabot-rewound-unverified')
          expectedLogs.push([
            '[deploy] candidate_reason=NOT_A_RELEASABLE_PR_COMMIT',
          ]);
        expect(config.log.mock.calls).toEqual(expectedLogs);
      }
      if (scenario === 'lookup-error')
        expect(errors).toEqual([
          '参照 Actions run #666 の取得失敗（HTTP 502）',
        ]);
      if (scenario === 'history-error')
        expect(errors).toEqual(['参照コメント #111 の取得失敗（HTTP 403）']);
      expect(wranglerCalls).toEqual([]);
      expect(sent).toEqual([]);
      return;
    }
    await deploy;
    expect(wranglerCalls).toEqual([
      [
        'deploy',
        '--config',
        join(built.gateDir, 'wrangler.jsonc'),
        '--assets',
        join(built.bundleDir, 'dist'),
        '--tag',
        requestId,
        '--message',
        `deployRequestId=${requestId} mode=forward targetSha=${SHA_NEW}`,
      ],
    ]);
    expect(sent).toEqual([
      {
        path: `repos/${REPO}/deployments`,
        payload: {
          ref: SHA_NEW,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          auto_merge: false,
          production_environment: true,
          required_contexts: [],
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'forward',
            deployRequestId: requestId,
            targetSha: SHA_NEW,
            baseDeployedSha: SHA_LIVE,
            candidateBaseDeployedSha: firstBase,
            prNumber: pullNumber,
            preReleaseDecision: '公開可能',
            notifyPostDeploy: true,
            claimedAt: '2026-12-19T03:00:00Z',
            sourceRunId: runId,
            sourceJobId: 8011,
            artifactSha256: built.manifestSha256,
          },
        },
      },
      {
        path: `repos/${REPO}/deployments/555/statuses`,
        payload: {
          state: 'queued',
          auto_inactive: false,
          description: 'v1 phase=pre-fence',
        },
      },
      {
        path: `repos/${REPO}/deployments/555/statuses`,
        payload: {
          state: 'in_progress',
          auto_inactive: false,
          description: 'v1 phase=cf-dispatch-started',
        },
      },
      {
        path: `repos/${REPO}/deployments/555/statuses`,
        payload: {
          state: 'success',
          auto_inactive: false,
          description: `v1 at=2026-12-19T03:01:00Z ver=${CF_VER_NEW} dep=${CF_DEP_NEW}`,
        },
      },
    ]);
    expect(outputs).toMatchObject({
      outcome: 'success',
      github_deployment_id: '555',
      cf_version_id: CF_VER_NEW,
      cf_deployment_id: CF_DEP_NEW,
      cf_deployed_at: '2026-12-19T03:01:00Z',
    });
  });
});

it.each(['0x63', '9.9e1', '9007199254740993'])(
  'rejects non-decimal or unsafe hold issue %s',
  (value) => {
    const calls: string[][] = [];
    const cli = createDeployProductionCli({
      env: { GH_REPO: 'owner/site', RELEASE_HOLD_ISSUE_NUMBER: value },
      ghJson: (args: string[]) => {
        calls.push(args);
        return {};
      },
    });
    cli.cmdHoldStatus();
    expect(calls).toEqual([]);
  },
);

it.each([true, false])(
  'reads merged dependency blobs only for verified trees (equal=%s)',
  async (equal) => {
    const reads: string[] = [];
    const cli = createDeployProductionCli({
      env: { GH_REPO: REPO, RELEASE_HOLD_ISSUE_NUMBER: '99' },
      ghJson(args) {
        const q = args.join(' ');
        if (q.includes('issue(number:'))
          return makeHoldIssueResponse('RELEASED');
        if (q.includes('deployments('))
          return makeDeploymentsGraphqlResponse([
            makeGraphqlDeploymentNode({ databaseId: 100, sha: SHA_LIVE }),
          ]);
        if (q.includes('/pulls?'))
          return [
            {
              number: 42,
              merge_commit_sha: SHA_NEW,
              base: { ref: 'main', sha: SHA_LIVE },
              head: { sha: SHA_OTHER },
              user: { login: 'dependabot[bot]', type: 'Bot' },
            },
          ];
        if (q.includes('/git/commits/'))
          return { tree: { sha: equal ? SHA_PREV : SHA_OTHER } };
        if (q.includes('/check-runs?'))
          return { total_count: 0, check_runs: [] };
        throw new Error(q);
      },
      git(args) {
        if (args[0] === 'rev-list' || args[1] === 'HEAD') return SHA_NEW;
        if (args[1] === `${SHA_NEW}^1`) return SHA_LIVE;
        if (args[1] === `${SHA_NEW}^{tree}`) return SHA_PREV;
        if (args[0] === 'cat-file' && args[1] === 'blob') {
          reads.push(args[2]);
          return '  data\n';
        }
        throw new Error(args.join(' '));
      },
      fetchLiveDependabotPrContext(repo, _, read) {
        if (!read) throw new Error('remote contents');
        expect(read(repo, 'package.json', SHA_LIVE)).toBe('  data\n');
        expect(read(repo, 'pnpm-lock.yaml', SHA_OTHER)).toBe('  data\n');
        expect(() => read(repo, 'package.json', SHA_PREV)).toThrow(/SHA/);
        throw new Error('read complete');
      },
      appendSummary: () => {},
      writeOutputs: () => {},
    });
    if (equal)
      await expect(cli.cmdVerifyAndBuild()).rejects.toThrow('read complete');
    else await cli.cmdVerifyAndBuild();
    expect(reads).toEqual(
      equal ? [`${SHA_LIVE}:package.json`, `${SHA_NEW}:pnpm-lock.yaml`] : [],
    );
  },
);

describe('approved single-record recovery', () => {
  const deployedAt = '2026-12-19T01:00:00Z';
  const request = 'fwd-500-1-333333333333';
  const live = () =>
    makeGraphqlDeploymentNode({
      databaseId: 101,
      sha: SHA_LIVE,
      sourceRunId: 400,
      deployRequestId: 'fwd-400-1-111111111111',
    });
  const pending = (state: string | null = 'IN_PROGRESS') => {
    const target = makeGraphqlDeploymentNode({
      databaseId: 201,
      sha: SHA_NEW,
      deployRequestId: request,
      latestState: state,
      latestDescription:
        state === 'QUEUED'
          ? 'v1 phase=pre-fence'
          : 'v1 phase=cf-dispatch-started',
      claimedAt: '2026-12-19T01:10:00Z',
    });
    target.payload = JSON.stringify({
      ...JSON.parse(target.payload),
      sourceJobId: 510,
      baseDeployedSha: SHA_LIVE,
    });
    return target;
  };
  const legacy = () => ({
    ...pending('FAILURE'),
    payload: JSON.stringify({ schema: 'deploy-record-v1' }),
    latestStatus: {
      state: 'FAILURE',
      description: 'older failure',
      createdAt: deployedAt,
    },
  });
  function interruptedSeed() {
    const target = pending(null);
    target.payload = JSON.stringify({
      schema: DEPLOY_RECORD_SCHEMA,
      deployMode: 'baseline',
      targetSha: SHA_NEW,
      deployRequestId: 'baseline-333333333333',
      sourceRunId: 500,
      baseDeployedSha: null,
      preReleaseDecision: '未確認',
      notifyPostDeploy: false,
      claimedAt: target.createdAt,
      cfDeployedAt: '2026-12-19T00:10:00Z',
      cfVersionId: CF_VER_NEW,
      cfDeploymentId: CF_DEP_NEW,
      baselineShaVerification: 'public-build-info',
    });
    return target;
  }
  function scenario(kind = 'missing-run', records = [pending(), live()]) {
    const self = {
      id: 900,
      path: '.github/workflows/deploy-production-manual.yml',
      status: 'in_progress',
    };
    const options = {
      running: true,
      otherJob: false,
      activeRunId: self.id,
      activeWorkflow: self.path,
      activeJobName: 'deploy',
      sourceRunId: 500,
      sourceJobId: 510,
      sourceJobRunId: 500,
      sourceCode: kind === 'missing-run' ? 404 : 200,
      sourceStatus: 'completed',
      sourceVisible: false,
      runHistory: null as ((url: string) => unknown) | null,
      listedRun: self,
      omitRunCount: false,
      missingPage: false,
      missingActiveCount: '',
      jobRunning: false,
      restFailed: false,
      nullRun: false,
      missingPublic: false,
      changed: false,
      closed: false,
      fenceClosed: false,
      fenceReopened: false,
      dropWrite: false,
      publicSha: SHA_LIVE,
      createdOn: deployedAt,
      tag: 'fwd-400-1-111111111111',
      percentage: 100,
    };
    const env = {
      GH_REPO: REPO,
      GITHUB_RUN_ID: '900',
      CLOUDFLARE_ACCOUNT_ID: 'acc',
      CLOUDFLARE_API_TOKEN: 'token',
      SITE_URL: 'https://example.com',
      RELEASE_HOLD_ISSUE_NUMBER: '99',
      HOLD_STATUS_TRIGGER: 'workflow_dispatch',
      RECOVERY_KIND: kind,
      ROLLBACK_VERSION_ID: CF_VER_PREV,
      LEGACY_BASELINE_BUILD_ID: '',
      TARGET_DEPLOYMENT_ID: '201',
      DEPLOY_REASON: '削除と配信履歴を管理者が確認',
      TARGET_SHA: SHA_LIVE,
      CF_DEPLOYED_AT: deployedAt,
      CF_VERSION_ID: CF_VER_LIVE,
      CF_DEPLOYMENT_ID: CF_DEP_LIVE,
      CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE: String(kind !== 'exclude-failed'),
    };
    const sent: unknown[] = [];
    const summaries: string[] = [];
    const comments: string[] = [];
    const outputs: Record<string, string> = {};
    const history = new Map(
      records.map((node) => [
        node.databaseId,
        node.latestStatus
          ? [
              {
                state: node.latestStatus.state.toLowerCase(),
                description: node.latestStatus.description,
              },
            ]
          : [],
      ]),
    );
    const current = {
      id: CF_DEP_LIVE,
      createdOn: deployedAt,
      message: `deployRequestId=${options.tag} mode=forward targetSha=${SHA_LIVE}`,
      versions: [{ versionId: CF_VER_LIVE, percentage: 100 }],
    };
    const wrangler: string[][] = [];
    let reads = 0;
    let holdReads = 0;
    const cli = createDeployProductionCli({
      env,
      now: () => '2026-12-19T02:00:00Z',
      ghJson: (args) => {
        const url = args[1];
        if (args.join(' ').includes('issue(number:')) {
          holdReads += 1;
          if (options.fenceReopened && holdReads > 1) return makeReopenedHold();
          return makeHoldIssueResponse(
            options.closed || (options.fenceClosed && holdReads > 1)
              ? 'RELEASED'
              : 'OPEN',
          );
        }
        if (url === 'graphql') {
          reads += 1;
          return makeDeploymentsGraphqlResponse(
            options.changed && reads > 1
              ? [pending('QUEUED'), live()]
              : records,
          );
        }
        if (url.includes('/actions/runs?status=')) {
          const activeRun = {
            ...self,
            id: options.activeRunId,
            path: options.activeWorkflow,
          };
          const runs = options.running ? [activeRun] : [];
          if (options.missingActiveCount === 'workflow_runs')
            return { workflow_runs: runs };
          return { total_count: runs.length, workflow_runs: runs };
        }
        if (options.runHistory && url.includes('/actions/runs?'))
          return options.runHistory(url);
        if (url.includes('/actions/runs?per_page=')) {
          const all = options.sourceVisible
            ? [options.listedRun, { ...self, id: 500 }]
            : [options.listedRun];
          if (options.omitRunCount) return { workflow_runs: all };
          return {
            total_count: all.length + Number(options.missingPage),
            workflow_runs: all,
          };
        }
        if (url.endsWith('/actions/runs/500')) {
          if (options.nullRun) return null;
          if (options.sourceCode !== 200)
            throw new Error(`HTTP ${options.sourceCode}`);
          return { id: options.sourceRunId, status: options.sourceStatus };
        }
        if (url.endsWith('/actions/jobs/510')) {
          if (options.jobRunning)
            return { id: 510, run_id: 500, status: 'in_progress' };
          if (options.sourceCode === 404) throw new Error('HTTP 404');
          return {
            id: options.sourceJobId,
            run_id: options.sourceJobRunId,
            status: 'completed',
          };
        }
        if (url.includes(`/actions/runs/${options.activeRunId}/jobs?`)) {
          const jobs = [
            { id: 910, name: options.activeJobName, status: 'in_progress' },
          ];
          if (options.otherJob)
            jobs.push({ ...jobs[0], id: 911, name: 'rollback' });
          if (options.missingActiveCount === 'jobs') return { jobs };
          return { total_count: jobs.length, jobs };
        }
        const id = url.match(/deployments\/(\d+)\/statuses\?/);
        if (id) {
          if (options.restFailed) throw new Error('HTTP 502');
          return history.get(Number(id[1]));
        }
        throw new Error(url);
      },
      ghSend: (method, path, payload) => {
        if (path.endsWith('/comments'))
          return comments.push((payload as { body: string }).body);
        sent.push({ method, path, payload });
        if (path.endsWith('/deployments')) return { id: 301, sha: SHA_PREV };
        const status = {
          ...(payload as { state: string; description: string }),
          creator: { login: 'github-actions[bot]' },
        };
        if (!options.dropWrite && path.endsWith('/201/statuses')) {
          history.get(201)?.unshift(status);
          records[0].latestStatus = {
            state: status.state.toUpperCase(),
            description: status.description,
            createdAt: deployedAt,
          };
        }
        return status;
      },
      fetchCloudflareState: async () => ({
        cfDeployments: wrangler.length
          ? [
              {
                id: CF_DEP_PREV,
                createdOn: '2026-12-19T02:01:00Z',
                message: `deployRequestId=rb-900-1-222222222222 mode=rollback targetSha=${SHA_PREV}`,
                versions: [{ versionId: CF_VER_PREV, percentage: 100 }],
              },
            ]
          : [
              {
                ...current,
                createdOn: options.createdOn,
                versions: [
                  { ...current.versions[0], percentage: options.percentage },
                ],
              },
            ],
        cfVersions: [
          { id: CF_VER_LIVE, tag: options.tag },
          { id: CF_VER_PREV, tag: null },
        ],
      }),
      fetchImpl: async () =>
        makeJsonResponse(
          { sha: wrangler.length ? SHA_PREV : options.publicSha },
          options.missingPublic ? 404 : 200,
        ),
      execWrangler: (args) => {
        wrangler.push(args);
      },
      appendSummary: (lines) => summaries.push(...lines),
      writeOutputs: (out) => Object.assign(outputs, out),
      errorLog: () => {},
      log: () => {},
    });
    return {
      cli,
      sent,
      comments,
      outputs,
      env,
      summaries,
      options,
      history,
      current,
      records,
      wrangler,
    };
  }

  it.each([
    ['exclude-failed', legacy],
    ['missing-run', pending],
    ['missing-run', () => pending('QUEUED')],
    ['missing-run', () => pending(null)],
  ] as const)(
    'resumes stop confirmation only after %s is audited and reread %#',
    async (kind, record) => {
      const { cli, sent, comments, env, outputs, options, summaries } =
        scenario(kind, [record(), live()]);
      options.running = false;
      cli.cmdHoldStatus();
      expect(comments[0]).toContain(
        kind === 'exclude-failed'
          ? 'STOP_INDETERMINATE'
          : 'STOP_PENDING_IN_FLIGHT',
      );
      options.running = true;
      await cli.cmdReconcile();
      expect(comments[0]).toContain('reconcile');
      expect(sent).toEqual([
        {
          method: 'POST',
          path: `repos/${REPO}/deployments/201/statuses`,
          payload: {
            state: 'failure',
            auto_inactive: false,
            description: `v1 recovery=${kind} target=201 run=900 reason=${env.DEPLOY_REASON}`,
            log_url: `https://github.com/${REPO}/actions/runs/900`,
          },
        },
      ]);
      expect(outputs).toEqual({ outcome: 'cleared' });
      expect(summaries.join('\n')).toContain(CF_DEP_LIVE);
      await cli.cmdReconcile();
      expect(sent).toHaveLength(1);
      expect(outputs).toEqual({ outcome: 'noop' });
      options.running = false;
      cli.cmdHoldStatus();
      expect(comments[1]).toContain('STOP_CONFIRMED');
      await cli.cmdReadonlyReconcile();
    },
  );

  it.each([
    ['exclude-failed', () => [legacy(), live()]],
    ['missing-run', () => [interruptedSeed()]],
    ['standard', () => [interruptedSeed()]],
  ] as const)(
    'rejects a non-deployment confirmation for %s without a pending dispatch',
    async (kind, records) => {
      const { cli, sent, env } = scenario(kind, records());
      env.CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE = 'true';
      await expect(cli.cmdReconcile()).rejects.toThrow('RECOVERY_CONFIRM');
      expect(sent).toEqual([]);
    },
  );

  it('allows a new baseline registration after clearing an unregistered seed with a missing run', async () => {
    const { cli, sent, outputs, env } = scenario('missing-run', [
      interruptedSeed(),
    ]);
    env.CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE = 'false';
    await cli.cmdReconcile();
    expect(outputs).toEqual({ outcome: 'cleared' });
    expect(sent).toHaveLength(1);
    expect(selectPendingBaseline(cli.fetchReleaseDeployments(REPO))).toBeNull();
    await cli.cmdReconcile();
    expect(sent).toHaveLength(1);
  });

  it('keeps the recovery claim when hold is released after the initial observation', async () => {
    const { cli, options, sent } = scenario();
    options.fenceClosed = true;
    await expect(cli.run('reconcile')).rejects.toThrow('RECOVERY_HOLD');
    expect(sent).toEqual([]);
  });

  it.each([
    [{ sourceStatus: 'in_progress' }, 'RECOVERY_SOURCE_RUN'],
    [{ sourceCode: 404 }, 'RECOVERY_SOURCE_RUN'],
    [{ sourceRunId: 501 }, 'RECOVERY_SOURCE_RUN'],
    [{ sourceJobId: 511 }, 'RECOVERY_SOURCE_JOB'],
    [{ sourceJobRunId: 501 }, 'RECOVERY_SOURCE_JOB'],
    [{ activeRunId: 901 }, 'RECOVERY_ACTIVE_JOB'],
    [{ activeJobName: 'rollback' }, 'RECOVERY_ACTIVE_JOB'],
    [
      { activeWorkflow: '.github/workflows/deploy-production.yml' },
      'RECOVERY_ACTIVE_JOB',
    ],
  ] as const)(
    'requires the completed source and the active manual deploy for duplicate recovery %j',
    async (patch, error) => {
      const { cli, options, sent, wrangler } = scenario('duplicate', [
        pending(),
        { ...pending(), databaseId: 202 },
        live(),
      ]);
      Object.assign(options, patch);
      await expect(cli.run('reconcile')).rejects.toThrow(error);
      expect(sent).toEqual([]);
      expect(wrangler).toEqual([]);
    },
  );

  it('removes only the named duplicate and leaves its unfinished twin pending', async () => {
    const { cli, sent, comments, options } = scenario('duplicate', [
      pending(),
      { ...pending(), databaseId: 202 },
      live(),
    ]);
    await cli.cmdReconcile();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      path: `repos/${REPO}/deployments/201/statuses`,
      payload: { state: 'failure' },
    });
    options.running = false;
    cli.cmdHoldStatus();
    expect(comments[0]).toContain('STOP_PENDING_IN_FLIGHT');
    expect(comments[0]).toContain('#202');
    expect(comments[0]).not.toContain('#201');
  });

  it('recognizes an already recorded live Cloudflare deployment without counting it twice', async () => {
    const target = pending();
    target.payload = JSON.stringify({
      ...JSON.parse(target.payload),
      claimedAt: '2026-12-19T00:59:00Z',
    });
    const success = {
      ...target,
      databaseId: 202,
      latestStatus: live().latestStatus,
    };
    const { cli, sent, env, options, current } = scenario('duplicate', [
      target,
      success,
    ]);
    current.message = `deployRequestId=${request} mode=forward targetSha=${SHA_NEW}`;
    options.tag = request;
    env.CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE = 'false';
    env.TARGET_SHA = options.publicSha = SHA_NEW;
    await cli.cmdReconcile();
    expect(sent).toHaveLength(1);
    expect(
      deriveLiveDeploymentState(
        cli.fetchReleaseDeployments(REPO),
      ).succeeded?.map((d) => d.databaseId),
    ).toEqual([202]);
  });

  it.each([
    [{ nullRun: true }, 'SOURCE_RUN'],
    [{ sourceCode: 403 }, 'SOURCE_RUN'],
    [{ sourceCode: 502 }, 'SOURCE_RUN'],
    [{ sourceCode: 200, sourceStatus: 'in_progress' }, 'SOURCE_RUN'],
    [{ sourceCode: 200 }, 'RECOVERY_SOURCE_RUN'],
    [{ sourceVisible: true }, 'SOURCE_RUN'],
    [{ omitRunCount: true }, 'total_count が不正です'],
    [{ fenceReopened: true }, 'RECOVERY_HOLD: HOLD_EVENT_ID_MISMATCH'],
    [{ missingPage: true }, 'total_count'],
    [{ missingActiveCount: 'workflow_runs' }, 'total_count'],
    [{ missingActiveCount: 'jobs' }, 'total_count'],
    [{ otherJob: true }, 'ACTIVE_JOB'],
    [{ jobRunning: true }, 'SOURCE_JOB'],
    [{ closed: true }, 'HOLD'],
    [{ restFailed: true }, 'HTTP 502'],
    [{ changed: true }, 'HISTORY_CHANGED'],
    [{ publicSha: SHA_PREV }, 'LIVE_MISMATCH'],
    [{ tag: request }, 'CF_CONFLICT'],
    [{ percentage: 99 }, 'CF_DEPLOYMENT_MISMATCH'],
  ] as const)('preserves the claim on %j', async (patch, error) => {
    const { cli, options, sent } = scenario();
    Object.assign(options, patch);
    await expect(cli.cmdReconcile()).rejects.toThrow(error);
    expect(sent).toEqual([]);
  });

  it.each([
    { id: 901 },
    { status: 'completed' },
    { path: '.github/workflows/deploy-production.yml' },
  ])(
    'requires the active manual run in the unfiltered list %j',
    async (patch) => {
      const { cli, options, sent } = scenario();
      options.listedRun = { ...options.listedRun, ...patch };
      await expect(cli.cmdReconcile()).rejects.toThrow('RECOVERY_SOURCE_RUN');
      expect(sent).toEqual([]);
    },
  );

  it('retries a changed recovery list before writing a single receipt', async () => {
    const { cli, options, sent, wrangler } = scenario();
    let reads = 0;
    options.runHistory = () => ({
      total_count: ++reads === 1 ? 0 : 1,
      workflow_runs: [options.listedRun],
    });
    await cli.cmdReconcile();
    expect(reads).toBe(2);
    expect(sent).toHaveLength(1);
    expect(wrangler).toEqual([]);
  });

  it('refuses a saturated second even when no source is visible', async () => {
    const { cli, options, sent, wrangler } = scenario();
    const created_at = '2026-12-19T02:00:00Z';
    const workflow_runs = Array.from({ length: 100 }, (_, i) => ({
      id: i === 0 ? options.listedRun.id : 1000 + i,
      created_at,
    }));
    options.runHistory = (url) => {
      const created = new URL(url, 'https://api.github.com/').searchParams.get(
        'created',
      );
      if (!created) return { total_count: 40_000, workflow_runs };
      return created.endsWith(created_at)
        ? { total_count: 1000, workflow_runs }
        : { total_count: 0, workflow_runs: [] };
    };
    await expect(cli.cmdReconcile()).rejects.toThrow('1 秒間で検索上限');
    expect(sent).toEqual([]);
    expect(wrangler).toEqual([]);
  });

  it.each([
    [39_999, 'absent'],
    [40_000, 'absent'],
    [40_001, 'absent'],
    [40_001, 'old source'],
    [40_001, 'duplicate'],
    [40_001, 'missing self'],
    [40_001, 'out of range'],
    [40_001, 'after range'],
    [40_001, 'lost ID'],
    [40_001, 'filtered drift'],
    [100_000, 'budget'],
  ] as const)(
    'checks %i runs across complete recovery pages: %s',
    async (size, condition) => {
      const { cli, options, sent, wrangler } = scenario();
      const latest = Date.parse('2026-12-19T02:00:00Z') / 1000;
      const covered = new Set<number>();
      let calls = 0;
      let unfiltered = 0;
      options.runHistory = (url) => {
        calls++;
        const params = new URL(url, 'https://api.github.com/').searchParams;
        const page = Number(params.get('page'));
        const created = params.get('created');
        if (!created) unfiltered++;
        if (condition === 'filtered drift' && unfiltered > 1) {
          return {
            total_count: 2,
            workflow_runs: [options.listedRun, { id: 500 }],
          };
        }
        const cap = created ? 1000 : 40_000;
        if (page * 100 > cap) throw new Error('HTTP 422');
        const [from, to] = created
          ?.split('..')
          .map((s) => Date.parse(s) / 1000) ?? [0, latest];
        const first = Math.max(0, latest - to);
        const end = Math.min(size, latest - from + 1);
        const total_count =
          condition === 'filtered drift' && end - first === size
            ? created
              ? 40_000
              : size
            : Math.min(cap, Math.max(0, end - first));
        const workflow_runs = [];
        for (
          let i = first + (page - 1) * 100;
          i < Math.min(end, first + page * 100);
          i++
        ) {
          if (total_count < cap) covered.add(i);
          const run =
            i === 0 && condition !== 'missing self'
              ? options.listedRun
              : { id: 1000 + i };
          if (i === size - 1 && condition === 'old source') run.id = 500;
          if (i === size - 1 && condition === 'duplicate') run.id = 1001;
          if (i === 1 && !created && condition === 'lost ID') run.id = 99_999;
          workflow_runs.push({
            ...run,
            created_at:
              condition === 'after range' && i === 0
                ? new Date((to + 1) * 1000).toISOString()
                : condition === 'out of range' && i === size - 1
                  ? '2001-01-01T00:00:00Z'
                  : new Date((latest - i) * 1000).toISOString(),
          });
        }
        return { total_count, workflow_runs };
      };
      if (condition === 'absent') {
        await cli.cmdReconcile();
        expect(covered.size).toBe(size);
        expect(sent).toHaveLength(1);
      } else {
        await expect(cli.cmdReconcile()).rejects.toThrow(
          {
            'old source': '実行元の削除を確認できません',
            duplicate: '重複',
            'missing self': '実行元の削除を確認できません',
            'out of range': 'created_at',
            'after range': 'created_at',
            'lost ID': 'ID が欠落',
            'filtered drift': '実行元の削除を確認できません',
            budget: '800',
          }[condition],
        );
        expect(sent).toEqual([]);
      }
      expect(unfiltered).toBe(
        size < 40_000 ? 400 : condition === 'filtered drift' ? 2 : 1,
      );
      expect(calls).toBeLessThanOrEqual(800);
      if (condition === 'budget') expect(calls).toBe(800);
      expect(wrangler).toEqual([]);
    },
  );

  const auditPrefix = 'v1 recovery=missing-run target=201 run=900 reason=';
  const longestReason = 'x'.repeat(140 - auditPrefix.length);
  it.each([
    { GITHUB_RUN_ID: '0' },
    { GITHUB_RUN_ID: '1.5' },
    { DEPLOY_REASON: '   ' },
    { DEPLOY_REASON: 'first\nsecond' },
    { DEPLOY_REASON: 'first\rsecond' },
    { DEPLOY_REASON: 'first\u2028second' },
    { DEPLOY_REASON: 'first\u2029second' },
    { DEPLOY_REASON: `${longestReason}x` },
  ])('refuses invalid audit input before writing %j', async (patch) => {
    const { cli, sent, env } = scenario();
    Object.assign(env, patch);
    await expect(cli.cmdReconcile()).rejects.toThrow('RECOVERY_INPUT');
    expect(sent).toEqual([]);
  });

  it('accepts a single-line audit entry of exactly 140 characters', async () => {
    const { cli, sent, env, outputs } = scenario();
    env.DEPLOY_REASON = longestReason;
    await cli.cmdReconcile();
    expect(outputs).toEqual({ outcome: 'cleared' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      payload: { description: auditPrefix + longestReason },
    });
  });

  it('points to the invalid record outside the approved recovery target', async () => {
    const { cli, sent } = scenario('exclude-failed', [
      legacy(),
      { ...legacy(), databaseId: 202 },
      live(),
    ]);
    await expect(cli.cmdReconcile()).rejects.toThrow(
      '配信記録が不正です（GitHub Deployment #202）',
    );
    expect(sent).toEqual([]);
  });

  it.each([201, 202])(
    'reports all blockers without alternating recovery targets for #%i',
    async (id) => {
      const { cli, env, sent, wrangler } = scenario('exclude-failed', [
        legacy(),
        { ...legacy(), databaseId: 202 },
        { ...legacy(), databaseId: 203 },
        live(),
      ]);
      env.TARGET_DEPLOYMENT_ID = String(id);
      const blocked = id === 201 ? 202 : 201;
      await expect(cli.cmdReconcile()).rejects.toThrow(
        new RegExp(
          `#${blocked}.*#203.*復旧対象 #${id}.*公開保留.*release-recovery.md`,
        ),
      );
      expect(sent).toEqual([]);
      expect(wrangler).toEqual([]);
    },
  );

  it('names the deployment when its audit history cannot fit in one page', async () => {
    const { cli, sent, history } = scenario('exclude-failed', [
      legacy(),
      live(),
    ]);
    history.get(201)?.push(...Array(98).fill({ state: 'failure' }));
    await expect(cli.cmdReconcile()).rejects.toThrow(/RECOVERY_STATUS: .*#201/);
    expect(sent).toEqual([]);
  });

  it('identifies the recovery target and recorded success when the live SHA drifts', async () => {
    const { cli, options, sent } = scenario('exclude-failed', [
      legacy(),
      live(),
    ]);
    options.publicSha = SHA_OTHER;
    await expect(cli.cmdReconcile()).rejects.toThrow(
      /RECOVERY_LIVE_MISMATCH: .*（復旧対象 #201、GitHub の最新成功記録 #101）/,
    );
    expect(sent).toEqual([]);
  });

  it('names only the recovery target when no successful deployment exists', async () => {
    const { cli, options, sent, env } = scenario('missing-run', [
      interruptedSeed(),
    ]);
    env.CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE = 'false';
    options.publicSha = SHA_OTHER;
    await expect(cli.cmdReconcile()).rejects.toThrow(
      /RECOVERY_LIVE_MISMATCH: .*（復旧対象 #201）$/,
    );
    expect(sent).toEqual([]);
  });

  it('identifies the invalid record blocking rollback', async () => {
    const { cli, sent, wrangler, env } = scenario('exclude-failed', [
      legacy(),
      live(),
    ]);
    env.TARGET_SHA = SHA_PREV;
    await expect(cli.cmdRollback()).rejects.toThrow(
      '配信記録が不正です（GitHub Deployment #201）',
    );
    expect(wrangler).toEqual([]);
    expect(sent).toEqual([]);
  });

  it.each([
    { TARGET_DEPLOYMENT_ID: '101' },
    { TARGET_DEPLOYMENT_ID: '' },
    { DEPLOY_REASON: '' },
    { DEPLOY_REASON: 'x'.repeat(141) },
    { CF_VERSION_ID: CF_VER_NEW },
    { CF_DEPLOYMENT_ID: CF_DEP_NEW },
    { CF_DEPLOYED_AT: '2026-12-19T01:00:01Z' },
    { TARGET_SHA: SHA_PREV },
    { CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE: 'false' },
    { RECOVERY_KIND: 'other' },
  ])('refuses incomplete or mismatched approval %j', async (patch) => {
    const { cli, sent, env } = scenario();
    Object.assign(env, patch);
    await expect(cli.cmdReconcile()).rejects.toThrow(/RECOVERY_/);
    expect(sent).toEqual([]);
  });

  it.each(['success', 'inactive', 'in_progress', 'unknown'])(
    'never hides prior %s behind a failed record',
    async (state) => {
      const { cli, sent, history } = scenario('exclude-failed', [
        legacy(),
        live(),
      ]);
      history.get(201)?.push({ state, description: 'unknown' });
      await expect(cli.cmdReconcile()).rejects.toThrow(
        /RECOVERY_STATUS: .*#201/,
      );
      expect(sent).toEqual([]);
    },
  );

  it('rejects unrelated sources even when request IDs collide', async () => {
    const peer = pending();
    peer.payload = JSON.stringify({
      ...JSON.parse(peer.payload),
      sourceRunId: 501,
    });
    const { cli, sent } = scenario('duplicate', [
      pending(),
      { ...peer, databaseId: 202 },
      live(),
    ]);
    await expect(cli.cmdReconcile()).rejects.toThrow('RECOVERY_CONFLICT');
    expect(sent).toEqual([]);
  });

  it('does not report success on an unobserved write', async () => {
    const { cli, sent, options, outputs } = scenario();
    options.dropWrite = true;
    await expect(cli.cmdReconcile()).rejects.toThrow('RECOVERY_READBACK');
    expect(sent).toHaveLength(1);
    expect(outputs).not.toHaveProperty('outcome', 'cleared');
  });

  it('blocks ordinary manual overrides on status read failure', async () => {
    const { cli, options, sent, summaries } = scenario('standard');
    options.restFailed = true;
    await expect(cli.cmdReconcile()).rejects.toThrow('1 件残っている');
    expect(sent).toEqual([]);
    expect(summaries.join('\n')).toContain('STATUS_HISTORY_FETCH_ERROR');
  });

  it.each(['copied', 'actor', 'prior-success'] as const)(
    'blocks a %s recovery receipt',
    async (problem) => {
      const { cli, records, history, sent, options, comments } = scenario(
        'exclude-failed',
        [legacy(), live()],
      );
      await cli.cmdReconcile();
      const statuses = history.get(201);
      if (problem === 'copied') {
        const description =
          'v1 recovery=exclude-failed target=202 run=900 reason=evidence';
        Object.assign(records[0].latestStatus ?? {}, { description });
        Object.assign(statuses?.[0] ?? {}, { description });
      }
      if (problem === 'actor')
        Object.assign(statuses?.[0] ?? {}, { creator: { login: 'someone' } });
      if (problem === 'prior-success')
        statuses?.push({ state: 'success', description: 'unseen success' });
      await expect(cli.cmdReconcile()).rejects.toThrow(
        /RECOVERY_STATUS: .*#201/,
      );
      options.running = false;
      cli.cmdHoldStatus();
      expect(comments[0]).toContain('STOP_INDETERMINATE');
      expect(sent).toHaveLength(1);
    },
  );

  it.each([legacy, pending])(
    'unblocks the approved rollback only after reconciliation %#',
    async (makeTarget) => {
      const previous = makeGraphqlDeploymentNode({
        databaseId: 100,
        sha: SHA_PREV,
        sourceRunId: 300,
        latestDescription: `v1 at=2026-12-19T00:00:00Z ver=${CF_VER_PREV} dep=${CF_DEP_PREV}`,
      });
      const { cli, env, sent, wrangler, outputs } = scenario(
        makeTarget === legacy ? 'exclude-failed' : 'missing-run',
        [makeTarget(), live(), previous],
      );
      env.TARGET_SHA = SHA_PREV;
      await expect(cli.cmdRollback()).rejects.toThrow(
        /配信記録が不正|STOP_CONFIRMED/,
      );
      expect(wrangler).toEqual([]);
      expect(sent).toEqual([]);
      env.TARGET_SHA = SHA_LIVE;
      await cli.cmdReconcile();
      expect(wrangler).toEqual([]);
      env.TARGET_SHA = SHA_PREV;
      await cli.cmdRollback();
      expect(wrangler.map((call) => call.slice(0, 2))).toEqual([
        ['rollback', CF_VER_PREV],
      ]);
      expect(outputs.outcome).toBe('success');
      expect(outputs.live_sha).toBe(SHA_PREV);
    },
  );

  it.each([false, true])(
    'checks complete run history before excluding an old failure with a deleted source (visible %s)',
    async (visible) => {
      const old = legacy();
      old.payload = JSON.stringify({
        ...JSON.parse(pending('FAILURE').payload),
        schema: 'deploy-record-v1',
      });
      const { cli, options, sent, outputs } = scenario('exclude-failed', [
        old,
        live(),
      ]);
      options.sourceCode = 404;
      options.sourceVisible = visible;
      if (visible) {
        await expect(cli.cmdReconcile()).rejects.toThrow('RECOVERY_SOURCE_RUN');
        expect(sent).toEqual([]);
        return;
      }
      await cli.cmdReconcile();
      expect(outputs).toEqual({ outcome: 'cleared' });
      expect(sent).toHaveLength(1);
    },
  );

  it.each(['first-build', 'different', ''])(
    'requires the recorded legacy build to recover the first interrupted rollout (input %j)',
    async (buildId) => {
      const baseline = live();
      baseline.payload = JSON.stringify({
        schema: DEPLOY_RECORD_SCHEMA,
        deployMode: 'baseline',
        targetSha: SHA_LIVE,
        deployRequestId: 'baseline-111111111111',
        sourceRunId: 400,
        baseDeployedSha: null,
        preReleaseDecision: '未確認',
        notifyPostDeploy: false,
        claimedAt: '2026-12-19T01:01:00Z',
        cfDeployedAt: deployedAt,
        cfVersionId: CF_VER_LIVE,
        cfDeploymentId: CF_DEP_LIVE,
        baselineShaVerification: 'legacy-build-record',
        legacyBaselineBuildId: 'first-build',
        legacyBuildInfoEvidence: 'http-404',
        reason: 'old workers build',
      });

      const { cli, env, sent, options, outputs, comments } = scenario(
        'missing-run',
        [pending(), baseline],
      );
      options.missingPublic = true;
      env.LEGACY_BASELINE_BUILD_ID = buildId;
      if (buildId !== 'first-build') {
        await expect(cli.cmdReconcile()).rejects.toThrow(
          'RECOVERY_LIVE_MISMATCH',
        );
        expect(sent).toEqual([]);
        return;
      }
      await cli.cmdReconcile();
      expect(outputs).toEqual({ outcome: 'cleared' });
      expect(sent).toHaveLength(1);
      options.running = false;
      cli.cmdHoldStatus();
      expect(comments[0]).toContain('STOP_CONFIRMED');
    },
  );

  it('does not accept a missing public SHA for a modern live deployment', async () => {
    const { cli, env, sent, options } = scenario();
    options.missingPublic = true;
    env.LEGACY_BASELINE_BUILD_ID = 'different';
    await expect(cli.cmdReconcile()).rejects.toThrow('RECOVERY_LIVE_MISMATCH');
    expect(sent).toEqual([]);
  });

  it('refuses a stale claim even after a manual confirmation', async () => {
    const target = pending();
    target.payload = JSON.stringify({
      ...JSON.parse(target.payload),
      claimedAt: '2026-12-19T00:59:59Z',
    });
    const { cli, sent } = scenario('missing-run', [target, live()]);
    await expect(cli.cmdReconcile()).rejects.toThrow('RECOVERY_CF_CONFLICT');
    expect(sent).toEqual([]);
  });

  it('rejects invalid status history on the ordinary override path', async () => {
    const { cli, history, sent } = scenario('standard');
    history
      .get(201)
      ?.push({ state: 'success', description: 'already recorded' });
    await expect(cli.cmdReconcile()).rejects.toThrow('1 件残っている');
    expect(sent).toEqual([]);
  });

  it('leaves a single claim for standard backfill after duplicate dispatch', async () => {
    const target = pending();
    target.payload = JSON.stringify({
      ...JSON.parse(target.payload),
      claimedAt: '2026-12-19T00:59:00Z',
    });
    const { cli, sent, env, current, options } = scenario('duplicate', [
      target,
      { ...target, databaseId: 202 },
      makeGraphqlDeploymentNode({
        databaseId: 101,
        sha: SHA_LIVE,
        sourceRunId: 400,
        latestDescription: `v1 at=2026-12-19T00:00:00Z ver=${CF_VER_PREV} dep=${CF_DEP_PREV}`,
      }),
    ]);
    current.message = `deployRequestId=${request} mode=forward targetSha=${SHA_NEW}`;
    options.tag = request;
    env.CONFIRM_NOT_DEPLOYED_ON_CLOUDFLARE = 'false';
    env.TARGET_SHA = options.publicSha = SHA_NEW;
    await cli.cmdReconcile();
    expect(sent).toHaveLength(1);
    env.RECOVERY_KIND = 'standard';
    await cli.cmdReconcile();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      path: `repos/${REPO}/deployments/202/statuses`,
      payload: {
        state: 'success',
        description: `v1 at=${deployedAt} ver=${CF_VER_LIVE} dep=${CF_DEP_LIVE}`,
      },
    });
  });
});

describe('deployment command refuses unsafe state before dispatch', () => {
  it.each([
    ['valid', null],
    ['manifest-mismatch', 'ARTIFACT_SHA256_MISMATCH'],
    ['pending-deployment', '未確定の配信が残っているため新規配信を中止します'],
    ['wrong-record-sha', 'GitHub Deployment 登録 SHA 不一致'],
    [
      'wrong-job-name',
      '自ジョブ (deploy, run=1210) を一意に特定できません (matches=0)',
    ],
    [
      'wrong-job-status',
      '自ジョブ (deploy, run=1210) を一意に特定できません (matches=0)',
    ],
  ])(
    'validates %s at the actual delivery entry point',
    async (scenario, reason) => {
      const requestId = 'catchup-1210-1-333333333333';
      const { bundleDir, gateDir, manifestSha256 } = prepareBundleAndGateDirs({
        deployMode: 'catch-up',
        deployRequestId: requestId,
      });
      const sent: Array<{ path: string; payload: unknown }> = [];
      const wrangler: string[][] = [];
      const outputs: Record<string, string> = {};
      const cli = createDeployProductionCli({
        env: {
          GH_REPO: REPO,
          RELEASE_HOLD_ISSUE_NUMBER: '99',
          RELEASE_OWNERS: 'rymetry',
          CLOUDFLARE_ACCOUNT_ID: 'acc-1',
          CLOUDFLARE_API_TOKEN: 'tok-1',
          TARGET_SHA: SHA_NEW,
          DEPLOY_MODE: 'catch-up',
          DEPLOY_REQUEST_ID: requestId,
          BASE_DEPLOYED_SHA: SHA_LIVE,
          BASE_DEPLOYMENT_ID: '100',
          EXPECTED_HOLD_EVENT_ID: 'CE_HOLD_10',
          EXPECTED_MANIFEST_SHA256:
            scenario === 'manifest-mismatch' ? 'f'.repeat(64) : manifestSha256,
          GITHUB_RUN_ID: '1210',
          BUNDLE_DIR: bundleDir,
          GATE_DIR: gateDir,
        },
        ghJson: (args) => {
          if (args.join(' ').includes('issue(number:'))
            return makeHoldIssueResponse('RELEASED');
          if (args.join(' ').includes('deployments(')) {
            const live = makeGraphqlDeploymentNode({
              databaseId: 100,
              sha: SHA_LIVE,
            });
            const pending = makeGraphqlDeploymentNode({
              databaseId: 101,
              sha: SHA_OTHER,
              latestState: 'IN_PROGRESS',
              latestDescription: 'v1 phase=cf-dispatch-started',
            });
            return makeDeploymentsGraphqlResponse(
              scenario === 'pending-deployment' ? [live, pending] : [live],
            );
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/runs/1210/jobs?per_page=100&page=1`
          )
            return {
              total_count: 1,
              jobs: [
                {
                  id: 12101,
                  name: scenario === 'wrong-job-name' ? 'build' : 'deploy',
                  status:
                    scenario === 'wrong-job-status'
                      ? 'completed'
                      : 'in_progress',
                },
              ],
            };
          throw new Error(`Unexpected ghJson: ${args.join(' ')}`);
        },
        ghSend: (_method, path, payload) => {
          sent.push({ path, payload });
          if (path === `repos/${REPO}/deployments`)
            return {
              id: 1215,
              sha: scenario === 'wrong-record-sha' ? SHA_OTHER : SHA_NEW,
            };
          return {};
        },
        git: () => SHA_NEW,
        checkIsAncestor: (a, b) => a === SHA_LIVE && b === SHA_NEW,
        execWrangler: (args) => wrangler.push(args),
        fetchCloudflareState: async () => ({
          cfDeployments: [
            {
              id: CF_DEP_NEW,
              createdOn: '2026-12-19T03:01:00Z',
              message: `deployRequestId=${requestId} mode=catch-up targetSha=${SHA_NEW}`,
              versions: [{ versionId: CF_VER_NEW, percentage: 100 }],
            },
          ],
          cfVersions: [{ id: CF_VER_NEW, tag: requestId }],
        }),
        writeOutputs: (out) => Object.assign(outputs, out),
        appendSummary: () => {},
        now: () => '2026-12-19T03:00:00Z',
      });

      if (reason === null) {
        await cli.run('deploy');
        expect(wrangler).toHaveLength(1);
        expect(outputs.outcome).toBe('success');
        return;
      }

      await expect(cli.run('deploy')).rejects.toThrow(reason);
      expect(wrangler).toEqual([]);
      expect(outputs).toEqual({});
      expect(sent.map(({ path }) => path)).toEqual(
        scenario === 'wrong-record-sha' ? [`repos/${REPO}/deployments`] : [],
      );
    },
  );
});
