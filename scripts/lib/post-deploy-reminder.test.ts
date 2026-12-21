import { describe, expect, it } from 'vitest';
import {
  fetchProductionReleaseDeployments,
  fetchTrackingHistory,
} from '../post-deploy-remind.mjs';
import {
  classifyPostDeployObservation,
  collectActualDeploymentTargets,
  collectAlreadyNotifiedKeys,
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  findTrackingIssueCandidates,
  formatReminderMarker,
  POST_DEPLOY_BOT_LOGIN,
  POST_DEPLOY_LABEL,
  parseDeployRecordPayload,
  parseDeployStatusDescription,
  parseReminderMarker,
  planPostDeployReminders,
  renderReminderComment,
  renderTrackingIssueBody,
  TRACKING_ISSUE_MARKER,
  TRACKING_ISSUE_TITLE,
} from './post-deploy-reminder.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

function makePayload(overrides: Record<string, unknown> = {}) {
  return {
    schema: DEPLOY_RECORD_SCHEMA,
    deployEventId: 'deploy-run-1',
    deployMode: 'forward',
    targetSha: SHA_A,
    baseDeployedSha: null,
    preReleaseDecision: '公開可能',
    notifyPostDeploy: true,
    ...overrides,
  };
}

describe('parseDeployRecordPayload & parseDeployStatusDescription', () => {
  it('exports stable contract constants for workflows and tracking issues', () => {
    expect(DEPLOY_RECORD_ENVIRONMENT).toBe('sandbox-release-22eae19');
    expect(DEPLOY_RECORD_SCHEMA).toBe('deploy-record-v2');
    expect(POST_DEPLOY_BOT_LOGIN).toBe('github-actions[bot]');
    expect(POST_DEPLOY_LABEL).toBe('post-deploy-check');
    expect(TRACKING_ISSUE_MARKER).toBe(
      '<!-- post-deploy-check:deployments -->',
    );
    expect(TRACKING_ISSUE_TITLE).toBe(
      '配信後確認（観点 18）: 本番配信版の追跡',
    );
  });

  it('parses plain objects, JSON strings, and double-encoded JSON strings while rejecting triple-encoded and malformed inputs', () => {
    const obj = makePayload({ deployEventId: 'ev-1' });
    expect(parseDeployRecordPayload(obj)).toEqual(obj);
    expect(parseDeployRecordPayload(JSON.stringify(obj))).toEqual(obj);
    expect(
      parseDeployRecordPayload(JSON.stringify(JSON.stringify(obj))),
    ).toEqual(obj);
    expect(
      parseDeployRecordPayload(
        JSON.stringify(JSON.stringify(JSON.stringify(obj))),
      ),
    ).toBeNull();

    for (const invalid of [
      null,
      undefined,
      '',
      '   ',
      '{bad',
      '[]',
      '123',
      [],
    ]) {
      expect(parseDeployRecordPayload(invalid)).toBeNull();
    }
  });

  it('extracts cfDeployedAt, cloudflareVersionId, and cloudflareDeploymentId from status description and ignores sentinel or embedded keys', () => {
    expect(
      parseDeployStatusDescription(
        'v1 at=2026-12-19T01:23:45.000Z ver=cf-ver-101 dep=cf-dep-202',
      ),
    ).toEqual({
      cfDeployedAt: '2026-12-19T01:23:45.000Z',
      cloudflareVersionId: 'cf-ver-101',
      cloudflareDeploymentId: 'cf-dep-202',
    });

    expect(
      parseDeployStatusDescription('at=not-a-date ver=none dep=-'),
    ).toEqual({
      cfDeployedAt: null,
      cloudflareVersionId: null,
      cloudflareDeploymentId: null,
    });

    expect(parseDeployStatusDescription('ver=- dep=none')).toEqual({
      cfDeployedAt: null,
      cloudflareVersionId: null,
      cloudflareDeploymentId: null,
    });

    expect(
      parseDeployStatusDescription(
        'cat=2026-12-19T01:23:45.000Z over=cf-ver-999 indep=cf-dep-999',
      ),
    ).toEqual({
      cfDeployedAt: null,
      cloudflareVersionId: null,
      cloudflareDeploymentId: null,
    });

    for (const empty of [null, undefined, '', '   ', 'v1']) {
      expect(parseDeployStatusDescription(empty)).toEqual({
        cfDeployedAt: null,
        cloudflareVersionId: null,
        cloudflareDeploymentId: null,
      });
    }
  });
});

describe('formatReminderMarker & parseReminderMarker', () => {
  it('round-trips deployEventId + 40-char sha marker and rejects malformed markers', () => {
    const marker = formatReminderMarker('deploy-run-100', SHA_A);
    expect(parseReminderMarker(`${marker}\nbody`)).toEqual({
      deployEventId: 'deploy-run-100',
      sha: SHA_A,
    });
    expect(parseReminderMarker(`prefix\n${marker}`)).toEqual({
      deployEventId: 'deploy-run-100',
      sha: SHA_A,
    });
    expect(parseReminderMarker(`識別子 <id> を確認。\n\n${marker}`)).toEqual({
      deployEventId: 'deploy-run-100',
      sha: SHA_A,
    });
    for (const malformed of [
      null,
      undefined,
      '',
      '\nsecond-line',
      'plain text',
      `prefix ${marker}`,
      `${marker} suffix`,
      '<!-- post-deploy-check:v2 {not-json -->',
      '<!-- post-deploy-check:v2 [] -->',
      '<!-- post-deploy-check:v2 123 -->',
      '<!-- post-deploy-check:v2 null -->',
      `<!-- post-deploy-check:v2 {"deployEventId":"","sha":"${SHA_A}"} -->`,
      `<!-- post-deploy-check:v2 {"deployEventId":"   ","sha":"${SHA_A}"} -->`,
      `<!-- post-deploy-check:v2 {"deployEventId":42,"sha":"${SHA_A}"} -->`,
      '<!-- post-deploy-check:v2 {"deployEventId":"r1","sha":12345} -->',
      '<!-- post-deploy-check:v2 {"deployEventId":"r1","sha":"short"} -->',
      `<!-- post-deploy-check:v2 {"deployEventId":"r1","sha":"0${SHA_A}"} -->`,
      `<!-- post-deploy-check:v2 {"deployEventId":"r1","sha":"${SHA_A}0"} -->`,
    ]) {
      expect(parseReminderMarker(malformed)).toBeNull();
    }
  });
});

type MarkerExample = [string, (text: string) => string];
const htmlContainers: MarkerExample[] = [
  'div',
  'section',
  'article',
  'figure',
].map((tag) => [tag, (text: string) => `<${tag}>\n\n${text}\n\n</${tag}>`]);

describe('reminder markers in examples', () => {
  it.each<MarkerExample>([
    ...htmlContainers,
    ['preformatted HTML', (text: string) => `<pre>\n${text}\n</pre>`],
    [
      'HTML blockquote',
      (text: string) => `<blockquote>\n\n${text}\n\n</blockquote>`,
    ],
    ['CDATA', (text: string) => `<![CDATA[\n${text}\n]]>`],
    ['fenced code', (marker: string) => `\`\`\`markdown\n${marker}\n\`\`\``],
    ['tilde fence', (marker: string) => `~~~\n${marker}\n~~~`],
    ['blockquote', (marker: string) => `> ${marker}`],
    ['HTML comment', (marker: string) => `<!-- 古い記録の引用\n${marker}`],
  ])(
    'does not count %s but retains a genuine marker alongside it',
    (_, quote) => {
      const marker = formatReminderMarker('real-event', SHA_A);
      const example = formatReminderMarker('example-event', SHA_B);
      expect(parseReminderMarker(quote(example))).toBeNull();
      for (const body of [
        `${marker}\n\n${quote(example)}`,
        `${quote(example)}\n\n${marker}`,
        `${marker}\n\n${quote(marker)}`,
      ]) {
        expect(parseReminderMarker(body)).toEqual({
          deployEventId: 'real-event',
          sha: SHA_A,
        });
      }
      expect(parseReminderMarker(`${marker}\n\n${example}`)).toBeNull();
    },
  );
});

