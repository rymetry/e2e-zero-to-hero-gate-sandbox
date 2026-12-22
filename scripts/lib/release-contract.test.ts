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
    expect(verifyEvidenceCommentBody(`${evidence()}\n${table}`)).toEqual({
      ok: true,
      reason: 'OK',
    });
  });
  it.each([
    '[公開前判定](https://github.com/owner/site/blob/main/docs/release-checklist.md)',
    '**[公開前判定][guide]**',
    '[公開前判定]',
    '公開前&#21028;定',
    '公開前&#x5224;定',
    '<b>公開前</b>判定',
    '[公開前](https://example.org)判定',
    '[公開前](https://example.org)[判定](https://example.org/2)',
    '[公開前判定](https://example.org/ref(1))',
  ])(
    'never skips a decorated decision label in a PR or an evidence comment (%s)',
    (label) => {
      const row = `| ${label} | 公開保留 |`;
      const suffix = '\n\n[guide]: https://example.org';
      expect(
        verifyEvidenceCommentBody(
          evidence().replace(
            '| 公開前必須結果 | 合格 |',
            `| 公開前必須結果 | 合格 |\n${row}`,
          ) + suffix,
        ),
      ).toEqual({
        ok: false,
        reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
      });
      expect(check(`${memo('pnpm check 合格')}\n${row}${suffix}`)).toBe(false);
    },
  );

  it.each([
    '**差分検証メモ**',
    '差分検証&#12513;モ',
    '[差分検証メモ](https://example.org)',
    '差分検証<em>メモ</em>',
  ])('does not authorize an ambiguous memo heading (%s)', (label) => {
    const normal = memo('pnpm check 合格');
    const decorated = normal.replace('### 差分検証メモ', `### ${label}`);
    const held = decorated.replace('公開可能', '公開保留');
    expect(check(decorated)).toBe(false);
    expect(check(`${normal}\n\n## 参考\n\n${held}`)).toBe(false);
    expect(check(`${held}\n\n${normal}`)).toBe(false);
    expect(check(`${normal}\n\n\`\`\`markdown\n${held}\n\`\`\``)).toBe(true);
  });

  it('requires an explicit result and evidence for release', () => {
    expect(check(memo('ローカル'))).toBe(true);
    expect(check(memo('公開保留中の非配信を確認し、合格'))).toBe(true);
    for (const result of ['不合格', '未実行', '', '合格予定', '合格ではない'])
      expect(check(memo('ローカル', result)), result).toBe(false);
    expect(check(memo(''))).toBe(false);
    expect(check(memo('ローカル', '未検証'))).toBe(false);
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
  it('requires a structured result even when the comment includes the published examples', () => {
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
    for (const detail of [example, matrix]) {
      expect(verifyEvidenceCommentBody(detail)).toEqual({
        ok: false,
        reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
      });
      expect(verifyEvidenceCommentBody(`${evidence()}\n${detail}`)).toEqual({
        ok: true,
        reason: 'OK',
      });
      expect(
        verifyEvidenceCommentBody(`${evidence('未検証')}\n${detail}`),
      ).toEqual({
        ok: false,
        reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
      });
    }
  });
  it.each([
    'Found 3 errors',
    '未実行',
    'リンク切れ 3 件',
    '未実施',
    '終了コード 1',
    '1,003 errors',
    'pnpm test は未実行',
    '実施予定',
    '未検証項目: なし',
    '失敗したテストはありません。',
  ])(
    'leaves the decision to the aggregate when the evidence mentions %s',
    (text) => {
      const row = `| リポジトリ全体 | X-01 | 実行確認 | pnpm check: ${text} | 合格 | EV-1001 |`;
      expect(
        verifyEvidenceCommentBody([evidence(), text, row].join('\n')),
      ).toEqual({ ok: true, reason: 'OK' });
      expect(
        verifyEvidenceCommentBody([evidence('不合格'), text, row].join('\n')),
      ).toEqual({
        ok: false,
        reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
      });
      expect(check(memo(text))).toBe(true);
      expect(check(memo(text, '不合格'))).toBe(false);
    },
  );
  it('checks PR and revision on both delivery and preview', () => {
    const commentRefs = [{ kind: 'comment' as const, commentId: 12, repo }];
    const runRefs = [{ kind: 'run' as const, runId: 13, repo }];
    const owners = ['owner'];
    const table = evidence().split('\n\n')[0];
    for (const [body, number, success, problemLine] of [
      [evidence(), 81, true],
      [evidence(), 82, false],
      [table, 81, true],
      [`${table}\n| 検証時の head SHA | ${'b'.repeat(40)} |`, 81, false, 5],
      [`${table}\n| 検証時の head SHA | ${sha} |`, 81, true],
      [`${table}\n| 公開前必須結果の要約 | 全テスト不合格 |`, 81, false, 5],
      [
        `${table}\n| 公開前判定の再確認 | 再判定の結果は公開保留 |`,
        81,
        false,
        5,
      ],
      [`${table}\n| 公開前必須結果の要約 | 全テスト合格 |`, 81, true],
      [`${table}\n| head SHA の再確認 | aaaaaaa |`, 81, false, 5],
      [`${table}\n| 公開前判定の要約 | 公開可能ではありません |`, 81, false, 5],
      [`${table}\n| 公開前必須結果の要約 | 全テスト不*合格* |`, 81, false, 5],
      [
        `${table}\n| 公開前必須結果の要約 | 全テスト合格、未検証なし |`,
        81,
        true,
      ],
      [
        `${table}\n| 公開前必須結果の説明 | 修正前に不合格でした。修正後は合格です。 |`,
        81,
        true,
      ],
      [`${table}\n| 公開前必須結果の訂正 | → 不合格 |`, 81, false, 5],
      [`説明\r\n\r\n${table}\n訂正後の公開前判定 | 「公開保留」`, 81, false, 7],
      [`${evidence()}\n修正前に失敗し修正後に成功`, 81, true],
      [`${evidence()}\n| 公開前判定 | 公開可能 |`, 81, true],
      [`${evidence()}\n| 公開前判定 | 公開保留 |`, 81, false],
      [`${evidence()}\n| 公開前判定 | 公開可能（仮） |`, 81, false],
      [evidence('未検証'), 81, false, 4],
      [`${evidence()}\n公開前判定 | 公開保留 |`, 81, false],
      [`${evidence()}\n| <strong>公開前判定</strong> | 公開保留 |`, 81, false],
      [evidence('不合格'), 81, false],
      [evidence('合格', 'b'.repeat(40)), 81, false, 3],
      [`証跡\n\n${evidence('合格', 'b'.repeat(40))}`, 81, false, 5],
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
      if (problemLine) {
        const location = `#issuecomment-12 の ${problemLine} 行目`;
        expect(gate).toMatchObject({
          reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
          detail: expect.stringContaining(location),
        });
        expect(guide).toEqual({
          status: 'invalid',
          reasons: [expect.stringContaining(location)],
        });
      }
    }
    const ci = {
      exists: true,
      status: 'completed',
      conclusion: 'success',
      path: '.github/workflows/ci.yml',
      event: 'pull_request',
      repository: { full_name: repo },
      head_sha: sha,
      pull_requests: [],
    };
    for (const [change, reason] of [
      [{}, 'OK'],
      [{ event: 'workflow_dispatch' }, 'OK'],
      [{ repository: undefined }, 'EVIDENCE_RUN_TARGET_MISMATCH'],
      [{ repository: {} }, 'EVIDENCE_RUN_TARGET_MISMATCH'],
      [
        { repository: { full_name: 'other/repo' } },
        'EVIDENCE_RUN_TARGET_MISMATCH',
      ],
      [{ head_sha: 'b'.repeat(40) }, 'EVIDENCE_RUN_TARGET_MISMATCH'],
      [{ path: '.github/workflows/other.yml' }, 'EVIDENCE_RUN_TARGET_MISMATCH'],
      [{ event: 'push' }, 'EVIDENCE_RUN_TARGET_MISMATCH'],
      [{ event: 'pull_request_target' }, 'EVIDENCE_RUN_TARGET_MISMATCH'],
      [{ status: 'queued' }, 'EVIDENCE_RUN_NOT_SUCCESS'],
      [{ conclusion: 'failure' }, 'EVIDENCE_RUN_NOT_SUCCESS'],
    ] as const) {
      const run = { ...ci, ...change };
      const success = reason === 'OK';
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
      expect(gate.reason, JSON.stringify(change)).toBe(reason);
      expect([gate.ok, guide.status === 'verified']).toEqual([
        success,
        success,
      ]);
    }
  });
});
