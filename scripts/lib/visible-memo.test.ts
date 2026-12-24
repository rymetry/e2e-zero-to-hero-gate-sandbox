import { describe, expect, it } from 'vitest';
import {
  evaluateMemoForRelease,
  isPlaceholderText,
  parseCanonicalPrMemo,
  verifyEvidenceCommentBody,
} from './release-shared.mjs';

const repo = 'owner/site';
const expected = {
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  holdEventId: 'CE_2',
};
const proof = [
  '| 項目 | 内容 |',
  '| --- | --- |',
  `| head SHA | ${expected.headSha} |`,
  '| 公開前必須結果 | 合格 |',
].join('\n');
const memo = (evidence = 'pnpm test 成功') =>
  [
    '### 差分検証メモ',
    '',
    proof,
    `| 前回配信 SHA | ${'c'.repeat(40)} |`,
    `| base SHA | ${expected.baseSha} |`,
    `| 保留解除基準 | ${expected.holdEventId} |`,
    '| 影響範囲と選定理由 | 文書のみ |',
    `| 確認結果・証跡リンク | ${evidence} |`,
    '| 未検証の必須項目と理由 | なし |',
    '| 公開前判定 | 公開可能 |',
  ].join('\n');
const check = (body: string) =>
  evaluateMemoForRelease(parseCanonicalPrMemo(body, repo), expected);
const invalidProof = {
  ok: false,
  reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
};
const ok = { ok: true, reason: 'OK' };

