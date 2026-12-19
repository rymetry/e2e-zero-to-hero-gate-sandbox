import { describe, expect, it } from 'vitest';
import {
  classifyPostDeployObservation,
  collectActualDeploymentTargets,
  collectAlreadyNotifiedKeys,
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  findTrackingIssueCandidates,
  formatReminderMarker,
  POST_DEPLOY_BOT_LOGIN,
  parseDeployRecordPayload,
  parseDeployStatusDescription,
  parseReminderMarker,
  planPostDeployReminders,
  renderReminderComment,
  TRACKING_ISSUE_MARKER,
} from './post-deploy-reminder.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);

function makePayload(overrides: Record<string, unknown> = {}) {
  return {
    schema: DEPLOY_RECORD_SCHEMA,
    deployEventId: 'deploy-run-1',
    deployMode: 'forward',
    baseDeployedSha: null,
    preReleaseDecision: '公開可能',
    notifyPostDeploy: true,
    ...overrides,
  };
}

describe('parseDeployRecordPayload & parseDeployStatusDescription', () => {
  it('parses plain objects, JSON strings, and double-encoded JSON strings while rejecting malformed inputs', () => {
    const obj = makePayload({ deployEventId: 'ev-1' });
    expect(parseDeployRecordPayload(obj)).toEqual(obj);
    expect(parseDeployRecordPayload(JSON.stringify(obj))).toEqual(obj);
    expect(
      parseDeployRecordPayload(JSON.stringify(JSON.stringify(obj))),
    ).toEqual(obj);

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

  it('extracts cfDeployedAt, cloudflareVersionId, and cloudflareDeploymentId from status description', () => {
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

    expect(parseDeployStatusDescription(null)).toEqual({
      cfDeployedAt: null,
      cloudflareVersionId: null,
      cloudflareDeploymentId: null,
    });
  });
});

describe('formatReminderMarker & parseReminderMarker', () => {
  it('round-trips deployEventId + 40-char sha marker and rejects malformed markers', () => {
    const marker = formatReminderMarker('deploy-run-100', SHA_A);
    expect(parseReminderMarker(`${marker}\nbody`)).toEqual({
      deployEventId: 'deploy-run-100',
      sha: SHA_A,
    });
    expect(parseReminderMarker('plain text')).toBeNull();
    expect(parseReminderMarker(`prefix\n${marker}`)).toBeNull();
    expect(
      parseReminderMarker(
        `<!-- post-deploy-check:v2 {"deployEventId":"","sha":"${SHA_A}"} -->`,
      ),
    ).toBeNull();
    expect(
      parseReminderMarker(
        '<!-- post-deploy-check:v2 {"deployEventId":"r1","sha":"short"} -->',
      ),
    ).toBeNull();
  });
});

describe('collectActualDeploymentTargets', () => {
  it('returns empty list when no production-release deploy occurred', () => {
    expect(collectActualDeploymentTargets({ githubDeployments: [] })).toEqual(
      [],
    );
    expect(collectActualDeploymentTargets()).toEqual([]);
  });

  it('includes ONLY SUCCESS production-release deploy-record-v2 targets and excludes non-success states, baseline, notifyPostDeploy=false, wrong env/schema', () => {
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
        rollbackFromSha: SHA_B,
        rollbackToVersionId: 'cf-ver-1',
        reason: '観点 18 不合格による切り戻し',
      },
    ]);
  });

  it('falls back to payload cfDeployedAt/version/deployment IDs when status description omits them', () => {
    const targets = collectActualDeploymentTargets({
      githubDeployments: [
        {
          id: 30,
          sha: SHA_C,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: null,
          payload: makePayload({
            deployEventId: 'deploy-run-30',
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
      deployedAt: '2026-12-19T04:00:00Z',
      cloudflareVersionId: 'payload-ver-30',
      cloudflareDeploymentId: 'payload-dep-30',
      preReleaseDecision: '未確認',
    });
  });
});

describe('classifyPostDeployObservation', () => {
  it('never marks deploy success alone as 公開確認済み and preserves rollback failure history', () => {
    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: null,
        viewpoint18Result: 'not_started',
      }),
    ).toMatchObject({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'DEPLOY_SUCCESS_LIVE_SHA_UNVERIFIED',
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
    ).toMatchObject({
      postDeployStatus: '配信済み・不合格',
      reasonCode: 'ROLLED_BACK_AFTER_FAILURE',
      historyPreserved: true,
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開保留',
        deployStatus: 'success',
        liveRunningSha: SHA_B,
        viewpoint18Result: 'full_pass',
      }),
    ).toMatchObject({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'HOLD_BLOCKS_VERIFIED_STATUS',
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: SHA_B,
        viewpoint18Result: 'full_pass',
      }),
    ).toMatchObject({
      postDeployStatus: '公開確認済み',
      reasonCode: 'VERIFIED_PUBLISHED',
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'aborted',
        liveRunningSha: null,
        viewpoint18Result: 'not_started',
      }),
    ).toMatchObject({
      postDeployStatus: '未配信',
      reasonCode: 'DEPLOY_ABORTED',
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'failure',
        liveRunningSha: null,
        viewpoint18Result: 'not_started',
      }),
    ).toMatchObject({
      postDeployStatus: '未配信',
      reasonCode: 'DEPLOY_FAILED',
    });

    expect(
      classifyPostDeployObservation({
        targetSha: SHA_B,
        preReleaseDecision: '公開可能',
        deployStatus: 'success',
        liveRunningSha: SHA_C,
        liveShaRelation: 'newer',
        viewpoint18Result: 'not_started',
      }),
    ).toMatchObject({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'SUPERSEDED_BY_NEWER_SHA',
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
    ).toMatchObject({
      postDeployStatus: '配信済み・未検証',
      reasonCode: 'DIFFERENT_SHA_RUNNING',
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
      expect(actions[0].body).toContain('2 件、うち Dependabot 2 件');
      expect(actions[0].body).toContain('/build-info.json');
      expect(actions[0].body).toContain('切り戻し元 SHA');
      expect(actions[0].body).toContain(SHA_B);
      expect(actions[0].body).toContain('切り戻し先 Version ID');
      expect(actions[0].body).toContain('cf-ver-1');
      expect(actions[0].body).toContain('切り戻し確認の注意');
      expect(actions[0].body).toContain('rb-20261219-0200');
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

  it('never replays historical deployments when a completed tracking issue is closed (Bug B)', () => {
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
          payload: makePayload({ deployEventId: 'deploy-run-10' }),
          createdAt: '2026-12-19T01:00:00Z',
        },
        {
          id: 11,
          sha: SHA_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          payload: makePayload({ deployEventId: 'deploy-run-11' }),
          createdAt: '2026-12-19T02:00:00Z',
        },
        {
          id: 12,
          sha: SHA_C,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          payload: makePayload({
            deployEventId: 'deploy-run-12',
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
    expect(dupPlan).toHaveLength(1);
    expect(dupPlan[0].kind).toBe('fail');

    const body = renderReminderComment(targets[0], {
      siteUrl: 'https://example.workers.dev',
    });
    expect(body).toContain('https://example.workers.dev/build-info.json');
    expect(body).not.toContain('切り戻し確認の注意');

    expect([
      ...collectAlreadyNotifiedKeys([
        {
          user: { login: 'GITHUB-ACTIONS[BOT]' },
          body: `${formatReminderMarker('deploy-run-50', SHA_C)}\nok`,
        },
        {
          user: { login: 'other-user' },
          body: `${formatReminderMarker('deploy-run-99', SHA_A)}\nspoof`,
        },
      ]),
    ]).toEqual([`deploy-run-50:${SHA_C}`]);
  });
});
