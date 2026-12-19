import { describe, expect, it } from 'vitest';
import {
  checkLivePausedStatus,
  ensureAutoMergeDisabled,
  runDependabotAutoMerge,
} from './dependabot-auto-merge.mjs';
import { DEPENDABOT_LOGIN } from './lib/dependabot-policy.mjs';
import {
  DEFAULT_REQUIRED_CHECK_NAME,
  GITHUB_ACTIONS_APP_ID,
} from './lib/skill-sync-guard.mjs';

const REPO = 'rymetry/e2e-zero-to-hero';
const HEAD_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const PR_NODE_ID = 'PR_kwDO_TEST_101';

const INTEGRITY_1 = 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const INTEGRITY_2 = 'sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=';

function makeDependabotNpmContext({
  prNumber = 101,
  nodeId = PR_NODE_ID,
  headSha = HEAD_SHA,
  autoMerge = null as Record<string, unknown> | null,
  majorUpdate = false,
}: {
  prNumber?: number;
  nodeId?: string;
  headSha?: string;
  autoMerge?: Record<string, unknown> | null;
  majorUpdate?: boolean;
} = {}) {
  const nextVersion = majorUpdate ? '8.0.0' : '7.4.14';
  const nextSpecifier = majorUpdate ? '^8.0.0' : '^7.4.14';

  const basePackageJson = {
    name: 'e2e-zero-to-hero',
    private: true,
    type: 'module',
    dependencies: {
      astro: '^7.4.13',
    },
  };
  const headPackageJson = {
    name: 'e2e-zero-to-hero',
    private: true,
    type: 'module',
    dependencies: {
      astro: nextSpecifier,
    },
  };
  const baseLockfile = {
    lockfileVersion: '9.0',
    settings: {
      autoInstallPeers: true,
      excludeLinksFromLockfile: false,
    },
    importers: {
      '.': {
        dependencies: {
          astro: {
            specifier: '^7.4.13',
            version: '7.4.13',
          },
        },
      },
    },
    packages: {
      'astro@7.4.13': { resolution: { integrity: INTEGRITY_1 } },
    },
    snapshots: {
      'astro@7.4.13': {},
    },
  };
  const headLockfile = {
    lockfileVersion: '9.0',
    settings: {
      autoInstallPeers: true,
      excludeLinksFromLockfile: false,
    },
    importers: {
      '.': {
        dependencies: {
          astro: {
            specifier: nextSpecifier,
            version: nextVersion,
          },
        },
      },
    },
    packages: {
      [`astro@${nextVersion}`]: { resolution: { integrity: INTEGRITY_2 } },
    },
    snapshots: {
      [`astro@${nextVersion}`]: {},
    },
  };

  return {
    pr: {
      number: prNumber,
      nodeId,
      state: 'open',
      draft: false,
      merged: false,
      baseRef: 'main',
      baseSha: BASE_SHA,
      headRef: 'dependabot/npm_and_yarn/astro-7.4.14',
      headSha,
      headRepoFullName: REPO,
      user: { login: DEPENDABOT_LOGIN, type: 'Bot' },
      commitsCount: 1,
      changedFilesCount: 2,
      autoMerge,
      mergeableState: 'blocked',
    },
    commits: [
      {
        sha: headSha,
        authorLogin: DEPENDABOT_LOGIN,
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
      basePackageJson,
      headPackageJson,
      baseLockfile,
      headLockfile,
    },
    resolvedTagShas: {},
  };
}

function makeHttpError(status: number, message: string) {
  const err = new Error(`gh: ${message} (HTTP ${status})`) as Error & {
    status: number;
    stderr: string;
  };
  err.status = status;
  err.stderr = `gh: ${message} (HTTP ${status})`;
  return err;
}

describe('checkLivePausedStatus', () => {
  it('returns ENV_PAUSED immediately when envPaused is true without calling API', () => {
    let called = false;
    const res = checkLivePausedStatus({
      repo: REPO,
      envPaused: 'true',
      ghJson: () => {
        called = true;
        return {};
      },
    });
    expect(res.paused).toBe(true);
    expect(res.reason).toBe('ENV_PAUSED');
    expect(called).toBe(false);
  });

  it('returns WORKFLOW_DISABLED when workflow state is not active', () => {
    const res = checkLivePausedStatus({
      repo: REPO,
      envPaused: '',
      ghJson: (args) => {
        if (
          args[1] ===
          `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
        ) {
          return { state: 'disabled_manually' };
        }
        throw new Error(`Unexpected call: ${args.join(' ')}`);
      },
    });
    expect(res.paused).toBe(true);
    expect(res.reason).toBe('WORKFLOW_DISABLED');
  });

  it('returns LIVE_VAR_PAUSED when live repo variable is true, and ACTIVE on 404 or false', () => {
    const pausedRes = checkLivePausedStatus({
      repo: REPO,
      envPaused: '',
      ghJson: (args) => {
        if (args[1].includes('/workflows/')) return { state: 'active' };
        if (args[1].includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
          return { name: 'DEPENDABOT_AUTO_MERGE_PAUSED', value: 'true' };
        }
        throw new Error(`Unexpected call: ${args.join(' ')}`);
      },
    });
    expect(pausedRes.paused).toBe(true);
    expect(pausedRes.reason).toBe('LIVE_VAR_PAUSED');

    const active404 = checkLivePausedStatus({
      repo: REPO,
      envPaused: '',
      ghJson: (args) => {
        if (args[1].includes('/workflows/')) return { state: 'active' };
        throw makeHttpError(404, 'Not Found');
      },
    });
    expect(active404.paused).toBe(false);
    expect(active404.reason).toBe('ACTIVE');

    const activeFalse = checkLivePausedStatus({
      repo: REPO,
      envPaused: '',
      ghJson: (args) => {
        if (args[1].includes('/workflows/')) return { state: 'active' };
        return { name: 'DEPENDABOT_AUTO_MERGE_PAUSED', value: 'false' };
      },
    });
    expect(activeFalse.paused).toBe(false);
    expect(activeFalse.reason).toBe('ACTIVE');
  });

  it('warns and falls back to workflow active state on HTTP 403 for live variable, and fails closed on HTTP 500 or workflow fetch error', () => {
    const warnings: unknown[] = [];
    const fallbackRes = checkLivePausedStatus({
      repo: REPO,
      envPaused: '',
      warn: (...args) => warnings.push(args.join(' ')),
      ghJson: (args) => {
        if (args[1].includes('/workflows/')) return { state: 'active' };
        throw makeHttpError(403, 'Resource not accessible by integration');
      },
    });
    expect(fallbackRes.paused).toBe(false);
    expect(fallbackRes.reason).toBe('ACTIVE_WORKFLOW_FALLBACK');
    expect(warnings).toHaveLength(1);

    const var500 = checkLivePausedStatus({
      repo: REPO,
      envPaused: '',
      ghJson: (args) => {
        if (args[1].includes('/workflows/')) return { state: 'active' };
        throw makeHttpError(500, 'Internal Server Error');
      },
    });
    expect(var500.paused).toBe(true);
    expect(var500.reason).toBe('PAUSE_STATUS_UNKNOWN');

    const wfErr = checkLivePausedStatus({
      repo: REPO,
      envPaused: '',
      ghJson: () => {
        throw makeHttpError(503, 'Service Unavailable');
      },
    });
    expect(wfErr.paused).toBe(true);
    expect(wfErr.reason).toBe('PAUSE_STATUS_UNKNOWN');
  });
});

describe('ensureAutoMergeDisabled', () => {
  it('calls disablePullRequestAutoMerge and verifies autoMergeRequest === null via GraphQL read-back', () => {
    const calls: string[] = [];
    const res = ensureAutoMergeDisabled({
      repo: REPO,
      prNumber: 101,
      nodeId: PR_NODE_ID,
      ghJson: (args) => {
        const joined = args.join(' ');
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable');
          expect(joined).toContain(`pullRequestId=${PR_NODE_ID}`);
          return {
            data: {
              disablePullRequestAutoMerge: {
                pullRequest: { id: PR_NODE_ID, autoMergeRequest: null },
              },
            },
          };
        }
        if (joined.includes('ReadDependabotAutoMergeState')) {
          calls.push('read-back');
          expect(joined).toContain('prNumber=101');
          return {
            data: {
              repository: {
                pullRequest: { id: PR_NODE_ID, autoMergeRequest: null },
              },
            },
          };
        }
        throw new Error(`Unexpected call: ${joined}`);
      },
    });

    expect(calls).toEqual(['disable', 'read-back']);
    expect(res).toEqual({ disabled: true, autoMergeRequest: null });
  });

  it('throws when read-back still reports an active autoMergeRequest', () => {
    expect(() =>
      ensureAutoMergeDisabled({
        repo: REPO,
        prNumber: 101,
        nodeId: PR_NODE_ID,
        ghJson: (args) => {
          const joined = args.join(' ');
          if (joined.includes('disablePullRequestAutoMerge')) {
            return {
              data: {
                disablePullRequestAutoMerge: {
                  pullRequest: { id: PR_NODE_ID, autoMergeRequest: null },
                },
              },
            };
          }
          return {
            data: {
              repository: {
                pullRequest: {
                  id: PR_NODE_ID,
                  autoMergeRequest: {
                    enabledAt: '2026-12-19T01:00:00Z',
                    mergeMethod: 'SQUASH',
                  },
                },
              },
            },
          };
        },
      }),
    ).toThrow(/autoMergeRequest が残存/);
  });

  it('succeeds idempotently when mutation reports auto-merge is not enabled and read-back confirms null', () => {
    const res = ensureAutoMergeDisabled({
      repo: REPO,
      prNumber: 101,
      nodeId: PR_NODE_ID,
      ghJson: (args) => {
        const joined = args.join(' ');
        if (joined.includes('disablePullRequestAutoMerge')) {
          throw new Error(
            'Pull request auto merge is not enabled for this pull request',
          );
        }
        return {
          data: {
            repository: {
              pullRequest: { id: PR_NODE_ID, autoMergeRequest: null },
            },
          },
        };
      },
    });
    expect(res).toEqual({ disabled: true, autoMergeRequest: null });
  });
});

describe('runDependabotAutoMerge: stale auto-merge disabling and mid-run pause races', () => {
  it('disables existing autoMerge reservation and verifies read-back null when paused', () => {
    const calls: string[] = [];
    const sent: Array<{ method: string; path: string }> = [];
    const summary: string[] = [];

    const result = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '101',
        DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
      },
      fetchLiveDependabotPrContext: () =>
        makeDependabotNpmContext({
          prNumber: 101,
          autoMerge: { enabled_by: { login: 'github-actions[bot]' } },
        }),
      ghJson: (args) => {
        const joined = args.join(' ');
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable');
          return {
            data: {
              disablePullRequestAutoMerge: {
                pullRequest: { id: PR_NODE_ID, autoMergeRequest: null },
              },
            },
          };
        }
        if (joined.includes('ReadDependabotAutoMergeState')) {
          calls.push('read-back');
          return {
            data: {
              repository: {
                pullRequest: { id: PR_NODE_ID, autoMergeRequest: null },
              },
            },
          };
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      ghSend: (method, path) => {
        sent.push({ method, path });
        return {};
      },
      appendStepSummary: (lines) => summary.push(...lines),
      log: () => {},
    });

    expect(result.action).toBe('skipped');
    expect(result.disabledStaleAutoMerge).toBe(true);
    expect(calls).toEqual(['disable', 'read-back']);
    expect(sent).toEqual([]);
    expect(summary.join('\n')).toContain('autoMergeRequest === null');
  });

  it('disables existing autoMerge reservation and verifies read-back null when PR changes to MAJOR_NPM_UPDATE', () => {
    const calls: string[] = [];
    const sent: Array<{ method: string; path: string }> = [];
    const summary: string[] = [];

    const result = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '102',
      },
      fetchLiveDependabotPrContext: () =>
        makeDependabotNpmContext({
          prNumber: 102,
          nodeId: 'PR_MAJOR_102',
          majorUpdate: true,
          autoMerge: { enabled_by: { login: 'github-actions[bot]' } },
        }),
      ghJson: (args) => {
        const joined = args.join(' ');
        if (args[1]?.includes('/workflows/')) return { state: 'active' };
        if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
          throw makeHttpError(404, 'Not Found');
        }
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable');
          return {
            data: {
              disablePullRequestAutoMerge: {
                pullRequest: { id: 'PR_MAJOR_102', autoMergeRequest: null },
              },
            },
          };
        }
        if (joined.includes('ReadDependabotAutoMergeState')) {
          calls.push('read-back');
          return {
            data: {
              repository: {
                pullRequest: { id: 'PR_MAJOR_102', autoMergeRequest: null },
              },
            },
          };
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      ghSend: (method, path) => {
        sent.push({ method, path });
        return {};
      },
      appendStepSummary: (lines) => summary.push(...lines),
      log: () => {},
    });

    expect(result.action).toBe('skipped');
    expect(result.disabledStaleAutoMerge).toBe(true);
    expect(result.policy?.reasonCode).toBe('MAJOR_NPM_UPDATE');
    expect(calls).toEqual(['disable', 'read-back']);
    expect(sent).toEqual([]);
    expect(summary.join('\n')).toContain('MAJOR_NPM_UPDATE');
    expect(summary.join('\n')).toContain('autoMergeRequest === null');
  });

  it('aborts BEFORE calling enablePullRequestAutoMerge when pause flips true right after approval', () => {
    const calls: string[] = [];
    let pauseChecks = 0;

    const result = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '103',
      },
      fetchLiveDependabotPrContext: () =>
        makeDependabotNpmContext({ prNumber: 103, autoMerge: null }),
      ghJson: (args) => {
        const joined = args.join(' ');
        if (args[1]?.includes('/workflows/')) {
          return { state: 'active' };
        }
        if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
          pauseChecks += 1;
          if (pauseChecks === 1) {
            throw makeHttpError(404, 'Not Found');
          }
          return { name: 'DEPENDABOT_AUTO_MERGE_PAUSED', value: 'true' };
        }
        if (args[1]?.includes('/pulls/103/reviews')) {
          return [];
        }
        if (joined.includes('enablePullRequestAutoMerge')) {
          calls.push('enable');
          return {};
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      ghSend: (method, path) => {
        calls.push(`${method}:${path}`);
        return {};
      },
      appendStepSummary: () => {},
      log: () => {},
    });

    expect(pauseChecks).toBe(2);
    expect(result.action).toBe('aborted_paused');
    expect(result.phase).toBe('pre-enable');
    expect(calls).toEqual([`POST:repos/${REPO}/pulls/103/reviews`]);
    expect(calls).not.toContain('enable');
  });

  it('disables existing auto-merge reservation if pause flips true right after approval', () => {
    const calls: string[] = [];
    let pauseChecks = 0;

    const result = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '106',
      },
      fetchLiveDependabotPrContext: () =>
        makeDependabotNpmContext({
          prNumber: 106,
          nodeId: 'PR_PRE_ENABLE_106',
          autoMerge: { enabled_by: { login: 'github-actions[bot]' } },
        }),
      ghJson: (args) => {
        const joined = args.join(' ');
        if (args[1]?.includes('/workflows/')) {
          pauseChecks += 1;
          return { state: pauseChecks >= 2 ? 'disabled_manually' : 'active' };
        }
        if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
          throw makeHttpError(404, 'Not Found');
        }
        if (args[1]?.includes('/pulls/106/reviews')) {
          return [
            {
              user: { login: 'github-actions[bot]' },
              commit_id: HEAD_SHA,
              state: 'APPROVED',
            },
          ];
        }
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable');
          return {
            data: {
              disablePullRequestAutoMerge: {
                pullRequest: {
                  id: 'PR_PRE_ENABLE_106',
                  autoMergeRequest: null,
                },
              },
            },
          };
        }
        if (joined.includes('ReadDependabotAutoMergeState')) {
          calls.push('read-back');
          return {
            data: {
              repository: {
                pullRequest: {
                  id: 'PR_PRE_ENABLE_106',
                  autoMergeRequest: null,
                },
              },
            },
          };
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      appendStepSummary: () => {},
      log: () => {},
    });

    expect(result.action).toBe('aborted_paused');
    expect(result.phase).toBe('pre-enable');
    expect(result.disabledAutoMerge).toBe(true);
    expect(calls).toEqual(['disable', 'read-back']);
  });

  it('immediately disables auto-merge and reads back null when pause flips true right after enablePullRequestAutoMerge', () => {
    const calls: string[] = [];
    let pauseChecks = 0;

    const result = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '104',
      },
      fetchLiveDependabotPrContext: () =>
        makeDependabotNpmContext({
          prNumber: 104,
          nodeId: 'PR_RACE_104',
          autoMerge: null,
        }),
      ghJson: (args) => {
        const joined = args.join(' ');
        if (args[1]?.includes('/workflows/')) {
          pauseChecks += 1;
          // 1: initial check (active), 2: pre-enable check (active), 3: post-enable check (disabled!)
          return { state: pauseChecks >= 3 ? 'disabled_manually' : 'active' };
        }
        if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
          throw makeHttpError(404, 'Not Found');
        }
        if (args[1]?.includes('/pulls/104/reviews')) {
          return [
            {
              user: { login: 'github-actions[bot]' },
              commit_id: HEAD_SHA,
              state: 'APPROVED',
            },
          ];
        }
        if (joined.includes('enablePullRequestAutoMerge')) {
          calls.push('enable');
          return {
            data: {
              enablePullRequestAutoMerge: {
                pullRequest: {
                  autoMergeRequest: {
                    enabledAt: '2026-12-19T03:00:00Z',
                    mergeMethod: 'SQUASH',
                  },
                },
              },
            },
          };
        }
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable');
          return {
            data: {
              disablePullRequestAutoMerge: {
                pullRequest: { id: 'PR_RACE_104', autoMergeRequest: null },
              },
            },
          };
        }
        if (joined.includes('ReadDependabotAutoMergeState')) {
          calls.push('read-back');
          return {
            data: {
              repository: {
                pullRequest: { id: 'PR_RACE_104', autoMergeRequest: null },
              },
            },
          };
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      ghSend: () => {
        throw new Error('Unexpected ghSend');
      },
      appendStepSummary: () => {},
      log: () => {},
    });

    expect(pauseChecks).toBe(3);
    expect(result.action).toBe('aborted_paused');
    expect(result.phase).toBe('post-enable');
    expect(result.disabledAutoMerge).toBe(true);
    expect(calls).toEqual(['enable', 'disable', 'read-back']);
  });

  it('aborts BEFORE PUT /merge on clean-status fallback when pause flips true right before direct merge', () => {
    const sent: Array<{ method: string; path: string }> = [];
    let pauseChecks = 0;

    const result = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '105',
      },
      fetchLiveDependabotPrContext: () =>
        makeDependabotNpmContext({ prNumber: 105, autoMerge: null }),
      ghJson: (args) => {
        const joined = args.join(' ');
        if (args[1]?.includes('/workflows/')) return { state: 'active' };
        if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
          pauseChecks += 1;
          // 1: initial, 2: pre-enable, 3: pre-merge -> flipped true!
          if (pauseChecks < 3) {
            throw makeHttpError(404, 'Not Found');
          }
          return { name: 'DEPENDABOT_AUTO_MERGE_PAUSED', value: 'true' };
        }
        if (args[1]?.includes('/pulls/105/reviews')) {
          return [
            {
              user: { login: 'github-actions[bot]' },
              commit_id: HEAD_SHA,
              state: 'APPROVED',
            },
          ];
        }
        if (joined.includes('enablePullRequestAutoMerge')) {
          return {
            errors: [{ message: 'Pull request is in clean status' }],
          };
        }
        if (args[1] === `repos/${REPO}/pulls/105`) {
          return {
            state: 'open',
            merged: false,
            draft: false,
            head: { sha: HEAD_SHA },
            auto_merge: null,
          };
        }
        if (args[1]?.includes(`/commits/${HEAD_SHA}/check-runs`)) {
          return {
            check_runs: [
              {
                id: 9001,
                name: DEFAULT_REQUIRED_CHECK_NAME,
                app: { id: GITHUB_ACTIONS_APP_ID },
                head_sha: HEAD_SHA,
                status: 'completed',
                conclusion: 'success',
              },
            ],
          };
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      ghSend: (method, path) => {
        sent.push({ method, path });
        return {};
      },
      appendStepSummary: () => {},
      log: () => {},
    });

    expect(pauseChecks).toBe(3);
    expect(result.action).toBe('aborted_paused');
    expect(result.phase).toBe('pre-merge');
    expect(sent).toEqual([]);
  });
});

describe('runDependabotAutoMerge: --emergency-stop mode', () => {
  it('sweeps all open Dependabot PR auto-merge reservations across pages, verifies 0 remaining, and confirms stop excluding self run', () => {
    const disabledNodes: string[] = [];
    const outputs: Record<string, string> = {};
    let listCalls = 0;

    const result = runDependabotAutoMerge({
      argv: ['--emergency-stop'],
      env: {
        GH_REPO: REPO,
        GITHUB_RUN_ID: '777',
        DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
      },
      ghJson: (args) => {
        const joined = args.join(' ');
        if (joined.includes('ListOpenPullRequestsAutoMerge')) {
          const hasCursor = joined.includes('cursor=CUR_2');
          if (!hasCursor) {
            listCalls += 1;
            const isReadBack = listCalls >= 2;
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: true, endCursor: 'CUR_2' },
                    nodes: [
                      {
                        id: 'PR_HUMAN_1',
                        number: 10,
                        author: { __typename: 'User', login: 'rymetry' },
                        autoMergeRequest: {
                          enabledAt: '2026-12-19T01:00:00Z',
                          mergeMethod: 'SQUASH',
                        },
                      },
                      {
                        id: 'PR_DEP_11',
                        number: 11,
                        author: { __typename: 'Bot', login: 'dependabot' },
                        autoMergeRequest: isReadBack
                          ? null
                          : {
                              enabledAt: '2026-12-19T01:00:00Z',
                              mergeMethod: 'SQUASH',
                            },
                      },
                    ],
                  },
                },
              },
            };
          }
          const isReadBack = listCalls >= 2;
          return {
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'PR_DEP_12',
                      number: 12,
                      author: { __typename: 'Bot', login: 'dependabot' },
                      autoMergeRequest: null,
                    },
                    {
                      id: 'PR_DEP_13',
                      number: 13,
                      author: { __typename: 'Bot', login: 'dependabot' },
                      autoMergeRequest: isReadBack
                        ? null
                        : {
                            enabledAt: '2026-12-19T01:05:00Z',
                            mergeMethod: 'SQUASH',
                          },
                    },
                  ],
                },
              },
            },
          };
        }
        if (joined.includes('disablePullRequestAutoMerge')) {
          const idMatch = joined.match(/pullRequestId=(\S+)/);
          if (idMatch) disabledNodes.push(idMatch[1]);
          return {
            data: {
              disablePullRequestAutoMerge: {
                pullRequest: { id: idMatch?.[1] ?? '', autoMergeRequest: null },
              },
            },
          };
        }
        if (joined.includes('ReadDependabotAutoMergeState')) {
          return {
            data: {
              repository: {
                pullRequest: { id: 'PR', autoMergeRequest: null },
              },
            },
          };
        }
        if (
          args[1] ===
          `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml/runs?status=in_progress&per_page=100&page=1`
        ) {
          return {
            workflow_runs: [{ id: 777, status: 'in_progress' }], // self run only
          };
        }
        if (
          args[1] ===
          `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml/runs?status=queued&per_page=100&page=1`
        ) {
          return { workflow_runs: [] };
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      appendStepSummary: () => {},
      log: () => {},
    });

    expect(disabledNodes).toEqual(['PR_DEP_11', 'PR_DEP_13']);
    expect(result.action).toBe('emergency_stop');
    expect(result.stopStatus).toBe('STOP_CONFIRMED');
    expect(result.disabledPrNumbers).toEqual([11, 13]);
    expect(result.remainingAutoMergePrs).toEqual([]);
    expect(result.otherActiveRuns).toEqual([]);
    expect(outputs).toEqual({
      stop_status: 'STOP_CONFIRMED',
      pause_reason: 'ENV_PAUSED',
      disabled_pr_numbers: '11,13',
      remaining_auto_merge_count: '0',
      other_active_runs_count: '0',
    });
  });

  it('fails closed when another dependabot-auto-merge run is still active or when a reservation remains on read-back', () => {
    // 1) Other active/queued workflow run exists
    expect(() =>
      runDependabotAutoMerge({
        argv: [],
        env: {
          GH_REPO: REPO,
          MODE: 'emergency-stop',
          GITHUB_RUN_ID: '777',
          DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
        },
        ghJson: (args) => {
          const joined = args.join(' ');
          if (joined.includes('ListOpenPullRequestsAutoMerge')) {
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [],
                  },
                },
              },
            };
          }
          if (args[1]?.includes('status=in_progress')) {
            return {
              workflow_runs: [{ id: 777, status: 'in_progress' }],
            };
          }
          if (args[1]?.includes('status=queued')) {
            return {
              workflow_runs: [{ id: 888, status: 'queued' }],
            };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: () => {},
        appendStepSummary: () => {},
        log: () => {},
      }),
    ).toThrow(/otherActiveRuns=1/);

    // 2) Read-back after sweep still sees an active autoMergeRequest
    let listCount = 0;
    expect(() =>
      runDependabotAutoMerge({
        argv: ['--emergency-stop'],
        env: {
          GH_REPO: REPO,
          GITHUB_RUN_ID: '777',
          DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
        },
        ghJson: (args) => {
          const joined = args.join(' ');
          if (joined.includes('ListOpenPullRequestsAutoMerge')) {
            listCount += 1;
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes:
                      listCount === 1
                        ? []
                        : [
                            {
                              id: 'PR_CONCURRENT_99',
                              number: 99,
                              author: {
                                __typename: 'Bot',
                                login: 'dependabot',
                              },
                              autoMergeRequest: {
                                enabledAt: '2026-12-19T03:00:00Z',
                                mergeMethod: 'SQUASH',
                              },
                            },
                          ],
                  },
                },
              },
            };
          }
          if (args[1]?.includes('runs?status=')) {
            return { workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: () => {},
        appendStepSummary: () => {},
        log: () => {},
      }),
    ).toThrow(/remainingAutoMerge=1/);

    // 3) Workflow active & variable not paused -> cannot claim stop confirmed
    expect(() =>
      runDependabotAutoMerge({
        argv: ['--emergency-stop'],
        env: {
          GH_REPO: REPO,
          GITHUB_RUN_ID: '777',
        },
        ghJson: (args) => {
          const joined = args.join(' ');
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            return { state: 'active' };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(404, 'Not Found');
          }
          if (joined.includes('ListOpenPullRequestsAutoMerge')) {
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [],
                  },
                },
              },
            };
          }
          if (args[1]?.includes('runs?status=')) {
            return { workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: () => {},
        appendStepSummary: () => {},
        log: () => {},
      }),
    ).toThrow(/pauseReason=ACTIVE/);
  });
});
