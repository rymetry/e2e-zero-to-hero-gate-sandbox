import { describe, expect, it } from 'vitest';
import { checkRequiredCiPassed } from './release-github.mjs';

describe('checkRequiredCiPassed', () => {
  const sha = '1'.repeat(40);
  const successful = {
    id: 10,
    name: 'check',
    head_sha: sha,
    app: { id: 15368 },
    status: 'completed',
    conclusion: 'success',
  };

  it.each([
    ['check', 15368, true],
    ['lint', 15368, false],
    ['check', 0, false],
  ])(
    'considers a successful check with name %s and app %j eligible: %j',
    (name, id, expected) => {
      expect(
        checkRequiredCiPassed('owner/repo', sha, () => ({
          total_count: 1,
          check_runs: [{ ...successful, name, app: { id } }],
        })),
      ).toBe(expected);
    },
  );

  it('rejects even a preceding required CI success if a returned check has a different name', () => {
    expect(
      checkRequiredCiPassed('owner/repo', sha, () => ({
        total_count: 2,
        check_runs: [successful, { ...successful, id: 11, name: 'lint' }],
      })),
    ).toBe(false);
  });

  it('rejects malformed app IDs even if there is a preceding success', () => {
    expect(
      checkRequiredCiPassed('owner/repo', sha, () => ({
        total_count: 2,
        check_runs: [successful, { ...successful, id: 11, app: { id: 0 } }],
      })),
    ).toBe(false);
  });
});
