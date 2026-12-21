import { describe, expect, it } from 'vitest';
import {
  deriveLiveDeploymentState,
  evaluateCloudflareRecovery,
} from './deploy-gate.mjs';
import { compareStrictIso } from './release-shared.mjs';

const sha = '1'.repeat(40);
const record = {
  databaseId: 1,
  deployRequestId: 'req',
  deployMode: 'forward' as const,
  targetSha: sha,
  claimedAt: '2026-01-01T00:00:00.123999Z',
};
const success = {
  databaseId: 1,
  environment: 'sandbox-release-3207501',
  sha,
  payload: { ...record, schema: 'deploy-record-v2' },
  latestState: 'SUCCESS',
  latestDescription: 'v1 at=2026-01-01T00:00:00.123999Z ver=cf dep=dep',
};

describe('Cloudflare deployment time precision', () => {
  it('compares different precision and offsets without rounding', () => {
    expect(
      compareStrictIso(
        '2026-01-01T09:00:00.123999+09:00',
        '2026-01-01T00:00:00.123111Z',
      ),
    ).toBe(1);
    expect(
      compareStrictIso(
        '2026-01-01T00:00:00.123Z',
        '2026-01-01T00:00:00.123000Z',
      ),
    ).toBe(0);
    expect(
      compareStrictIso(
        '2026-01-01T00:00:00.12300001Z',
        '2026-01-01T00:00:00.1230001Z',
      ),
    ).toBe(-1);
    expect(compareStrictIso('bad', '2026-01-01T00:00:00Z')).toBeNull();
  });

  it('selects the latest deployment even when IDs imply the opposite order', () => {
    const earlier = {
      ...success,
      databaseId: 2,
      latestDescription: 'v1 at=2026-01-01T00:00:00.123111Z ver=cf dep=dep2',
    };
    expect(
      deriveLiveDeploymentState([success, earlier]).lastDeployed?.cfDeployedAt,
    ).toBe('2026-01-01T00:00:00.123999Z');
  });

  it('rejects a tied live deployment or rollback instead of ordering by GitHub ID', () => {
    const second = {
      ...success,
      databaseId: 2,
      latestDescription: 'v1 at=2026-01-01T00:00:00.1239990Z ver=cf2 dep=dep2',
    };
    const rollback = { ...success.payload, deployMode: 'rollback' as const };
    for (const entries of [
      [success, second],
      [
        { ...success, payload: rollback },
        { ...second, payload: { ...rollback, deployRequestId: 'req2' } },
        {
          ...success,
          databaseId: 3,
          latestDescription: 'v1 at=2026-01-01T00:00:01Z ver=cf3 dep=dep3',
        },
      ],
    ]) {
      expect(deriveLiveDeploymentState(entries)).toMatchObject({
        ok: false,
        reason: 'AMBIGUOUS_CF_DEPLOYED_AT',
        lastDeployed: null,
        lastRollback: null,
      });
    }
  });

  it('does not backfill an earlier deployment within the same millisecond', () => {
    const input = {
      deployment: record,
      statusHistory: [
        { state: 'in_progress', description: 'v1 phase=cf-dispatch-started' },
      ],
      sourceRunStatus: 'completed',
      cfDeployments: [
        {
          id: 'dep',
          createdOn: '2026-01-01T00:00:00.123Z',
          message: `deployRequestId=req targetSha=${sha}`,
          versions: [{ versionId: 'cf', percentage: 100 }],
        },
      ],
      cfVersions: [{ id: 'cf', tag: 'req' }],
    };
    expect(evaluateCloudflareRecovery(input).action).toBe('INDETERMINATE');
    expect(
      evaluateCloudflareRecovery({
        ...input,
        cfDeployments: [
          { ...input.cfDeployments[0], createdOn: record.claimedAt },
        ],
      }).action,
    ).toBe('BACKFILL_SUCCESS');
  });
});