describe('collectActualDeploymentTargets', () => {
  it('renders catch-up mode and warns about a different observed live SHA', () => {
    const [target] = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 71,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'success',
          latestDescription:
            'v1 at=2026-12-19T02:00:00Z ver=cf-ver-71 dep=cf-dep-71',
          payload: makePayload({ deployMode: 'catch-up' }),
        },
      ],
    });
    expect(target.deployMode).toBe('catch-up');
    expect(renderReminderComment(target, { liveRunningSha: SHA_A })).toContain(
      '| 通知時の判定 | 配信済み・未検証 |',
    );
    expect(renderReminderComment(target, { liveRunningSha: SHA_B })).toContain(
      '警告（公開 SHA 不一致）',
    );
    expect(
      renderReminderComment(target, { liveRunningSha: SHA_A }),
    ).not.toContain('警告（公開 SHA 不一致）');
  });

  it('returns empty list when no sandbox-release-22eae19 deploy occurred', () => {
    expect(collectActualDeploymentTargets({ githubDeployments: [] })).toEqual(
      [],
    );
    expect(collectActualDeploymentTargets()).toEqual([]);
  });

  it('includes ONLY SUCCESS sandbox-release-22eae19 deploy-record-v2 targets and excludes non-success states, baseline, notifyPostDeploy=false, wrong env/schema', () => {
    const nonSuccessStates = [
      'in_progress',
      'IN_PROGRESS',
      'queued',
      'QUEUED',
      'pending',
      'PENDING',
      'failure',
      'FAILURE',
      'error',
      'ERROR',
      'inactive',
      null,
    ];

    const excludedDeployments = [
      ...nonSuccessStates.map((state, idx) => ({
        id: 100 + idx,
        sha: SHA_A,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: state,
        payload: makePayload({ deployEventId: `non-success-${idx}` }),
        createdAt: '2026-12-19T01:00:00Z',
      })),
      // seed-baseline must never trigger post-deploy reminders
      {
        id: 201,
        sha: SHA_A,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'SUCCESS',
        payload: makePayload({
          deployEventId: 'seed-baseline-1',
          deployMode: 'baseline',
          notifyPostDeploy: true,
        }),
        createdAt: '2026-12-19T01:10:00Z',
      },
      // Explicit notifyPostDeploy: false must never notify
      {
        id: 202,
        sha: SHA_A,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'SUCCESS',
        payload: makePayload({
          deployEventId: 'silent-deploy-1',
          deployMode: 'forward',
          notifyPostDeploy: false,
        }),
        createdAt: '2026-12-19T01:15:00Z',
      },
      // Legacy environment name ignored
      {
        id: 203,
        sha: SHA_A,
        environment: 'production',
        latestState: 'SUCCESS',
        payload: makePayload({ deployEventId: 'legacy-env-1' }),
        createdAt: '2026-12-19T01:20:00Z',
      },
      // Wrong schema ignored
      {
        id: 204,
        sha: SHA_A,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'SUCCESS',
        payload: makePayload({
          schema: 'deploy-record-v1',
          deployEventId: 'old-schema-1',
        }),
        createdAt: '2026-12-19T01:25:00Z',
      },
      // Invalid SHA ignored
      {
        id: 205,
        sha: 'short-sha',
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'SUCCESS',
        payload: makePayload({ deployEventId: 'bad-sha-1' }),
        createdAt: '2026-12-19T01:30:00Z',
      },
    ];

    expect(
      collectActualDeploymentTargets({
        githubDeployments: excludedDeployments,
      }),
    ).toEqual([]);
  });

  it('extracts metadata from GraphQL string payload + status description, orders by real cfDeployedAt, and preserves rollback fields', () => {
    const targets = collectActualDeploymentTargets({
      githubDeployments: [
        // Later GitHub createdAt, but earlier cfDeployedAt -> should sort first
        {
          id: 20,
          sha: SHA_A.toUpperCase(),
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T01:00:00Z ver=cf-ver-1 dep=cf-dep-1',
          payload: JSON.stringify(
            makePayload({
              deployEventId: 'deploy-run-1',
              deployMode: 'forward',
              baseDeployedSha: null,
              preReleaseDecision: '公開可能',
            }),
          ),
          createdAt: '2026-12-19T05:00:00Z',
        },
        // Early deploy with 公開保留
        {
          id: 21,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'success',
          latestDescription:
            'v1 at=2026-12-19T02:00:00Z ver=cf-ver-2 dep=cf-dep-2',
          payload: JSON.stringify(
            makePayload({
              deployEventId: 'deploy-run-2',
              deployMode: 'early-deploy',
              targetSha: SHA_B,
              baseDeployedSha: SHA_A,
              preReleaseDecision: '公開保留',
            }),
          ),
          createdAt: '2026-12-19T02:00:05Z',
        },
        // Rollback back to SHA_A with distinct rb-... deployEventId and rollback metadata
        {
          id: 22,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T03:00:00Z ver=cf-ver-1 dep=cf-dep-3',
          payload: JSON.stringify(
            makePayload({
              deployEventId: 'rb-20261219-0300',
              deployMode: 'rollback',
              baseDeployedSha: SHA_B,
              preReleaseDecision: '公開保留',
              rollbackFromSha: SHA_B,
              rollbackToVersionId: 'cf-ver-1',
              reason: '観点 18 不合格による切り戻し',
            }),
          ),
          createdAt: '2026-12-19T03:00:05Z',
        },
      ],
    });

    expect(targets).toEqual([
      {
        deployEventId: 'deploy-run-1',
        targetSha: SHA_A,
        baseDeployedSha: null,
        deployMode: 'forward',
        deployStatus: 'success',
        preReleaseDecision: '公開可能',
        cloudflareVersionId: 'cf-ver-1',
        cloudflareDeploymentId: 'cf-dep-1',
        githubDeploymentId: 20,
        deployedAt: '2026-12-19T01:00:00Z',
        initialLiveProbeStatus: null,
        rollbackFromSha: null,
        rollbackToVersionId: null,
        reason: '',
      },
      {
        deployEventId: 'deploy-run-2',
        targetSha: SHA_B,
        baseDeployedSha: SHA_A,
        deployMode: 'early-deploy',
        deployStatus: 'success',
        preReleaseDecision: '公開保留',
        cloudflareVersionId: 'cf-ver-2',
        cloudflareDeploymentId: 'cf-dep-2',
        githubDeploymentId: 21,
        deployedAt: '2026-12-19T02:00:00Z',
        initialLiveProbeStatus: null,
        rollbackFromSha: null,
        rollbackToVersionId: null,
        reason: '',
      },
      {
        deployEventId: 'rb-20261219-0300',
        targetSha: SHA_A,
        baseDeployedSha: SHA_B,
        deployMode: 'rollback',
        deployStatus: 'success',
        preReleaseDecision: '公開保留',
        cloudflareVersionId: 'cf-ver-1',
        cloudflareDeploymentId: 'cf-dep-3',
        githubDeploymentId: 22,
        deployedAt: '2026-12-19T03:00:00Z',
        initialLiveProbeStatus: null,
        rollbackFromSha: SHA_B,
        rollbackToVersionId: 'cf-ver-1',
        reason: '観点 18 不合格による切り戻し',
      },
    ]);
  });

  it('never falls back to non-baseline payload cfDeployedAt or GitHub timestamps when status description omits them', () => {
    const targets = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 30,
          sha: SHA_C,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: null,
          latestStatusCreatedAt: '2026-12-19T04:06:00Z',
          payload: makePayload({
            deployEventId: 'deploy-run-30',
            targetSha: SHA_C,
            cfDeployedAt: '2026-12-19T04:00:00Z',
            cloudflareVersionId: 'payload-ver-30',
            cloudflareDeploymentId: 'payload-dep-30',
            preReleaseDecision: 'invalid-value',
          }),
          createdAt: '2026-12-19T04:05:00Z',
        },
      ],
    });

    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      deployEventId: 'deploy-run-30',
      deployedAt: null,
      cloudflareVersionId: null,
      cloudflareDeploymentId: null,
      preReleaseDecision: '未確認',
    });
  });

  it('normalizes trimmed fields, rejects 41-char SHAs, applies deployEventId/id fallbacks without substituting GitHub timestamps, and sorts deterministically across all tie-breakers', () => {
    const targets = collectActualDeploymentTargets({
      githubDeployments: [
        // 41-char SHAs (prefix and suffix) must be excluded
        {
          id: 900,
          sha: `0${SHA_A}`,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T05:00:00Z ver=v900 dep=d900',
          payload: makePayload({ deployEventId: 'bad-prefix-sha' }),
        },
        {
          id: 901,
          sha: `${SHA_A}0`,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T05:00:00Z ver=v901 dep=d901',
          payload: makePayload({ deployEventId: 'bad-suffix-sha' }),
        },
        // Later cfDeployedAt first (out of order), falls back to deployRequestId, unknown deployMode -> forward
        {
          id: 42,
          sha: `  ${SHA_C.toUpperCase()}  `,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: '  SUCCESS  ',
          latestDescription: 'v1 at=2026-12-19T06:00:00Z ver=- dep=dep-trimmed',
          latestStatusCreatedAt: '2026-12-19T09:00:00Z',
          payload: makePayload({
            deployEventId: '   ',
            deployRequestId: '  req-42  ',
            deployMode: 'unexpected-mode',
            targetSha: `  ${SHA_C.toUpperCase()}  `,
            baseDeployedSha: `  ${SHA_B}  `,
            rollbackFromSha: `  ${SHA_A}  `,
            rollbackToVersionId: '  ver-trimmed  ',
          }),
          createdAt: '2026-12-19T07:00:00Z',
        },
        // Same cfDeployedAt 05:00, higher githubDeploymentId (15) comes after id=5 and id=0 (null)
        {
          id: 15,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T05:00:00Z ver=v15 dep=d15',
          payload: makePayload({
            deployEventId: '   ',
            deployRequestId: '   ',
            targetSha: SHA_B,
          }),
        },
        {
          id: 5,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T05:00:00Z ver=v5 dep=d5',
          payload: makePayload({
            deployEventId: 'ev-id-5',
            targetSha: SHA_B,
          }),
        },
        // Same cfDeployedAt 05:00 and githubDeploymentId=null (id=0, 1.5, -1), tie-broken by deployEventId alphabetically
        {
          id: 0,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T05:00:00Z ver=vc dep=dc',
          payload: makePayload({
            deployEventId: 'ev-tie-c',
          }),
        },
        {
          id: 1.5,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T05:00:00Z ver=va dep=da',
          payload: makePayload({
            deployEventId: 'ev-tie-a',
          }),
        },
        {
          id: -1,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T05:00:00Z ver=vb dep=db',
          payload: makePayload({
            deployEventId: 'ev-tie-b',
          }),
        },
        // Invalid cfDeployedAt -> deployedAt: null (ts=0), never falls back to latestStatusCreatedAt / createdAt
        {
          id: 1,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'at=not-a-date',
          latestStatusCreatedAt: '2026-12-19T08:00:00Z',
          payload: makePayload({
            deployEventId: 'ev-no-date',
            cfDeployedAt: '2026-12-19T08:00:00Z',
          }),
          createdAt: '2026-12-19T08:00:00Z',
        },
      ],
    });

    expect(
      targets.map((t) => [t.deployEventId, t.deployedAt, t.githubDeploymentId]),
    ).toEqual([
      ['ev-no-date', null, 1],
      ['ev-tie-a', '2026-12-19T05:00:00Z', null],
      ['ev-tie-b', '2026-12-19T05:00:00Z', null],
      ['ev-tie-c', '2026-12-19T05:00:00Z', null],
      ['ev-id-5', '2026-12-19T05:00:00Z', 5],
      ['gh-deployment-15', '2026-12-19T05:00:00Z', 15],
      ['req-42', '2026-12-19T06:00:00Z', 42],
    ]);

    const req42 = targets.find((t) => t.deployEventId === 'req-42');
    expect(req42).toEqual({
      deployEventId: 'req-42',
      targetSha: SHA_C,
      baseDeployedSha: SHA_B,
      deployMode: 'forward',
      deployStatus: 'success',
      preReleaseDecision: '公開可能',
      cloudflareVersionId: null,
      cloudflareDeploymentId: 'dep-trimmed',
      githubDeploymentId: 42,
      deployedAt: '2026-12-19T06:00:00Z',
      initialLiveProbeStatus: null,
      rollbackFromSha: SHA_A,
      rollbackToVersionId: 'ver-trimmed',
      reason: '',
    });
  });

  it('rejects SUCCESS deployments when payload.targetSha is missing, invalid, or mismatched with dep.sha, and accepts matching targetSha', () => {
    const { targetSha: _omitted, ...payloadWithoutTargetSha } = makePayload({
      deployEventId: 'ev-missing-target-sha',
    });

    // 1) Missing or invalid payload.targetSha -> 0 targets
    for (const [label, payload] of [
      ['omitted targetSha', payloadWithoutTargetSha],
      [
        'undefined targetSha',
        makePayload({
          deployEventId: 'ev-undefined-target-sha',
          targetSha: undefined,
        }),
      ],
      [
        'null targetSha',
        makePayload({
          deployEventId: 'ev-null-target-sha',
          targetSha: null,
        }),
      ],
      [
        'invalid short targetSha',
        makePayload({
          deployEventId: 'ev-short-target-sha',
          targetSha: 'short-sha',
        }),
      ],
      [
        'invalid 41-char targetSha',
        makePayload({
          deployEventId: 'ev-41char-target-sha',
          targetSha: `${SHA_A}0`,
        }),
      ],
    ] as const) {
      expect(
        collectActualDeploymentTargets({
          githubDeployments: [
            {
              id: 700,
              sha: SHA_A,
              environment: DEPLOY_RECORD_ENVIRONMENT,
              latestState: 'SUCCESS',
              latestDescription:
                'v1 at=2026-12-19T01:00:00Z ver=cf-ver-700 dep=cf-dep-700',
              payload,
            },
          ],
        }),
        label,
      ).toEqual([]);
    }

    // 2) Mismatched valid 40-char payload.targetSha -> 0 targets
    expect(
      collectActualDeploymentTargets({
        githubDeployments: [
          {
            id: 701,
            sha: SHA_A,
            environment: DEPLOY_RECORD_ENVIRONMENT,
            latestState: 'SUCCESS',
            latestDescription:
              'v1 at=2026-12-19T01:00:00Z ver=cf-ver-701 dep=cf-dep-701',
            payload: makePayload({
              deployEventId: 'ev-mismatched-target-sha',
              targetSha: SHA_B,
            }),
          },
        ],
      }),
    ).toEqual([]);

    // 3) Matching payload.targetSha (exact and case/whitespace-normalized) -> accepted, while bad siblings are skipped
    const accepted = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 702,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T01:00:00Z ver=cf-ver-702 dep=cf-dep-702',
          payload: payloadWithoutTargetSha,
        },
        {
          id: 703,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T01:30:00Z ver=cf-ver-703 dep=cf-dep-703',
          payload: makePayload({
            deployEventId: 'ev-mismatched-sibling',
            targetSha: SHA_C,
          }),
        },
        {
          id: 704,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T02:00:00Z ver=cf-ver-704 dep=cf-dep-704',
          payload: makePayload({
            deployEventId: 'ev-matching-exact',
            targetSha: SHA_A,
          }),
        },
        {
          id: 705,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T03:00:00Z ver=cf-ver-705 dep=cf-dep-705',
          payload: makePayload({
            deployEventId: 'ev-matching-normalized',
            targetSha: `  ${SHA_B.toUpperCase()}  `,
          }),
        },
      ],
    });
    expect(accepted).toEqual([
      {
        deployEventId: 'ev-matching-exact',
        targetSha: SHA_A,
        baseDeployedSha: null,
        deployMode: 'forward',
        deployStatus: 'success',
        preReleaseDecision: '公開可能',
        cloudflareVersionId: 'cf-ver-704',
        cloudflareDeploymentId: 'cf-dep-704',
        githubDeploymentId: 704,
        deployedAt: '2026-12-19T02:00:00Z',
        initialLiveProbeStatus: null,
        rollbackFromSha: null,
        rollbackToVersionId: null,
        reason: '',
      },
      {
        deployEventId: 'ev-matching-normalized',
        targetSha: SHA_B,
        baseDeployedSha: null,
        deployMode: 'forward',
        deployStatus: 'success',
        preReleaseDecision: '公開可能',
        cloudflareVersionId: 'cf-ver-705',
        cloudflareDeploymentId: 'cf-dep-705',
        githubDeploymentId: 705,
        deployedAt: '2026-12-19T03:00:00Z',
        initialLiveProbeStatus: null,
        rollbackFromSha: null,
        rollbackToVersionId: null,
        reason: '',
      },
    ]);
  });
});