describe('visible release records', () => {
  it.each([
    '`git rev-parse HEAD | cut -c1-40` で head SHA を確認',
    'head SHA | 以下に説明する',
    '## 差分検証メモの書き方',
    '| head SHA の一致 | 合格 |',
    '| head SHA 以降の追加コミット | - | 差分確認 | なし | 合格 | EV-0004 |',
    '| 公開前必須の全観点（結果の集計） | X-01 | 合格 |',
    '| PR 本文の `公開前判定` 欄 | - | 確認 |',
    '<Callout>',
    '<p align="center">\n<img src="image">',
    '<video>\n<source src="demo">',
  ])(
    'keeps unrelated prose and tables separate from the record (%s)',
    (line) => {
      expect(check(`${line}\n\n${memo()}`)).toEqual(ok);
      expect(check(`${memo()}\n\n## 参考\n\n${line}`)).toEqual(ok);
      expect(verifyEvidenceCommentBody(`${proof}\n\n${line}`)).toEqual(ok);
      expect(verifyEvidenceCommentBody(`${line}\n\n${proof}`)).toEqual(ok);
    },
  );

  it.each([
    `head SHA | ${'d'.repeat(40)}`,
    '公開前判定 | 公開保留',
    '項目 | 内容\n--- | ---\nhead SHA | 別の値',
  ])('rejects a competing record without outer pipes (%s)', (line) => {
    expect(check(`${memo()}\n\n${line}`)).toEqual({
      ok: false,
      reason: 'DUPLICATE_MEMO_ROW',
    });
    expect(verifyEvidenceCommentBody(`${proof}\n\n${line}`)).toEqual(
      invalidProof,
    );
  });

  it.each([
    '公開前判定（訂正） | 公開保留',
    '\\| 公開前判定 | 公開保留 |',
    '| 公開前必須結果（訂正） | 不合格 |',
    '追記\n訂正した公開前必須結果 | 不合格',
    '##　追記\n公開前判定の訂正 | 公開保留',
    '| --- | --- |\n| head SHA（訂正） | 旧版 |',
    `| head SHA の訂正 | ${'d'.repeat(40)} |`,
    '| head SHA の確認方法 | GitHub Actions run 123456 対象 1234567 |',
    '| head SHA の再確認 | GitHub Actions run 123456abc |',
    '| head SHA の再確認 | 1234567 |',
    '| head SHA の確認方法 | run 123456 の対象は aaaaaaa です |',
    '| 公開前必須結果の要約 | pnpm check 合格、pnpm test 合格ではありません、pnpm build 合格 |',
    '| 公開前必須結果の要約 | 全テスト合格（1件不合格） |',
    '| 公開前必須結果の要約 | 未合格 |',
    '| head SHA の再確認 | aaaaaaa |',
    '| head SHA の再確認 | 検証対象は aaaaaaa です |',
    '| head SHA の確認 | 対象は `baba` |',
    '| head SHA の要約 | bbb**bbbb** |',
    '| 公開前判定の要約 | 公開可能ではありません |',
    '| 公開前必須結果の要約 | 合格ではありません |',
    '| 公開前必須結果の要約 | 全テスト不*合格* |',
    '| 公開前必須結果の要約 | 全テスト不_合格_ |',
    '| 公開前判定の再確認 | 公*開*保留 |',
    '| 公開前判定の再確認 | 公開可能を取り消します |',
    '| 公開前必須結果の説明 | 修正前は合格でした。修正後は不合格です。 |',
    '| 公開前必須結果の説明 | 修正前に不合格でした。修正後は合格ではありません。 |',
    '| 公開前必須結果の要約 | 未検証なしとは言えません |',
    '| 公開前必須結果の要約 | 合格ではありません。別件は合格 |',
    '| 公開前必須結果の要約 | 全テスト合格、未検証あり |',
    '| 公開前必須結果の要約 | 全テスト不合格 |',
    '| 公開前必須結果の要約 | pnpm check 不合格、pnpm test 合格 |',
    '| 公開前判定の再確認 | 再判定の結果は公開保留 |',
    '| 公開前必須結果の再確認 | 再実行の結果は不合格です |',
    '| 公開前必須結果の要約 | 全テスト未検証です |',
    '| 公開前必須結果の要約 | 1件不合格、ほかは合格 |',
    '| 公開前判定の説明 | 前回は公開可能、今回は公開保留です |',
    '| 公開前必須結果の説明 | 修正前に不合格となり、修正後も不合格 |',
    '| 公開前必須結果の確認 | 確認結果は公開保留です |',
    `| head SHA の再確認 | 検証対象は ${expected.baseSha} です |`,
    '| 公開前必須結果の訂正 | → 不合格 |',
    '| 公開前判定の訂正結果 | 判定結果は「公開保留」です |',
    '| 公開前必須結果の訂正内容 | 再実行の結果は未検証です |',
    '| 公開前判定の再確認 | 前回は公開可能、今回は「公開保留」 |',
    '| 公開前判定の再確認 | 再確認の結果は`公開保留` |',
    '| 公開前必須結果の再確認 | 再確認の結果は**不合格** |',
    '| 公開前判定の再確認 | 公開保留（調査中） |',
    '| 変更後の公開前判定 | → 「公開保留」 |',
    '| 再判定後の公開前判定 | 修正後は「公開保留」 |',
    '訂正後の公開前判定 | 「公開保留」',
    '  | **訂正後の公開前判定** | ⇨ **公開保留** |',
    '追記\n公開前必須結果の訂正 | &#x2192; `未検証`',
    '\\| 訂正後の公開前判定 | 「公開保留」 |',
    '公開前判定の訂正 | 再確認中',
    '    訂正後の公開前判定 | 公開保留',
    '    - 訂正後の公開前判定 | 「公開保留」',
    '    > 訂正後の公開前判定 | 「公開保留」',
    '> > | 公開前判定 | 公開保留 |',
    '- > | 公開前必須結果 | 不合格 |',
    '    補足 | 確認\n訂正後の公開前判定 | 「公開保留」',
    '    公開前判定の再確認 | 再確認の結果は「公開保留」',
    '<div>\n公開前必須結果の再確認 | 再確認の結果は「不合格」\n</div>',
    '<div>\n公開前必須結果の訂正 | → 不合格\n</div>',
    `| 検証時の head SHA | ${expected.baseSha} |`,
    `| 検証時の head SHA | ${expected.headSha.slice(0, 39)} |`,
    `| 検証時の head SHA（確認用） | ${expected.headSha.slice(0, 39)} |`,
    `| 検証時の head SHA | ${expected.headSha} | ${expected.baseSha} |`,
    `| 検証時の head SHA | b<!-- 注 -->${expected.headSha.slice(1)} |`,
    `| 検証時の head SHA | ${expected.baseSha} <!-- 注 --> |`,
    `| 検証時の head SHA | ${expected.headSha} <!-- 注 --> | ${expected.baseSha} |`,
    `| head SHA: | ${expected.headSha} |`,
    `| head SHA（訂正） | ${expected.headSha} |`,
    `| head SHA（短縮） | ${expected.headSha.slice(0, 7)} |`,
    '| 検証時の head SHA | 不明 |',
    `| head SHA | ${expected.headSha} |`,
  ])('rejects conflicting rows in the same rendered table (%s)', (row) => {
    expect(check(`${memo()}\n${row}`)).toEqual({
      ok: false,
      reason: 'DUPLICATE_MEMO_ROW',
    });
    expect(verifyEvidenceCommentBody(`${proof}\n${row}`)).toEqual(invalidProof);
  });

  it.each([
    '<details>\n<summary>テスト | 補足</summary>\n</details>',
    '   <DIV class="note">\n例 | 補足\n</DIV>',
    '    補足 | 確認',
    '\t補足 | 確認',
  ])('ends the memo table before a separate block (%j)', (block) => {
    expect(check(`${memo()}\n${block}`)).toEqual(ok);
    expect(check(`${memo()}\n${block}\n\n| 公開前判定 | 公開保留 |`)).toEqual({
      ok: false,
      reason: 'DUPLICATE_MEMO_ROW',
    });
  });

  it.each([
    '   補足 | 確認',
    '<em>補足 | 確認</em>',
    '<divx>例 | 補足</divx>',
    '<pre/>\n例 | 補足',
    '</script>\n例 | 補足',
  ])('keeps an extra inline row in the memo table (%s)', (extra) => {
    expect(check(`${memo()}\n${extra}`)).toEqual({
      ok: false,
      reason: 'DUPLICATE_MEMO_ROW',
    });
  });

  it.each([
    `| 検証時の head SHA | ${expected.headSha} |`,
    `| 検証時の head SHA | ${expected.headSha} <!-- 注 --> |`,
    `| 検証時の head SHA | <!-- 注 --> \`${expected.headSha}\` |`,
    `| PR 本文の head SHA | \`${expected.headSha}\` |`,
  ])(
    'accepts a matching SHA note on either side of the head row (%s)',
    (note) => {
      const before = proof.replace('| head SHA', `${note}\n| head SHA`);
      expect(verifyEvidenceCommentBody(before)).toEqual(ok);
      expect(verifyEvidenceCommentBody(`${proof}\n${note}`)).toEqual(ok);
      expect(
        verifyEvidenceCommentBody(proof.replace(/^\| head SHA.*$/m, note)),
      ).toEqual(invalidProof);
    },
  );

  it.each(['', '## 参考', '> 引用', '- 補足', '---'])(
    'keeps a separate block outside the release table after %j',
    (separator) => {
      const extra = `\n${separator}\n公開前判定の説明 | 文書`;
      expect(check(memo() + extra)).toEqual(ok);
      expect(verifyEvidenceCommentBody(proof + extra)).toEqual(ok);
    },
  );

  it.each([
    '| 公開前必須の全観点（結果の集計） | X-01 | 合格 |',
    '| head SHA の一致 | 合格 |',
    '| 公開前判定と配信後確認 | 本文を参照 |',
    '| 公開前必須結果の確認方法 | 本文を参照 |',
    '| 公開前必須結果の要約 | 3項目すべて：合格 |',
    '| 公開前必須結果の要約 | pnpm check 失敗、pnpm test 合格 |',
    '| 公開前必須結果の実行内容 | pnpm check、pnpm test、pnpm build は全て**合格** |',
    '| 公開前必須結果の説明 | 修正前に不合格でした。修正後は合格です。 |',
    '| 公開前必須結果の説明 | 更新前は未検証、更新後に成功しました。 |',
    '| 公開前判定の説明 | 変更前は公開保留でした。変更後は公開可能です。 |',
    '| 公開前必須結果の要約 | 全テスト合格、未検証なし |',
    '| 公開前必須結果の要約 | 全テスト合格、未検証なし。 |',
    '| head SHA の確認方法 | GitHub Actions run 123456 |',
    '| head SHA の確認方法 | GitHub Actions run #123456 succeeded |',
    '| head SHA の確認方法 | GitHub Actions の run 123456 の詳細画面を確認 |',
    '| 公開前必須結果の要約 | pnpm check 合格、pnpm test 合格、pnpm build 合格 |',
    '| 公開前必須結果の要約 | 全テスト合格（992件） |',
    '| 公開前必須結果の要約 | 全テスト合格（1,024件） |',
    '| 公開前必須結果の要約 | 全テスト合格 |',
    '| 公開前必須結果の実行内容 | pnpm check、pnpm test、pnpm build は全て合格 |',
    '| 公開前判定の確認方法 | 必須結果が合格した場合に公開可能 |',
    '| 公開前必須結果の訂正方法 | 本文を参照 |',
    '| 公開前必須結果の説明 | 修正前に不合格となり、修正後に成功 |',
    '| 公開前必須結果の説明 | 更新前は未検証。更新後は合格。 |',
    '| 公開前判定の説明 | 変更前は公開保留、変更後は公開可能 |',
    '| 判定メモ | 修正前に失敗、修正後に成功 |',
    '| - | 公開前判定 |',
    '| 再確認 | 公開前必須結果の訂正例は「不合格」です |',
    '| PR 本文の `公開前判定` 欄 | - | 確認 |',
  ])('accepts supporting rows within the evidence table (%s)', (detail) => {
    expect(verifyEvidenceCommentBody(`${proof}\n${detail}`)).toEqual(ok);
  });

  it.each(['文書のみ', 'pnpm test 成功', 'なし'])(
    'keeps an inline comment opener within its note cell (%s)',
    (value) => {
      const body = memo().replace(value, 'テンプレートの <!-- を消した');
      expect(check(body)).toEqual(ok);
      expect(check(`${body}\n| 公開前判定 | 公開保留 |`)).toEqual({
        ok: false,
        reason: 'DUPLICATE_MEMO_ROW',
      });
    },
  );

  it('rejects an extra plain row and hidden columns even in a free text field', () => {
    expect(check(`${memo()}\n| 備考 | 追記 |`)).toEqual({
      ok: false,
      reason: 'DUPLICATE_MEMO_ROW',
    });
    expect(check(memo('結果 <!-- 例 | 追加 --> 成功'))).toEqual({
      ok: false,
      reason: 'INVALID_MEMO_TABLE',
    });
    expect(check(memo('結果 <!-- 例 \\| 追加 --> 成功'))).toEqual(ok);
  });

  it.each([
    '<details><summary>取消済み</summary> 古い記録です。',
    '前回の記録です。<details>',
    '<details>取消済み',
    '<details/>',
  ])('rejects a record in a disclosure with inline text (%s)', (start) => {
    const wrap = (body: string) => `${start}\n\n${body}\n\n</details>`;
    expect(check(wrap(memo()))).toEqual({
      ok: false,
      reason: 'INVALID_MEMO_TABLE',
    });
    expect(verifyEvidenceCommentBody(wrap(proof))).toEqual(invalidProof);
    expect(check(`${wrap('前回の記録')}\n\n${memo()}`)).toEqual(ok);
  });

  it.each(['\r', '\n', '\r\n'])(
    'does not hide a competing decision across %j line breaks',
    (nl) => {
      const cancel = '| 公開前判定 | 公開保留 |';
      for (const extra of [cancel, `手順 <!--\n\n${cancel}\n\n-->`]) {
        const append = (body: string) =>
          `${body}\n\n${extra}`.replaceAll('\n', nl);
        expect(check(append(memo()))).toMatchObject({ ok: false });
        expect(verifyEvidenceCommentBody(append(proof))).toEqual(invalidProof);
      }
      expect(check(memo().replaceAll('\n', nl))).toEqual(ok);
    },
  );

  it.each(['#77', 'owner/site#77', 'GH-77'])(
    'rejects an unverified issue reference in evidence (%s)',
    (ref) => {
      expect(check(memo(`pnpm test 成功 ${ref}`))).toEqual({
        ok: false,
        reason: 'EVIDENCE_REFERENCE_INVALID',
      });
      const log = `pnpm test のログ \`${ref}\` が表示された`;
      expect(check(memo(log))).toEqual(ok);
      expect(check(memo(`${log} ${ref}`))).toEqual({
        ok: false,
        reason: 'EVIDENCE_REFERENCE_INVALID',
      });
      expect(check(memo(`${log} [詳細](https://example.org)`))).toEqual({
        ok: false,
        reason: 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE',
      });
      expect(check(`${memo()}\n\n## 参考\n\n${ref}`)).toEqual(ok);
    },
  );

  it.each([
    ['<![CDATA[', ']]>'],
    ['<?example', '?>'],
    ['<!DOCTYPE', '>'],
    ['<div></div>', ''],
    ['<hr>', ''],
  ])('does not authorize a raw HTML block starting with %s', (start, end) => {
    const wrap = (text: string) => [start, text, end].join('\n');
    expect(check(wrap(memo()))).toMatchObject({ ok: false });
    expect(verifyEvidenceCommentBody(wrap(proof))).toEqual(invalidProof);
    expect(check([start, end, '', memo()].join('\n'))).toEqual(ok);
  });

  it.each([
    '| <!-- 公開前判定 | 公開保留 --> |',
    '| <!--公開前判定 | 公開保留 | -->',
    '| <!-- | 公開前判定 | 公開保留 | --> |',
  ])('checks labels in source cells before removing comments (%s)', (row) => {
    const extra = `\n\n## 参考\n\n| 項目 | 内容 |\n| --- | --- |\n${row}`;
    expect(check(memo() + extra)).toMatchObject({ ok: false });
    expect(verifyEvidenceCommentBody(proof + extra)).toEqual(invalidProof);
  });

  it.each(['pull', 'issues'])(
    'matches the PR path in a %s comment URL',
    (kind) => {
      const checkPath = (id: number) =>
        evaluateMemoForRelease(
          parseCanonicalPrMemo(
            memo(`https://github.com/${repo}/${kind}/${id}#issuecomment-123`),
            repo,
            7,
          ),
          expected,
        );
      expect(checkPath(99)).toEqual({
        ok: false,
        reason: 'EVIDENCE_REFERENCE_INVALID',
      });
      expect(checkPath(7)).toEqual(ok);
    },
  );

  const run = 'https://github.com/owner/site/actions/runs/123';
  it.each([
    `[CI](${run}/../456)`,
    `[CI](${run}/%2e%2e/456)`,
    `[CI](${run}。)`,
    `[CI](${run}.)`,
    `<a href="${run}。">CI</a>`,
    `![CI](${run})`,
    `[CI](${run}/broken)`,
    '~~pnpm test~~ + ~~pnpm check~~',
  ])(
    'does not authorize a different destination or a missing result (%s)',
    (value) => {
      expect(check(memo(value))).toMatchObject({ ok: false });
    },
  );

  it.each([
    `[CI](<${run}>) [PASS]`,
    `[PASS] [CI](<${run}>)`,
    `[CI]( ${run} )`,
    `[CI]( <${run}> )`,
    `[CI](${run}/job/456#step:1:2)`,
    `[CI](${run}/attempts/1)`,
    `${run}。再確認済み`,
  ])('checks the full run destination in %s', (value) => {
    expect(check(memo(value))).toEqual(ok);
    expect(parseCanonicalPrMemo(memo(value), repo)).toMatchObject({
      memo: { evidenceRefs: [{ kind: 'run', runId: 123, repo }] },
    });
  });

  it.each([
    `（記録参照） | ${run}`,
    '結果 | #issuecomment-123',
    `[](${run})`,
    `[&nbsp;](${run})`,
    `![](${run})`,
  ])('does not use a reference with no visible link (%s)', (value) => {
    expect(check(memo(value))).toMatchObject({ ok: false });
    expect(check(memo(`結果 \\| [CI](${run})`))).toEqual(ok);
  });

  it.each([
    ['<pre><code>', '</code></pre>'],
    ['<del>\n', '\n</del>'],
    ['<S class="old">\n', '\n</S>'],
    ['<details><summary>例</summary>\n', '\n</details>'],
    ['<pre>', ''],
    ['<div title="', '"></div>'],
    ['<pre\n class="example">', '</pre>'],
    ['<del>\n<!-- </del> -->\n', '\n</del>'],
  ])('does not authorize a record inside %s', (start, end) => {
    const wrap = (text: string) => `${start}\n${text}\n${end}`;
    expect(check(wrap(memo()))).toEqual({
      ok: false,
      reason: 'INVALID_MEMO_TABLE',
    });
    expect(verifyEvidenceCommentBody(wrap(proof))).toEqual(invalidProof);
  });

  it.each([
    ['- ', '```'],
    ['1. ', '~~~'],
  ])('ignores examples in a list item starting with %s%s', (marker, fence) => {
    const indent = ' '.repeat(marker.length);
    const wrap = (text: string) =>
      `${marker}${fence}markdown\n${text.replace(/^/gm, indent)}\n${indent}  ${fence}`;
    expect(check(wrap(memo()))).toEqual({
      ok: false,
      reason: 'MISSING_MEMO_SECTION',
    });
    expect(verifyEvidenceCommentBody(wrap(proof))).toEqual({
      ok: false,
      reason: 'EVIDENCE_COMMENT_EMPTY',
    });
    expect(check(`${wrap(memo())}\n\n${memo()}`)).toEqual(ok);
    expect(verifyEvidenceCommentBody(`${wrap(proof)}\n\n${proof}`)).toEqual(ok);
  });

  it('does not hide a cancellation outside a fenced list item', () => {
    const row = '\n\n- ~~~\n  例\n| 公開前判定 | 公開保留 |';
    expect(check(memo() + row)).toEqual({
      ok: false,
      reason: 'DUPLICATE_MEMO_ROW',
    });
    expect(verifyEvidenceCommentBody(proof + row)).toEqual(invalidProof);
  });

  it('requires a two-column evidence table in a comment', () => {
    const rows = proof.split('\n').slice(2).join('\n');
    for (const raw of [
      rows,
      `引用：\n${rows}`,
      `| --- | --- |\n${rows}`,
      `| 項目 | 内容 |\n${rows}`,
      `| 項目 | 内容 | 例 |\n| --- | --- |\n${rows}`,
      proof.replace('\n| 公開前必須結果', '\n\n| 公開前必須結果'),
    ]) {
      expect(verifyEvidenceCommentBody(raw), raw).toEqual(invalidProof);
    }
    expect(verifyEvidenceCommentBody(proof)).toEqual(ok);
    expect(
      verifyEvidenceCommentBody(proof.replace('内容', '記入内容')),
    ).toEqual(ok);
  });

  it.each([
    '~~pnpm test 成功~~',
    '~合格~',
    '~~pnpm test ~/repo の結果~~',
    '~~pnpm test `~~` の結果~~',
    '~~pnpm test `~~path` の結果~~',
    '~~pnpm test `~/repo` の結果~~',
    '~~一度目~~ ~~二度目 ~/repo~~',
    '<del>pnpm test 成功</del>',
    '<s>確認済み</s>',
    '~~旧版~~ ~~再実行~~',
  ])('does not count withdrawn evidence alone (%s)', (value) => {
    expect(check(memo(value))).toEqual({
      ok: false,
      reason: 'EVIDENCE_MISSING',
    });
    expect(check(memo(`${value} pnpm test 成功`))).toEqual(ok);
  });

  it.each([
    'pnpm test exit 0 [PASS]',
    'pnpm test [PASS]: OK',
    'pnpm test 成功。`items[0]` の表示',
    'API の例 `[1,2]` を確認',
    '`~~取消の例~~`',
  ])('accepts a local note containing punctuation (%s)', (value) => {
    expect(check(memo(value))).toEqual(ok);
  });

  it.each(['> ', '- ', '1. ', '  > - '])(
    'rejects nested reference definitions (%s)',
    (prefix) => {
      const body = `${memo('pnpm test [CI]')}\n\n## 参考\n\n${prefix}[CI]: https://github.com/owner/site/actions/runs/123`;
      expect(check(body)).toEqual({
        ok: false,
        reason: 'EVIDENCE_REFERENCE_INVALID',
      });
    },
  );

  it('keeps the original label when comparing inline code in definitions', () => {
    const text = memo('pnpm test exit 0 [実行 `unit`]');
    expect(check(`${text}\n\n[実行 \`e2e\`]: https://example.org`)).toEqual(ok);
    expect(check(`${text}\n\n[実行 \`UNIT\`]: https://example.org`)).toEqual({
      ok: false,
      reason: 'EVIDENCE_REFERENCE_INVALID',
    });
  });

  it('accepts a local status beside a direct run link while still checking both', () => {
    const text = memo(
      'pnpm test [PASS]、[CI](https://github.com/owner/site/actions/runs/123)',
    );
    expect(check(text)).toEqual(ok);
    expect(
      check(
        memo(
          '[CI](https://github.com/owner/site/actions/runs/123)、pnpm test [PASS]',
        ),
      ),
    ).toEqual(ok);
    expect(parseCanonicalPrMemo(text, repo)).toMatchObject({
      memo: { evidenceRefs: [{ kind: 'run', runId: 123, repo }] },
    });
    expect(check(`${text}\n\n[pass]: https://example.org`)).toEqual({
      ok: false,
      reason: 'EVIDENCE_REFERENCE_INVALID',
    });
  });

  it.each(['    ', '> ~~~', '> ```'])(
    'distinguishes a code example from a later cancellation (%s)',
    (start) => {
      const example = (body: string) =>
        '\n\n## 参考\n\n' +
        (start.trim()
          ? [start, body.replace(/^/gm, '> '), start].join('\n')
          : body.replace(/^/gm, start));
      const body = memo() + example(memo());
      const comment = proof + example(proof);
      expect(check(body)).toEqual(ok);
      expect(verifyEvidenceCommentBody(comment)).toEqual(ok);
      const cancel = '\n| 公開前判定 | 公開保留 |';
      expect(check(body + cancel)).toEqual({
        ok: false,
        reason: 'DUPLICATE_MEMO_ROW',
      });
      expect(verifyEvidenceCommentBody(comment + cancel)).toEqual(invalidProof);
      expect(check(`${memo()}\n\n${start}\n> 例${cancel}`)).toMatchObject({
        ok: false,
      });
    },
  );

  it.each([
    ['公開前判定', '公開可能', '公開<!--旧版-->可能'],
    ['公開前必須結果', '合格', '合<!--旧版-->格'],
    [
      'head SHA',
      expected.headSha,
      expected.headSha.replace(/^b/, 'b<!--旧版-->'),
    ],
    ['保留解除基準', expected.holdEventId, 'CE_<!--旧版-->2'],
  ])(
    'requires one literal machine value for %s',
    (label, value, fragmented) => {
      const replace = (body: string, next: string) =>
        body.replace(`| ${label} | ${value} |`, `| ${label} | ${next} |`);
      expect(check(replace(memo(), fragmented))).toEqual({
        ok: false,
        reason: 'INVALID_MEMO_TABLE',
      });
      for (const intact of [value, `\`${value}\``]) {
        expect(
          check(replace(memo(), `<!-- 記入例 --> ${intact} <!-- 説明 -->`)),
        ).toEqual(ok);
      }
      if (proof.includes(`| ${label} |`)) {
        expect(verifyEvidenceCommentBody(replace(proof, fragmented))).toEqual(
          invalidProof,
        );
      }
    },
  );

  it('keeps unrelated table comments separate from the release record', () => {
    const other =
      '\n\n## 参考\n\n| 状態 | 備考 |\n| --- | --- |\n| 例 | <!-- 手順 | 結果 --> 完了 |';
    expect(check(memo() + other)).toEqual(ok);
    expect(verifyEvidenceCommentBody(proof + other)).toEqual(ok);
  });

  it('does not synthesize a required label or heading by erasing comments', () => {
    for (const body of [
      memo().replace('差分検証メモ', '差分<!--旧-->検証メモ'),
      memo().replace('公開前判定', '公開<!--旧-->前判定'),
    ]) {
      expect(check(body)).toEqual({ ok: false, reason: 'INVALID_MEMO_TABLE' });
    }
    expect(
      verifyEvidenceCommentBody(proof.replace('head SHA', 'head <!--旧-->SHA')),
    ).toEqual(invalidProof);
  });

  it('requires the visible value and the source to belong to the same table cell', () => {
    const hidden = (text: string) =>
      text.replace('| 合格 |', '| <!-- 合格 | 不合格 -->合格 |');
    expect(check(hidden(memo()))).toMatchObject({ ok: false });
    expect(verifyEvidenceCommentBody(hidden(proof))).toEqual(invalidProof);
    expect(
      check(
        memo().replace(
          '| 公開可能 |',
          '| <!-- 公開保留 | 公開可能 --> 公開可能 |',
        ),
      ),
    ).toMatchObject({ ok: false });
    expect(
      check(
        memo().replace('| 合格 |', '| 合格 <!-- 選択肢は合格 / 不合格 --> |'),
      ),
    ).toEqual(ok);
    expect(
      check(memo().replace('| 公開可能 |', '| <!--\\|--> 公開可能 |')),
    ).toEqual(ok);
  });

  it.each([' ', '<br>', '<br />'])(
    'checks local summaries on either side of a link separated by %s',
    (separator) => {
      const link = '[CI](https://github.com/owner/site/actions/runs/123)';
      for (const text of ['pnpm test [PASS]', '[PASS] pnpm test']) {
        for (const evidence of [
          [text, link],
          [link, text],
        ]) {
          const body = memo(evidence.join(separator));
          expect(check(body), body).toEqual(ok);
          expect(check(`${body}\n\n[pass]: https://example.com`)).toEqual({
            ok: false,
            reason: 'EVIDENCE_REFERENCE_INVALID',
          });
        }
      }
    },
  );

  it('keeps quoted code scoped to its block even with empty lines and varying quote spacing', () => {
    const quoted = '\n\n> ~~~\n>\n>| 公開前判定 | 公開保留 |\n> ~~~';
    expect(check(memo() + quoted)).toEqual(ok);
    expect(verifyEvidenceCommentBody(proof + quoted)).toEqual(ok);
    expect(
      check(`${memo() + quoted}\n| 公開前判定 | 公開保留 |`),
    ).toMatchObject({ ok: false });
    expect(
      verifyEvidenceCommentBody(
        `${proof}\n\n> ~~~\n>\n| 公開前判定 | 公開保留 |`,
      ),
    ).toEqual(invalidProof);
  });

  it('distinguishes a local result from an unrelated reference label', () => {
    for (const prefix of ['', '- ', '> ']) {
      const other = `\n\n## 参考\n\n${prefix}[CI]: https://github.com/owner/site/actions/runs/123\n\n[CI]`;
      expect(check(memo('pnpm test exit 0 [PASS]') + other)).toEqual(ok);
      expect(check(memo('pnpm test exit 0 [ci]') + other)).toEqual({
        ok: false,
        reason: 'EVIDENCE_REFERENCE_INVALID',
      });
    }
    expect(
      check(
        `${memo('テスト [CI run]')}\n\n> [ci\n>   RUN]: https://example.org`,
      ),
    ).toEqual({ ok: false, reason: 'EVIDENCE_REFERENCE_INVALID' });
  });

  it('continues to recognize placeholders surrounded by formatting', () => {
    expect(isPlaceholderText('~~未記入~~')).toBe(true);
    expect(isPlaceholderText('~~TBD~~')).toBe(true);
    expect(isPlaceholderText('~~検査済み~~')).toBe(false);
  });

  it('rejects multi-line definitions of reference links', () => {
    expect(
      check(
        `${memo('[CI run] 結果')}\n\n[CI\nrun]: https://github.com/owner/site/actions/runs/123`,
      ),
    ).toEqual({
      ok: false,
      reason: 'EVIDENCE_REFERENCE_INVALID',
    });
  });

  it('keeps checking reference links even with a local summary', () => {
    for (const v of [
      'pnpm test [PASS](./report)',
      'pnpm test [PASS][ref]',
      'pnpm test [PASS]',
    ]) {
      expect(check(`${memo(v)}\n\n[PASS]: https://example.com`)).toEqual({
        ok: false,
        reason: 'EVIDENCE_REFERENCE_INVALID',
      });
    }
  });

  it('verifies every short ID after masking URL fragments', () => {
    const body = memo(
      `-#issuecomment-123 https://github.com/${repo}/pull/5#issuecomment-22`,
    );
    expect(parseCanonicalPrMemo(body, repo)).toMatchObject({
      memo: {
        invalidEvidenceReference: false,
        evidenceRefs: [
          { kind: 'comment', commentId: 22, repo },
          { kind: 'comment', commentId: 123, repo },
        ],
      },
    });
    expect(check(memo('-#issuecomment-0'))).toEqual({
      ok: false,
      reason: 'EVIDENCE_REFERENCE_INVALID',
    });
  });

  it('keeps HTML in comments and technical prose separate from the release table', () => {
    const intro = '<!-- <del> -->\n<Callout> を変更\n\n';
    expect(check(intro + memo())).toEqual(ok);
    expect(verifyEvidenceCommentBody(intro + proof)).toEqual(ok);
  });

  it.each([
    '\n\n<table><tr><td>\n公開前判定\n</td><td>公開保留</td></tr></table>',
    '\n\n<table><tr><td>公開前判定<td>公開保留</tr></table>',
  ])('refuses a competing decision in an HTML cell (%#)', (row) => {
    expect(check(memo() + row)).toEqual({
      ok: false,
      reason: 'DUPLICATE_MEMO_ROW',
    });
    expect(verifyEvidenceCommentBody(proof + row)).toEqual(invalidProof);
  });

  it.each([
    '| pnpm test 成功',
    'なし | #issuecomment-2',
    '&nbsp;',
    '&#160;&#x200b;',
    '&ThinSpace;&ZeroWidthSpace;',
    '\u200b\u2060',
    '<strong>&nbsp;</strong>',
  ])('requires evidence in the displayed cell (%j)', (value) => {
    expect(check(memo(value))).toEqual({
      ok: false,
      reason: 'EVIDENCE_MISSING',
    });
  });

  it.each([
    '<a href="./report">結果</a>',
    "<A title='結果' HREF = '../log'>報告</A>",
    '<a href=/log>確認</a>',
    '<a title=" href=https://github.com/owner/site/actions/runs/2" href="./log">確認</a>',
  ])('rejects a relative HTML evidence link (%s)', (value) => {
    expect(check(memo(value))).toEqual({
      ok: false,
      reason: 'EVIDENCE_REFERENCE_INVALID',
    });
  });

  it('allows ordinary prose, code, decoration, and verified link syntax', () => {
    const url = `https://github.com/${repo}/actions/runs/123`;
    const evidence = `<strong>成功</strong><br> \`<pre>\` と <Callout> の確認 [CI](${url}) <a href="${url}">記録</a>`;
    const body = `<details><summary>例</summary>\n\n説明\n\n</details>\n\n${memo(evidence)}`;
    expect(check(body)).toEqual(ok);
    expect(parseCanonicalPrMemo(body, repo)).toMatchObject({
      memo: { evidenceRefs: [{ kind: 'run', runId: 123, repo }] },
    });
  });
});
