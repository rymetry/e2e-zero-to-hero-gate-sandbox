import { describe, expect, it } from 'vitest';
import { createDeployProductionCli } from './deploy-production.mjs';
import { fetchProductionReleaseDeployments } from './post-deploy-remind.mjs';
import { fetchProductionDeploymentsGraphql } from './pr-verification-check.mjs';

type Fetch = (args: string[]) => unknown;
const readers = {
  deploy: (ghJson: Fetch) =>
    createDeployProductionCli({ ghJson }).fetchReleaseDeployments('owner/site'),
  guide: (gh: Fetch) => fetchProductionDeploymentsGraphql('owner', 'site', gh),
  reminder: (gh: Fetch) =>
    fetchProductionReleaseDeployments('owner', 'site', gh),
};

function page(nodes: unknown[], endCursor: string | null = null) {
  const pageInfo = { hasNextPage: endCursor !== null, endCursor };
  return { data: { repository: { deployments: { pageInfo, nodes } } } };
}

describe.each(['deploy', 'guide', 'reminder'] as const)(
  '%s deployment history',
  (mode) => {
    const read = readers[mode];
    it('reads the production environment in cursor order without expanding the commit selection', () => {
      const cursors: string[][] = [];
      const history = read((args) => {
        expect(args.slice(0, 2)).toEqual(['api', 'graphql']);
        expect(args).toContain('owner=owner');
        expect(args).toContain('name=site');
        expect(args).toContainEqual(
          expect.stringMatching(/^(env|environment)=sandbox-release-22eae19$/),
        );
        const query = args.find((arg) => arg.startsWith('query='));
        expect(query).toContain('first: 100');
        expect(query).toContain('after: $cursor');
        expect(query).toContain('field: CREATED_AT, direction: DESC');
        const deploy = mode === 'deploy';
        expect(query).toContain(deploy ? 'commit { oid }' : 'commitOid');
        expect(query).not.toContain(deploy ? 'commitOid' : 'commit { oid }');
        cursors.push(args.filter((arg) => arg.startsWith('cursor=')));
        const databaseId = 3 - cursors.length;
        const sha = String(databaseId).repeat(40);
        const payload = JSON.stringify({
          schema: 'deploy-record-v2',
          targetSha: sha,
        });
        const node = {
          databaseId,
          environment: 'sandbox-release-22eae19',
          latestStatus: null,
          payload,
          ...(deploy ? { commit: { oid: sha } } : { commitOid: sha }),
        };
        return page([node], databaseId === 2 ? 'next' : null);
      });
      expect(cursors).toEqual([[], ['cursor=next']]);
      expect(history.map((d) => d.sha)).toEqual([
        '2'.repeat(40),
        '1'.repeat(40),
      ]);
    });

    it('rejects GraphQL errors accompanying an otherwise complete final page', () => {
      const lastPage = { ...page([]), errors: [{ message: 'private' }] };
      expect(() =>
        read((args) =>
          args.includes('cursor=last') ? lastPage : page([], 'last'),
        ),
      ).toThrow('GitHub Deployments の GraphQL 取得に失敗しました');
    });

    it('rejects a repeated cursor before returning partial history', () => {
      let calls = 0;
      expect(() =>
        read(() => {
          if (++calls > 2) throw new Error('unexpected page');
          return page([], 'same');
        }),
      ).toThrow('endCursor が重複');
      expect(calls).toBe(2);
    });
  },
);

it('allows missing entries only when collecting reminders', () => {
  const missing = () => page([null]);
  expect(() => readers.deploy(missing)).toThrow(
    'GitHub Deployments に欠落があります',
  );
  expect(() => readers.guide(missing)).toThrow(
    'GitHub Deployments に欠落があります',
  );
  expect(readers.reminder(missing)).toEqual([]);
});
