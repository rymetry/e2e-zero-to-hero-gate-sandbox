import { execFileSync } from 'node:child_process';
import { fetchCompleteActionsList } from './actions-list.mjs';
import {
  HOLD_ISSUE_QUERY,
  parseHoldIssueGraphqlResponse,
} from './lib/release-hold.mjs';
import {
  GITHUB_ACTIONS_APP_ID,
  REQUIRED_CHECK_NAME,
  selectRequiredCheck,
} from './lib/required-check.mjs';

/**
 * @param {string[]} args
 * @param {string} [input]
 */
export function ghJson(args, input) {
  const out = execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(out);
}

export function resolveRepositoryNameWithOwner() {
  const fromEnv = (
    process.env.GH_REPO ||
    process.env.GITHUB_REPOSITORY ||
    ''
  ).trim();
  if (fromEnv?.includes('/')) {
    const [owner, name] = fromEnv.split('/', 2);
    if (owner && name) return { owner, name };
  }
  const viewed = ghJson(['repo', 'view', '--json', 'nameWithOwner']);
  const [owner, name] = String(viewed?.nameWithOwner ?? '').split('/', 2);
  if (!owner || !name) {
    throw new Error('対象リポジトリ（owner/repo）を特定できませんでした');
  }
  return { owner, name };
}

/** @param {string | null} owner @param {string | undefined} raw */
export function resolveReleaseOwners(owner, raw) {
  const owners = (raw ?? '')
    .split(',')
    .map((login) => login.trim())
    .filter(Boolean);
  return owners.length ? owners : owner ? [owner] : [];
}

/**
 * @param {string} owner
 * @param {string} name
 * @param {number} holdIssueNumber
 * @param {(args: string[], input?: string) => any} [ghFn]
 */
export function fetchHoldIssueGraphql(
  owner,
  name,
  holdIssueNumber,
  ghFn = ghJson,
) {
  const response = ghFn([
    'api',
    'graphql',
    '-f',
    `query=${HOLD_ISSUE_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `number=${holdIssueNumber}`,
  ]);
  return parseHoldIssueGraphqlResponse(response);
}

// 各版の全文は PR の判定時刻を求める場合だけ取得する。
function contentFields(includeDiff) {
  return `
    body
    createdAt
    lastEditedAt
    author { login }
    editor { login }
    userContentEdits(last: 100) {
      totalCount
      nodes { createdAt deletedAt editor { login } ${includeDiff ? 'diff' : ''} }
    }
  `;
}

/** @param {string} nodeId @param {typeof ghJson} gh */
export function fetchCommentHistory(nodeId, gh) {
  const result = gh([
    'api',
    'graphql',
    '-f',
    `id=${nodeId}`,
    '-f',
    `query=query($id: ID!) {
      node(id: $id) {
        ... on IssueComment { ${contentFields(false)} }
      }
    }`,
  ]);
  return result?.data?.node;
}

/**
 * @param {string} repo
 * @param {number} prNumber
 * @param {typeof ghJson} gh
 * @param {{ merged?: boolean }} [options]
 */
export function fetchPrHistory(repo, prNumber, gh, { merged = false } = {}) {
  const [owner, name] = repo.split('/');
  return gh([
    'api',
    'graphql',
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `pr=${prNumber}`,
    '-f',
    `query=query($owner: String!, $name: String!, $pr: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $pr) {
          ${merged ? 'number mergedAt mergedBy { login } mergeCommit { oid }' : ''}
          baseRefOid
          headRefOid
          ${contentFields(true)}
        }
      }
    }`,
  ]);
}

/** @param {any} node */
export function contentHistory(node) {
  const history = node.userContentEdits;
  return {
    author: node.author?.login ?? null,
    editor: node.editor?.login ?? null,
    lastEditedAt: node.lastEditedAt ?? null,
    editsTotalCount: Array.isArray(history?.nodes) ? history.totalCount : null,
    edits: (history?.nodes ?? []).map((edit) => ({
      createdAt: edit.createdAt ?? null,
      deletedAt: edit.deletedAt ?? null,
      editor: edit.editor?.login ?? null,
      diff: edit.diff ?? null,
    })),
  };
}

/**
 * @param {string} repo
 * @param {string} headSha
 * @param {typeof ghJson} gh
 * @param {string} [name]
 */
export function fetchRequiredCheckRuns(
  repo,
  headSha,
  gh,
  name = REQUIRED_CHECK_NAME,
) {
  return fetchCompleteActionsList(
    (page) =>
      gh([
        'api',
        `repos/${repo}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(name)}&per_page=100&page=${page}`,
      ]),
    'check_runs',
    '必須 CI',
  );
}

/**
 * @param {string} repo
 * @param {string} headSha
 * @param {typeof ghJson} gh
 */
export function checkRequiredCiPassed(repo, headSha, gh) {
  const selected = selectRequiredCheck(
    fetchRequiredCheckRuns(repo, headSha, gh),
    headSha,
    REQUIRED_CHECK_NAME,
    GITHUB_ACTIONS_APP_ID,
  );
  return (
    selected.state === 'found' &&
    selected.run.status === 'completed' &&
    selected.run.conclusion === 'success'
  );
}

/**
 * @param {string} repo
 * @param {{ kind: 'comment', commentId: number } | { kind: 'run', runId: number }} ref
 * @param {typeof ghJson} gh
 */
export function fetchEvidenceReference(repo, ref, gh) {
  const path =
    ref.kind === 'comment'
      ? `issues/comments/${ref.commentId}`
      : `actions/runs/${ref.runId}`;
  return gh(['api', `repos/${repo}/${path}`]);
}