describe('classifyPostDeployObservation', () => {
  it('classifies every observation branch with exact status, reasonCode, summary, and historyPreserved', () => {
    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: null,
        viewpoint18Result: 'not_started',
      }),
    ).toEqual({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'DEPLOY_SUCCESS_LIVE_SHA_UNVERIFIED',
      summary:
        '配信処理は成功していますが、公開 URL の稼働 SHA（/build-info.json）と観点 18 が未確認のため「配信済み・未検証」です',
      historyPreserved: false,
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: SHA_B,
        viewpoint18Result: 'fail',
        rolledBackToSha: SHA_A,
      }),
    ).toEqual({
      postDeployStatus: '配信済み・不合格',
      reasonCode: 'ROLLED_BACK_AFTER_FAILURE',
      summary: `観点 18 不合格後に ${SHA_A} へ切り戻し済みですが、不合格だった候補 ${SHA_B} の履歴を「配信済み・不合格」のまま保持します`,
      historyPreserved: true,
    });

    for (const rolledBackToSha of [undefined, null, ''] as const) {
      expect(
        classifyPostDeployObservation({
          targetSha: SHA_B,
          preReleaseDecision: '公開可能',
          deployStatus: 'success',
          liveRunningSha: SHA_B,
          viewpoint18Result: 'fail',
          rolledBackToSha,
        }),
      ).toEqual({
        postDeployStatus: '配信済み・不合格',
        reasonCode: 'VIEWPOINT_18_FAILED',
        summary:
          '公開環境での観点 18 確認で不合格が検出されたため「配信済み・不合格」です',
        historyPreserved: true,
      });
    }

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開保留',
        deployStatus: 'success',
        liveRunningSha: SHA_B,
        viewpoint18Result: 'full_pass',
      }),
    ).toEqual({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'HOLD_BLOCKS_VERIFIED_STATUS',
      summary:
        '公開前判定が「公開保留」のまま配信された版のため、観点 18 に合格しても「公開確認済み」にはせず「配信済み・未検証」を維持します',
      historyPreserved: false,
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: SHA_B,
        viewpoint18Result: 'full_pass',
      }),
    ).toEqual({
      postDeployStatus: '公開確認済み',
      reasonCode: 'VERIFIED_PUBLISHED',
      summary:
        '公開前判定が「公開可能」であり、対象 SHA と稼働 SHA の一致および第 12 節・観点 18 の全項目合格を確認したため「公開確認済み」です',
      historyPreserved: false,
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'aborted',
        liveRunningSha: null,
        viewpoint18Result: 'not_started',
      }),
    ).toEqual({
      postDeployStatus: '未配信',
      reasonCode: 'DEPLOY_ABORTED',
      summary:
        '公開保留との競合等により配信開始前に中止されたため「未配信」です',
      historyPreserved: false,
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'failure',
        liveRunningSha: null,
        viewpoint18Result: 'not_started',
      }),
    ).toEqual({
      postDeployStatus: '未配信',
      reasonCode: 'DEPLOY_FAILED',
      summary: '本番配信が failure のため対象 SHA は「未配信」です',
      historyPreserved: false,
    });

    for (const status of ['in_progress', 'missing', 'unknown'] as const) {
      expect(
        classifyPostDeployObservation({
          targetSha: SHA_B,
          preReleaseDecision: '公開可能',
          deployStatus: status,
          liveRunningSha: null,
          viewpoint18Result: 'not_started',
        }),
      ).toEqual({
        postDeployStatus: '未配信',
        reasonCode: 'DELIVERY_UNKNOWN',
        summary: `配信結果が ${status} で稼働 SHA も未確認のため「未配信」として到達確定を待ちます`,
        historyPreserved: false,
      });
    }

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: SHA_C,
        liveShaRelation: 'newer',
        viewpoint18Result: 'not_started',
      }),
    ).toEqual({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'SUPERSEDED_BY_NEWER_SHA',
      summary: `公開 URL では後続 SHA（${SHA_C}）が稼働しているため、対象 SHA（${SHA_B}）を未配信と断定せず「配信済み・未検証」として記録します`,
      historyPreserved: false,
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: SHA_A,
        liveShaRelation: 'older',
        viewpoint18Result: 'not_started',
      }),
    ).toEqual({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'DIFFERENT_SHA_RUNNING',
      summary: `公開 URL の稼働 SHA（${SHA_A}）が対象 SHA（${SHA_B}）と一致しないため「配信済み・未検証」です`,
      historyPreserved: false,
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: SHA_B,
        viewpoint18Result: 'not_started',
      }),
    ).toEqual({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'AWAITING_VIEWPOINT_18',
      summary:
        '公開 URL で対象 SHA が稼働していますが、観点 18 が未着手のため「配信済み・未検証」です',
      historyPreserved: false,
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: SHA_B,
        viewpoint18Result: 'focused_only',
      }),
    ).toEqual({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'FOCUSED_CHECK_ONLY',
      summary:
        '影響箇所の重点確認のみ完了しているため、第 12 節・観点 18 の全項目合格まで「配信済み・未検証」です',
      historyPreserved: false,
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: SHA_B,
        viewpoint18Result: 'unverifiable',
      }),
    ).toEqual({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'VIEWPOINT_18_UNVERIFIABLE',
      summary:
        '公開環境での観点 18 確認が完了できないため「配信済み・未検証」として記録します',
      historyPreserved: false,
    });
  });
});

