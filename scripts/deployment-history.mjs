import {
  assertRecoveryStatuses,
  recoveryReceipt,
  recoveryStatusError,
} from './lib/deploy-gate.mjs';
import {
  DEPLOY_RECORD_ENVIRONMENT,
  resolveNextGraphqlCursor,
} from './lib/release-shared.mjs';

/**
 * @param {string} owner
 * @param {string} name
 * @param {(args: string[]) => any} ghJson
 * @param {'commitOid' | 'commit { oid }'} commitField
 */
export function* deploymentNodes(owner, name, ghJson, commitField) {
  const query = `query($owner: String!, $name: String!, $environment: String!, $cursor: String) {
    repository(owner: $owner, name: $name) {
      deployments(
        environments: [$environment]
        first: 100
        after: $cursor
        orderBy: { field: CREATED_AT, direction: DESC }
      ) {
        pageInfo { hasNextPage endCursor }
        nodes {
          databaseId
          ${commitField}
          environment
          payload
          createdAt
          latestStatus { state description createdAt }
        }
      }
    }
  }`;
  const seenCursors = new Set();
  let cursor = null;
  do {
    const args = [
      'api',
      'graphql',
      '-f',
      `query=${query}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-f',
      `environment=${DEPLOY_RECORD_ENVIRONMENT}`,
    ];
    if (cursor !== null) args.push('-f', `cursor=${cursor}`);
    const result = ghJson(args);
    if (result?.errors?.length)
      throw new Error('GitHub Deployments の GraphQL 取得に失敗しました');
    const connection = result?.data?.repository?.deployments;
    if (!Array.isArray(connection?.nodes))
      throw new Error(
        'GitHub GraphQL deployments 応答に deployments.nodes が含まれていません',
      );
    yield* connection.nodes;
    cursor = resolveNextGraphqlCursor(
      connection.pageInfo,
      seenCursors,
      'GitHub Deployments',
    );
  } while (cursor !== null);
}

/** @param {any} node @param {string | null} latestState */
export function deploymentSummary(node, latestState) {
  return {
    id: node.databaseId,
    sha: node.commitOid,
    environment: node.environment,
    latestState,
    latestDescription: node.latestStatus?.description ?? null,
    latestStatusCreatedAt: node.latestStatus?.createdAt ?? null,
    payload: node.payload ?? null,
    createdAt: node.createdAt ?? null,
  };
}

/**
 * @param {string} repo
 * @param {Parameters<typeof assertRecoveryStatuses>[0]} record
 * @param {(args:string[])=>any} ghJson
 * @param {string} [requestedKind]
 */
export function verifyRecoveryReceipt(repo, record, ghJson, requestedKind) {
  const kind = requestedKind ?? recoveryReceipt(record)?.kind;
  if (!kind) {
    if (record.latestDescription?.startsWith('v1 recovery='))
      throw recoveryStatusError(
        record.databaseId,
        '対象と監査記録が一致しません',
      );
    return;
  }
  // 追記する 1 件も含め、全履歴を 1 ページで読み戻せる場合に限る。
  const statuses = ghJson([
    'api',
    `repos/${repo}/deployments/${record.databaseId}/statuses?per_page=100&page=1`,
  ]);
  if (
    !Array.isArray(statuses) ||
    statuses.length + (requestedKind ? 1 : 0) >= 100
  )
    throw recoveryStatusError(record.databaseId, '全履歴を取得できません');
  assertRecoveryStatuses(record, statuses, kind, repo);
}
