import { assertRecoveryStatuses, recoveryReceipt } from './lib/deploy-gate.mjs';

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
      throw new Error('RECOVERY_STATUS: 対象と監査記録が一致しません');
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
    throw new Error('RECOVERY_STATUS: 全履歴を取得できません');
  assertRecoveryStatuses(record, statuses, kind, repo);
}