describe('planPostDeployReminders & renderReminderComment', () => {
  it('converges to 1 comment per deploy event, allows rollback of same SHA, ignores third-party fake markers, and renders rollback distinction without legacy ledger text', () => {
    const targets = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 1,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T01:00:00Z ver=cf-ver-1 dep=cf-dep-1',
          payload: makePayload({
            deployEventId: 'deploy-run-1',
            deployMode: 'forward',
            preReleaseDecision: '公開可能',
          }),
          createdAt: '2026-12-19T01:00:00Z',
        },
        {
          id: 2,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T02:00:00Z ver=cf-ver-1 dep=cf-dep-2',
          payload: makePayload({
            deployEventId: 'rb-20261219-0200',
            deployMode: 'rollback',
            baseDeployedSha: SHA_B,
            preReleaseDecision: '公開保留',
            rollbackFromSha: SHA_B,
            rollbackToVersionId: 'cf-ver-1',
          }),
          createdAt: '2026-12-19T02:00:00Z',
        },
      ],
    });

    const existingIssue = {
      number: 90,
      title: '配信後確認（観点 18）: 本番配信版の追跡',
      body: `${TRACKING_ISSUE_MARKER}\ntracking`,
      user: { login: POST_DEPLOY_BOT_LOGIN },
      state: 'open',
    };
    const comments = [
      {
        user: { login: POST_DEPLOY_BOT_LOGIN },
        body: `${formatReminderMarker('deploy-run-1', SHA_A)}\nbody`,
      },
      {
        user: { login: 'attacker' },
        body: `${formatReminderMarker('rb-20261219-0200', SHA_A)}\nfake`,
      },
    ];

    expect(findTrackingIssueCandidates([existingIssue])).toHaveLength(1);
    expect(
      findTrackingIssueCandidates(
        [{ ...existingIssue, user: { login: 'Rymetry' } }],
        [POST_DEPLOY_BOT_LOGIN, 'rymetry'],
      ),
    ).toHaveLength(1);

    const actions = planPostDeployReminders({
      targets,
      trackingIssueCandidates: [existingIssue],
      allTrackingIssueComments: comments,
      includedPrsByEventId: {
        'rb-20261219-0200': [
          { number: 80, title: 'bump astro', authorLogin: 'dependabot[bot]' },
          { number: 81, title: 'bump biome', authorLogin: 'dependabot[bot]' },
        ],
      },
      liveRunningSha: SHA_A,
    });

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      kind: 'comment-tracking-issue',
      issueNumber: 90,
      deployEventId: 'rb-20261219-0200',
      targetSha: SHA_A,
    });
    if (actions[0].kind === 'comment-tracking-issue') {
      expect(actions[0].body).toContain(
        '| 配信イベント ID | `rb-20261219-0200` |',
      );
      expect(actions[0].body).toContain('| 配信種別 | `rollback` |');
      expect(actions[0].body).toContain(`| 配信対象 SHA | \`${SHA_A}\` |`);
      expect(actions[0].body).toContain(`| 前回実配信 SHA | \`${SHA_B}\` |`);
      expect(actions[0].body).toContain(`| 切り戻し元 SHA | \`${SHA_B}\` |`);
      expect(actions[0].body).toContain(
        '| 切り戻し先 Version ID | `cf-ver-1` |',
      );
      expect(actions[0].body).toContain('| 配信時の公開前判定 | `公開保留` |');
      expect(actions[0].body).toContain(
        '| 配信ステータス | 成功（`success`。配信成功だけでは `公開確認済み` になりません。公開 URL の稼働 SHA と観点 18 の確認が必要です） |',
      );
      expect(actions[0].body).toContain('| GitHub Deployment ID | `#2` |');
      expect(actions[0].body).toContain(
        `| 観測した公開 URL 稼働 SHA | \`${SHA_A}\` |`,
      );
      expect(actions[0].body).toContain('2 件、うち Dependabot 2 件');
      expect(actions[0].body).toContain('/build-info.json');
      expect(actions[0].body).toContain('切り戻し確認の注意');
      expect(actions[0].body).toContain('（Version ID: `cf-ver-1`）');
      expect(actions[0].body).not.toContain('record-deploy');
      expect(actions[0].body).not.toContain('Release Gate');
      expect(actions[0].body).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);
    }

    const afterActions = planPostDeployReminders({
      targets,
      trackingIssueCandidates: [existingIssue],
      allTrackingIssueComments: [
        ...comments,
        {
          user: { login: POST_DEPLOY_BOT_LOGIN },
          body: `${formatReminderMarker('rb-20261219-0200', SHA_A)}\nposted`,
        },
      ],
    });
    expect(afterActions).toEqual([]);
  });

  it('never replays historical deployments when a completed tracking issue is closed', () => {
    const targets = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 10,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T01:00:00Z ver=cf-ver-10 dep=cf-dep-10',
          payload: makePayload({ deployEventId: 'deploy-run-10' }),
          createdAt: '2026-12-19T01:00:00Z',
        },
        {
          id: 11,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T02:00:00Z ver=cf-ver-11 dep=cf-dep-11',
          payload: makePayload({
            deployEventId: 'deploy-run-11',
            targetSha: SHA_B,
            baseDeployedSha: SHA_A,
          }),
          createdAt: '2026-12-19T02:00:00Z',
        },
      ],
    });

    const closedIssueComments = [
      {
        user: { login: POST_DEPLOY_BOT_LOGIN },
        body: `${formatReminderMarker('deploy-run-10', SHA_A)}\nverified and closed`,
      },
      {
        user: { login: POST_DEPLOY_BOT_LOGIN },
        body: `${formatReminderMarker('deploy-run-11', SHA_B)}\nverified and closed`,
      },
    ];

    // 0 open tracking issues, all targets already notified on closed issue -> zero actions (no new issue created)
    expect(
      planPostDeployReminders({
        targets,
        trackingIssueCandidates: [],
        allTrackingIssueComments: closedIssueComments,
      }),
    ).toEqual([]);

    // New deployment deploy-run-12 arrives with 0 open tracking issues -> creates new issue with ONLY deploy-run-12
    const targetsWithNew = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 10,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T01:00:00Z ver=cf-ver-10 dep=cf-dep-10',
          payload: makePayload({ deployEventId: 'deploy-run-10' }),
          createdAt: '2026-12-19T01:00:00Z',
        },
        {
          id: 11,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T02:00:00Z ver=cf-ver-11 dep=cf-dep-11',
          payload: makePayload({
            deployEventId: 'deploy-run-11',
            targetSha: SHA_B,
          }),
          createdAt: '2026-12-19T02:00:00Z',
        },
        {
          id: 12,
          sha: SHA_C,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T03:00:00Z ver=cf-ver-12 dep=cf-dep-12',
          payload: makePayload({
            deployEventId: 'deploy-run-12',
            targetSha: SHA_C,
            baseDeployedSha: SHA_B,
          }),
          createdAt: '2026-12-19T03:00:00Z',
        },
      ],
    });

    const newIssuePlan = planPostDeployReminders({
      targets: targetsWithNew,
      trackingIssueCandidates: [],
      allTrackingIssueComments: [
        ...closedIssueComments,
        // Spoofed comment by non-bot on closed issue must NOT suppress deploy-run-12
        {
          user: { login: 'spoof-user' },
          body: `${formatReminderMarker('deploy-run-12', SHA_C)}\nfake`,
        },
      ],
    });

    expect(newIssuePlan).toHaveLength(1);
    expect(newIssuePlan[0].kind).toBe('create-tracking-issue');
    if (newIssuePlan[0].kind === 'create-tracking-issue') {
      expect(
        newIssuePlan[0].notifications.map((n) => [
          n.deployEventId,
          n.targetSha,
        ]),
      ).toEqual([['deploy-run-12', SHA_C]]);
    }

    // historicalNotifiedKeys also deduplicates cleanly
    expect(
      planPostDeployReminders({
        targets: targetsWithNew,
        trackingIssueCandidates: [],
        historicalNotifiedKeys: new Set([
          `deploy-run-10:${SHA_A}`,
          `deploy-run-11:${SHA_B}`,
          `deploy-run-12:${SHA_C}`,
        ]),
      }),
    ).toEqual([]);
  });

  it('creates tracking issue when none exists, fails safely on multiple open tracking issues, and collects bot-only notified keys', () => {
    const targets = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 50,
          sha: SHA_C,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T03:00:00Z ver=cf-ver-50 dep=cf-dep-50',
          payload: makePayload({
            deployEventId: 'deploy-run-50',
            targetSha: SHA_C,
            preReleaseDecision: '公開可能',
          }),
          createdAt: '2026-12-19T03:00:00Z',
        },
      ],
    });

    const createPlan = planPostDeployReminders({
      targets,
      trackingIssueCandidates: [],
      trackingIssueComments: [],
    });
    expect(createPlan).toHaveLength(1);
    expect(createPlan[0].kind).toBe('create-tracking-issue');
    if (createPlan[0].kind === 'create-tracking-issue') {
      const body = createPlan[0].notifications[0].body;
      expect(body).not.toContain('record-deploy');
      expect(body).not.toContain('Release Gate');
      expect(body).toContain('cf-ver-50');
      expect(body).toContain('cf-dep-50');
      expect(body).toContain('2026-12-19T03:00:00Z');
      expect(body).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);
    }

    const dupPlan = planPostDeployReminders({
      targets,
      trackingIssueCandidates: [
        {
          number: 1,
          title: 'a',
          body: TRACKING_ISSUE_MARKER,
          user: { login: POST_DEPLOY_BOT_LOGIN },
          state: 'open',
        },
        {
          number: 2,
          title: 'b',
          body: TRACKING_ISSUE_MARKER,
          user: { login: POST_DEPLOY_BOT_LOGIN },
          state: 'open',
        },
      ],
      trackingIssueComments: [],
    });
    expect(dupPlan).toEqual([
      {
        kind: 'fail',
        message:
          '配信後確認の追跡 Issue が複数見つかりました（#1, #2）。1 件に整理して再実行してください',
      },
    ]);

    const body = renderReminderComment(targets[0], {
      siteUrl: 'https://example.workers.dev/',
    });
    expect(body).toContain('https://example.workers.dev/build-info.json');
    expect(body).not.toContain('切り戻し確認の注意');
    expect(body).not.toContain('切り戻し元 SHA');
    expect(body).not.toContain('#### この配信に含まれる PR');

    expect([
      ...collectAlreadyNotifiedKeys(
        [
          {
            user: { login: '  GITHUB-ACTIONS[BOT]  ' },
            body: `${formatReminderMarker('deploy-run-50', SHA_C)}\nok`,
          },
          {
            user: { login: POST_DEPLOY_BOT_LOGIN },
            body: 'plain bot comment without marker',
          },
          {
            user: null,
            body: `${formatReminderMarker('deploy-run-51', SHA_B)}\nno-user`,
          },
          {
            user: { login: 'other-user' },
            body: `${formatReminderMarker('deploy-run-99', SHA_A)}\nspoof`,
          },
        ],
        `  ${POST_DEPLOY_BOT_LOGIN}  `,
      ),
    ]).toEqual([`deploy-run-50:${SHA_C}`]);
  });

  const trackingInput = {
    allowedAuthors: [POST_DEPLOY_BOT_LOGIN],
    targets: [{ deployEventId: 'deploy-run-1', targetSha: SHA_A }],
  };

  it.each([
    ['no label', `${TRACKING_ISSUE_MARKER}\r\noperator note`],
    ['leading blank', `\r\n${renderTrackingIssueBody()}`],
    ['trailing space', `${TRACKING_ISSUE_MARKER} \r\noperator note`],
    ['operator note above', `記録を追記します\n${renderTrackingIssueBody()}`],
    ['operator note below', `${renderTrackingIssueBody()}\n追記`],
  ])(
    'preserves reminder history on later pages after an edit: %s',
    (_, body) => {
      const unlabelled = {
        number: 79,
        title: TRACKING_ISSUE_TITLE,
        body,
        user: { login: POST_DEPLOY_BOT_LOGIN },
        labels: [],
        state: 'open',
      };
      const unrelated = { ...unlabelled, number: 78, body: 'unrelated' };
      const history = fetchTrackingHistory(trackingInput, (args) => {
        if (args[1].includes('/issues/79/comments?'))
          return args[1].endsWith('page=1')
            ? [
                {
                  user: unlabelled.user,
                  body: `operator note\n${formatReminderMarker('deploy-run-1', SHA_A)} \t\r\n`,
                },
              ]
            : [];
        const query = new URL(args[1], 'https://api.github.com').searchParams;
        const page = query.get('page');
        expect(query.get('state')).toBe('all');
        return page === '1'
          ? [unrelated]
          : page === '2' && !query.has('labels')
            ? [unlabelled]
            : [];
      });
      const result = history.openTrackingIssues;
      expect(result).toEqual([unlabelled]);
      expect(history.unnotifiedTargets).toEqual([]);
      const targets = collectActualDeploymentTargets({
        githubDeployments: [
          {
            id: 71,
            sha: SHA_A,
            environment: DEPLOY_RECORD_ENVIRONMENT,
            latestState: 'success',
            latestDescription:
              'v1 at=2026-12-19T02:00:00Z ver=cf-ver-71 dep=cf-dep-71',
            payload: makePayload(),
          },
        ],
      });
      expect(targets).toHaveLength(1);
      expect(
        planPostDeployReminders({
          targets,
          trackingIssueCandidates: result,
          allTrackingIssueComments: history.allTrackingIssueComments,
        }),
      ).toEqual([]);
      expect(
        planPostDeployReminders({
          targets,
          trackingIssueCandidates: result,
        }),
      ).toMatchObject([{ kind: 'comment-tracking-issue', issueNumber: 79 }]);
    },
  );

  it.each([
    ['renamed', '記録', `追記\n${renderTrackingIssueBody()}`],
    [
      'edited heading',
      TRACKING_ISSUE_TITLE,
      `追記\n${TRACKING_ISSUE_MARKER}\n# 記録`,
    ],
    [
      'collapsed',
      TRACKING_ISSUE_TITLE,
      `<details>\n${renderTrackingIssueBody()}\n</details>`,
    ],
    ['empty', '記録', null],
  ])(
    'stops before replaying reminders after a tracking issue edit: %s',
    (_, title, body) => {
      const user = { login: POST_DEPLOY_BOT_LOGIN };
      const issue = {
        number: 10,
        title,
        body,
        user,
        comments: 2,
        state: 'closed',
      };
      const marker = formatReminderMarker('deploy-run-1', SHA_A);
      const fetch = (args: string[]) => {
        const path = args[1];
        if (path.includes('/issues/10/comments?')) {
          if (path.endsWith('page=1')) return [{ user, body: '記録' }];
          if (path.endsWith('page=2')) return [{ user, body: marker }];
          return [];
        }
        return path.endsWith('page=1') ? [issue] : [];
      };
      expect(() => fetchTrackingHistory(trackingInput, fetch)).toThrow(
        '追跡 Issue #10 の識別行を確認してください',
      );
      expect(() => fetchTrackingHistory(trackingInput, fetch)).toThrow(
        TRACKING_ISSUE_MARKER,
      );
    },
  );

  it('ignores quoted reminders and foreign authors when checking an apparent first run', () => {
    const user = { login: POST_DEPLOY_BOT_LOGIN };
    const foreign = { login: 'stranger' };
    const issue = { number: 10, title: '記録', body: '', user, comments: 2 };
    const calls: string[] = [];
    const marker = formatReminderMarker('deploy-run-1', SHA_A);
    const result = fetchTrackingHistory(trackingInput, ([, path]) => {
      if (path.includes('/comments?')) {
        calls.push(path);
        return path.endsWith('page=1')
          ? [
              { user, body: `> ${marker}` },
              { user: foreign, body: marker },
            ]
          : [];
      }
      return path.endsWith('page=1')
        ? [
            issue,
            { ...issue, number: 11, user: foreign },
            { ...issue, number: 12, pull_request: {} },
            { ...issue, number: 13, comments: 0 },
          ]
        : [];
    });
    expect(result.openTrackingIssues).toEqual([]);
    expect(result.unnotifiedTargets).toEqual(trackingInput.targets);
    expect(calls).toEqual(
      [1, 2].map(
        (page) =>
          `repos/{owner}/{repo}/issues/10/comments?per_page=100&page=${page}`,
      ),
    );
  });

  it('requires the original title or generated heading when the marker is the first line', () => {
    const issue = {
      number: 123,
      title: 'Release watch',
      body: `${TRACKING_ISSUE_MARKER}\nExample marker copied from documentation.`,
      user: { login: POST_DEPLOY_BOT_LOGIN },
    };
    const renamed = { ...issue, number: 124, body: renderTrackingIssueBody() };
    expect(findTrackingIssueCandidates([issue, renamed])).toEqual([renamed]);
  });

  it('ignores copied release notes and fails before reposting when the tracking header is ambiguous', () => {
    const issue = {
      number: 17,
      title: TRACKING_ISSUE_TITLE,
      body: renderTrackingIssueBody(),
      user: { login: POST_DEPLOY_BOT_LOGIN },
    };
    expect(
      findTrackingIssueCandidates([
        { ...issue, title: 'Release Watch', body: `お知らせ\n${issue.body}` },
        { ...issue, body: `> ${TRACKING_ISSUE_MARKER}` },
        { ...issue, body: `追記\n${issue.body}`, user: { login: 'reader' } },
      ]),
    ).toEqual([]);
    for (const body of [
      `${issue.body}\n${TRACKING_ISSUE_MARKER}`,
      issue.body.replace(TRACKING_ISSUE_MARKER, ''),
    ]) {
      expect(() => findTrackingIssueCandidates([{ ...issue, body }])).toThrow(
        '追跡 Issue #17 の識別行を確認してください',
      );
    }
  });

  it('stops if only the generated heading remains visible after a quoted marker', () => {
    const issue = {
      number: 42,
      title: TRACKING_ISSUE_TITLE,
      user: { login: POST_DEPLOY_BOT_LOGIN },
      body: `<!-- 以前の例
${TRACKING_ISSUE_MARKER}
# ${TRACKING_ISSUE_TITLE}
-->`,
    };
    expect(() => findTrackingIssueCandidates([issue])).toThrow(
      '追跡 Issue #42 の識別行を確認してください',
    );
  });

  it.each<MarkerExample>([
    ...htmlContainers,
    ['preformatted HTML', (text: string) => `<pre>\n${text}\n</pre>`],
    [
      'HTML blockquote',
      (text: string) => `<blockquote>\n\n${text}\n\n</blockquote>`,
    ],
    ['CDATA', (text: string) => `<![CDATA[\n${text}\n]]>`],
    ['fenced code', (body: string) => `\`\`\`markdown\n${body}\n\`\`\``],
    ['tilde fence', (body: string) => `~~~\n${body}\n~~~`],
    ['blockquote', (body: string) => body.replace(/^/gm, '> ')],
    [
      'HTML comment',
      () =>
        `<!-- 追跡 Issue の引用\n# ${TRACKING_ISSUE_TITLE}\n${TRACKING_ISSUE_MARKER}`,
    ],
  ])(
    'ignores %s examples in the tracking issue without discarding its own marker',
    (_, quote) => {
      const body = renderTrackingIssueBody();
      const issue = {
        number: 81,
        title: TRACKING_ISSUE_TITLE,
        body,
        user: { login: POST_DEPLOY_BOT_LOGIN },
      };
      const example = quote(body);
      expect(
        findTrackingIssueCandidates([{ ...issue, body: example }]),
      ).toEqual([]);
      const before = { ...issue, body: `${example}\n\n${body}` };
      const after = { ...issue, body: `${body}\n\n${example}` };
      const renamed = { ...after, title: '追跡記録' };
      for (const valid of [before, after, renamed]) {
        expect(findTrackingIssueCandidates([valid])).toEqual([valid]);
      }
      expect(() =>
        findTrackingIssueCandidates([
          { ...issue, body: `${body}\n\n${TRACKING_ISSUE_MARKER}` },
        ]),
      ).toThrow('追跡 Issue #81 の識別行を確認してください');
      expect(() =>
        findTrackingIssueCandidates([
          { ...issue, body: body.replace(TRACKING_ISSUE_MARKER, '') },
        ]),
      ).toThrow('追跡 Issue #81 の識別行を確認してください');
    },
  );

  it('does not resend a real reminder with a quoted marker or skip an event with only a quoted marker', () => {
    const targets = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 81,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'success',
          latestDescription:
            'v1 at=2026-12-19T02:00:00.000Z ver=cf-ver-81 dep=cf-dep-81',
          payload: makePayload({ deployEventId: 'real-event' }),
        },
        {
          id: 82,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'success',
          latestDescription:
            'v1 at=2026-12-19T03:00:00.000Z ver=cf-ver-82 dep=cf-dep-82',
          payload: makePayload({
            deployEventId: 'example-event',
            targetSha: SHA_B,
          }),
        },
      ],
    });
    expect(targets).toHaveLength(2);
    const issue = {
      number: 81,
      title: TRACKING_ISSUE_TITLE,
      body: renderTrackingIssueBody(),
      user: { login: POST_DEPLOY_BOT_LOGIN },
    };
    const realMarker = formatReminderMarker('real-event', SHA_A);
    const example = `\`\`\`markdown\n${formatReminderMarker('example-event', SHA_B)}\n\`\`\``;
    const actions = planPostDeployReminders({
      targets,
      trackingIssueCandidates: [issue],
      allTrackingIssueComments: [
        {
          user: { login: POST_DEPLOY_BOT_LOGIN },
          body: `${realMarker}\n\n${example}`,
        },
        { user: { login: POST_DEPLOY_BOT_LOGIN }, body: example },
      ],
    });
    expect(actions).toEqual([
      {
        kind: 'comment-tracking-issue',
        issueNumber: 81,
        deployEventId: 'example-event',
        targetSha: SHA_B,
        body: renderReminderComment(targets[1]),
      },
    ]);
  });

  it('filters tracking issue candidates strictly and plans empty/deduped/rendered edge cases accurately', () => {
    const validBotIssue = {
      number: 10,
      title: TRACKING_ISSUE_TITLE,
      body: `${TRACKING_ISSUE_MARKER}\ntracking`,
      user: { login: '  GitHub-Actions[BOT]  ' },
      state: 'open',
    };
    const validOwnerIssue = {
      number: 11,
      title: TRACKING_ISSUE_TITLE,
      body: TRACKING_ISSUE_MARKER,
      user: { login: 'Rymetry' },
      state: 'open',
    };
    const filtered = findTrackingIssueCandidates(
      [
        validBotIssue,
        validOwnerIssue,
        {
          number: 12,
          title: 'PR with marker',
          body: TRACKING_ISSUE_MARKER,
          user: { login: POST_DEPLOY_BOT_LOGIN },
          pull_request: {},
        },
        {
          number: 13,
          title: 'prefixed marker',
          body: `<!-- release-watch:report -->\n${TRACKING_ISSUE_MARKER}`,
          user: { login: POST_DEPLOY_BOT_LOGIN },
        },
        {
          number: 18,
          title: 'marker with suffix',
          body: `${TRACKING_ISSUE_MARKER} quoted`,
          user: { login: POST_DEPLOY_BOT_LOGIN },
        },
        {
          number: 19,
          title: 'quoted',
          body: `intro\n${TRACKING_ISSUE_MARKER}`,
          user: { login: POST_DEPLOY_BOT_LOGIN },
        },
        {
          number: 14,
          title: 'null body',
          body: null,
          user: { login: POST_DEPLOY_BOT_LOGIN },
        },
        {
          number: 15,
          title: 'null user',
          body: TRACKING_ISSUE_MARKER,
          user: null,
        },
        {
          number: 16,
          title: 'empty login',
          body: TRACKING_ISSUE_MARKER,
          user: { login: '' },
        },
        {
          number: 17,
          title: 'unauthorized author',
          body: TRACKING_ISSUE_MARKER,
          user: { login: 'attacker' },
        },
        { ...validBotIssue, number: 18, user: { login: '  ' } },
        { ...validBotIssue, number: 19, user: { login: 'attacker' } },
      ],
      ['', '  ', `  ${POST_DEPLOY_BOT_LOGIN}  `, '  rymetry  '],
    );
    expect(filtered.map((issue) => issue.number)).toEqual([10, 11]);

    // Empty targets produces no actions even when multiple tracking issues exist
    expect(
      planPostDeployReminders({
        targets: [],
        trackingIssueCandidates: [validBotIssue, validOwnerIssue],
      }),
    ).toEqual([]);

    // Duplicate targets in the same call only schedule a single notification
    const rollbackMinimalTarget = {
      deployEventId: 'rb-minimal-1',
      targetSha: SHA_A,
      baseDeployedSha: null,
      deployMode: 'rollback' as const,
      deployStatus: 'success' as const,
      preReleaseDecision: '公開保留' as const,
      cloudflareVersionId: null,
      cloudflareDeploymentId: null,
      githubDeploymentId: null,
      deployedAt: null,
      rollbackFromSha: null,
      rollbackToVersionId: null,
      reason: '',
    };
    const dedupPlan = planPostDeployReminders({
      targets: [rollbackMinimalTarget, rollbackMinimalTarget],
      trackingIssueCandidates: [],
      includedPrsByEventId: {
        'rb-minimal-1': [
          { number: 91, title: 'human fix', authorLogin: 'rymetry' },
          { number: 92, title: 'bump vitest', authorLogin: 'dependabot[bot]' },
        ],
      },
    });
    expect(dedupPlan).toHaveLength(1);
    expect(dedupPlan[0].kind).toBe('create-tracking-issue');
    if (dedupPlan[0].kind === 'create-tracking-issue') {
      expect(dedupPlan[0].title).toBe(TRACKING_ISSUE_TITLE);
      expect(dedupPlan[0].body).toBe(renderTrackingIssueBody());
      expect(dedupPlan[0].body.split('\n')).toEqual([
        '<!-- post-deploy-check:deployments -->',
        '# 配信後確認（観点 18）: 本番配信版の追跡',
        '',
        'この Issue は実際の本番配信（通常配信・先行配信・再配信・切り戻し）1 回につき 1 件の観点 18 確認リマインドを集約して追跡します。',
        '未配信の `main` マージ（公開保留中の Dependabot 自動マージ等）に対しては通知を発行しません。',
      ]);
      expect(dedupPlan[0].notifications).toHaveLength(1);
      const commentBody = dedupPlan[0].notifications[0].body;
      expect(commentBody).toContain(
        `### 配信後確認（観点 18）待ち: \`${SHA_A.slice(0, 7)}\`（\`rollback\`）`,
      );
      expect(commentBody).toContain(
        '| 前回実配信 SHA | なし（初回または基準未登録） |',
      );
      expect(commentBody).toContain('| 切り戻し元 SHA | 未記録 |');
      expect(commentBody).toContain('| 切り戻し先 Version ID | 未記録 |');
      expect(commentBody).toContain('| Cloudflare 配信日時 | 未記録 |');
      expect(commentBody).toContain(
        '| Cloudflare Version / Deployment ID | `未記録` / `未記録` |',
      );
      expect(commentBody).toContain('| GitHub Deployment ID | 未記録 |');
      expect(commentBody).toContain(
        '| 観測した公開 URL 稼働 SHA | 未取得（確認時に照合） |',
      );
      expect(commentBody).toContain(
        '復元された切り戻し先バージョンの元のビルド時の情報を返すため',
      );
      expect(commentBody).toContain('2 件、うち Dependabot 1 件');
      expect(commentBody).toContain('\n- #91 human fix\n');
      expect(commentBody).toContain('\n- #92 bump vitest [Dependabot]\n');
      expect(commentBody).toContain('/build-info.json（SITE_URL 未設定）');
    }

    // trackingIssueComments alone also deduplicates notifications
    expect(
      planPostDeployReminders({
        targets: [rollbackMinimalTarget],
        trackingIssueCandidates: [validBotIssue],
        trackingIssueComments: [
          {
            user: { login: POST_DEPLOY_BOT_LOGIN },
            body: `${formatReminderMarker('rb-minimal-1', SHA_A)}\ndone`,
          },
        ],
      }),
    ).toEqual([]);
  });

  it('never substitutes GitHub registration time when cfDeployedAt is invalid or missing', () => {
    const targets = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 201,
          sha: SHA_A,
          environment: 'sandbox-release-22eae19',
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=not-valid ver=v1 dep=d1',
          latestStatusCreatedAt: '2026-12-19T02:00:00Z',
          createdAt: '2026-12-19T02:00:00Z',
          payload: {
            schema: 'deploy-record-v2',
            targetSha: SHA_A,
            deployMode: 'forward',
            deployRequestId: 'req-invalid-time',
          },
        },
        {
          id: 202,
          sha: SHA_B,
          environment: 'sandbox-release-22eae19',
          latestState: 'SUCCESS',
          latestDescription: null,
          latestStatusCreatedAt: '2026-12-19T03:00:00Z',
          createdAt: '2026-12-19T03:00:00Z',
          payload: {
            schema: 'deploy-record-v2',
            targetSha: SHA_B,
            deployMode: 'forward',
            deployRequestId: 'req-missing-time',
          },
        },
      ],
    });
    expect(targets).toHaveLength(2);
    expect(targets[0].deployedAt).toBeNull();
    expect(targets[1].deployedAt).toBeNull();
  });

  it('surfaces incomplete PR lookups (lookupFailedCount, truncatedCount, historyError) so partial lists are never mistaken for complete lists', () => {
    const target = {
      deployEventId: 'deploy-run-70',
      targetSha: SHA_B,
      baseDeployedSha: SHA_A,
      deployMode: 'forward' as const,
      deployStatus: 'success' as const,
      preReleaseDecision: '公開可能' as const,
      cloudflareVersionId: 'cf-ver-70',
      cloudflareDeploymentId: 'cf-dep-70',
      githubDeploymentId: 70,
      deployedAt: '2026-12-19T07:00:00Z',
      rollbackFromSha: null,
      rollbackToVersionId: null,
      reason: '',
    };

    // 1) Partial PR list with lookup failures and truncation via renderReminderComment
    const partialComment = renderReminderComment(target, {
      includedPullRequests: [
        { number: 120, title: 'docs: fix typo', authorLogin: 'rymetry' },
      ],
      lookupFailedCount: 2,
      truncatedCount: 5,
    });
    expect(partialComment).toContain(
      '#### この配信に含まれる PR（一部のみ取得: 1 件、うち Dependabot 0 件）',
    );
    expect(partialComment).toContain(
      `> **注意（PR 一覧が不完全です）**: PR 照会失敗: 2 コミット / 上限により未照会: 5 コミット。完全な一覧は \`git log --first-parent --oneline ${SHA_A}..${SHA_B}\` 等で直接確認してください。`,
    );
    expect(partialComment).toContain('- #120 docs: fix typo');
    expect(partialComment).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);

    // 2) History error with 0 PRs returned via planPostDeployReminders structured result
    const actions = planPostDeployReminders({
      targets: [target],
      trackingIssueCandidates: [],
      includedPrsByEventId: {
        'deploy-run-70': {
          prs: [],
          lookupFailedCount: 0,
          truncatedCount: 0,
          historyError: 'shallow clone のため履歴照会不可',
        },
      },
    });
    expect(actions).toHaveLength(1);
    expect(actions[0].kind).toBe('create-tracking-issue');
    if (actions[0].kind === 'create-tracking-issue') {
      const body = actions[0].notifications[0].body;
      expect(body).toContain(
        '#### この配信に含まれる PR（一部または全件が未取得）',
      );
      expect(body).toContain(
        '履歴照会エラー: shallow clone のため履歴照会不可',
      );
      expect(body).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);
    }

    // 3) Complete lookup (0 failures, 0 truncated, null error) renders normal heading with no warning
    const completeComment = renderReminderComment(target, {
      includedPullRequests: [
        { number: 120, title: 'docs: fix typo', authorLogin: 'rymetry' },
      ],
      lookupFailedCount: 0,
      truncatedCount: 0,
      historyError: null,
    });
    expect(completeComment).toContain(
      '#### この配信に含まれる PR（1 件、うち Dependabot 0 件）',
    );
    expect(completeComment).not.toContain('PR 一覧が不完全です');
  });

  it('keeps newest record when deduplicating byEventId in CREATED_AT DESC order and surfaces corrupt/missing cfDeployedAt anomalies', () => {
    // 1) CREATED_AT DESC input (newest first): older later record MUST NOT overwrite newer earlier record
    const descDeduped = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 302,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T02:00:00Z ver=cf-ver-new dep=cf-dep-new',
          payload: makePayload({
            deployEventId: 'deploy-dup-1',
            deployMode: 'forward',
            targetSha: SHA_B,
            preReleaseDecision: '公開可能',
          }),
          createdAt: '2026-12-19T02:00:05Z',
        },
        {
          id: 301,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T01:00:00Z ver=cf-ver-old dep=cf-dep-old',
          payload: makePayload({
            deployEventId: 'deploy-dup-1',
            deployMode: 'forward',
            preReleaseDecision: '公開保留',
          }),
          createdAt: '2026-12-19T01:00:05Z',
        },
      ],
    });
    expect(descDeduped).toHaveLength(1);
    expect(descDeduped[0]).toEqual({
      deployEventId: 'deploy-dup-1',
      targetSha: SHA_B,
      baseDeployedSha: null,
      deployMode: 'forward',
      deployStatus: 'success',
      preReleaseDecision: '公開可能',
      cloudflareVersionId: 'cf-ver-new',
      cloudflareDeploymentId: 'cf-dep-new',
      githubDeploymentId: 302,
      deployedAt: '2026-12-19T02:00:00Z',
      initialLiveProbeStatus: null,
      rollbackFromSha: null,
      rollbackToVersionId: null,
      reason: '',
    });

    // Same cfDeployedAt tie in CREATED_AT DESC: higher githubDeploymentId wins
    const sameTsDeduped = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 405,
          sha: SHA_C,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T03:00:00Z ver=cf-ver-405 dep=cf-dep-405',
          payload: makePayload({
            deployEventId: 'deploy-tie-1',
            targetSha: SHA_C,
          }),
          createdAt: '2026-12-19T03:00:10Z',
        },
        {
          id: 401,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T03:00:00Z ver=cf-ver-401 dep=cf-dep-401',
          payload: makePayload({ deployEventId: 'deploy-tie-1' }),
          createdAt: '2026-12-19T03:00:01Z',
        },
      ],
    });
    expect(sameTsDeduped).toHaveLength(1);
    expect(sameTsDeduped[0].githubDeploymentId).toBe(405);
    expect(sameTsDeduped[0].targetSha).toBe(SHA_C);

    // Valid cfDeployedAt beats missing cfDeployedAt regardless of input order
    const validBeatsMissing = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 501,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: null,
          payload: makePayload({ deployEventId: 'deploy-valid-wins' }),
        },
        {
          id: 500,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T04:00:00Z ver=cf-ver-500 dep=cf-dep-500',
          payload: makePayload({
            deployEventId: 'deploy-valid-wins',
            targetSha: SHA_B,
          }),
        },
      ],
    });
    expect(validBeatsMissing).toHaveLength(1);
    expect(validBeatsMissing[0].targetSha).toBe(SHA_B);
    expect(validBeatsMissing[0].deployedAt).toBe('2026-12-19T04:00:00Z');
    expect(validBeatsMissing[0].metadataWarning).toBeUndefined();

    // 2) Corrupt/missing cfDeployedAt and unparseable latestDescription surface explicit metadataWarning
    const anomalousTargets = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 601,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'corrupt unparseable description',
          payload: makePayload({ deployEventId: 'ev-corrupt-desc' }),
        },
        {
          id: 602,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=not-iso ver=v1 dep=d1',
          payload: makePayload({
            deployEventId: 'ev-bad-iso',
            targetSha: SHA_B,
          }),
        },
        {
          id: 603,
          sha: SHA_C,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: null,
          payload: makePayload({
            deployEventId: 'ev-missing-at',
            targetSha: SHA_C,
          }),
        },
      ],
    });
    expect(anomalousTargets).toHaveLength(3);
    for (const target of anomalousTargets) {
      expect(target.deployedAt, target.deployEventId).toBeNull();
      expect(target.metadataWarning, target.deployEventId).toBeTruthy();
      const rendered = renderReminderComment(target);
      expect(rendered, target.deployEventId).toContain(
        '警告（配信メタデータ異常）',
      );
      expect(rendered, target.deployEventId).not.toMatch(
        /\u2014|(?<=\s)\u2013(?=\s)/,
      );
    }

    const planWithAnomaly = planPostDeployReminders({
      targets: anomalousTargets,
      trackingIssueCandidates: [],
    });
    expect(planWithAnomaly).toHaveLength(1);
    expect(planWithAnomaly[0].kind).toBe('create-tracking-issue');
    if (planWithAnomaly[0].kind === 'create-tracking-issue') {
      expect(planWithAnomaly[0].notifications).toHaveLength(3);
      for (const note of planWithAnomaly[0].notifications) {
        expect(note.body, note.deployEventId).toContain(
          '警告（配信メタデータ異常）',
        );
        expect(note.metadataWarning, note.deployEventId).toBeTruthy();
      }
    }

    // Valid target must NOT render metadata anomaly warning
    const cleanComment = renderReminderComment(descDeduped[0]);
    expect(cleanComment).not.toContain('警告（配信メタデータ異常）');

    // CREATED_AT ASC order also keeps newer record (302) over older (301)
    const ascDeduped = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 301,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T01:00:00Z ver=cf-ver-old dep=cf-dep-old',
          payload: makePayload({ deployEventId: 'deploy-asc-1' }),
        },
        {
          id: 302,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T02:00:00Z ver=cf-ver-new dep=cf-dep-new',
          payload: makePayload({
            deployEventId: 'deploy-asc-1',
            targetSha: SHA_B,
          }),
        },
      ],
    });
    expect(ascDeduped).toHaveLength(1);
    expect(ascDeduped[0].githubDeploymentId).toBe(302);
    expect(ascDeduped[0].targetSha).toBe(SHA_B);

    // Valid cfDeployedAt before missing cfDeployedAt (DESC order) keeps valid record
    const validFirstBeatsMissing = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 500,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T04:00:00Z ver=cf-ver-500 dep=cf-dep-500',
          payload: makePayload({
            deployEventId: 'deploy-valid-first',
            targetSha: SHA_B,
          }),
        },
        {
          id: 501,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: null,
          payload: makePayload({ deployEventId: 'deploy-valid-first' }),
        },
      ],
    });
    expect(validFirstBeatsMissing).toHaveLength(1);
    expect(validFirstBeatsMissing[0].targetSha).toBe(SHA_B);
    expect(validFirstBeatsMissing[0].deployedAt).toBe('2026-12-19T04:00:00Z');
    expect(validFirstBeatsMissing[0].metadataWarning).toBeUndefined();

    // comment-tracking-issue action also surfaces metadataWarning when an open tracking issue exists
    const openTrackingIssue = {
      number: 99,
      title: TRACKING_ISSUE_TITLE,
      body: TRACKING_ISSUE_MARKER,
      user: { login: POST_DEPLOY_BOT_LOGIN },
      state: 'open',
    };
    const commentAnomalyActions = planPostDeployReminders({
      targets: [anomalousTargets[0]],
      trackingIssueCandidates: [openTrackingIssue],
    });
    expect(commentAnomalyActions).toHaveLength(1);
    expect(commentAnomalyActions[0].kind).toBe('comment-tracking-issue');
    if (commentAnomalyActions[0].kind === 'comment-tracking-issue') {
      expect(commentAnomalyActions[0].metadataWarning).toBeTruthy();
      expect(commentAnomalyActions[0].body).toContain(
        '警告（配信メタデータ異常）',
      );
    }
  });

  it('fetchProductionReleaseDeployments throws when deployments or deployments.nodes is missing or not an array', () => {
    for (const [label, badResponse] of [
      ['null data', { data: null }],
      ['missing repository', { data: { repository: null } }],
      ['missing deployments', { data: { repository: {} } }],
      ['null deployments', { data: { repository: { deployments: null } } }],
      [
        'missing nodes',
        { data: { repository: { deployments: { pageInfo: {} } } } },
      ],
      [
        'non-array nodes',
        { data: { repository: { deployments: { nodes: {} } } } },
      ],
    ] as const) {
      expect(
        () =>
          fetchProductionReleaseDeployments(
            'rymetry',
            'e2e-zero-to-hero',
            () => badResponse,
          ),
        label,
      ).toThrow(/deployments\.nodes/);
    }

    expect(
      fetchProductionReleaseDeployments('rymetry', 'e2e-zero-to-hero', () => ({
        data: {
          repository: {
            deployments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    ).toEqual([]);
  });

  it('carries initialLiveProbeStatus and surfaces initial post-rollback mismatch/unknown observation in Viewpoint 18 comment even when current live SHA matches', () => {
    const targets = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 801,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T03:00:00Z ver=cf-ver-a dep=cf-dep-801 probe=mismatch',
          payload: makePayload({
            deployEventId: 'rb-mismatch-801',
            deployMode: 'rollback',
            targetSha: SHA_A,
            baseDeployedSha: SHA_B,
            preReleaseDecision: '公開保留',
            rollbackFromSha: SHA_B,
            rollbackToVersionId: 'cf-ver-a',
          }),
        },
        {
          id: 802,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T03:05:00Z ver=cf-ver-a dep=cf-dep-802 probe=unknown',
          payload: makePayload({
            deployEventId: 'rb-unknown-802',
            deployMode: 'rollback',
            targetSha: SHA_A,
            baseDeployedSha: SHA_B,
            preReleaseDecision: '公開保留',
            rollbackFromSha: SHA_B,
            rollbackToVersionId: 'cf-ver-a',
          }),
        },
        {
          id: 803,
          sha: SHA_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription:
            'v1 at=2026-12-19T03:10:00Z ver=cf-ver-a dep=cf-dep-803 probe=match',
          payload: makePayload({
            deployEventId: 'rb-match-803',
            deployMode: 'rollback',
            targetSha: SHA_A,
            baseDeployedSha: SHA_B,
            preReleaseDecision: '公開保留',
            rollbackFromSha: SHA_B,
            rollbackToVersionId: 'cf-ver-a',
          }),
        },
      ],
    });

    expect(
      targets.map((t) => [t.deployEventId, t.initialLiveProbeStatus]),
    ).toEqual([
      ['rb-mismatch-801', 'mismatch'],
      ['rb-unknown-802', 'unknown'],
      ['rb-match-803', 'match'],
    ]);

    // Even when liveRunningSha NOW matches targetSha (SHA_A), mismatch and unknown warnings are rendered
    const mismatchComment = renderReminderComment(targets[0], {
      liveRunningSha: SHA_A,
    });
    expect(mismatchComment).toContain(
      '| 配信直後の公開 SHA 観測 | 不一致（`probe=mismatch`） |',
    );
    expect(mismatchComment).toContain('警告（配信直後の公開 SHA 不一致）');
    expect(mismatchComment).toContain('`probe=mismatch`');
    expect(mismatchComment).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);

    const unknownComment = renderReminderComment(targets[1], {
      liveRunningSha: SHA_A,
    });
    expect(unknownComment).toContain(
      '| 配信直後の公開 SHA 観測 | 未取得（`probe=unknown`） |',
    );
    expect(unknownComment).toContain('注意（配信直後の公開 SHA 未取得）');
    expect(unknownComment).toContain('`probe=unknown`');
    expect(unknownComment).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);

    const matchComment = renderReminderComment(targets[2], {
      liveRunningSha: SHA_A,
    });
    expect(matchComment).not.toContain('配信直後の公開 SHA 観測');
    expect(matchComment).not.toContain('警告（配信直後の公開 SHA 不一致）');
    expect(matchComment).not.toContain('注意（配信直後の公開 SHA 未取得）');

    // End-to-end planPostDeployReminders preserves the mismatch warning in planned comment body
    const planned = planPostDeployReminders({
      targets: [targets[0]],
      trackingIssueCandidates: [],
      liveRunningSha: SHA_A,
    });
    expect(planned).toHaveLength(1);
    expect(planned[0].kind).toBe('create-tracking-issue');
    if (planned[0].kind === 'create-tracking-issue') {
      expect(planned[0].notifications[0].body).toContain(
        '警告（配信直後の公開 SHA 不一致）',
      );
    }
  });
});
