import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { verifyPrEvidenceReferences } from '../pr-verification-check.mjs';
import {
  parseCanonicalPrMemo,
  validateCanonicalMemoContent,
  verifyEvidenceCommentBody,
  verifyReferencedEvidence,
} from './deploy-gate.mjs';

const repo = 'owner/site';
const sha = 'a'.repeat(40);
const contract = { prNumber: 81, headSha: sha };
const evidence = (result = '合格', head = sha) =>
  [
    '| 項目 | 内容 |',
    '| --- | --- |',
    `| head SHA | ${head} |`,
    `| 公開前必須結果 | ${result} |`,
    '',
    '| 項目 ID | 確認項目 | 区分 | 判定 |',
    '| --- | --- | --- | --- |',
    '| X-11 | 実機 GitHub Actions（成功・失敗・再実行・レポート統合） | 必須 | 合格 |',
  ].join('\n');
const memo = (value: string, result = '合格') =>
  [
    '### 差分検証メモ',
    '| 項目 | 内容 |',
    '| --- | --- |',
    '| 影響範囲と選定理由 | 運用文書 |',
    `| 公開前必須結果 | ${result} |`,
    `| 確認結果・証跡リンク | ${value} |`,
    '| 未検証の必須項目と理由 | なし |',
    '| 公開前判定 | 公開可能 |',
  ].join('\n');
