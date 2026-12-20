/**
 * @typedef {import('./report.mjs').Report} Report
 * @typedef {{ login: string }} User
 * @typedef {{ number: number, title: string, body: string | null, user: User, pull_request?: object }} Issue
 * @typedef {{ body: string, user: User | null }} IssueComment
 * @typedef {{ kind: 'create', title: string, body: string, notification: string }
 *   | { kind: 'edit', issue: number, title: string, body: string }
 *   | { kind: 'comment', issue: number, body: string }
 *   | { kind: 'fail', message: string }} Action
 */

export const ISSUE_BODY_LIMIT = 65536;
const REPORT_MARKER = '<!-- release-watch:report -->';
const NOTIFY_LINE = /^<!-- release-watch:notify (.*) -->$/;

/** @param {string | null} text */
function firstLine(text) {
  return text?.split(/\r?\n/, 1)[0];
}

/**
 * @template {Issue} T
 * @param {T[]} issues
 * @returns {T[]}
 */
export function findCandidates(issues) {
  return issues.filter(
    (issue) => !issue.pull_request && firstLine(issue.body) === REPORT_MARKER,
  );
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function notifiedTags(text) {
  try {
    const { tags } = JSON.parse(NOTIFY_LINE.exec(firstLine(text))[1]);
    return Array.isArray(tags) ? tags : [];
  } catch {
    return [];
  }
}

/** @param {string[]} tags */
function renderNotification(tags) {
  return [
    `<!-- release-watch:notify ${JSON.stringify({ tags })} -->`,
    `新しいリリースを本文に追加しました: ${tags.map((tag) => `\`${tag}\``).join(', ')}`,
  ].join('\n');
}

/**
 * @param {{ candidates: Issue[], comments: IssueComment[], report: Report }} input
 * @returns {Action[]}
 */
export function planIssueSync({ candidates, comments, report }) {
  if (candidates.length > 1) {
    const numbers = candidates.map((issue) => `#${issue.number}`).join(', ');
    return [
      {
        kind: 'fail',
        message: `管理マーカー付きの open な docs-sync Issue が複数あります（${numbers}）。1 件だけ残して再実行してください`,
      },
    ];
  }
  if (report.tags.length === 0) return [];
  const body = `${REPORT_MARKER}\n${report.markdown}`;
  if (body.length > ISSUE_BODY_LIMIT) {
    return [
      {
        kind: 'fail',
        message: `Issue の本文が ${body.length} 文字になり、上限の ${ISSUE_BODY_LIMIT} 文字を超えます。release-diff の --max-chars を下げてください`,
      },
    ];
  }
  const [issue] = candidates;
  if (!issue) {
    return [
      {
        kind: 'create',
        title: report.title,
        body,
        notification: renderNotification(report.tags),
      },
    ];
  }

  const notified = new Set(
    comments
      .filter((comment) => comment.user?.login === issue.user.login)
      .flatMap((comment) => notifiedTags(comment.body)),
  );
  const pending = report.tags.filter((tag) => !notified.has(tag));
  /** @type {Action[]} */
  const actions = [];
  if (issue.title !== report.title || issue.body !== body) {
    actions.push({
      kind: 'edit',
      issue: issue.number,
      title: report.title,
      body,
    });
  }
  if (pending.length > 0) {
    actions.push({
      kind: 'comment',
      issue: issue.number,
      body: renderNotification(pending),
    });
  }
  return actions;
}
