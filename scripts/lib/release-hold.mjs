import { evaluateHoldIssue, parseStrictIsoMs } from './release-shared.mjs';

export const HOLD_ISSUE_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issue(number: $number) {
      number
      state
      stateReason
      author { login }
      timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) {
        totalCount
        nodes {
          ... on ClosedEvent {
            id
            createdAt
            actor { login }
            closer { __typename }
          }
        }
      }
    }
  }
}
`;

/**
 * @typedef {{
 *   repo?: string | null,
 *   isPullRequest?: boolean,
 *   number?: number | null,
 *   state?: string | null,
 *   stateReason?: string | null,
 *   author?: { login?: string | null } | null,
 *   timelineItems?: {
 *     totalCount?: number | null,
 *     nodes?: ReadonlyArray<{
 *       id?: string | null,
 *       createdAt?: string | null,
 *       actor?: { login?: string | null } | null,
 *       closer?: { __typename?: string | null } | null,
 *     } | null> | null,
 *   } | null,
 * }} GraphqlHoldIssue
 */

/**
 * @param {any} response
 * @returns {GraphqlHoldIssue | null}
 */
// mutator-critical
export function parseHoldIssueGraphqlResponse(response) {
  if (response?.errors !== undefined) {
    if (!Array.isArray(response.errors)) {
      throw new Error('公開保留管理 Issue の GraphQL errors が不正です');
    }
    if (response.errors.length > 0) {
      throw new Error(
        response.errors.map((err) => err?.message ?? String(err)).join('; '),
      );
    }
  }
  const repository = response?.data?.repository;
  if (!repository?.issue) return null;
  const nodes = repository.issue.timelineItems?.nodes;
  if (Array.isArray(nodes) && nodes.length > 1) {
    throw new Error(
      '公開保留管理 Issue の最新 ClosedEvent が 1 件に絞られていません',
    );
  }
  return {
    ...repository.issue,
    repo:
      typeof repository.nameWithOwner === 'string'
        ? repository.nameWithOwner
        : '',
  };
}

/**
 * GraphQL の最新 ClosedEvent と取得件数から公開可能な期間または保留期間を特定する。
 * @param {GraphqlHoldIssue | null | undefined} issue
 * @param {Parameters<typeof evaluateHoldIssue>[1]} options
 */
export function evaluateGraphqlHoldIssue(issue, options) {
  const { nodes, totalCount } = issue?.timelineItems ?? {};
  const latest = Array.isArray(nodes) ? nodes.at(-1) : null;
  const state = evaluateHoldIssue(
    issue
      ? {
          isPullRequest: issue.isPullRequest === true,
          repo: issue.repo,
          number: issue.number,
          author: issue.author?.login,
          state: issue.state,
          stateReason: issue.stateReason,
          latestClosedEvent: latest
            ? { ...latest, actor: latest.actor?.login }
            : null,
        }
      : null,
    options,
  );
  if (state.kind !== 'OPEN' && state.kind !== 'RELEASED') return state;

  if (
    !Number.isSafeInteger(totalCount) ||
    !Array.isArray(nodes) ||
    nodes.length > totalCount ||
    (state.kind === 'OPEN' &&
      totalCount > 0 &&
      (typeof latest?.id !== 'string' ||
        !/^\S+$/.test(latest.id) ||
        parseStrictIsoMs(latest.createdAt) === null))
  ) {
    return evaluateHoldIssue({ fetchError: true }, options);
  }
  if (state.kind === 'RELEASED') return state;
  // クローズの理由にかかわらず再オープンは別の保留期間。
  return {
    ...state,
    holdEventId:
      totalCount === 0
        ? `open:${options.expectedIssueNumber}:initial`
        : `open:${options.expectedIssueNumber}:after:${latest.id}`,
    lastClosedAt: latest?.createdAt ?? null,
  };
}

/**
 * 操作に対応する公開状態を判定し、選定済みの場合は現在の期間 ID も照合する。
 * @param {{
 *   mode: string,
 *   holdState: ReturnType<typeof evaluateHoldIssue>,
 *   expectedHoldEventId?: string | null,
 * }} input
 */
// mutator-critical
export function evaluateDeployHoldGate({
  mode,
  holdState,
  expectedHoldEventId,
}) {
  if (mode === 'early-deploy' || mode === 'rollback') {
    if (holdState.kind !== 'OPEN') {
      return {
        ok: false,
        reason:
          mode === 'early-deploy' && holdState.kind === 'RELEASED'
            ? 'EARLY_DEPLOY_NOT_ON_HOLD'
            : holdState.reason,
      };
    }
  } else if (mode === 'forward' || mode === 'catch-up') {
    if (holdState.blocksDeploy) return { ok: false, reason: holdState.reason };
  } else {
    return { ok: false, reason: 'INVALID_DEPLOY_MODE' };
  }
  if (
    expectedHoldEventId !== undefined &&
    (!expectedHoldEventId || holdState.holdEventId !== expectedHoldEventId)
  ) {
    return { ok: false, reason: 'HOLD_EVENT_ID_MISMATCH' };
  }
  return { ok: true, reason: 'OK' };
}