function check(body: string) {
  const parsed = parseCanonicalPrMemo(body, repo);
  return parsed.ok ? validateCanonicalMemoContent(parsed).ok : false;
}
describe('release evidence contract', () => {
  it('accepts a post-release-only table with a note column without throwing', () => {
    const table = [
      '#### 未検証の必須項目と理由',
      '',
      '| 対象・観点・項目 ID | 区分 | 未検証の理由 | PR レビュー可否と公開への影響 | 備考 |',
      '| --- | --- | --- | --- | --- |',
      '| 公開環境（配信版）・観点 18・X-14 | 公開時必須 | 公開前必須はすべて充足し、デプロイ後の確認待ちのみ | PR レビュー可。公開前判定は公開可能 | 配信後に追記 |',
    ].join('\n');
    expect(verifyEvidenceCommentBody(table).ok).toBe(true);
  });
  it('requires an explicit result and evidence for release', () => {
    expect(check(memo('ローカル'))).toBe(true);
    expect(check(memo('公開保留中の非配信を確認し、合格'))).toBe(true);
    for (const result of ['不合格', '未実行', '', '合格予定', '合格ではない'])
      expect(check(memo('ローカル', result)), result).toBe(false);
    for (const text of [
      'Found 3 errors',
      'リンク切れ 3 件',
      'pnpm test は未実行',
      '未実施',
      '実施予定',
      'ローカル Found 3 errors',
    ]) {
      expect(check(memo(text)), text).toBe(false);
      expect(verifyEvidenceCommentBody(`${evidence()}\n${text}`).ok, text).toBe(
        false,
      );
    }
    for (const text of ['未検証項目: なし', '失敗したテストはありません。']) {
      expect(verifyEvidenceCommentBody(text).ok, text).toBe(true);
      expect(check(memo(text)), text).toBe(true);
    }
  });
  it.each([
    '公開前判定 | 公開保留 |',
    '| <strong>公開前判定</strong> | 公開保留 |',
    '| 公開前判定 | 公開保留',
    '| **公開前判定** | 公開保留 |',
    '| 公開\u200b前判定 | 公開保留 |',
    '| 公開前必須結果 | 不合格',
  ])('rejects ambiguous rows %s', (row) => {
    expect(check(`${memo('ローカル')}\n${row}`)).toBe(false);
  });
  it('reads the result column of the published examples independently of instructional text', () => {
    const tables = readFileSync(
      'docs/curriculum-verification-matrix.md',
      'utf8',
    ).split(/\r?\n\r?\n/);
    const matrix = tables.find((table) =>
      table.startsWith('| 項目 ID | 確認項目 | 区分 |'),
    );
    const example = tables.find((table) =>
      table.includes('| 公開前判定と配信後確認 |'),
    );
    if (!matrix || !example)
      throw new Error('検証マトリクスまたは記入例がありません');
    expect(matrix).toContain('| X-11 |');
    expect(example).toContain('配信済み・未検証');
    expect(verifyEvidenceCommentBody(example).ok).toBe(true);
    expect(verifyEvidenceCommentBody(matrix).ok).toBe(false);
    const passed = matrix.replaceAll('| 未検証 |', '| 合格 |');
    expect(verifyEvidenceCommentBody(passed).ok).toBe(true);
    const pendingPostDeploy = passed.replace(
      /(\| X-14 .*?\| )合格 \|/,
      '$1未検証 |',
    );
    expect(pendingPostDeploy).not.toBe(passed);
    expect(verifyEvidenceCommentBody(pendingPostDeploy).ok).toBe(true);
    expect(
      verifyEvidenceCommentBody(passed.replace('| 合格 |', '| 不合格 |')).ok,
    ).toBe(false);
  });
  it.each([
    'Found 3 errors',
    '未実行',
    'リンク切れ 3 件',
    '未実施',
    '終了コード 1',
    '1,003 errors',
  ])('rejects contradictory results in evidence rows: %s', (result) => {
    const row = `| リポジトリ全体 | X-01 | 実行確認 | pnpm check: ${result} | 合格 | EV-1001 |`;
    expect(verifyEvidenceCommentBody([evidence(), '', row].join('\n')).ok).toBe(
      false,
    );
    expect(
      verifyEvidenceCommentBody(
        evidence().replace('必須 | 合格', `必須 | ${result}`),
      ).ok,
    ).toBe(false);
    expect(check(memo(result))).toBe(false);
  });
  it('checks PR and revision on both delivery and preview', () => {
    const commentRefs = [{ kind: 'comment' as const, commentId: 12, repo }];
    const runRefs = [{ kind: 'run' as const, runId: 13, repo }];
    const owners = ['owner'];
    for (const [body, number, success] of [
      [evidence(), 81, true],
      [evidence(), 82, false],
      [evidence().split('\n\n')[0], 81, false],
      [`${evidence()}\n公開前判定 | 公開保留 |`, 81, false],
      [`${evidence()}\n| <strong>公開前判定</strong> | 公開保留 |`, 81, false],
      [evidence('不合格'), 81, false],
      [evidence('合格', 'b'.repeat(40)), 81, false],
      ['Found 3 errors', 81, false],
      [`${evidence()}\n| 公開前必須結果 | 不合格 |`, 81, false],
    ] as const) {
      const comment = {
        exists: true,
        body,
        issue_url: `https://api.github.com/repos/${repo}/issues/${number}`,
        author: 'owner',
        user: { login: 'owner' },
        editor: null,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        createdAt: '2026-12-01T00:00:00Z',
        edits: [],
        lastEditedAt: null,
        editsTotalCount: 0,
      };
      const gate = verifyReferencedEvidence(commentRefs, {
        ...contract,
        owners,
        mergedMs: Date.parse('2026-12-02T00:00:00Z'),
        commentsById: new Map([[12, comment]]),
        runsById: new Map(),
      });
      const guide = verifyPrEvidenceReferences({
        ...contract,
        evidenceRefs: commentRefs,
        repoFullName: repo,
        releaseOwners: owners,
        ghFn: () => comment,
      });
      expect([gate.ok, guide.status === 'verified'], body).toEqual([
        success,
        success,
      ]);
    }
    for (const [head_sha, number, success] of [
      [sha, 81, true],
      ['b'.repeat(40), 81, false],
      [sha, 82, false],
      [sha, null, false],
    ] as const) {
      const run = {
        exists: true,
        status: 'completed',
        conclusion: 'success',
        head_sha,
        pull_requests: number ? [{ number }] : [],
      };
      const gate = verifyReferencedEvidence(runRefs, {
        ...contract,
        owners,
        mergedMs: 1,
        commentsById: new Map(),
        runsById: new Map([[13, run]]),
      });
      const guide = verifyPrEvidenceReferences({
        ...contract,
        evidenceRefs: runRefs,
        repoFullName: repo,
        releaseOwners: owners,
        ghFn: () => run,
      });
      expect([gate.ok, guide.status === 'verified']).toEqual([
        success,
        success,
      ]);
    }
  });
});
