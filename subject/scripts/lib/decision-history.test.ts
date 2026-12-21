import { describe, expect, it } from 'vitest';
import { resolveExplicitDecisionTimestamp } from './deploy-gate.mjs';

const tuple = {
  lastDeployedSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  headSha: 'c'.repeat(40),
  holdEventId: 'CE_RELEASE_2',
};
const memo = `### 差分検証メモ

| 項目 | 内容 |
| --- | --- |
| 前回配信 SHA | ${tuple.lastDeployedSha} |
| base SHA | ${tuple.baseSha} |
| head SHA | ${tuple.headSha} |
| 保留解除基準 | ${tuple.holdEventId} |
| 影響範囲と選定理由 | 文書のみ |
| 公開前必須結果 | 合格 |
| 確認結果・証跡リンク | pnpm test 成功 |
| 未検証の必須項目と理由 | なし |
| 公開前判定 | 公開可能 |

~~~
log
~~~`;
const createdAt = '2026-12-19T02:00:00Z';
const editedAt = '2026-12-19T02:00:01Z';

function resolveHistory(prior: string, body = memo, audit = {}) {
  const editor = 'owner';
  return resolveExplicitDecisionTimestamp({
    repoFullName: 'owner/repo',
    body,
    createdAt,
    lastEditedAt: editedAt,
    mergedAt: '2026-12-19T02:00:02Z',
    author: editor,
    editor,
    edits: [
      { createdAt: editedAt, editor, deletedAt: null, diff: body },
      { createdAt, editor, deletedAt: null, diff: prior },
    ],
    editsTotalCount: 2,
    ...audit,
    owners: [editor],
    expectedTuple: tuple,
  });
}

describe('explicit decision history', () => {
  it.each([
    ['repairing a misspelled permission', memo.replace('公開可能', '公開可')],
    ['closing a gap between rows', memo.replace('| base SHA', '\n| base SHA')],
    ['removing a caption', memo.replace('| 項目', '補足\n| 項目')],
    ['restoring a label', memo.replace('head SHA', 'head　SHA')],
    [
      'repairing a decorated decision',
      memo
        .replace('### 差分検証メモ', '')
        .replace('公開前判定 | 公開可能', '公**開前判**定 | 公**開可**能'),
    ],
    ['closing a fence after the record', memo.slice(0, -1)],
    ['closing a comment after the record', `${memo}\n<!--`],
    ['correcting the heading', memo.replace('差分検証メモ', '差分検証メ')],
    [
      'adding a heading above a decision with wide spaces',
      memo
        .replace('### 差分検証メモ', '')
        .replace(' 公開前判定 ', '\u3000公開前判定\u3000'),
    ],
    ['removing a duplicate section', `${memo}\n\n${memo}`],
  ])('does not establish a decision by %s', (_, prior) => {
    expect(resolveHistory(prior)).toEqual({
      ok: false,
      reason: 'AMBIGUOUS_DECISION_HISTORY',
    });
  });

  it.each([
    ['a malformed draft without a decision', '### 差分検証メモ\n\n準備中'],
    ['an empty body', ''],
    ['a draft without a record', '準備中'],
    [
      'a note about the release process',
      '公開手順を確認しました。判定はこれからです。',
    ],
    ['a quoted example', `\n~~~~markdown\n${memo}\n~~~~`],
    ['a hold', memo.replace('公開可能', '公開保留')],
    ['an earlier release', memo.replace(tuple.holdEventId, 'CE_RELEASE_1')],
  ])('establishes a decision after %s', (_, prior) => {
    expect(resolveHistory(prior)).toEqual({
      ok: true,
      reason: 'EXPLICIT_DECISION_UPDATE',
      decisionEstablishedAt: editedAt,
      decisionEstablishedMs: Date.parse(editedAt),
    });
  });

  it.each([
    { editsTotalCount: 1 },
    { lastEditedAt: createdAt },
    { lastEditedAt: null },
  ])('refuses inconsistent timestamps or counts (%o)', (audit) => {
    expect(resolveHistory('準備中', memo, audit)).toEqual({
      ok: false,
      reason: 'UNPROVABLE_EDIT_HISTORY',
    });
  });

  it('does not renew a decision at the release boundary by breaking and restoring a table', () => {
    const revision = (time: string, diff: string) => ({
      createdAt: time,
      diff,
      editor: 'owner',
      deletedAt: null,
    });
    const broken = memo.replace('| head SHA', '\n| head SHA');
    const audit = (middle: string) => ({
      editsTotalCount: 3,
      edits: [
        revision(editedAt, memo),
        revision('2026-12-19T02:00:00.500Z', middle),
        revision(createdAt, memo),
      ],
    });
    expect(resolveHistory('', memo, audit(broken))).toEqual({
      ok: false,
      reason: 'AMBIGUOUS_DECISION_HISTORY',
    });
    expect(
      resolveHistory('', memo, audit(memo.replace('公開可能', '公開保留'))),
    ).toEqual({
      ok: true,
      reason: 'EXPLICIT_DECISION_UPDATE',
      decisionEstablishedAt: editedAt,
      decisionEstablishedMs: Date.parse(editedAt),
    });
  });

  it('keeps the original timestamp for evidence changes', () => {
    expect(
      resolveHistory(memo, memo.replace('pnpm test', 'pnpm check')),
    ).toEqual({
      ok: true,
      reason: 'INITIAL_BODY_ESTABLISHED',
      decisionEstablishedAt: createdAt,
      decisionEstablishedMs: Date.parse(createdAt),
    });
  });
});
