import { assert, describe, expect, it } from 'vitest';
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
  it('fails closed for an unknown live workflow state', () => {
    const result = checkLivePausedStatus({
      repo: REPO,
      ghJson: () => ({ state: 'invalid' }),
    });
    expect(result).toMatchObject({
      paused: true,
      reason: 'PAUSE_STATUS_UNKNOWN',
    });
    expect(result.detail).toContain('invalid');
  });

  it('returns ENV_PAUSED immediately when envPaused is true without calling API and describes env snapshot accurately', () => {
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
    expect(res.detail).toContain('起動時スナップショット');
    expect(called).toBe(false);
  });

  it.each(['TRUE', 'True', '1', 'yes', 'on', 'tru', '0', 'no', 'off'])(
    'pauses when the variable is %s in either source',
    (value) => {
      const ghJson = (args: string[]) => {
        if (args[1]?.includes('/workflows/')) return { state: 'active' };
        return { value };
      };
      expect(
        checkLivePausedStatus({ repo: REPO, envPaused: value, ghJson }),
      ).toMatchObject({ paused: true, reason: 'ENV_PAUSED' });
      expect(checkLivePausedStatus({ repo: REPO, ghJson })).toMatchObject({
        paused: true,
        reason: 'LIVE_VAR_PAUSED',
      });
    },
  );

  it.each(['', '  ', 'false', 'False', ' FALSE '])(
    'permits auto-merge with an inactive pause value %j',
    (value) => {
      const ghJson = (args: string[]) =>
        args[1]?.includes('/workflows/') ? { state: 'active' } : { value };
      expect(
        checkLivePausedStatus({ repo: REPO, envPaused: value, ghJson }),
      ).toMatchObject({ paused: false, reason: 'ACTIVE' });
    },
  );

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
    expect(String(warnings[0])).toContain(
      'gh workflow disable dependabot-auto-merge.yml',
    );
    expect(String(warnings[0])).toContain('HTTP 403');
    expect(fallbackRes.detail).toContain('起動時 env スナップショット');
    expect(fallbackRes.detail).toContain('actions: read');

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

  const forbidden = 'Resource not accessible by integration';
  const denied = `gh: ${forbidden} (HTTP 403)`;
  const body = JSON.stringify({ message: forbidden, status: '403' });
  it.each([
    ['unknown error', '', 'gh: Forbidden (HTTP 403)'],
    ['unconfirmed status', '', forbidden],
    ['malformed body', '{', denied],
    ['missing message', '{"status":"403"}', denied],
    [
      'missing status and diagnostic',
      JSON.stringify({ message: forbidden }),
      '',
    ],
    [
      'conflicting status in response',
      JSON.stringify({ message: forbidden, status: 500 }),
      denied,
    ],
    [
      'rate limit in JSON',
      '{"status":"403","message":"API rate limit exceeded"}',
      denied,
    ],
    ['rate limit in stderr', body, 'gh: API rate limit exceeded (HTTP 403)'],
    [
      'conflicting HTTP status',
      body,
      'gh: Resource not accessible by integration (HTTP 500)',
    ],
    ['conflicting 404', '{"message":"Not Found","status":"404"}', denied],
    ['unknown stderr', body, 'gh: Forbidden (HTTP 403)'],
  ])(
    'rejects an ambiguous variable permission error: %s',
    (_, stdout, stderr) => {
      const warnings: string[] = [];
      const result = checkLivePausedStatus({
        repo: REPO,
        ghJson: (args) => {
          if (args[1].includes('/workflows/')) return { state: 'active' };
          throw Object.assign(new Error('Command failed'), { stdout, stderr });
        },
        warn: (...args) => warnings.push(args.join(' ')),
      });
      expect(result).toMatchObject({
        paused: true,
        reason: 'PAUSE_STATUS_UNKNOWN',
      });
      expect(result.detail).toContain(stderr);
      expect(warnings).toEqual([]);
    },
  );

  it('accepts an explicit integration permission error in GitHub JSON alone', () => {
    const result = checkLivePausedStatus({
      repo: REPO,
      ghJson: (args) => {
        if (args[1].includes('/workflows/')) return { state: 'active' };
        throw Object.assign(new Error('Command failed'), {
          stdout: JSON.stringify({ status: 403, message: forbidden }),
        });
      },
      warn: () => {},
    });
    expect(result).toMatchObject({
      paused: false,
      reason: 'ACTIVE_WORKFLOW_FALLBACK',
    });
  });

  it('fails closed with PAUSE_STATUS_UNKNOWN when HTTP 500 error wraps 404 or 403 substrings in stdout or stderr', () => {
    const wrappedErrors = [
      [
        'JSON status 500 and stderr HTTP 500 wrapping upstream HTTP 404',
        Object.assign(new Error('Command failed'), {
          stdout: '{"message":"upstream HTTP 404","status":"500"}',
          stderr: 'gh: upstream HTTP 404 (HTTP 500)\n',
        }),
      ],
      [
        'stderr HTTP 500 wrapping upstream 404 Not Found',
        Object.assign(new Error('Command failed'), {
          stderr: 'gh: upstream 404 Not Found (HTTP 500)',
        }),
      ],
      [
        'JSON status 500 and stderr HTTP 500 wrapping upstream HTTP 403',
        Object.assign(new Error('Command failed'), {
          stdout: '{"message":"upstream HTTP 403","status":"500"}',
          stderr: 'gh: upstream HTTP 403 (HTTP 500)\n',
        }),
      ],
      [
        'JSON status 500 wrapping Resource not accessible by integration',
        Object.assign(new Error('Command failed'), {
          stdout:
            '{"message":"Resource not accessible by integration","status":"500"}',
          stderr: 'gh: Resource not accessible by integration (HTTP 500)\n',
        }),
      ],
    ] as const;

    for (const [label, wrappedErr] of wrappedErrors) {
      const warnings: string[] = [];
      const res = checkLivePausedStatus({
        repo: REPO,
        envPaused: '',
        warn: (...args) => warnings.push(args.join(' ')),
        ghJson: (args) => {
          if (args[1].includes('/workflows/')) return { state: 'active' };
          throw wrappedErr;
        },
      });
      expect(res.paused, label).toBe(true);
      expect(res.reason, label).toBe('PAUSE_STATUS_UNKNOWN');
      expect(warnings, label).toEqual([]);
    }

    const genuine404 = checkLivePausedStatus({
      repo: REPO,
      envPaused: '',
      ghJson: (args) => {
        if (args[1].includes('/workflows/')) return { state: 'active' };
        throw Object.assign(new Error('Command failed'), {
          stdout: '{"message":"Not Found","status":"404"}',
          stderr: 'gh: Not Found (HTTP 404)\n',
        });
      },
    });
    expect(genuine404.paused).toBe(false);
    expect(genuine404.reason).toBe('ACTIVE');

    const fallback403Warnings: string[] = [];
    const genuine403 = checkLivePausedStatus({
      repo: REPO,
      envPaused: '',
      warn: (...args) => fallback403Warnings.push(args.join(' ')),
      ghJson: (args) => {
        if (args[1].includes('/workflows/')) return { state: 'active' };
        throw Object.assign(new Error('Command failed'), {
          stdout:
            '{"message":"Resource not accessible by integration","status":"403"}',
          stderr: 'gh: Resource not accessible by integration (HTTP 403)\n',
        });
      },
    });
    expect(genuine403.paused).toBe(false);
    expect(genuine403.reason).toBe('ACTIVE_WORKFLOW_FALLBACK');
    expect(fallback403Warnings).toHaveLength(1);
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
          expect(args.slice(4)).toEqual([
            '-f',
            'owner=rymetry',
            '-f',
            'name=e2e-zero-to-hero',
            '-F',
            'prNumber=101',
          ]);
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

  it('rejects a null reservation read back from a different PR', () => {
    expect(() =>
      ensureAutoMergeDisabled({
        repo: REPO,
        prNumber: 101,
        nodeId: PR_NODE_ID,
        ghJson: (args) =>
          args.join(' ').includes('disablePullRequestAutoMerge')
            ? {}
            : {
                data: {
                  repository: {
                    pullRequest: { id: 'PR_OTHER', autoMergeRequest: null },
                  },
                },
              },
      }),
    ).toThrow(/PR #101.*read-back.*識別情報/);
  });

  it.each([
    ['mutation', 'disablePullRequestAutoMerge failed: denied'],
    [
      'read-back',
      'PR #101 の autoMergeRequest read-back に失敗しました: denied',
    ],
  ])('rejects partial GraphQL data on %s', (failure, expected) => {
    const calls: string[] = [];
    expect(() =>
      ensureAutoMergeDisabled({
        repo: REPO,
        prNumber: 101,
        nodeId: PR_NODE_ID,
        ghJson: (args) => {
          const operation = args
            .join(' ')
            .includes('disablePullRequestAutoMerge')
            ? 'mutation'
            : 'read-back';
          calls.push(operation);
          return {
            errors: operation === failure ? [{ message: 'denied' }] : [],
            data: {
              repository: {
                pullRequest: { id: PR_NODE_ID, autoMergeRequest: null },
              },
            },
          };
        },
      }),
    ).toThrow(expected);
    expect(calls).toEqual(
      failure === 'mutation' ? ['mutation'] : ['mutation', 'read-back'],
    );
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
  it.each([
    ['paused', null],
    ['workflow unavailable', /PAUSE_STATUS_UNKNOWN.*502/],
    ['variable rate limit', /PAUSE_STATUS_UNKNOWN.*secondary rate limit/],
  ] as const)(
    'cancels an existing reservation and reports an unavailable pause check (%s)',
    (scenario, failure) => {
      const calls: string[] = [];
      const sent: Array<{ method: string; path: string }> = [];
      const summary: string[] = [];
      let fullContextCalled = false;

      const check = () =>
        runDependabotAutoMerge({
          argv: [],
          env: {
            GH_REPO: REPO,
            PR_NUMBER: '101',
            DEPENDABOT_AUTO_MERGE_PAUSED: failure ? '' : 'true',
          },
          fetchLiveDependabotPrContext: () => {
            fullContextCalled = true;
            throw new Error('commits/files/diff fetch failed with HTTP 500');
          },
          ghJson: (args) => {
            const joined = args.join(' ');
            if (joined.includes('/workflows/')) {
              if (scenario === 'variable rate limit')
                return { state: 'active' };
              throw makeHttpError(502, 'Bad Gateway');
            }
            if (joined.includes('/variables/'))
              throw makeHttpError(
                403,
                'You have exceeded a secondary rate limit.',
              );
            if (joined.includes('ReadDependabotPrLightweightMeta')) {
              calls.push('lightweight-meta');
              return {
                data: {
                  repository: {
                    pullRequest: {
                      id: PR_NODE_ID,
                      number: 101,
                      state: 'OPEN',
                      merged: false,
                      headRefOid: HEAD_SHA,
                      author: { __typename: 'Bot', login: 'dependabot' },
                      autoMergeRequest: {
                        enabledAt: '2026-12-19T01:00:00Z',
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

      if (failure) {
        expect(check).toThrow(failure);
      } else {
        const result = check();
        expect(result.action).toBe('skipped');
        assert('disabledStaleAutoMerge' in result);
        expect(result.disabledStaleAutoMerge).toBe(true);
      }
      expect(fullContextCalled).toBe(false);
      expect(calls).toEqual(['lightweight-meta', 'disable', 'read-back']);
      expect(sent).toEqual([]);
      expect(summary.join('\n')).toContain('autoMergeRequest === null');
    },
  );

  it.each([
    ['initial', 1, true],
    ['pre-enable', 2, true],
    ['pre-enable', 2, false],
    ['post-approval', 3, true],
    ['post-approval', 3, false],
    ['post-enable', 3, true],
    ['post-enable', 3, false],
    ['pre-merge', 3, true],
    ['pre-merge', 3, false],
  ] as const)(
    'reports the pause failure at %s (pause checks=%i, cleanup fails=%j)',
    (phase, failure, cleanupFails) => {
      let checks = 0;
      const events: string[] = [];
      const summary: string[] = [];
      const reservation = { enabled_by: { login: 'github-actions[bot]' } };
      expect(() =>
        runDependabotAutoMerge({
          argv: [],
          env: { GH_REPO: REPO, PR_NUMBER: '101' },
          fetchLiveDependabotPrContext: () =>
            makeDependabotNpmContext({
              autoMerge:
                phase === 'pre-enable' || phase === 'post-approval'
                  ? reservation
                  : null,
            }),
          ghJson: (args) => {
            const path = args[1];
            const query = args.join(' ');
            if (path.includes('/workflows/')) {
              if (++checks === failure) throw makeHttpError(502, 'Bad Gateway');
              return { state: 'active' };
            }
            if (path.includes('/variables/')) return { value: 'false' };
            if (path.includes('/pulls/101/reviews'))
              return [
                {
                  user: { login: 'github-actions[bot]' },
                  commit_id: HEAD_SHA,
                  state: 'APPROVED',
                },
              ];
            if (query.includes('enablePullRequestAutoMerge')) {
              if (phase === 'pre-merge')
                return {
                  errors: [{ message: 'Pull request is in clean status' }],
                };
              return {
                data: {
                  enablePullRequestAutoMerge: {
                    pullRequest: { autoMergeRequest: reservation },
                  },
                },
              };
            }
            if (path === `repos/${REPO}/pulls/101`)
              return {
                state: 'open',
                merged: false,
                draft: false,
                base: { ref: 'main' },
                head: { sha: HEAD_SHA },
                user: { login: DEPENDABOT_LOGIN, type: 'Bot' },
                auto_merge: reservation,
              };
            if (path.includes('/check-runs'))
              return {
                total_count: 1,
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
            if (query.includes('ReadDependabotPrLightweightMeta')) {
              events.push('read');
              throw makeHttpError(503, 'Service Unavailable');
            }
            if (query.includes('disablePullRequestAutoMerge')) {
              events.push('disable');
              if (cleanupFails) throw makeHttpError(503, 'Service Unavailable');
              return {
                data: {
                  disablePullRequestAutoMerge: {
                    pullRequest: { id: PR_NODE_ID, autoMergeRequest: null },
                  },
                },
              };
            }
            if (query.includes('ReadDependabotAutoMergeState')) {
              events.push('read-back');
              return {
                data: {
                  repository: {
                    pullRequest: { id: PR_NODE_ID, autoMergeRequest: null },
                  },
                },
              };
            }
            throw new Error(`Unexpected request: ${query}`);
          },
          ghSend: () => {
            throw new Error('unexpected write');
          },
          log: () => {},
          warn: (...args) => events.push(args.join(' ')),
          appendStepSummary: (lines) => summary.push(...lines),
        }),
      ).toThrow(cleanupFails ? /503/ : /PAUSE_STATUS_UNKNOWN.*502/);
      expect(events).toEqual([
        expect.stringContaining('PAUSE_STATUS_UNKNOWN'),
        ...(phase === 'initial' ? ['read'] : []),
        ...(phase !== 'initial' ? ['disable'] : []),
        ...(!cleanupFails ? ['read-back'] : []),
      ]);
      expect(events[0]).toContain('502');
      expect(events[0]).toContain('PR #101');
      expect(events[0]).toContain(phase);
      const report = summary.join('\n');
      expect(report).toContain('PR #101');
      expect(report).toContain(phase);
      expect(report).toContain('PAUSE_STATUS_UNKNOWN');
      expect(report).toContain('HTTP 502');
      if (cleanupFails) {
        expect(report).toContain(
          '自動マージ予約の解除を確認できませんでした（HTTP 503）',
        );
        expect(report).not.toContain('解除済み');
      } else {
        expect(report).toContain('解除済み');
      }
    },
  );

  it.each([
    { number: 102, autoMergeRequest: { mergeMethod: 'SQUASH' } },
    { autoMergeRequest: undefined },
    { author: null, autoMergeRequest: { mergeMethod: 'SQUASH' } },
    { state: undefined, autoMergeRequest: { mergeMethod: 'SQUASH' } },
  ])(
    'rejects incomplete or mismatched metadata for a paused PR (%j)',
    (invalid) => {
      const writes: string[] = [];
      expect(() =>
        runDependabotAutoMerge({
          argv: [],
          env: {
            GH_REPO: REPO,
            PR_NUMBER: '101',
            DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
          },
          ghJson: (args) => {
            if (args.join(' ').includes('ReadDependabotPrLightweightMeta')) {
              return {
                data: {
                  repository: {
                    pullRequest: {
                      id: PR_NODE_ID,
                      number: 101,
                      state: 'OPEN',
                      merged: false,
                      headRefOid: HEAD_SHA,
                      author: { __typename: 'Bot', login: 'dependabot' },
                      ...invalid,
                    },
                  },
                },
              };
            }
            writes.push(args.join(' '));
            return {};
          },
          ghSend: () => writes.push('write'),
          appendStepSummary: () => {},
          log: () => {},
        }),
      ).toThrow(/PR #101.*(?:識別情報|予約状態)/);
      expect(writes).toEqual([]);
    },
  );

  it('never disables autoMerge on a human or non-Bot PR during paused fast-path or ineligible evaluation', () => {
    const calls: string[] = [];

    // 1) Paused fast-path with a human PR that has autoMergeRequest enabled
    const pausedHuman = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '201',
        DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
      },
      fetchLiveDependabotPrContext: () => {
        throw new Error('Must not fetch full context when paused');
      },
      ghJson: (args) => {
        const joined = args.join(' ');
        if (joined.includes('ReadDependabotPrLightweightMeta')) {
          return {
            data: {
              repository: {
                pullRequest: {
                  id: 'PR_HUMAN_201',
                  number: 201,
                  state: 'OPEN',
                  merged: false,
                  headRefOid: HEAD_SHA,
                  author: { __typename: 'User', login: 'rymetry' },
                  autoMergeRequest: {
                    enabledAt: '2026-12-19T01:00:00Z',
                    mergeMethod: 'SQUASH',
                  },
                },
              },
            },
          };
        }
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable-paused-human');
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      appendStepSummary: () => {},
      log: () => {},
    });
    expect(pausedHuman.action).toBe('skipped');
    assert('disabledStaleAutoMerge' in pausedHuman);
    expect(pausedHuman.disabledStaleAutoMerge).toBe(false);

    // 2) Paused fast-path with spoofed non-Bot actor using dependabot[bot] login
    const pausedSpoofed = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '202',
        DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
      },
      fetchLiveDependabotPrContext: () => {
        throw new Error('Must not fetch full context when paused');
      },
      ghJson: (args) => {
        const joined = args.join(' ');
        if (joined.includes('ReadDependabotPrLightweightMeta')) {
          return {
            data: {
              repository: {
                pullRequest: {
                  id: 'PR_SPOOF_202',
                  number: 202,
                  state: 'OPEN',
                  merged: false,
                  headRefOid: HEAD_SHA,
                  author: { __typename: 'User', login: DEPENDABOT_LOGIN },
                  autoMergeRequest: {
                    enabledAt: '2026-12-19T01:00:00Z',
                    mergeMethod: 'SQUASH',
                  },
                },
              },
            },
          };
        }
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable-paused-spoof');
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      appendStepSummary: () => {},
      log: () => {},
    });
    expect(pausedSpoofed.action).toBe('skipped');
    assert('disabledStaleAutoMerge' in pausedSpoofed);
    expect(pausedSpoofed.disabledStaleAutoMerge).toBe(false);

    // 3) Active evaluation on a human PR passed accidentally via workflow_dispatch
    const humanCtx = makeDependabotNpmContext({
      prNumber: 203,
      nodeId: 'PR_HUMAN_203',
      autoMerge: { enabled_by: { login: 'rymetry' } },
    });
    humanCtx.pr.user = { login: 'rymetry', type: 'User' };

    const activeHuman = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '203',
      },
      fetchLiveDependabotPrContext: () => humanCtx,
      ghJson: (args) => {
        const joined = args.join(' ');
        if (args[1]?.includes('/workflows/')) return { state: 'active' };
        if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
          throw makeHttpError(404, 'Not Found');
        }
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable-active-human');
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      appendStepSummary: () => {},
      log: () => {},
    });
    expect(activeHuman.action).toBe('skipped');
    expect(activeHuman.policy?.reasonCode).toBe('PR_AUTHOR_NOT_DEPENDABOT');
    assert('disabledStaleAutoMerge' in activeHuman);
    expect(activeHuman.disabledStaleAutoMerge).toBe(false);

    // 4) Active evaluation on spoofed User with login dependabot[bot] (type !== 'Bot')
    const spoofedCtx = makeDependabotNpmContext({
      prNumber: 204,
      nodeId: 'PR_SPOOF_204',
      autoMerge: { enabled_by: { login: 'rymetry' } },
    });
    spoofedCtx.pr.user = { login: DEPENDABOT_LOGIN, type: 'User' };

    const activeSpoofed = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '204',
      },
      fetchLiveDependabotPrContext: () => spoofedCtx,
      ghJson: (args) => {
        const joined = args.join(' ');
        if (args[1]?.includes('/workflows/')) return { state: 'active' };
        if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
          throw makeHttpError(404, 'Not Found');
        }
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable-active-spoof');
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      appendStepSummary: () => {},
      log: () => {},
    });
    expect(activeSpoofed.action).toBe('skipped');
    expect(activeSpoofed.policy?.reasonCode).toBe('PR_AUTHOR_NOT_DEPENDABOT');
    assert('disabledStaleAutoMerge' in activeSpoofed);
    expect(activeSpoofed.disabledStaleAutoMerge).toBe(false);

    // 5) Paused fast-path skips disable when PR is already closed/merged or autoMergeRequest is null
    const pausedNoAutoMerge = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '205',
      },
      fetchLiveDependabotPrContext: () => {
        throw new Error('Must not fetch full context when workflow disabled');
      },
      ghJson: (args) => {
        const joined = args.join(' ');
        if (args[1]?.includes('/workflows/')) {
          return { state: 'disabled_manually' };
        }
        if (joined.includes('ReadDependabotPrLightweightMeta')) {
          return {
            data: {
              repository: {
                pullRequest: {
                  id: 'PR_DEP_205',
                  number: 205,
                  state: 'OPEN',
                  merged: false,
                  headRefOid: HEAD_SHA,
                  author: { __typename: 'Bot', login: 'dependabot' },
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
    expect(pausedNoAutoMerge.action).toBe('skipped');
    expect(pausedNoAutoMerge.pauseStatus.reason).toBe('WORKFLOW_DISABLED');
    assert('disabledStaleAutoMerge' in pausedNoAutoMerge);
    expect(pausedNoAutoMerge.disabledStaleAutoMerge).toBe(false);

    // 6) Paused fast-path skips disable when Dependabot PR is already closed/merged
    const pausedClosed = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '206',
        DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
      },
      fetchLiveDependabotPrContext: () => {
        throw new Error('Must not fetch full context when paused');
      },
      ghJson: (args) => {
        const joined = args.join(' ');
        if (joined.includes('ReadDependabotPrLightweightMeta')) {
          return {
            data: {
              repository: {
                pullRequest: {
                  id: 'PR_DEP_206',
                  number: 206,
                  state: 'MERGED',
                  merged: true,
                  headRefOid: HEAD_SHA,
                  author: { __typename: 'Bot', login: 'dependabot' },
                  autoMergeRequest: {
                    enabledAt: '2026-12-19T01:00:00Z',
                    mergeMethod: 'SQUASH',
                  },
                },
              },
            },
          };
        }
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable-paused-merged');
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      appendStepSummary: () => {},
      log: () => {},
    });
    expect(pausedClosed.action).toBe('skipped');
    assert('disabledStaleAutoMerge' in pausedClosed);
    expect(pausedClosed.disabledStaleAutoMerge).toBe(false);

    // 7) Active evaluation rejects REST Bot login without [bot] suffix
    const nonExactBotCtx = makeDependabotNpmContext({
      prNumber: 207,
      nodeId: 'PR_BOT_207',
      autoMerge: { enabled_by: { login: 'rymetry' } },
    });
    nonExactBotCtx.pr.user = { login: 'dependabot', type: 'Bot' };

    const activeNonExactBot = runDependabotAutoMerge({
      argv: [],
      env: {
        GH_REPO: REPO,
        PR_NUMBER: '207',
      },
      fetchLiveDependabotPrContext: () => nonExactBotCtx,
      ghJson: (args) => {
        const joined = args.join(' ');
        if (args[1]?.includes('/workflows/')) return { state: 'active' };
        if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
          throw makeHttpError(404, 'Not Found');
        }
        if (joined.includes('disablePullRequestAutoMerge')) {
          calls.push('disable-non-exact-bot');
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      appendStepSummary: () => {},
      log: () => {},
    });
    expect(activeNonExactBot.action).toBe('skipped');
    expect(activeNonExactBot.policy?.reasonCode).toBe(
      'PR_AUTHOR_NOT_DEPENDABOT',
    );
    assert('disabledStaleAutoMerge' in activeNonExactBot);
    expect(activeNonExactBot.disabledStaleAutoMerge).toBe(false);

    expect(calls).toEqual([]);
  });

  it.each([
    [{ __typename: 'Bot', login: 'dependabot' }, true, false],
    [{ __typename: 'User', login: 'operator' }, false, false],
    [{ __typename: 'Bot', login: 'dependabot' }, false, true],
  ] as const)(
    'cleans up an existing reservation after evaluation fails for %j (disable=%s, dryRun=%s)',
    (author, shouldDisable, dryRun) => {
      const effects: string[] = [];
      const evaluationError = new Error('commits API unavailable');
      let reservation: object | null = { mergeMethod: 'SQUASH' };
      expect(() =>
        runDependabotAutoMerge({
          argv: dryRun ? ['--dry-run'] : [],
          env: { GH_REPO: REPO, PR_NUMBER: '101' },
          fetchLiveDependabotPrContext: () => {
            throw evaluationError;
          },
          ghJson: (args) => {
            const query = args.join(' ');
            if (args[1]?.includes('/workflows/')) return { state: 'active' };
            if (args[1]?.includes('/variables/'))
              throw makeHttpError(404, 'Not Found');
            if (query.includes('ReadDependabotPrLightweightMeta')) {
              return {
                data: {
                  repository: {
                    pullRequest: {
                      id: PR_NODE_ID,
                      number: 101,
                      state: 'OPEN',
                      merged: false,
                      headRefOid: HEAD_SHA,
                      author,
                      autoMergeRequest: reservation,
                    },
                  },
                },
              };
            }
            if (query.includes('disablePullRequestAutoMerge')) {
              effects.push('disable');
              reservation = null;
              return {};
            }
            if (query.includes('ReadDependabotAutoMergeState')) {
              effects.push('read-back');
              return {
                data: {
                  repository: {
                    pullRequest: {
                      id: PR_NODE_ID,
                      autoMergeRequest: reservation,
                    },
                  },
                },
              };
            }
            throw new Error(`Unexpected ghJson: ${query}`);
          },
          ghSend: () => {
            effects.push('write');
            return {};
          },
          appendStepSummary: () => {},
          log: () => {},
        }),
      ).toThrow(evaluationError);
      expect(effects).toEqual(shouldDisable ? ['disable', 'read-back'] : []);
      expect(reservation).toEqual(
        shouldDisable ? null : { mergeMethod: 'SQUASH' },
      );
    },
  );

  it('reports both the evaluation failure and the inability to check for a reservation', () => {
    const writes: string[] = [];
    expect(() =>
      runDependabotAutoMerge({
        argv: [],
        env: { GH_REPO: REPO, PR_NUMBER: '101' },
        fetchLiveDependabotPrContext: () => {
          throw new Error('commits API unavailable');
        },
        ghJson: (args) => {
          if (args[1]?.includes('/workflows/')) return { state: 'active' };
          if (args[1]?.includes('/variables/'))
            throw makeHttpError(404, 'Not Found');
          if (args.join(' ').includes('ReadDependabotPrLightweightMeta')) {
            throw new Error('GraphQL unavailable');
          }
          writes.push(args.join(' '));
          return {};
        },
        ghSend: () => {
          writes.push('write');
          return {};
        },
        appendStepSummary: () => {},
        log: () => {},
      }),
    ).toThrow(
      'PR #101 の評価に失敗し、自動マージ予約の解除も確認できませんでした: Error: commits API unavailable / Error: GraphQL unavailable',
    );
    expect(writes).toEqual([]);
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
    assert('disabledStaleAutoMerge' in result);
    expect(result.disabledStaleAutoMerge).toBe(true);
    expect(result.policy?.reasonCode).toBe('MAJOR_NPM_UPDATE');
    expect(calls).toEqual(['disable', 'read-back']);
    expect(sent).toEqual([]);
    expect(summary.join('\n')).toContain('MAJOR_NPM_UPDATE');
    expect(summary.join('\n')).toContain('autoMergeRequest === null');
  });

  it('aborts BEFORE ensureApprovalOnHead and enablePullRequestAutoMerge when pause flips true before approval', () => {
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
          calls.push('get-reviews');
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
    assert('phase' in result);
    expect(result.phase).toBe('pre-enable');
    expect(calls).toEqual([]);
  });

  it('disables existing auto-merge reservation without posting approval if pause flips true before approval', () => {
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
          calls.push('get-reviews');
          return [];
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
      ghSend: (method, path) => {
        calls.push(`${method}:${path}`);
        return {};
      },
      appendStepSummary: () => {},
      log: () => {},
    });

    expect(result.action).toBe('aborted_paused');
    assert('phase' in result);
    expect(result.phase).toBe('pre-enable');
    expect(result.disabledAutoMerge).toBe(true);
    expect(calls).toEqual(['disable', 'read-back']);
  });

  it('cleans up an already enabled reservation when pause changes during approval', () => {
    const effects: string[] = [];
    let paused = false;
    const result = runDependabotAutoMerge({
      argv: [],
      env: { GH_REPO: REPO, PR_NUMBER: '101' },
      fetchLiveDependabotPrContext: () =>
        makeDependabotNpmContext({ autoMerge: { mergeMethod: 'SQUASH' } }),
      ghJson: (args) => {
        if (args[1]?.includes('/workflows/'))
          return { state: paused ? 'disabled_manually' : 'active' };
        if (args[1]?.includes('/variables/')) return { value: 'false' };
        if (args[1]?.includes('/reviews')) return [];
        if (args.join(' ').includes('disablePullRequestAutoMerge')) {
          effects.push('disable');
          return {};
        }
        if (args.join(' ').includes('ReadDependabotAutoMergeState')) {
          effects.push('read-back');
          return {
            data: {
              repository: {
                pullRequest: { id: PR_NODE_ID, autoMergeRequest: null },
              },
            },
          };
        }
        throw new Error(`Unexpected request: ${args.join(' ')}`);
      },
      ghSend: (method, path) => {
        effects.push(`${method} ${path}`);
        paused = true;
      },
      appendStepSummary: () => {},
      log: () => {},
    });
    expect(result.action).toBe('aborted_paused');
    assert('phase' in result);
    expect(result.disabledAutoMerge).toBe(true);
    expect(effects).toEqual([
      `POST repos/${REPO}/pulls/101/reviews`,
      'disable',
      'read-back',
    ]);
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
          expect(args.slice(4)).toEqual([
            '-f',
            'pullRequestId=PR_RACE_104',
            '-f',
            `expectedHeadOid=${HEAD_SHA}`,
          ]);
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
    assert('phase' in result);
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
            base: { ref: 'main' },
            head: { sha: HEAD_SHA },
            user: { login: DEPENDABOT_LOGIN, type: 'Bot' },
            auto_merge: null,
          };
        }
        if (args[1]?.includes(`/commits/${HEAD_SHA}/check-runs`)) {
          return {
            total_count: 1,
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
    assert('phase' in result);
    expect(result.phase).toBe('pre-merge');
    expect(sent).toEqual([]);
  });

  it.each([9010, undefined, 0, -1, 2.5, '9010'])(
    'checks the required CI ID %j before direct squash on clean status',
    (id) => {
      const sent: Array<{ method: string; path: string; payload: unknown }> =
        [];

      const result = runDependabotAutoMerge({
        argv: [],
        env: {
          GH_REPO: REPO,
          PR_NUMBER: '107',
        },
        fetchLiveDependabotPrContext: () =>
          makeDependabotNpmContext({ prNumber: 107, autoMerge: null }),
        ghJson: (args) => {
          const joined = args.join(' ');
          if (args[1]?.includes('/workflows/')) return { state: 'active' };
          if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
            throw makeHttpError(404, 'Not Found');
          }
          if (args[1]?.includes('/pulls/107/reviews')) {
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
          if (args[1] === `repos/${REPO}/pulls/107`) {
            return {
              state: 'open',
              merged: false,
              draft: false,
              base: { ref: 'main' },
              head: { sha: HEAD_SHA },
              user: { login: DEPENDABOT_LOGIN, type: 'Bot' },
              auto_merge: null,
            };
          }
          if (args[1]?.includes(`/commits/${HEAD_SHA}/check-runs`)) {
            return {
              total_count: 1,
              check_runs: [
                {
                  id,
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
        ghSend: (method, path, payload) => {
          sent.push({ method, path, payload });
          return {};
        },
        appendStepSummary: () => {},
        log: () => {},
      });

      if (id !== 9010) {
        expect(result.action).toBe('aborted_checks_not_green');
        expect(sent).toEqual([]);
        return;
      }
      expect(result.action).toBe('merged');
      expect(sent).toEqual([
        {
          method: 'PUT',
          path: `repos/${REPO}/pulls/107/merge`,
          payload: { sha: HEAD_SHA, merge_method: 'squash' },
        },
      ]);
    },
  );

  it('aborts before PUT /merge if the live PR state, draft, base, or head changed', () => {
    const cases: Array<{
      label: string;
      overrides: Record<string, unknown>;
    }> = [
      {
        label: 'base.ref changed to release',
        overrides: { base: { ref: 'release' } },
      },
      {
        label: 'base.ref is undefined',
        overrides: { base: { ref: undefined } },
      },
      { label: 'base object is missing', overrides: { base: undefined } },
      { label: 'PR closed', overrides: { state: 'closed' } },
      { label: 'PR reports merged=true', overrides: { merged: true } },
      { label: 'PR converted to draft', overrides: { draft: true } },
      {
        label: 'head SHA changed',
        overrides: { head: { sha: 'c'.repeat(40) } },
      },
    ];

    for (const testCase of cases) {
      const sent: Array<{ method: string; path: string }> = [];
      let checkRunsCalled = false;

      const result = runDependabotAutoMerge({
        argv: [],
        env: {
          GH_REPO: REPO,
          PR_NUMBER: '108',
        },
        fetchLiveDependabotPrContext: () =>
          makeDependabotNpmContext({ prNumber: 108, autoMerge: null }),
        ghJson: (args) => {
          const joined = args.join(' ');
          if (args[1]?.includes('/workflows/')) return { state: 'active' };
          if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
            throw makeHttpError(404, 'Not Found');
          }
          if (args[1]?.includes('/pulls/108/reviews')) {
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
          if (args[1] === `repos/${REPO}/pulls/108`) {
            return {
              state: 'open',
              merged: false,
              draft: false,
              base: { ref: 'main' },
              head: { sha: HEAD_SHA },
              user: { login: DEPENDABOT_LOGIN, type: 'Bot' },
              auto_merge: null,
              ...testCase.overrides,
            };
          }
          if (args[1]?.includes(`/commits/${HEAD_SHA}/check-runs`)) {
            checkRunsCalled = true;
            return { total_count: 0, check_runs: [] };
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

      expect(result.action, testCase.label).toBe('aborted_pr_changed');
      expect(checkRunsCalled, testCase.label).toBe(false);
      expect(sent, testCase.label).toEqual([]);
    }
  });

  it('aborts with aborted_pr_changed before PUT /merge when livePr.user is null, missing, or not dependabot[bot] (Bot)', () => {
    const cases: Array<{
      label: string;
      includeUser: boolean;
      user?: { login: string; type: string } | null;
    }> = [
      { label: 'user is null', includeUser: true, user: null },
      { label: 'user property is missing', includeUser: false },
      { label: 'user is undefined', includeUser: true, user: undefined },
      {
        label: 'user is human',
        includeUser: true,
        user: { login: 'rymetry', type: 'User' },
      },
      {
        label: 'user is spoofed non-Bot dependabot[bot]',
        includeUser: true,
        user: { login: DEPENDABOT_LOGIN, type: 'User' },
      },
      {
        label: 'user is Bot without [bot] suffix',
        includeUser: true,
        user: { login: 'dependabot', type: 'Bot' },
      },
    ];
    expect(cases.length).toBeGreaterThan(0);

    for (const testCase of cases) {
      const sent: Array<{ method: string; path: string }> = [];
      let checkRunsCalled = false;

      const result = runDependabotAutoMerge({
        argv: [],
        env: {
          GH_REPO: REPO,
          PR_NUMBER: '109',
        },
        fetchLiveDependabotPrContext: () =>
          makeDependabotNpmContext({ prNumber: 109, autoMerge: null }),
        ghJson: (args) => {
          const joined = args.join(' ');
          if (args[1]?.includes('/workflows/')) return { state: 'active' };
          if (args[1]?.includes('/variables/DEPENDABOT_AUTO_MERGE_PAUSED')) {
            throw makeHttpError(404, 'Not Found');
          }
          if (args[1]?.includes('/pulls/109/reviews')) {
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
          if (args[1] === `repos/${REPO}/pulls/109`) {
            return {
              state: 'open',
              merged: false,
              draft: false,
              base: { ref: 'main' },
              head: { sha: HEAD_SHA },
              ...(testCase.includeUser ? { user: testCase.user } : {}),
              auto_merge: null,
            };
          }
          if (args[1]?.includes(`/commits/${HEAD_SHA}/check-runs`)) {
            checkRunsCalled = true;
            return {
              total_count: 1,
              check_runs: [
                {
                  id: 9011,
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

      expect(result.action, testCase.label).toBe('aborted_pr_changed');
      expect(checkRunsCalled, testCase.label).toBe(false);
      expect(sent, testCase.label).toEqual([]);
    }
  });
});

describe('runDependabotAutoMerge: --emergency-stop mode', () => {
  it.each([
    {
      name: 'variable API error',
      workflow: 'disabled_manually',
      variable: 'error',
      expected: 'STOP_INDETERMINATE',
      detail: 'HTTP 500',
    },
    {
      name: 'malformed variable response',
      workflow: 'disabled_manually',
      variable: 'malformed',
      expected: 'STOP_INDETERMINATE',
      detail: '応答形式',
    },
    {
      name: 'unknown initial workflow state',
      workflow: 'invalid',
      variable: 'true',
      expected: 'STOP_INDETERMINATE',
      detail: 'invalid',
    },
    {
      name: 'unknown final workflow state',
      workflow: 'final-invalid',
      variable: 'true',
      expected: 'STOP_INDETERMINATE',
      detail: 'invalid',
    },
    {
      name: 'variable false',
      workflow: 'disabled_manually',
      variable: 'false',
      expected: 'STOP_PENDING',
      detail: 'false',
    },
    {
      name: 'variable unset',
      workflow: 'disabled_manually',
      variable: 'unset',
      expected: 'STOP_PENDING',
      detail: '未設定',
    },
    {
      name: 'variable true',
      workflow: 'disabled_manually',
      variable: 'true',
      expected: 'STOP_CONFIRMED',
      detail: 'true',
    },
    {
      name: 'variable rate limit',
      workflow: 'disabled_manually',
      variable: 'rate-limited',
      expected: 'STOP_INDETERMINATE',
      detail: 'API rate limit exceeded',
    },
    {
      name: 'variable access forbidden',
      workflow: 'disabled_manually',
      variable: 'forbidden',
      expected: 'STOP_CONFIRMED',
      detail: 'HTTP 403',
    },
  ])(
    'sweeps reservations and reports independent stop evidence: $name',
    ({ workflow, variable, expected, detail }) => {
      let reserved = true;
      let disabled = 0;
      let workflowReads = 0;
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      const run = () =>
        runDependabotAutoMerge({
          argv: ['--emergency-stop'],
          env: { GH_REPO: REPO },
          ghJson: (args) => {
            const path = args[1] ?? '';
            if (path.endsWith('/actions/workflows/dependabot-auto-merge.yml')) {
              workflowReads += 1;
              return {
                state:
                  workflow === 'final-invalid'
                    ? workflowReads === 1
                      ? 'disabled_manually'
                      : 'invalid'
                    : workflow,
              };
            }
            if (path.includes('/actions/variables/')) {
              if (variable === 'error')
                throw makeHttpError(500, 'Internal Server Error');
              if (variable === 'unset') throw makeHttpError(404, 'Not Found');
              if (variable === 'rate-limited')
                throw makeHttpError(403, 'API rate limit exceeded');
              if (variable === 'forbidden')
                throw makeHttpError(
                  403,
                  'Resource not accessible by integration',
                );
              if (variable === 'malformed') return {};
              return { value: variable };
            }
            if (path.includes('/runs?status='))
              return { total_count: 0, workflow_runs: [] };
            const query = args.join(' ');
            if (query.includes('DisableDependabotAutoMerge')) {
              reserved = false;
              disabled += 1;
              return {};
            }
            if (query.includes('ListOpenPullRequestsAutoMerge'))
              return {
                data: {
                  repository: {
                    pullRequests: {
                      nodes: [
                        {
                          id: PR_NODE_ID,
                          number: 101,
                          author: {
                            login: DEPENDABOT_LOGIN,
                            __typename: 'Bot',
                          },
                          autoMergeRequest: reserved ? {} : null,
                        },
                      ],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              };
            if (query.includes('ReadDependabotAutoMergeState'))
              return {
                data: {
                  repository: {
                    pullRequest: {
                      id: PR_NODE_ID,
                      autoMergeRequest: reserved ? {} : null,
                    },
                  },
                },
              };
            throw new Error(`Unexpected API: ${query}`);
          },
          writeOutputs: (out) => Object.assign(outputs, out),
          appendStepSummary: (lines) => summary.push(...lines),
          log: () => {},
          warn: () => {},
        });
      if (expected === 'STOP_CONFIRMED')
        expect(run()).toMatchObject({ stopStatus: expected });
      else expect(run).toThrow(new RegExp(`stopStatus=${expected}`));
      expect(disabled).toBe(1);
      expect(outputs.stop_status).toBe(expected);
      expect(outputs.remaining_auto_merge_count).toBe('0');
      expect(summary.join('\n')).toContain(detail);
      if (expected === 'STOP_INDETERMINATE')
        expect(summary.join('\n')).not.toContain('取得失敗: なし');
    },
  );

  it.each([
    {
      name: 'missing count',
      pages: [{ workflow_runs: [] }],
      error: /total_count/,
    },
    {
      name: 'short page',
      pages: [{ total_count: 1, workflow_runs: [] }],
      error: /total_count.*page=1.*expected=1.*actual=0.*attempt=3\/3/,
    },
    {
      name: 'overfilled count',
      pages: [{ total_count: 0, workflow_runs: [{ id: 777 }] }],
      error: /total_count/,
    },
    {
      name: 'invalid count',
      pages: [{ total_count: '0', workflow_runs: [] }],
      error: /total_count/,
    },
    {
      name: 'missing ID',
      pages: [{ total_count: 1, workflow_runs: [{}] }],
      error: /ID/,
    },
    {
      name: 'invalid ID',
      pages: [{ total_count: 1, workflow_runs: [{ id: 0 }] }],
      error: /ID/,
    },
    {
      name: 'duplicate self ID',
      pages: [{ total_count: 2, workflow_runs: [{ id: 777 }, { id: 777 }] }],
      error: /ID/,
    },
    {
      name: 'repeated page',
      pages: [1, 2].map(() => ({
        total_count: 200,
        workflow_runs: Array.from({ length: 100 }, (_, i) => ({
          id: 1000 + i,
        })),
      })),
      error: /ID/,
    },
    {
      name: 'count changed',
      pages: [
        {
          total_count: 101,
          workflow_runs: Array.from({ length: 100 }, (_, i) => ({
            id: 1000 + i,
          })),
        },
        { total_count: 100, workflow_runs: [] },
      ],
      error: /total_count/,
    },
  ])('rejects incomplete Actions run list: $name', ({ pages, error }) => {
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    const warnings: string[] = [];
    expect(() =>
      runDependabotAutoMerge({
        argv: ['--emergency-stop'],
        env: { GH_REPO: REPO, GITHUB_RUN_ID: '777' },
        ghJson: (args) => {
          const url = args[1] ?? '';
          if (url.endsWith('/actions/workflows/dependabot-auto-merge.yml')) {
            return { state: 'disabled_manually' };
          }
          if (url.includes('/actions/variables/')) return { value: 'true' };
          if (args.join(' ').includes('ListOpenPullRequestsAutoMerge')) {
            return {
              data: {
                repository: {
                  pullRequests: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            };
          }
          if (url.includes('status=in_progress')) {
            const page = Number(url.match(/&page=(\d+)$/)?.[1]);
            return pages[page - 1];
          }
          if (url.includes('runs?status='))
            return { total_count: 0, workflow_runs: [] };
          throw new Error(`Unexpected ghJson: ${args.join(' ')}`);
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendStepSummary: (lines) => summary.push(...lines),
        warn: (line) => warnings.push(String(line)),
        log: () => {},
      }),
    ).toThrow(/stopStatus=STOP_INDETERMINATE/);
    expect(outputs.stop_status).toBe('STOP_INDETERMINATE');
    expect(outputs.other_active_runs_count).toBe('unknown');
    expect(summary.join('\n')).toMatch(error);
    expect(warnings.join('\n')).toMatch(error);
  });

  it('sweeps only genuine Dependabot PRs across pages, enforces strict live-disable -> pre-sweep runs -> sweep -> post-sweep runs -> read-back -> final live-disable order, and confirms stop excluding self run', () => {
    const disabledNodes: string[] = [];
    const scannedRunStatuses: string[] = [];
    const phases: string[] = [];
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    const warnings: string[] = [];
    let listCalls = 0;
    const listRequests: string[][] = [];

    const result = runDependabotAutoMerge({
      argv: ['--emergency-stop'],
      env: {
        GH_REPO: REPO,
        GITHUB_RUN_ID: '777',
        DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
      },
      ghJson: (args) => {
        const joined = args.join(' ');
        if (
          args[1] ===
          `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
        ) {
          phases.push('workflow');
          return { state: 'disabled_manually' };
        }
        if (
          args[1] ===
          `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
        ) {
          throw makeHttpError(403, 'Resource not accessible by integration');
        }
        if (joined.includes('ListOpenPullRequestsAutoMerge')) {
          listRequests.push(args);
          const hasCursor = joined.includes('cursor=CUR_2');
          if (!hasCursor) {
            listCalls += 1;
            phases.push(listCalls === 1 ? 'list-sweep' : 'list-readback');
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
                        id: 'PR_SPOOF_USER',
                        number: 14,
                        author: {
                          __typename: 'User',
                          login: DEPENDABOT_LOGIN,
                        },
                        autoMergeRequest: {
                          enabledAt: '2026-12-19T01:00:00Z',
                          mergeMethod: 'SQUASH',
                        },
                      },
                      {
                        id: 'PR_OTHER_BOT',
                        number: 15,
                        author: { __typename: 'Bot', login: 'renovate' },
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
          phases.push('disable');
          return {
            data: {
              disablePullRequestAutoMerge: {
                pullRequest: { id: idMatch?.[1] ?? '', autoMergeRequest: null },
              },
            },
          };
        }
        if (joined.includes('ReadDependabotAutoMergeState')) {
          phases.push('read-back');
          const number = args
            .find((arg) => arg.startsWith('prNumber='))
            ?.split('=')[1];
          return {
            data: {
              repository: {
                pullRequest: { id: `PR_DEP_${number}`, autoMergeRequest: null },
              },
            },
          };
        }
        const statusMatch = args[1]?.match(
          /dependabot-auto-merge\.yml\/runs\?status=([^&]+)&per_page=100&page=1$/,
        );
        if (statusMatch) {
          if (statusMatch[1] === 'in_progress') {
            phases.push('runs');
          }
          scannedRunStatuses.push(statusMatch[1]);
          if (statusMatch[1] === 'in_progress') {
            return {
              total_count: 1,
              workflow_runs: [{ id: 777, status: 'in_progress' }],
            };
          }
          return { total_count: 0, workflow_runs: [] };
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      appendStepSummary: (lines) => summary.push(...lines),
      warn: (...args) => warnings.push(args.join(' ')),
      log: () => {},
    });

    expect(disabledNodes).toEqual(['PR_DEP_11', 'PR_DEP_13']);
    const firstPage = [
      'api',
      'graphql',
      '-f',
      expect.stringMatching(
        /query=.*pullRequests\(states: \[OPEN\], first: 100, after: \$cursor\)/s,
      ),
      '-f',
      'owner=rymetry',
      '-f',
      'name=e2e-zero-to-hero',
    ];
    const nextPage = [...firstPage, '-f', 'cursor=CUR_2'];
    expect(listRequests).toEqual([firstPage, nextPage, firstPage, nextPage]);
    expect(scannedRunStatuses).toEqual([
      'in_progress',
      'queued',
      'pending',
      'waiting',
      'requested',
      'in_progress',
      'queued',
      'pending',
      'waiting',
      'requested',
    ]);
    expect(phases).toEqual([
      'workflow',
      'runs',
      'list-sweep',
      'disable',
      'read-back',
      'disable',
      'read-back',
      'runs',
      'list-readback',
      'workflow',
    ]);
    expect(warnings).toEqual([]);
    expect(result.action).toBe('emergency_stop');
    assert('stopStatus' in result);
    expect(result.stopStatus).toBe('STOP_CONFIRMED');
    expect(result.stopConfirmed).toBe(true);
    expect(result.disabledPrNumbers).toEqual([11, 13]);
    expect(result.wouldDisablePrNumbers).toEqual([]);
    expect(result.failedPrs).toEqual([]);
    expect(result.remainingAutoMergePrs).toEqual([]);
    expect(result.otherActiveRuns).toEqual([]);
    expect(outputs).toEqual({
      stop_status: 'STOP_CONFIRMED',
      pause_reason: 'WORKFLOW_DISABLED',
      workflow_state: 'disabled_manually',
      env_paused: 'true',
      live_var_state: 'forbidden_403',
      disabled_pr_numbers: '11,13',
      would_disable_pr_numbers: '',
      failed_pr_numbers: '',
      failed_pr_count: '0',
      remaining_auto_merge_count: '0',
      other_active_runs_count: '0',
    });
    expect(summary.join('\n')).toContain('disabled_manually');
    expect(summary.join('\n')).toContain('HTTP 403');
  });

  it('refuses STOP_CONFIRMED whenever workflow is active (even with envPaused=true or PAT live variable=true), still sweeps existing reservations as best-effort cleanup, and returns STOP_INDETERMINATE on unknown state', () => {
    const warnings: string[] = [];
    const summary: string[] = [];
    const outputs: Record<string, string> = {};
    const disabledInActiveMode: string[] = [];
    let activeSweepLists = 0;

    // 1) workflow_dispatch run: workflow is active, envPaused=true, live variable API returns HTTP 403
    // -> sweeps open Dependabot PR as best-effort cleanup, then throws STOP_PENDING (NEVER STOP_CONFIRMED!)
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
            throw makeHttpError(403, 'Resource not accessible by integration');
          }
          if (joined.includes('ListOpenPullRequestsAutoMerge')) {
            activeSweepLists += 1;
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'PR_ACTIVE_CLEANUP_55',
                        number: 55,
                        author: { __typename: 'Bot', login: 'dependabot' },
                        autoMergeRequest:
                          activeSweepLists === 1
                            ? {
                                enabledAt: '2026-12-19T01:00:00Z',
                                mergeMethod: 'SQUASH',
                              }
                            : null,
                      },
                    ],
                  },
                },
              },
            };
          }
          if (joined.includes('disablePullRequestAutoMerge')) {
            const idMatch = joined.match(/pullRequestId=(\S+)/);
            if (idMatch) disabledInActiveMode.push(idMatch[1]);
            return {
              data: {
                disablePullRequestAutoMerge: {
                  pullRequest: {
                    id: 'PR_ACTIVE_CLEANUP_55',
                    autoMergeRequest: null,
                  },
                },
              },
            };
          }
          if (joined.includes('ReadDependabotAutoMergeState')) {
            return {
              data: {
                repository: {
                  pullRequest: {
                    id: 'PR_ACTIVE_CLEANUP_55',
                    autoMergeRequest: null,
                  },
                },
              },
            };
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendStepSummary: (lines) => summary.push(...lines),
        warn: (...args) => warnings.push(args.join(' ')),
        log: () => {},
      }),
    ).toThrow(
      /stopStatus=STOP_PENDING.*workflowState=active.*gh workflow disable dependabot-auto-merge\.yml/,
    );

    expect(disabledInActiveMode).toEqual(['PR_ACTIVE_CLEANUP_55']);
    expect(outputs.stop_status).toBe('STOP_PENDING');
    expect(outputs.workflow_state).toBe('active');
    expect(outputs.env_paused).toBe('true');
    expect(outputs.live_var_state).toBe('forbidden_403');
    expect(outputs.disabled_pr_numbers).toBe('55');
    expect(
      warnings.some((w) =>
        w.includes('gh workflow disable dependabot-auto-merge.yml'),
      ),
    ).toBe(true);
    expect(warnings.some((w) => w.includes('active'))).toBe(true);
    expect(summary.join('\n')).toContain('STOP_PENDING');
    expect(summary.join('\n')).toContain('active');
    expect(summary.join('\n')).toContain(
      'gh workflow disable dependabot-auto-merge.yml',
    );
    expect(summary.join('\n')).toContain('HTTP 403');

    // 2) workflow is active, stale envPaused=true, but live variable API reveals value=false -> fail closed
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
            return { name: 'DEPENDABOT_AUTO_MERGE_PAUSED', value: 'false' };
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
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: () => {},
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/pauseReason=ACTIVE/);

    // 3) workflow live state fetch fails (HTTP 503) even when envPaused=true -> STOP_INDETERMINATE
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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            throw makeHttpError(503, 'Service Unavailable');
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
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
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: () => {},
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/stopStatus=STOP_INDETERMINATE/);

    // 4) workflow active + envPaused unset + live variable HTTP 403 -> fail closed (ACTIVE_WORKFLOW_FALLBACK)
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
            throw makeHttpError(403, 'Resource not accessible by integration');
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
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: () => {},
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/pauseReason=ACTIVE_WORKFLOW_FALLBACK/);

    // 5) workflow active + live variable API returns HTTP 500 -> STOP_INDETERMINATE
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
            throw makeHttpError(500, 'Internal Server Error');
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
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: () => {},
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/stopStatus=STOP_INDETERMINATE/);

    // 6) workflow active + live variable true (PAT with Actions Variables read) -> STILL refuses STOP_CONFIRMED (STOP_PENDING)
    const patWarnings: string[] = [];
    const patOutputs: Record<string, string> = {};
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
            return { name: 'DEPENDABOT_AUTO_MERGE_PAUSED', value: 'true' };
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
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(patOutputs, out),
        appendStepSummary: () => {},
        warn: (...args) => patWarnings.push(args.join(' ')),
        log: () => {},
      }),
    ).toThrow(
      /stopStatus=STOP_PENDING.*workflowState=active.*gh workflow disable dependabot-auto-merge\.yml/,
    );
    expect(patOutputs.stop_status).toBe('STOP_PENDING');
    expect(patOutputs.pause_reason).toBe('LIVE_VAR_PAUSED');
    expect(patOutputs.workflow_state).toBe('active');
    expect(patOutputs.live_var_state).toBe('true');
    expect(
      patWarnings.some((w) =>
        w.includes('gh workflow disable dependabot-auto-merge.yml'),
      ),
    ).toBe(true);
  });

  it('refuses STOP_CONFIRMED when a pre-existing active run creates a reservation after initial sweep and finishes before final active-run check, or finishes during sweep', () => {
    // Case 1: Pre-existing active run #901 is running during pre-sweep check,
    // creates an auto-merge reservation on PR #99 right after initial sweep,
    // and exits BEFORE the final active-run check.
    let inFlightRun901Active = true;
    let pr99ReservationEnabled = false;
    let initialSweepDone = false;
    const race1Outputs: Record<string, string> = {};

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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            return { state: 'disabled_manually' };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
          }
          if (args[1]?.includes('status=in_progress')) {
            if (initialSweepDone) {
              // Run #901 enabled auto-merge on PR #99 and finished before the post-sweep active-run check.
              inFlightRun901Active = false;
            }
            const runs = inFlightRun901Active
              ? [
                  { id: 777, status: 'in_progress' },
                  { id: 901, status: 'in_progress' },
                ]
              : [{ id: 777, status: 'in_progress' }];
            return { total_count: runs.length, workflow_runs: runs };
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
          }
          if (joined.includes('ListOpenPullRequestsAutoMerge')) {
            if (!initialSweepDone) {
              initialSweepDone = true;
              // Initial sweep sees PR #99 with no reservation yet; immediately afterwards run #901 enables it and exits.
              pr99ReservationEnabled = true;
              return {
                data: {
                  repository: {
                    pullRequests: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: 'PR_RACE_99',
                          number: 99,
                          author: { __typename: 'Bot', login: 'dependabot' },
                          autoMergeRequest: null,
                        },
                      ],
                    },
                  },
                },
              };
            }
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'PR_RACE_99',
                        number: 99,
                        author: { __typename: 'Bot', login: 'dependabot' },
                        autoMergeRequest: pr99ReservationEnabled
                          ? {
                              enabledAt: '2026-12-19T03:00:00Z',
                              mergeMethod: 'SQUASH',
                            }
                          : null,
                      },
                    ],
                  },
                },
              },
            };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(race1Outputs, out),
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(
      /stopStatus=STOP_PENDING.*remainingAutoMerge=1.*otherActiveRuns=1/,
    );
    expect(race1Outputs.stop_status).toBe('STOP_PENDING');
    expect(race1Outputs.remaining_auto_merge_count).toBe('1');
    expect(race1Outputs.other_active_runs_count).toBe('1');

    // Case 2: Pre-existing active run #902 is active at pre-sweep check and exits before final check
    // leaving 0 reservations -> MUST STILL NOT return STOP_CONFIRMED because pre-sweep check saw run #902!
    let preSweepChecked = false;
    const race2Outputs: Record<string, string> = {};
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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            return { state: 'disabled_manually' };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
          }
          if (args[1]?.includes('status=in_progress')) {
            if (!preSweepChecked) {
              preSweepChecked = true;
              return {
                total_count: 2,
                workflow_runs: [
                  { id: 777, status: 'in_progress' },
                  { id: 902, status: 'in_progress' },
                ],
              };
            }
            return {
              total_count: 1,
              workflow_runs: [{ id: 777, status: 'in_progress' }],
            };
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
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
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(race2Outputs, out),
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/stopStatus=STOP_PENDING.*otherActiveRuns=1/);
    expect(race2Outputs.stop_status).toBe('STOP_PENDING');
    expect(race2Outputs.other_active_runs_count).toBe('1');

    // Case 3: Reservation appears ONLY after the post-sweep active-run check completes (proving final PR read-back runs AFTER post-sweep active-run check).
    let runScans = 0;
    const race3Outputs: Record<string, string> = {};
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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            return { state: 'disabled_manually' };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
          }
          if (args[1]?.includes('status=requested')) {
            runScans += 1;
            return { total_count: 0, workflow_runs: [] };
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
          }
          if (joined.includes('ListOpenPullRequestsAutoMerge')) {
            // Only visible after the 2nd active-run scan (post-sweep check) completes!
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes:
                      runScans >= 2
                        ? [
                            {
                              id: 'PR_LATE_RACE_100',
                              number: 100,
                              author: {
                                __typename: 'Bot',
                                login: 'dependabot',
                              },
                              autoMergeRequest: {
                                enabledAt: '2026-12-19T03:01:00Z',
                                mergeMethod: 'SQUASH',
                              },
                            },
                          ]
                        : [],
                  },
                },
              },
            };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(race3Outputs, out),
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/stopStatus=STOP_PENDING.*remainingAutoMerge=1/);
    expect(race3Outputs.stop_status).toBe('STOP_PENDING');
    expect(race3Outputs.remaining_auto_merge_count).toBe('1');

    // Case 4: Pre-sweep active-run check sees 0 runs, then run #903 appears ONLY at post-sweep active-run check
    // while reservations remain 0 -> MUST still refuse STOP_CONFIRMED (kills missing activeRunsAfterSweep check).
    let queuedScans = 0;
    const race4Outputs: Record<string, string> = {};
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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            return { state: 'disabled_manually' };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
          }
          if (args[1]?.includes('status=queued')) {
            queuedScans += 1;
            const runs =
              queuedScans === 1 ? [] : [{ id: 903, status: 'queued' }];
            return { total_count: runs.length, workflow_runs: runs };
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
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
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(race4Outputs, out),
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(
      /stopStatus=STOP_PENDING.*otherActiveRuns=1.*activeRunsBeforeSweep=0, activeRunsAfterSweep=1/,
    );
    expect(race4Outputs.stop_status).toBe('STOP_PENDING');
    expect(race4Outputs.other_active_runs_count).toBe('1');
  });

  it.each(['workflow', 'variable'])(
    'reports an indeterminate dry-run with known reservations when the %s lookup fails',
    (failure) => {
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      const writes: string[] = [];
      expect(() =>
        runDependabotAutoMerge({
          argv: ['--emergency-stop', '--dry-run'],
          env: { GH_REPO: REPO },
          ghJson: (args) => {
            if (
              args[1]?.endsWith('/actions/workflows/dependabot-auto-merge.yml')
            ) {
              if (failure === 'workflow')
                throw makeHttpError(503, 'Service Unavailable');
              return { state: 'active' };
            }
            if (args[1]?.includes('/actions/variables/')) {
              if (failure === 'variable')
                throw makeHttpError(503, 'Service Unavailable');
              return { value: 'true' };
            }
            if (args[1]?.includes('runs?status='))
              return { total_count: 0, workflow_runs: [] };
            if (args.join(' ').includes('ListOpenPullRequestsAutoMerge'))
              return {
                data: {
                  repository: {
                    pullRequests: {
                      nodes: [
                        {
                          id: 'PR_10',
                          number: 10,
                          author: { __typename: 'Bot', login: 'dependabot' },
                          autoMergeRequest: {
                            enabledAt: '2026-12-19T01:00:00Z',
                          },
                        },
                      ],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              };
            writes.push(args.join(' '));
            return {};
          },
          ghSend: () => writes.push('write'),
          writeOutputs: (out) => Object.assign(outputs, out),
          appendStepSummary: (lines) => summary.push(...lines),
          warn: () => {},
          log: () => {},
        }),
      ).toThrow(/stopStatus=STOP_INDETERMINATE/);
      expect(writes).toEqual([]);
      expect(outputs.stop_status).toBe('STOP_INDETERMINATE');
      expect(outputs.pause_reason).toBe('PAUSE_STATUS_UNKNOWN');
      expect(outputs.would_disable_pr_numbers).toBe('10');
      expect(outputs.disabled_pr_numbers).toBe('');
      expect(summary.join(' ')).toContain('503');
    },
  );

  it('reports an indeterminate dry-run without changing reservations when the run list fails', () => {
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    let mutations = 0;
    expect(() =>
      runDependabotAutoMerge({
        argv: ['--emergency-stop', '--dry-run'],
        env: { GH_REPO: REPO },
        ghJson: (args) => {
          if (args[1]?.endsWith('/actions/workflows/dependabot-auto-merge.yml'))
            return { state: 'disabled_manually' };
          if (args[1]?.includes('/actions/variables/'))
            return { value: 'true' };
          if (args[1]?.includes('runs?status='))
            throw new Error('sensitive-error-detail');
          if (args.join(' ').includes('ListOpenPullRequestsAutoMerge'))
            return {
              data: {
                repository: {
                  pullRequests: {
                    nodes: [
                      {
                        id: 'PR_10',
                        number: 10,
                        author: { __typename: 'Bot', login: 'dependabot' },
                        autoMergeRequest: { enabledAt: '2026-12-19T01:00:00Z' },
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            };
          mutations += 1;
          throw new Error('unexpected mutation');
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendStepSummary: (lines) => summary.push(...lines),
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/stopStatus=STOP_INDETERMINATE/);
    expect(mutations).toBe(0);
    expect(outputs.stop_status).toBe('STOP_INDETERMINATE');
    expect(outputs.would_disable_pr_numbers).toBe('10');
    expect(outputs.other_active_runs_count).toBe('unknown');
    expect(summary.join(' ')).not.toContain('sensitive-error-detail');
  });

  it.each([
    'before-runs',
    'after-runs',
    'initial-prs',
    'final-prs',
    'final-null-node',
    'final-no-reservation-field',
    'final-graphql-errors',
    'final-missing-cursor',
    'final-unsafe-number',
    'final-missing-author',
  ] as const)(
    'continues possible emergency-stop checks after %s fails without exposing the error',
    (failure) => {
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      const warnings: string[] = [];
      let runScans = 0;
      let prScans = 0;
      let workflowScans = 0;
      let disabled = false;
      const secret = 'sensitive-error-detail';
      const node = {
        id: 'PR_DEP_10',
        number: 10,
        author: { __typename: 'Bot', login: 'dependabot' },
        autoMergeRequest: {
          enabledAt: '2026-12-19T01:00:00Z',
          mergeMethod: 'SQUASH',
        },
      };
      expect(() =>
        runDependabotAutoMerge({
          argv: ['--emergency-stop'],
          env: { GH_REPO: REPO, DEPENDABOT_AUTO_MERGE_PAUSED: 'true' },
          ghJson: (args) => {
            const joined = args.join(' ');
            if (
              args[1] ===
              `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
            ) {
              workflowScans += 1;
              return { state: 'disabled_manually' };
            }
            if (args[1]?.includes('/actions/variables/'))
              return { value: 'true' };
            if (args[1]?.includes('runs?status=in_progress')) {
              runScans += 1;
              if (
                (failure === 'before-runs' && runScans === 1) ||
                (failure === 'after-runs' && runScans === 2)
              )
                throw new Error(secret);
              return { total_count: 0, workflow_runs: [] };
            }
            if (args[1]?.includes('runs?status='))
              return { total_count: 0, workflow_runs: [] };
            if (joined.includes('ListOpenPullRequestsAutoMerge')) {
              prScans += 1;
              if (
                (failure === 'initial-prs' && prScans === 1) ||
                (failure === 'final-prs' && prScans === 2)
              )
                throw new Error(secret);
              const invalidNodes: Record<string, unknown[]> = {
                'final-null-node': [null],
                'final-no-reservation-field': [
                  { id: node.id, number: 10, author: node.author },
                ],
                'final-unsafe-number': [
                  { ...node, number: Number.MAX_SAFE_INTEGER + 1 },
                ],
                'final-missing-author': [{ ...node, author: null }],
              };
              return {
                errors:
                  disabled && failure === 'final-graphql-errors'
                    ? [{ message: secret }]
                    : [],
                data: {
                  repository: {
                    pullRequests: {
                      pageInfo: {
                        hasNextPage:
                          disabled && failure === 'final-missing-cursor',
                        endCursor: null,
                      },
                      nodes: disabled ? (invalidNodes[failure] ?? []) : [node],
                    },
                  },
                },
              };
            }
            if (joined.includes('disablePullRequestAutoMerge')) {
              disabled = true;
              return {
                data: {
                  disablePullRequestAutoMerge: {
                    pullRequest: { id: node.id, autoMergeRequest: null },
                  },
                },
              };
            }
            if (joined.includes('ReadDependabotAutoMergeState'))
              return {
                data: {
                  repository: {
                    pullRequest: { id: node.id, autoMergeRequest: null },
                  },
                },
              };
            throw new Error(`Unexpected ghJson: ${joined}`);
          },
          writeOutputs: (out) => Object.assign(outputs, out),
          appendStepSummary: (lines) => summary.push(...lines),
          warn: (...args) => warnings.push(args.join(' ')),
          log: () => {},
        }),
      ).toThrow(/stopStatus=STOP_INDETERMINATE/);
      expect(outputs.stop_status).toBe('STOP_INDETERMINATE');
      expect(disabled).toBe(true);
      expect(prScans).toBe(failure === 'initial-prs' ? 3 : 2);
      expect(workflowScans).toBe(2);
      expect([...summary, ...warnings].join(' ')).not.toContain(secret);
      expect([...summary, ...warnings].join(' ')).toContain('取得失敗');
    },
  );

  it.each(['partial-retry', 'complete-retry', 'dry-run'] as const)(
    'uses only confirmed reservations from paginated emergency-stop lookup (%s)',
    (scenario) => {
      const outputs: Record<string, string> = {};
      const summary: string[] = [];
      const disabled: string[] = [];
      const reservation = {
        enabledAt: '2026-12-19T01:00:00Z',
        mergeMethod: 'SQUASH',
      };
      const node = (number: number, reserved = true, human = false) => ({
        id: `PR_${number}`,
        number,
        author: human
          ? { __typename: 'User', login: 'owner' }
          : { __typename: 'Bot', login: 'dependabot' },
        autoMergeRequest: reserved ? reservation : null,
      });
      let scans = 0;
      const dryRun = scenario === 'dry-run';
      expect(() =>
        runDependabotAutoMerge({
          argv: dryRun
            ? ['--emergency-stop', '--dry-run']
            : ['--emergency-stop'],
          env: { GH_REPO: REPO, DEPENDABOT_AUTO_MERGE_PAUSED: 'true' },
          ghJson: (args) => {
            const joined = args.join(' ');
            if (
              args[1]?.endsWith('/actions/workflows/dependabot-auto-merge.yml')
            )
              return { state: 'disabled_manually' };
            if (args[1]?.includes('/actions/variables/'))
              return { value: 'true' };
            if (args[1]?.includes('runs?status='))
              return { workflow_runs: [], total_count: 0 };
            if (joined.includes('ListOpenPullRequestsAutoMerge')) {
              if (args.includes('cursor=NEXT'))
                throw makeHttpError(503, 'Service Unavailable');
              scans += 1;
              const nodes =
                scans === 1
                  ? [node(10), node(11), node(15), node(14, true, true)]
                  : scans === 2
                    ? [node(11), node(10, false), node(12)]
                    : [node(11, false), node(12, false), node(13)];
              const hasNextPage = !(
                scans === 2 && scenario === 'complete-retry'
              );
              // 完結しないページ列でも、そのページで読めた予約は解除対象になる。
              return {
                data: {
                  repository: {
                    pullRequests: {
                      nodes,
                      pageInfo: {
                        hasNextPage,
                        endCursor: hasNextPage ? 'NEXT' : null,
                      },
                    },
                  },
                },
              };
            }
            if (joined.includes('disablePullRequestAutoMerge')) {
              const id = args.find((arg) => arg.startsWith('pullRequestId='));
              if (!id) throw new Error('missing pullRequestId');
              disabled.push(id);
              return { data: { disablePullRequestAutoMerge: {} } };
            }
            if (joined.includes('ReadDependabotAutoMergeState')) {
              const number = args
                .find((arg) => arg.startsWith('prNumber='))
                ?.split('=')[1];
              expect(disabled).toContain(`pullRequestId=PR_${number}`);
              return {
                data: {
                  repository: {
                    pullRequest: { id: `PR_${number}`, autoMergeRequest: null },
                  },
                },
              };
            }
            throw new Error(`Unexpected ghJson: ${joined}`);
          },
          writeOutputs: (out) => Object.assign(outputs, out),
          appendStepSummary: (lines) => summary.push(...lines),
          log: () => {},
          warn: () => {},
        }),
      ).toThrow(/stopStatus=STOP_INDETERMINATE/);
      const expectedNumbers =
        scenario === 'complete-retry' ? [11, 12] : [11, 15, 12];
      expect(disabled).toEqual(
        dryRun
          ? []
          : expectedNumbers.map((number) => `pullRequestId=PR_${number}`),
      );
      expect(outputs.stop_status).toBe('STOP_INDETERMINATE');
      expect(outputs.disabled_pr_numbers).toBe(
        dryRun ? '' : expectedNumbers.join(','),
      );
      expect(outputs.would_disable_pr_numbers).toBe(
        dryRun ? expectedNumbers.join(',') : '',
      );
      expect(outputs.remaining_auto_merge_count).toBe('unknown');
      expect(scans).toBe(dryRun ? 2 : 3);
      if (!dryRun) {
        expect(summary.join('\n')).toContain(
          'read-back 後の残存 auto-merge 予約件数: 不明 (#13)',
        );
      }
    },
  );

  it('refuses STOP_CONFIRMED if workflow is re-enabled during sweep or final live workflow check fails', () => {
    // 1) Workflow was disabled at Step 1, then re-enabled to active before Step 4 final read-back -> STOP_PENDING
    let workflowChecks = 0;
    const reenabledOutputs: Record<string, string> = {};
    const reenabledWarnings: string[] = [];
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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            workflowChecks += 1;
            return {
              state: workflowChecks === 1 ? 'disabled_manually' : 'active',
            };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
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
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(reenabledOutputs, out),
        appendStepSummary: () => {},
        warn: (...args) => reenabledWarnings.push(args.join(' ')),
        log: () => {},
      }),
    ).toThrow(/stopStatus=STOP_PENDING.*workflowState=active/);
    expect(workflowChecks).toBe(2);
    expect(reenabledOutputs.stop_status).toBe('STOP_PENDING');
    expect(reenabledOutputs.workflow_state).toBe('active');
    expect(
      reenabledWarnings.some((w) =>
        w.includes('gh workflow disable dependabot-auto-merge.yml'),
      ),
    ).toBe(true);

    // 2) Workflow was disabled at Step 1, then final workflow live check throws HTTP 503 -> STOP_INDETERMINATE
    let finalFailChecks = 0;
    const finalFailOutputs: Record<string, string> = {};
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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            finalFailChecks += 1;
            if (finalFailChecks === 1) return { state: 'disabled_manually' };
            throw makeHttpError(503, 'Service Unavailable');
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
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
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(finalFailOutputs, out),
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/stopStatus=STOP_INDETERMINATE/);
    expect(finalFailChecks).toBe(2);
    expect(finalFailOutputs.stop_status).toBe('STOP_INDETERMINATE');
    expect(finalFailOutputs.workflow_state).toBe('unknown');

    // 3) Workflow was active at Step 1 and became disabled_manually only by Step 4 -> MUST still refuse STOP_CONFIRMED (STOP_PENDING)
    let delayedDisableChecks = 0;
    const delayedDisableOutputs: Record<string, string> = {};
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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            delayedDisableChecks += 1;
            return {
              state:
                delayedDisableChecks === 1 ? 'active' : 'disabled_manually',
            };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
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
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(delayedDisableOutputs, out),
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(
      /stopStatus=STOP_PENDING.*workflowState=active, finalWorkflowState=disabled_manually/,
    );
    expect(delayedDisableChecks).toBe(2);
    expect(delayedDisableOutputs.stop_status).toBe('STOP_PENDING');
    expect(delayedDisableOutputs.workflow_state).toBe('active');
  });

  it('isolates per-PR disable failures in emergency-stop so remaining PRs are still swept, reports all failures, and throws overall', () => {
    const disabledNodes: string[] = [];
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    const warnings: string[] = [];
    let listCalls = 0;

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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            return { state: 'disabled_manually' };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
          }
          if (joined.includes('ListOpenPullRequestsAutoMerge')) {
            listCalls += 1;
            const isReadBack = listCalls >= 2;
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'PR_DEP_10',
                        number: 10,
                        author: { __typename: 'Bot', login: 'dependabot' },
                        autoMergeRequest: isReadBack
                          ? {
                              enabledAt: '2026-12-19T01:00:00Z',
                              mergeMethod: 'SQUASH',
                            }
                          : {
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
                              enabledAt: '2026-12-19T01:01:00Z',
                              mergeMethod: 'SQUASH',
                            },
                      },
                      {
                        id: 'PR_DEP_12',
                        number: 12,
                        author: { __typename: 'Bot', login: 'dependabot' },
                        autoMergeRequest: isReadBack
                          ? null
                          : {
                              enabledAt: '2026-12-19T01:02:00Z',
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
            const nodeId = idMatch?.[1] ?? '';
            if (nodeId === 'PR_DEP_10') {
              throw makeHttpError(500, 'GraphQL mutation error on PR #10');
            }
            disabledNodes.push(nodeId);
            return {
              data: {
                disablePullRequestAutoMerge: {
                  pullRequest: { id: nodeId, autoMergeRequest: null },
                },
              },
            };
          }
          if (joined.includes('ReadDependabotAutoMergeState')) {
            if (joined.includes('prNumber=12')) {
              return {
                data: {
                  repository: {
                    pullRequest: {
                      id: 'PR_DEP_12',
                      autoMergeRequest: {
                        enabledAt: '2026-12-19T01:02:00Z',
                        mergeMethod: 'SQUASH',
                      },
                    },
                  },
                },
              };
            }
            return {
              data: {
                repository: {
                  pullRequest: { id: 'PR_DEP_11', autoMergeRequest: null },
                },
              },
            };
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendStepSummary: (lines) => summary.push(...lines),
        warn: (...args) => warnings.push(args.join(' ')),
        log: () => {},
      }),
    ).toThrow(/failedPrs=2/);

    // PR #11 and PR #12 were STILL attempted even though PR #10 failed first!
    expect(disabledNodes).toEqual(['PR_DEP_11', 'PR_DEP_12']);
    expect(outputs.disabled_pr_numbers).toBe('11');
    expect(outputs.failed_pr_numbers).toBe('10,12');
    expect(outputs.failed_pr_count).toBe('2');
    expect(outputs.remaining_auto_merge_count).toBe('1');
    expect(outputs.stop_status).toBe('STOP_PENDING');
    expect(summary.join('\n')).toContain('#10');
    expect(summary.join('\n')).toContain('GraphQL mutation error on PR #10');
    expect(summary.join('\n')).toContain('#12');
    expect(warnings).toHaveLength(2);
  });

  it('still fails overall in emergency-stop when a per-PR error occurred even if post-sweep read-back sees 0 remaining reservations', () => {
    const outputs: Record<string, string> = {};
    let listCalls = 0;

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
            return { state: 'disabled_manually' };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(404, 'Not Found');
          }
          if (joined.includes('ListOpenPullRequestsAutoMerge')) {
            listCalls += 1;
            return {
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes:
                      listCalls === 1
                        ? [
                            {
                              id: 'PR_DEP_10',
                              number: 10,
                              author: {
                                __typename: 'Bot',
                                login: 'dependabot',
                              },
                              autoMergeRequest: {
                                enabledAt: '2026-12-19T01:00:00Z',
                                mergeMethod: 'SQUASH',
                              },
                            },
                          ]
                        : [],
                  },
                },
              },
            };
          }
          if (joined.includes('disablePullRequestAutoMerge')) {
            throw makeHttpError(502, 'Bad Gateway on PR #10');
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(outputs, out),
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/failedPrs=1.*remainingAutoMerge=0/);

    expect(outputs.failed_pr_numbers).toBe('10');
    expect(outputs.remaining_auto_merge_count).toBe('0');
  });

  it('detects active runs across pending, waiting, requested statuses and deduplicates runs by id', () => {
    for (const activeStatus of ['pending', 'waiting', 'requested'] as const) {
      const outputs: Record<string, string> = {};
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
              return { state: 'disabled_manually' };
            }
            if (
              args[1] ===
              `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
            ) {
              throw makeHttpError(
                403,
                'Resource not accessible by integration',
              );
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
            if (args[1]?.includes(`status=${activeStatus}`)) {
              return {
                total_count: 2,
                workflow_runs: [
                  { id: 777, status: activeStatus }, // self run must be excluded
                  { id: 901, status: activeStatus },
                ],
              };
            }
            if (args[1]?.includes('runs?status=')) {
              return { total_count: 0, workflow_runs: [] };
            }
            throw new Error(`Unexpected ghJson: ${joined}`);
          },
          writeOutputs: (out) => Object.assign(outputs, out),
          appendStepSummary: () => {},
          warn: () => {},
          log: () => {},
        }),
      ).toThrow(/otherActiveRuns=1/);
      expect(outputs.other_active_runs_count).toBe('1');
    }

    // Deduplication across statuses: run #888 appears in both queued and in_progress, #902 in pending and waiting
    const dedupOutputs: Record<string, string> = {};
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
            return { state: 'disabled_manually' };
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
          if (args[1]?.includes('status=in_progress')) {
            return {
              total_count: 2,
              workflow_runs: [
                { id: 777, status: 'in_progress' },
                { id: 888, status: 'in_progress' },
              ],
            };
          }
          if (args[1]?.includes('status=queued')) {
            return {
              total_count: 1,
              workflow_runs: [{ id: 888, status: 'queued' }],
            };
          }
          if (args[1]?.includes('status=pending')) {
            return {
              total_count: 1,
              workflow_runs: [{ id: 902, status: 'pending' }],
            };
          }
          if (args[1]?.includes('status=waiting')) {
            return {
              total_count: 1,
              workflow_runs: [{ id: 902, status: 'waiting' }],
            };
          }
          if (args[1]?.includes('status=requested')) {
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: (out) => Object.assign(dedupOutputs, out),
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/otherActiveRuns=2/);
    expect(dedupOutputs.other_active_runs_count).toBe('2');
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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            return { state: 'disabled_manually' };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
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
          if (args[1]?.includes('status=in_progress')) {
            return {
              total_count: 1,
              workflow_runs: [{ id: 777, status: 'in_progress' }],
            };
          }
          if (args[1]?.includes('status=queued')) {
            return {
              total_count: 1,
              workflow_runs: [{ id: 888, status: 'queued' }],
            };
          }
          if (args[1]?.includes('runs?status=')) {
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: () => {},
        appendStepSummary: () => {},
        warn: () => {},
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
          if (
            args[1] ===
            `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
          ) {
            return { state: 'disabled_manually' };
          }
          if (
            args[1] ===
            `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
          ) {
            throw makeHttpError(403, 'Resource not accessible by integration');
          }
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
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: () => {},
        appendStepSummary: () => {},
        warn: () => {},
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
            return { total_count: 0, workflow_runs: [] };
          }
          throw new Error(`Unexpected ghJson: ${joined}`);
        },
        writeOutputs: () => {},
        appendStepSummary: () => {},
        warn: () => {},
        log: () => {},
      }),
    ).toThrow(/pauseReason=ACTIVE/);
  });

  it('throws STOP_INDETERMINATE with PAUSE_STATUS_UNKNOWN in emergency-stop when HTTP 500 wraps 403 or 404 substrings', () => {
    const wrappedErrors = [
      [
        'stderr HTTP 500 wrapping upstream HTTP 403',
        Object.assign(new Error('Command failed'), {
          stderr: 'gh: upstream HTTP 403 (HTTP 500)',
        }),
      ],
      [
        'stderr HTTP 500 wrapping upstream HTTP 404',
        Object.assign(new Error('Command failed'), {
          stderr: 'gh: upstream HTTP 404 (HTTP 500)',
        }),
      ],
    ] as const;

    for (const [label, wrappedErr] of wrappedErrors) {
      const outputs: Record<string, string> = {};
      expect(
        () =>
          runDependabotAutoMerge({
            argv: ['--emergency-stop'],
            env: {
              GH_REPO: REPO,
              GITHUB_RUN_ID: '777',
              DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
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
                throw wrappedErr;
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
                return { total_count: 0, workflow_runs: [] };
              }
              throw new Error(`Unexpected ghJson: ${joined}`);
            },
            writeOutputs: (out) => Object.assign(outputs, out),
            appendStepSummary: () => {},
            warn: () => {},
            log: () => {},
          }),
        label,
      ).toThrow(
        /stopStatus=STOP_INDETERMINATE, pauseReason=PAUSE_STATUS_UNKNOWN/,
      );

      expect(outputs.stop_status, label).toBe('STOP_INDETERMINATE');
      expect(outputs.pause_reason, label).toBe('PAUSE_STATUS_UNKNOWN');
      expect(outputs.live_var_state, label).toBe('error');
    }
  });

  it('previews emergency-stop under --dry-run without disabling reservations, reports wouldDisablePrNumbers separately, and returns DRY_RUN without throwing', () => {
    const mutationCalls: string[] = [];
    const outputs: Record<string, string> = {};
    const summary: string[] = [];
    const warnings: string[] = [];

    const result = runDependabotAutoMerge({
      argv: ['--emergency-stop', '--dry-run'],
      env: {
        GH_REPO: REPO,
        GITHUB_RUN_ID: '777',
        DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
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
          throw makeHttpError(403, 'Resource not accessible by integration');
        }
        if (args[1]?.includes('status=in_progress')) {
          return {
            total_count: 2,
            workflow_runs: [
              { id: 777, status: 'in_progress' },
              { id: 888, status: 'in_progress' },
            ],
          };
        }
        if (args[1]?.includes('runs?status=')) {
          return { total_count: 0, workflow_runs: [] };
        }
        if (joined.includes('ListOpenPullRequestsAutoMerge')) {
          return {
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'PR_HUMAN_10',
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
                      autoMergeRequest: {
                        enabledAt: '2026-12-19T01:01:00Z',
                        mergeMethod: 'SQUASH',
                      },
                    },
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
                      autoMergeRequest: {
                        enabledAt: '2026-12-19T01:02:00Z',
                        mergeMethod: 'SQUASH',
                      },
                    },
                  ],
                },
              },
            },
          };
        }
        if (
          joined.includes('disablePullRequestAutoMerge') ||
          joined.includes('ReadDependabotAutoMergeState')
        ) {
          mutationCalls.push(joined);
          return {};
        }
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      appendStepSummary: (lines) => summary.push(...lines),
      warn: (...args) => warnings.push(args.join(' ')),
      log: () => {},
    });

    expect(mutationCalls).toEqual([]);
    expect(result.action).toBe('emergency_stop');
    assert('stopStatus' in result);
    expect(result.stopStatus).toBe('DRY_RUN');
    expect(result.stopConfirmed).toBe(false);
    expect(result.disabledPrNumbers).toEqual([]);
    expect(result.wouldDisablePrNumbers).toEqual([11, 13]);
    expect(result.failedPrs).toEqual([]);
    expect(result.remainingAutoMergePrs).toEqual([11, 13]);
    expect(result.otherActiveRuns).toEqual([
      { id: 888, status: 'in_progress' },
    ]);
    expect(outputs).toEqual({
      stop_status: 'DRY_RUN',
      pause_reason: 'ENV_PAUSED',
      workflow_state: 'active',
      env_paused: 'true',
      live_var_state: 'forbidden_403',
      disabled_pr_numbers: '',
      would_disable_pr_numbers: '11,13',
      failed_pr_numbers: '',
      failed_pr_count: '0',
      remaining_auto_merge_count: '2',
      other_active_runs_count: '1',
    });
    const summaryText = summary.join('\n');
    expect(summaryText).toContain('DRY_RUN');
    expect(summaryText).toContain('- 解除予定の PR (dry-run): #11, #13');
    expect(summaryText).toContain('active');
    expect(summaryText).toContain('#888');
    expect(summaryText).not.toContain('予約解除した PR: #11');
    expect(summaryText).not.toContain('予約解除した PR: #13');
    expect(summaryText).not.toContain('STOP_CONFIRMED');
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('returns DRY_RUN with stopConfirmed=false (never STOP_CONFIRMED) under --dry-run even when workflow is disabled and zero active runs or reservations exist', () => {
    const outputs: Record<string, string> = {};
    const summary: string[] = [];

    const result = runDependabotAutoMerge({
      argv: ['--emergency-stop', '--dry-run'],
      env: {
        GH_REPO: REPO,
        GITHUB_RUN_ID: '777',
        DEPENDABOT_AUTO_MERGE_PAUSED: 'true',
      },
      ghJson: (args) => {
        const joined = args.join(' ');
        if (
          args[1] ===
          `repos/${REPO}/actions/workflows/dependabot-auto-merge.yml`
        ) {
          return { state: 'disabled_manually' };
        }
        if (
          args[1] ===
          `repos/${REPO}/actions/variables/DEPENDABOT_AUTO_MERGE_PAUSED`
        ) {
          throw makeHttpError(403, 'Resource not accessible by integration');
        }
        if (args[1]?.includes('status=in_progress')) {
          return {
            total_count: 1,
            workflow_runs: [{ id: 777, status: 'in_progress' }],
          };
        }
        if (args[1]?.includes('runs?status=')) {
          return { total_count: 0, workflow_runs: [] };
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
        throw new Error(`Unexpected ghJson: ${joined}`);
      },
      writeOutputs: (out) => Object.assign(outputs, out),
      appendStepSummary: (lines) => summary.push(...lines),
      warn: () => {},
      log: () => {},
    });

    expect(result.action).toBe('emergency_stop');
    assert('stopStatus' in result);
    expect(result.stopStatus).toBe('DRY_RUN');
    expect(result.stopConfirmed).toBe(false);
    expect(result.disabledPrNumbers).toEqual([]);
    expect(result.wouldDisablePrNumbers).toEqual([]);
    expect(result.failedPrs).toEqual([]);
    expect(result.remainingAutoMergePrs).toEqual([]);
    expect(result.otherActiveRuns).toEqual([]);
    expect(outputs).toEqual({
      stop_status: 'DRY_RUN',
      pause_reason: 'WORKFLOW_DISABLED',
      workflow_state: 'disabled_manually',
      env_paused: 'true',
      live_var_state: 'forbidden_403',
      disabled_pr_numbers: '',
      would_disable_pr_numbers: '',
      failed_pr_numbers: '',
      failed_pr_count: '0',
      remaining_auto_merge_count: '0',
      other_active_runs_count: '0',
    });
    const summaryText = summary.join('\n');
    expect(summaryText).toContain('DRY_RUN');
    expect(summaryText).toContain('disabled_manually');
    expect(summaryText).toContain('- 解除予定の PR (dry-run): なし');
    expect(summaryText).not.toContain('STOP_CONFIRMED');
  });
});
