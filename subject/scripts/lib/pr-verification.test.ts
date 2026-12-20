import { describe, expect, it } from 'vitest';
import {
  auditPrDecision,
  checkCurrentHead,
  deleteComment,
  fetchHoldIssueGraphql,
  fetchProductionDeploymentsGraphql,
  fetchUndeployedCumulativeBestEffort,
  verifyPrEvidenceReferences,
} from '../pr-verification-check.mjs';
import {
  deriveLiveDeploymentState,
  evaluateHoldIssue,
  evaluateNormalPrRelease,
} from './deploy-gate.mjs';
import {
  analyzeImpact,
  type ChapterOrderEntry,
  COMMENT_BODY_LIMIT,
  DEFAULT_BOT_LOGIN,
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  deriveGuideDeploymentState,
  detectHoldIssueClosingKeywords,
  evaluateAutoDeployReadiness,
  evaluateHoldIssueState,
  evaluateVerificationRecords,
  extractChapterMetadata,
  extractPrBodyReleaseFields,
  findBotGuideComments,
  findStandaloneOwnerHoldComments,
  GUIDE_MARKER_PREFIX,
  isAuthorizedSource,
  isBotSource,
  isDependabotPr,
  matchSha,
  type PullRequestComment,
  type PullRequestMeta,
  parseDeployRecordPayload,
  parseDeployStatusDescription,
  parseVerificationRecord,
  planVerificationGuide,
  type ReleaseContext,
  renderVerificationGuide,
  validateReferencedEvidenceComment,
  verifyEvidenceCommentBody,
} from './pr-verification.mjs';
import { parseCanonicalPrMemo } from './release-shared.mjs';

const BASE_A = '3d0513c000000000000000000000000000000001';
const BASE_B = 'a5b813f000000000000000000000000000000002';
const HEAD_1 = 'd9bea8e000000000000000000000000000000011';
const HEAD_2 = 'f12c49a000000000000000000000000000000022';
const HEAD_3 = 'c44e88b000000000000000000000000000000033';
const MERGE_SHA = '99aa77b000000000000000000000000000000099';
const COLLIDING_HEAD_OTHER = 'd9bea8e999999999999999999999999999999999';
const COLLIDING_BASE_OTHER = '3d0513c888888888888888888888888888888888';

const CHAPTER_ORDER: readonly ChapterOrderEntry[] = [
  { slug: 'setup', label: '環境セットアップ' },
  { slug: '00-typescript-basics', label: '第 00 章' },
  { slug: '01-setup-and-first-run', label: '第 01 章' },
  { slug: '02-locators', label: '第 02 章' },
  { slug: '03-expect', label: '第 03 章' },
  { slug: '04-test-structure', label: '第 04 章' },
  { slug: '05-app-and-browser', label: '第 05 章' },
  { slug: '06-agent-steps', label: '第 06 章' },
  { slug: '11-page-objects-and-visual', label: '第 11 章' },
  { slug: '12-ci-and-reporters', label: '第 12 章' },
  { slug: 'a1-appendix-tools-and-settings', label: '付録 A' },
];

const EMPTY_PR_TEMPLATE = `## 変更内容

<!-- 何を変更したか簡潔に説明 -->

## 確認事項

- [ ] \`pnpm check\`・\`pnpm test\`・\`pnpm build\` の成功を確認した

### 差分検証メモ

| 項目 | 内容 |
| --- | --- |
| 基準 SHA・比較元 SHA・対象 SHA | <!-- 前回の公開判定記録の対象 SHA を今回の基準 SHA として使用（初回・基準喪失・運用開始前の先行反映時は「なし」）、base の比較元 SHA、コミット確定後の対象 SHA --> |
| 影響範囲と選定理由 | <!-- 変更箇所、影響する章・機能・経路と選定理由 --> |
| 確認結果・証跡リンク | <!-- 実施した確認結果と PR コメント等の証跡リンク --> |
| 未検証の必須項目と理由 | <!-- なし、または未検証の必須項目と理由 --> |
| 該当する公開判定記録へのリンク | <!-- 該当する公開判定記録の URL や参照先 --> |
`;

const UNFILLED_MATRIX_TEMPLATE = `### PR 差分検証記録

| 項目 | 記入内容 |
| --- | --- |
| 基準 SHA（前回公開判定） | \`<前回公開判定 SHA（初回・検証基準の喪失・運用開始前の先行反映時は「なし」）>\` |
| 比較元 SHA（base） | \`<base SHA>\` |
| 対象 SHA（head） | \`<head SHA>\` |
| 統合候補 SHA（マージ前） | \`<統合候補 SHA（PR 作成時は未記入）>\` |

#### 影響先と選定理由

| 影響先（章・ページ・共通機能・横断項目） | 選定理由 | 過去の「対象外」の見直し |
| --- | --- | --- |
| \`<対象>\` | \`<直接変更・前後章接続・共通設定波及などの理由>\` | なし・あり（変更内容） |

#### 再検証対象と実施結果

| 対象 | 観点・項目 ID | 検証方法 | 実施結果の要約 | 判定 | 証跡 ID |
| --- | --- | --- | --- | --- | --- |
| リポジトリ全体 | X-01・X-02・X-03 | 実行確認 | \`pnpm check\`・\`pnpm test\`・\`pnpm build\` | 未検証 | \`<EV-xxxx>\` |
| \`<変更対象>\` | \`<観点 ID>\` | \`<検証方法>\` | \`<結果の要約>\` | 未検証 | \`<EV-xxxx>\` |

#### 証跡の要約と保管先

| 証跡 ID | 要約 | 原本の保管先と保持期限 | 秘密情報除外確認 |
| --- | --- | --- | --- |
| \`<EV-xxxx>\` | \`<実行条件・コマンド・終了コード・主要な出力要約>\` | \`<保管先と保持期限（.verify/ や期限付き成果物のみに依存しない）>\` | 未確認 |

#### 未検証の必須項目と理由

| 対象・観点・項目 ID | 区分 | 未検証の理由 | PR レビュー可否と公開への影響 |
| --- | --- | --- | --- |
| \`<公開前必須の対象・観点・項目 ID（例 X-11）>\` | 必須 | \`<理由（本 PR 範囲外の引き継ぎ、実機未実施など）>\` | PR レビュー可。公開前判定は公開保留、配信後状態は未配信 |
| 公開環境（配信版）・観点 18・X-14 | 公開時必須 | 公開前必須はすべて充足し、デプロイ後の確認待ちのみ | PR レビュー可。公開前判定は公開可能、配信後状態は未配信（配信後の確認中は配信済み・未検証） |

#### レビュー・追加コミット・統合候補の更新ログ

| 日時 | 段階・担当 | 対象 SHA | 追加した影響先・更新内容 |
| --- | --- | --- | --- |
| \`<日時>\` | PR 作成前（実装者） | \`<head SHA>\` | 初回記入 |
| \`<日時>\` | 追加コミット（実装者・レビュアー） | \`<新 head SHA>\` | 指摘修正・\`main\` 取り込みに伴う影響箇所の再検証結果を追記 |
`;

function makeMatrixRecord({
  baseSha = BASE_A,
  headSha = HEAD_1,
  headingSuffix = '',
  evidenceId = 'EV-7601',
  unverifiedSection = `| 対象・観点・項目 ID | 区分 | 未検証の理由 | PR レビュー可否と公開への影響 |
| --- | --- | --- | --- |
| X-11（実機 GitHub Actions） | 必須 | 本 PR 範囲外の引き継ぎ事項 | PR レビュー可。公開前判定は公開保留、配信後状態は未配信 |`,
  updateLogRows,
}: {
  baseSha?: string;
  headSha?: string;
  headingSuffix?: string;
  evidenceId?: string;
  unverifiedSection?: string;
  updateLogRows?: string;
} = {}) {
  const logRows =
    updateLogRows ??
    `| 2026-12-18 | PR 作成前（実装者） | \`${headSha}\` | 初回記入 |`;
  return `### PR 差分検証記録${headingSuffix}

| 項目 | 記入内容 |
| --- | --- |
| 基準 SHA（前回公開判定） | なし（運用開始前の先行反映） |
| 比較元 SHA（base） | \`${baseSha}\` |
| 対象 SHA（head） | \`${headSha}\` |
| 統合候補 SHA（マージ前） | 未記入 |
| 対象バージョン | \`e2e@0.26.1\` / \`@e2e-dev/web@0.17.2\` / \`@e2e-dev/core@0.26.1\` |

#### 影響先と選定理由

| 影響先（章・ページ・共通機能・横断項目） | 選定理由 | 過去の「対象外」の見直し |
| --- | --- | --- |
| \`.agents/skills/pr-verification/SKILL.md\`・\`docs/release-checklist.md\` | 直接変更（スキルと運用文書の整合） | なし |
| リポジトリ全体（X-01〜X-03） | 必須の自動検査 | なし |

#### 再検証対象と実施結果

| 対象 | 観点・項目 ID | 検証方法 | 実施結果の要約 | 判定 | 証跡 ID |
| --- | --- | --- | --- | --- | --- |
| リポジトリ全体 | X-01・X-02・X-03 | 実行確認 | \`pnpm check\`・\`pnpm test\`・\`pnpm build\` すべて終了コード 0 | 合格 | \`${evidenceId}\` |
| \`src/lib/\`・\`scripts/lib/\` | X-04 | 対象外確認 | \`src/lib/\`・\`scripts/lib/\` の変更・移動なし | 対象外 | なし |

#### 証跡の要約と保管先

| 証跡 ID | 要約 | 原本の保管先と保持期限 | 秘密情報除外確認 |
| --- | --- | --- | --- |
| \`${evidenceId}\` | \`pnpm check\`・\`pnpm test\`・\`pnpm build\` 終了コード 0 | GitHub Actions CI ログおよび本コメント要約 | 確認済み |

#### 再利用した過去明細と根拠

該当なし

#### 未検証の必須項目と理由

${unverifiedSection}

#### レビュー・追加コミット・統合候補の更新ログ

| 日時 | 段階・担当 | 対象 SHA | 追加した影響先・更新内容 |
| --- | --- | --- | --- |
${logRows}
`;
}

function makePrTemplateBody({
  shaCell = `基準: なし / base: \`${BASE_A}\` / head: \`${HEAD_1}\``,
  impactCell = '`docs/release-checklist.md` の直接変更と相対リンク確認',
  resultCell = '`pnpm check`・`pnpm test`・`pnpm build` 合格（EV-01）',
  unverifiedCell = 'なし',
} = {}) {
  return `## 変更内容

文書を更新しました。

### 差分検証メモ

| 項目 | 内容 |
| --- | --- |
| 基準 SHA・比較元 SHA・対象 SHA | ${shaCell} |
| 影響範囲と選定理由 | ${impactCell} |
| 確認結果・証跡リンク | ${resultCell} |
| 未検証の必須項目と理由 | ${unverifiedCell} |
| 該当する公開判定記録へのリンク | 該当なし |
`;
}

function boundEvidenceBody(body: string) {
  return `| head SHA | ${HEAD_1} |\n| 公開前必須結果 | 合格 |\n\n${body}`;
}
const EVIDENCE_ISSUE_URL =
  'https://api.github.com/repos/rymetry/e2e-zero-to-hero/issues/78';

function latestGuideDeployment(
  deployments: Parameters<typeof deriveGuideDeploymentState>[0],
) {
  return deriveGuideDeploymentState(deployments).lastDeployed;
}

function makePr(overrides: Partial<PullRequestMeta> = {}): PullRequestMeta {
  return {
    number: 76,
    baseRef: 'main',
    audit: { ok: true, reason: 'UNEDITED_CREATED_AT' },
    requiredCheckPassed: true,
    repoFullName: 'rymetry/e2e-zero-to-hero',
    baseSha: BASE_A,
    headSha: HEAD_1,
    mergeCandidateSha: MERGE_SHA,
    user: { login: 'author-user', type: 'User' },
    authorAssociation: 'OWNER',
    body: '',
    ...overrides,
  };
}

function makeComment(
  overrides: Partial<PullRequestComment> = {},
): PullRequestComment {
  return {
    id: 101,
    body: '',
    user: { login: 'author-user', type: 'User' },
    authorAssociation: 'OWNER',
    createdAt: '2026-12-18T10:00:00Z',
    ...overrides,
  };
}

describe('isBotSource and isAuthorizedSource', () => {
  it('excludes Bot user types, [bot] logins, and bot-prefixed comment bodies', () => {
    expect(
      isBotSource({ authorLogin: 'helper', authorType: 'Bot', body: 'text' }),
    ).toBe(true);
    expect(
      isBotSource({
        authorLogin: 'dependabot[bot]',
        authorType: 'User',
        body: 'text',
      }),
    ).toBe(true);
    expect(
      isBotSource({
        authorLogin: 'author-user',
        authorType: 'User',
        body: `${GUIDE_MARKER_PREFIX} {"version":1} -->\n### PR 差分検証記録`,
      }),
    ).toBe(true);
    expect(
      isBotSource({
        authorLogin: 'author-user',
        authorType: 'User',
        body: '<!-- post-deploy-check:v2 {"deployEventId":"d1","sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"} -->\n### PR 差分検証記録',
      }),
    ).toBe(true);
    expect(
      isBotSource({
        authorLogin: 'author-user',
        authorType: 'User',
        body: '### PR 差分検証記録',
      }),
    ).toBe(false);
  });

  it('authorizes human PR bodies, PR author comments, maintainers, and explicit verifierLogins, while rejecting unauthorized third parties and bots', () => {
    const forkPrBody = {
      kind: 'pr-body' as const,
      id: 0,
      authorLogin: 'fork-contributor',
      authorType: 'User',
      authorAssociation: 'FIRST_TIME_CONTRIBUTOR',
      body: makePrTemplateBody(),
    };
    expect(
      isAuthorizedSource(forkPrBody, { prAuthorLogin: 'fork-contributor' }),
    ).toBe(true);

    const dependabotBody = {
      ...forkPrBody,
      authorLogin: 'dependabot[bot]',
      authorType: 'Bot',
    };
    expect(
      isAuthorizedSource(dependabotBody, { prAuthorLogin: 'dependabot[bot]' }),
    ).toBe(false);

    for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
      expect(
        isAuthorizedSource(
          {
            kind: 'comment',
            id: 1,
            authorLogin: 'reviewer',
            authorType: 'User',
            authorAssociation: association,
            body: 'ok',
          },
          { prAuthorLogin: 'fork-contributor' },
        ),
      ).toBe(true);
    }

    expect(
      isAuthorizedSource(
        {
          kind: 'comment',
          id: 2,
          authorLogin: 'fork-contributor',
          authorType: 'User',
          authorAssociation: 'FIRST_TIME_CONTRIBUTOR',
          body: 'ok',
        },
        { prAuthorLogin: 'fork-contributor' },
      ),
    ).toBe(true);

    expect(
      isAuthorizedSource(
        {
          kind: 'comment',
          id: 3,
          authorLogin: 'designated-qa',
          authorType: 'User',
          authorAssociation: 'NONE',
          body: 'ok',
        },
        {
          prAuthorLogin: 'fork-contributor',
          verifierLogins: ['designated-qa'],
        },
      ),
    ).toBe(true);

    for (const association of [
      'NONE',
      'CONTRIBUTOR',
      'FIRST_TIME_CONTRIBUTOR',
    ]) {
      expect(
        isAuthorizedSource(
          {
            kind: 'comment',
            id: 4,
            authorLogin: 'random-stranger',
            authorType: 'User',
            authorAssociation: association,
            body: 'ok',
          },
          { prAuthorLogin: 'fork-contributor' },
        ),
      ).toBe(false);
    }
  });

  it('normalizes whitespace and case, handles null fields, and requires bot markers at body start', () => {
    expect(
      isBotSource({ authorLogin: null, authorType: null, body: null }),
    ).toBe(false);
    expect(
      isBotSource({
        authorLogin: '  Dependabot[BOT]  ',
        authorType: 'User',
        body: '',
      }),
    ).toBe(true);
    expect(
      isBotSource({
        authorLogin: 'author-user',
        authorType: 'User',
        body: '\n  <!-- post-deploy-check:v2 {} -->\nbody',
      }),
    ).toBe(true);
    expect(
      isBotSource({
        authorLogin: 'author-user',
        authorType: 'User',
        body: 'ordinary text\n<!-- post-deploy-check:v2 {} -->',
      }),
    ).toBe(false);

    expect(
      isAuthorizedSource(
        {
          kind: 'pr-body',
          id: 0,
          authorLogin: null,
          authorType: 'User',
          body: 'body',
        },
        { prAuthorLogin: 'someone-else' },
      ),
    ).toBe(true);
    expect(
      isAuthorizedSource(
        {
          kind: 'comment',
          id: 5,
          authorLogin: null,
          authorType: 'User',
          authorAssociation: 'NONE',
          body: 'ok',
        },
        { prAuthorLogin: '' },
      ),
    ).toBe(false);
    expect(
      isAuthorizedSource(
        {
          kind: 'comment',
          id: 6,
          authorLogin: '  Author-User  ',
          authorType: 'User',
          authorAssociation: 'NONE',
          body: 'ok',
        },
        { prAuthorLogin: '  author-user  ' },
      ),
    ).toBe(true);
    expect(
      isAuthorizedSource(
        {
          kind: 'comment',
          id: 7,
          authorLogin: 'designated-qa',
          authorType: 'User',
          authorAssociation: 'NONE',
          body: 'ok',
        },
        {
          prAuthorLogin: 'pr-owner',
          verifierLogins: ['other-qa', '  Designated-QA  '],
        },
      ),
    ).toBe(true);
    expect(
      isAuthorizedSource(
        {
          kind: 'comment',
          id: 8,
          authorLogin: 'unrelated-user',
          authorType: 'User',
          authorAssociation: 'NONE',
          body: 'ok',
        },
        {
          prAuthorLogin: 'pr-owner',
          verifierLogins: ['other-qa'],
        },
      ),
    ).toBe(false);
  });
});

describe('matchSha', () => {
  it('matches exact 40-char SHAs and rejects mismatched 40-char SHAs', () => {
    expect(matchSha(HEAD_1, HEAD_1, [BASE_A, HEAD_1])).toEqual({
      state: 'match',
      resolvedSha: HEAD_1,
      candidates: [HEAD_1],
      usedShortSha: false,
    });
    expect(matchSha(HEAD_2, HEAD_1, [BASE_A, HEAD_1, HEAD_2])).toEqual({
      state: 'mismatch',
      resolvedSha: HEAD_2,
      candidates: [],
      usedShortSha: false,
    });
  });

  it('accepts unambiguous short SHAs of length 7 to 39 and rejects length 6 or length 41', () => {
    expect(matchSha(HEAD_1.slice(0, 6), HEAD_1, [BASE_A, HEAD_1])).toEqual({
      state: 'invalid',
      resolvedSha: null,
      candidates: [],
      usedShortSha: false,
    });
    expect(matchSha(`${HEAD_1}a`, HEAD_1, [BASE_A, HEAD_1])).toEqual({
      state: 'invalid',
      resolvedSha: null,
      candidates: [],
      usedShortSha: false,
    });
    expect(matchSha(HEAD_1.slice(0, 7), HEAD_1, [BASE_A, HEAD_1])).toEqual({
      state: 'match',
      resolvedSha: HEAD_1,
      candidates: [HEAD_1],
      usedShortSha: true,
    });
    expect(matchSha(HEAD_1.slice(0, 39), HEAD_1, [BASE_A, HEAD_1])).toEqual({
      state: 'match',
      resolvedSha: HEAD_1,
      candidates: [HEAD_1],
      usedShortSha: true,
    });
  });

  it('flags ambiguous short SHAs when 2+ distinct known SHAs share the prefix', () => {
    expect(
      matchSha(HEAD_1.slice(0, 7), HEAD_1, [
        BASE_A,
        HEAD_1,
        COLLIDING_HEAD_OTHER,
      ]),
    ).toEqual({
      state: 'ambiguous',
      resolvedSha: null,
      candidates: [HEAD_1, COLLIDING_HEAD_OTHER],
      usedShortSha: true,
    });
  });

  it('normalizes whitespace and case, rejects malformed targets, ignores non-40-char knownShas, and resolves mismatched short SHAs', () => {
    expect(matchSha(`  ${HEAD_1.toUpperCase()}  `, `  ${HEAD_1}  `)).toEqual({
      state: 'match',
      resolvedSha: HEAD_1,
      candidates: [HEAD_1],
      usedShortSha: false,
    });
    expect(matchSha(`  ${HEAD_1.slice(0, 7).toUpperCase()}  `, HEAD_1)).toEqual(
      {
        state: 'match',
        resolvedSha: HEAD_1,
        candidates: [HEAD_1],
        usedShortSha: true,
      },
    );

    for (const badTarget of [
      HEAD_1.slice(0, 39),
      `${HEAD_1}a`,
      `x${HEAD_1}`,
      `${HEAD_1}x`,
      'z'.repeat(40),
    ]) {
      expect(matchSha(HEAD_1, badTarget)).toEqual({
        state: 'invalid',
        resolvedSha: null,
        candidates: [],
        usedShortSha: false,
      });
    }

    expect(
      matchSha(HEAD_1.slice(0, 7), HEAD_1, [
        null,
        undefined,
        HEAD_1.slice(0, 7),
        'not-a-sha',
      ]),
    ).toEqual({
      state: 'match',
      resolvedSha: HEAD_1,
      candidates: [HEAD_1],
      usedShortSha: true,
    });

    expect(
      matchSha(HEAD_1.slice(0, 7), HEAD_1, [
        null,
        `  ${COLLIDING_HEAD_OTHER.toUpperCase()}  `,
      ]),
    ).toEqual({
      state: 'ambiguous',
      resolvedSha: null,
      candidates: [HEAD_1, COLLIDING_HEAD_OTHER],
      usedShortSha: true,
    });

    expect(matchSha(HEAD_2.slice(0, 7), HEAD_1, [HEAD_1, HEAD_2])).toEqual({
      state: 'mismatch',
      resolvedSha: HEAD_2,
      candidates: [HEAD_2],
      usedShortSha: true,
    });
    expect(matchSha(HEAD_2.slice(0, 7), HEAD_1, [HEAD_1])).toEqual({
      state: 'mismatch',
      resolvedSha: null,
      candidates: [],
      usedShortSha: true,
    });
    expect(
      matchSha(HEAD_1.slice(0, 7), HEAD_2, [HEAD_1, COLLIDING_HEAD_OTHER]),
    ).toEqual({
      state: 'mismatch',
      resolvedSha: null,
      candidates: [HEAD_1, COLLIDING_HEAD_OTHER],
      usedShortSha: true,
    });
  });
});

describe('parseVerificationRecord', () => {
  it('parses official Matrix PR comment template with suffix, results, evidence, unverified items, and update log', () => {
    const parsed = parseVerificationRecord({
      kind: 'comment',
      id: 200,
      authorLogin: 'author-user',
      authorType: 'User',
      authorAssociation: 'OWNER',
      body: makeMatrixRecord({
        headingSuffix: '（d9bea8e 更新版）',
        updateLogRows: [
          `| 2026-12-18 | PR 作成前（実装者） | \`${HEAD_1}\` | 初回記入 |`,
          `| 2026-12-19 | 追加コミット（実装者） | \`${HEAD_2}\` | 指摘修正後に再実行して合格 |`,
          `| 2026-12-19 | マージ前（公開担当） | \`${HEAD_2}\` | base \`${BASE_B}\` 取り込み後の統合候補で再確認・合格 |`,
        ].join('\n'),
      }),
    });

    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      format: 'matrix',
      sourceKind: 'comment',
      sourceId: 200,
      baseSha: BASE_A,
      headSha: HEAD_1,
      verifiedResultCount: 1,
      hasConcreteEvidence: true,
      hasUnverifiedItems: true,
    });
    expect(parsed[0].coverageEntries).toEqual([
      {
        baseSha: BASE_A,
        headSha: HEAD_1,
        mergeCandidateSha: null,
        entryIndex: 0,
        fromUpdateLog: false,
      },
      {
        baseSha: BASE_A,
        headSha: HEAD_1,
        mergeCandidateSha: null,
        entryIndex: 1,
        fromUpdateLog: true,
        date: '2026-12-18',
        stage: 'PR 作成前（実装者）',
        description: '初回記入',
      },
      {
        baseSha: BASE_A,
        headSha: HEAD_2,
        mergeCandidateSha: null,
        entryIndex: 2,
        fromUpdateLog: true,
        date: '2026-12-19',
        stage: '追加コミット（実装者）',
        description: '指摘修正後に再実行して合格',
      },
      {
        baseSha: BASE_B,
        headSha: HEAD_2,
        mergeCandidateSha: null,
        entryIndex: 3,
        fromUpdateLog: true,
        date: '2026-12-19',
        stage: 'マージ前（公開担当）',
        description: `base ${BASE_B} 取り込み後の統合候補で再確認・合格`,
      },
    ]);
  });

  it('parses filled PR template compact table (### 差分検証メモ) even when HTML comments remain beside values', () => {
    const body = makePrTemplateBody({
      shaCell: `<!-- note --> 基準: なし / 比較元: \`${BASE_A}\` / 対象: \`${HEAD_1}\``,
      impactCell: '<!-- hint --> `docs/release-checklist.md` の誤記修正',
      resultCell:
        '<!-- hint --> `pnpm check`/`pnpm test`/`pnpm build` 合格（CI run）',
      unverifiedCell: '<!-- hint --> なし',
    });

    const parsed = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'author-user',
      body,
    });

    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      format: 'pr-template',
      baseSha: BASE_A,
      headSha: HEAD_1,
      hasConcreteEvidence: true,
      hasUnverifiedItems: false,
    });
  });

  it('accepts a Matrix record appended below an unfilled PR template in the same PR body', () => {
    const combinedBody = `${EMPTY_PR_TEMPLATE}\n\n${makeMatrixRecord()}`;
    const parsed = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'author-user',
      body: combinedBody,
    });

    expect(parsed).toHaveLength(1);
    expect(parsed[0].format).toBe('matrix');
    expect(parsed[0].baseSha).toBe(BASE_A);
    expect(parsed[0].headSha).toBe(HEAD_1);
  });

  it('rejects empty PR templates, unfilled matrix templates, placeholder evidence, bare SHA quotes, fenced/quoted templates, and incomplete records', () => {
    const rejectedBodies = [
      ['empty PR template with HTML comments only', EMPTY_PR_TEMPLATE],
      ['unfilled matrix template with placeholders', UNFILLED_MATRIX_TEMPLATE],
      [
        'matrix template with <EV-xxxx> placeholder left in evidence',
        makeMatrixRecord({
          evidenceId: '<EV-xxxx>',
          unverifiedSection: '該当なし',
        }),
      ],
      [
        'bare SHA mention in ordinary comment',
        `\`${HEAD_1}\` 確認しました。base \`${BASE_A}\` head \`${HEAD_1}\` LGTM`,
      ],
      [
        'matrix record inside fenced code block',
        `以下は記入例です。\n\`\`\`markdown\n${makeMatrixRecord()}\n\`\`\``,
      ],
      [
        'matrix record inside blockquote',
        makeMatrixRecord()
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n'),
      ],
      [
        'PR template with missing impact scope',
        makePrTemplateBody({ impactCell: '<!-- empty -->' }),
      ],
      [
        'PR template with no result and unverified = なし',
        makePrTemplateBody({
          resultCell: '<!-- empty -->',
          unverifiedCell: 'なし',
        }),
      ],
      [
        'PR template with 6-char SHA (< 7 chars)',
        makePrTemplateBody({
          shaCell: `base: ${BASE_A.slice(0, 6)} / head: ${HEAD_1.slice(0, 6)}`,
        }),
      ],
      [
        'bot-prefixed guidance copied by a human',
        `${GUIDE_MARKER_PREFIX} {"version":1} -->\n\n${makeMatrixRecord()}`,
      ],
      [
        'matrix record with only なし in impact table',
        makeMatrixRecord({ unverifiedSection: '該当なし' }).replace(
          /\| `\.agents\/skills\/pr-verification\/SKILL\.md`[\s\S]*?\| 必須の自動検査 \| なし \|/,
          '| なし | なし | なし |',
        ),
      ],
      [
        'matrix record with only 対象外 result rows and no unverified reason',
        makeMatrixRecord({ unverifiedSection: '該当なし' }).replace(
          /| リポジトリ全体 \| X-01・X-02・X-03 \| 実行確認 \| `pnpm check`・`pnpm test`・`pnpm build` すべて終了コード 0 \| 合格 \| `EV-7601` \|/,
          '| `src/lib/` | X-04 | 対象外確認 | 変更なし | 対象外 | なし |',
        ),
      ],
      [
        'matrix record with untouched post-deploy boilerplate and zero verified results',
        `### PR 差分検証記録

| 項目 | 記入内容 |
| --- | --- |
| 比較元 SHA（base） | \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |

#### 影響先と選定理由

| 影響先 | 選定理由 | 過去の「対象外」の見直し |
| --- | --- | --- |
| docs/release-checklist.md | 直接変更 | なし |

#### 再検証対象と実施結果

| 対象 | 観点・項目 ID | 検証方法 | 実施結果の要約 | 判定 | 証跡 ID |
| --- | --- | --- | --- | --- | --- |
| リポジトリ全体 | X-01・X-02・X-03 | 実行確認 | \`pnpm check\` | 未検証 | \`<EV-xxxx>\` |

#### 未検証の必須項目と理由

| 対象・観点・項目 ID | 区分 | 未検証の理由 | PR レビュー可否と公開への影響 |
| --- | --- | --- | --- |
| 公開環境（配信版）・観点 18・X-14 | 公開時必須 | 公開前必須はすべて充足し、デプロイ後の確認待ちのみ | PR レビュー可 |
`,
      ],
      [
        'word containing base (database:) should not be misread as base SHA',
        makePrTemplateBody({
          shaCell: `database: ${BASE_A} / subhead: ${HEAD_1}`,
        }),
      ],
    ];

    for (const [label, body] of rejectedBodies) {
      expect(
        parseVerificationRecord({
          kind: 'comment',
          id: 500,
          authorLogin: 'author-user',
          authorType: 'User',
          authorAssociation: 'OWNER',
          body,
        }),
        label,
      ).toEqual([]);
    }
  });

  it('supports PR template variants (3-part ordered list, range syntax, commit links, CRLF) and Matrix ledger link + trailing placeholder update log rows', () => {
    const ordered = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'author-user',
      body: makePrTemplateBody({
        shaCell: `なし / \`${BASE_A}\` / \`${HEAD_1}\``,
      }).replaceAll('\n', '\r\n'),
    });
    expect(ordered).toHaveLength(1);
    expect(ordered[0]).toMatchObject({ baseSha: BASE_A, headSha: HEAD_1 });

    const ranged = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'author-user',
      body: makePrTemplateBody({
        shaCell: `\`${BASE_A}...${HEAD_1}\``,
      }),
    });
    expect(ranged).toHaveLength(1);
    expect(ranged[0]).toMatchObject({ baseSha: BASE_A, headSha: HEAD_1 });

    const commitLinked = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'author-user',
      body: makePrTemplateBody({
        shaCell: `base: [3d0513c](https://github.com/rymetry/e2e-zero-to-hero/commit/${BASE_A}) / head: [d9bea8e](https://github.com/rymetry/e2e-zero-to-hero/commit/${HEAD_1})`,
      }),
    });
    expect(commitLinked).toHaveLength(1);
    expect(commitLinked[0]).toMatchObject({ baseSha: BASE_A, headSha: HEAD_1 });

    const matrixWithLedgerAndPlaceholderLog = parseVerificationRecord({
      kind: 'comment',
      id: 505,
      authorLogin: 'author-user',
      body: makeMatrixRecord({
        updateLogRows: [
          `| 2026-12-18 | PR 作成前（実装者） | \`${HEAD_1}\` | 初回記入 |`,
          '| `<日時>` | 追加コミット（実装者・レビュアー） | `<新 head SHA>` | 指摘修正結果を追記 |',
          `| 2026-12-19 | マージ前（公開担当） | \`${BASE_B}..${HEAD_2}\` | 最新候補で再確認し合格 |`,
        ].join('\n'),
      }).replace(
        /#### 証跡の要約と保管先[\s\S]*?#### 再利用した過去明細と根拠/,
        '#### 証跡の要約と保管先\n\n証跡台帳: https://github.com/rymetry/e2e-zero-to-hero/issues/100（EV-7601）\n\n#### 再利用した過去明細と根拠',
      ),
    });
    expect(matrixWithLedgerAndPlaceholderLog).toHaveLength(1);
    expect(matrixWithLedgerAndPlaceholderLog[0].coverageEntries).toHaveLength(
      3,
    );
    expect(
      matrixWithLedgerAndPlaceholderLog[0].coverageEntries[2],
    ).toMatchObject({
      baseSha: BASE_B,
      headSha: HEAD_2,
      fromUpdateLog: true,
    });
  });

  it('handles heading levels, sibling heading termination, multiple blocks, and fenced code nuances', () => {
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 510,
        authorLogin: null,
        body: null,
      }),
    ).toEqual([]);
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 511,
        authorLogin: null,
        body: '   \n\t  ',
      }),
    ).toEqual([]);

    const h2Matrix = makeMatrixRecord({
      unverifiedSection: '該当なし',
    }).replace('### PR 差分検証記録', '## PR 差分検証記録');
    const h4Template = makePrTemplateBody().replace(
      '### 差分検証メモ',
      '#### 差分検証メモ（補足）',
    );
    const multi = parseVerificationRecord({
      kind: 'comment',
      id: 512,
      authorLogin: null,
      body: `${h2Matrix}\n\n${h4Template}`,
    });
    expect(
      multi.map((r) => ({ format: r.format, author: r.authorLogin })),
    ).toEqual([
      { format: 'matrix', author: '' },
      { format: 'pr-template', author: '' },
    ]);

    for (const badHeading of [
      '# PR 差分検証記録',
      '##### PR 差分検証記録',
      '### PR 差分検証記録テンプレート',
    ]) {
      expect(
        parseVerificationRecord({
          kind: 'comment',
          id: 513,
          authorLogin: 'author-user',
          body: makeMatrixRecord().replace('### PR 差分検証記録', badHeading),
        }),
        badHeading,
      ).toEqual([]);
    }
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 514,
        authorLogin: 'author-user',
        body: makePrTemplateBody().replace(
          '### 差分検証メモ',
          '### 差分検証メモ帳',
        ),
      }),
    ).toEqual([]);

    const terminated = `### 差分検証メモ

| 項目 | 内容 |
| --- | --- |
| 基準 SHA・比較元 SHA・対象 SHA | base: \`${BASE_A}\` / head: \`${HEAD_1}\` |

### 別の節

| 項目 | 内容 |
| --- | --- |
| 影響範囲と選定理由 | \`docs/release-checklist.md\` |
| 確認結果・証跡リンク | 合格（EV-1） |
`;
    expect(
      parseVerificationRecord({
        kind: 'pr-body',
        id: 0,
        authorLogin: 'author-user',
        body: terminated,
      }),
    ).toEqual([]);

    for (const fenced of [
      `~~~\n${makeMatrixRecord()}\n~~~`,
      `   \`\`\`\n${makeMatrixRecord()}\n   \`\`\``,
      `\`\`\`\`markdown\n\`\`\`\n${makeMatrixRecord()}\n\`\`\`\`md\n${makeMatrixRecord()}\n\`\`\`\``,
      `\`\`\`\n~~~\n${makeMatrixRecord()}\n\`\`\``,
    ]) {
      expect(
        parseVerificationRecord({
          kind: 'comment',
          id: 515,
          authorLogin: 'author-user',
          body: fenced,
        }),
      ).toEqual([]);
    }

    const withInnerFence = makeMatrixRecord({ unverifiedSection: '該当なし' })
      .replace(
        '#### 影響先と選定理由',
        '```md\n### 別の節\n#### 偽サブ見出し\n```\n\n#### 影響先と選定理由',
      )
      .replace(
        '#### 証跡の要約と保管先',
        '```md\n#### 偽サブ見出し2\n```\n\n#### 証跡の要約と保管先',
      );
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 516,
        authorLogin: 'author-user',
        body: withInnerFence,
      }),
    ).toHaveLength(1);
  });

  it('parses table/markdown formatting, commit URLs, merge SHA, separate SHA keys, range/3-part variants, and NONE boundaries', () => {
    const richBody = [
      '### 差分検証メモ',
      '',
      '項目 | 内容',
      ':---|---:',
      `基準 SHA・比較元 SHA・対象 SHA | <!-- a -->基準: なし<!-- b --><br>比較元 SHA: http://github.com/org/repo/commit/${BASE_A.toUpperCase()}#diff<BR />対象 SHA: https://github.com/org/repo/commit/${HEAD_1} / 統合候補 SHA=${MERGE_SHA.toUpperCase()}`,
      '影響範囲と選定理由 | **__``docs/a.md``__** \\| 変更なしではない',
      '確認結果・証跡リンク | 合格 <http://example.com/ci/123>',
      '未検証の必須項目と理由 | N/A',
      '| single-col-breaks-table |',
      '項目 | 内容',
      '--- | ---',
      '未検証の必須項目と理由 | なし',
    ].join('\r');
    const richParsed = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'author-user',
      body: richBody,
    });
    expect(richParsed).toHaveLength(1);
    expect(richParsed[0]).toMatchObject({
      format: 'pr-template',
      baseSha: BASE_A,
      headSha: HEAD_1,
      mergeCandidateSha: MERGE_SHA,
      impactEntries: ['docs/a.md | 変更なしではない'],
      verifiedResultCount: 1,
      hasConcreteEvidence: true,
      hasUnverifiedItems: false,
    });

    const separatePr = `### 差分検証メモ

| 項目 | 内容 |
| --- | --- |
| base SHA | \`${BASE_A.toUpperCase()}\` |
| head SHA | \`${HEAD_1.toUpperCase()}\` |
| 統合候補 SHA | \`${MERGE_SHA}\` |
| 影響先 | \`docs/a.md\` |
| 証跡 | CI run passed |
| 未検証 | - |
`;
    const parsedSeparate = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'author-user',
      body: separatePr,
    });
    expect(parsedSeparate).toHaveLength(1);
    expect(parsedSeparate[0]).toMatchObject({
      baseSha: BASE_A,
      headSha: HEAD_1,
      mergeCandidateSha: MERGE_SHA,
      hasUnverifiedItems: false,
    });

    const matrixCombined = makeMatrixRecord({
      unverifiedSection: '該当なし',
    }).replace(
      `| 比較元 SHA（base） | \`${BASE_A}\` |\n| 対象 SHA（head） | \`${HEAD_1}\` |\n| 統合候補 SHA（マージ前） | 未記入 |`,
      `| 基準 SHA・比較元 SHA・対象 SHA | 比較元: [3D0513C](https://github.com/org/repo/commit/${BASE_A.toUpperCase()}?w=1) / 対象: \`${HEAD_1.toUpperCase()}\` |\n| 統合候補 SHA（マージ前） | \`${MERGE_SHA}\` |`,
    );
    const parsedMatrixCombined = parseVerificationRecord({
      kind: 'comment',
      id: 520,
      authorLogin: 'author-user',
      body: matrixCombined,
    });
    expect(parsedMatrixCombined).toHaveLength(1);
    expect(parsedMatrixCombined[0]).toMatchObject({
      baseSha: BASE_A,
      headSha: HEAD_1,
      mergeCandidateSha: MERGE_SHA,
    });

    const dotThreePart = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'author-user',
      body: makePrTemplateBody({
        shaCell: `なし・・${BASE_A.toUpperCase()}・${HEAD_1.toUpperCase()}`,
      }),
    });
    expect(dotThreePart[0]).toMatchObject({ baseSha: BASE_A, headSha: HEAD_1 });

    const spacedRange = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'author-user',
      body: makePrTemplateBody({
        shaCell: `${BASE_A.toUpperCase()} ... ${HEAD_1.toUpperCase()}`,
      }),
    });
    expect(spacedRange[0]).toMatchObject({ baseSha: BASE_A, headSha: HEAD_1 });

    for (const badBody of [
      makePrTemplateBody({ shaCell: 'base: <base SHA> / head: <head SHA>' }),
      makePrTemplateBody({
        shaCell: `base: https://github.com/org/repo/commit/${BASE_A}a / head: ${HEAD_1}`,
      }),
      makePrTemplateBody({
        shaCell: `base: [x](https://github.com/org/repo/commit/${BASE_A}a) / head: ${HEAD_1}`,
      }),
      makePrTemplateBody({ shaCell: `foo${BASE_A}..${HEAD_1}` }),
      makePrTemplateBody({ shaCell: `${BASE_A}..${HEAD_1}z` }),
      makePrTemplateBody({ shaCell: `${BASE_A} / ${HEAD_1}` }),
      makePrTemplateBody({ shaCell: `なし / ${BASE_A} / not-a-sha` }),
      makePrTemplateBody({ resultCell: '未検証', unverifiedCell: 'none' }),
      makePrTemplateBody({ resultCell: '特になし', unverifiedCell: '未記入' }),
      makePrTemplateBody({ impactCell: '---' }),
    ]) {
      expect(
        parseVerificationRecord({
          kind: 'pr-body',
          id: 0,
          authorLogin: 'author-user',
          body: badBody,
        }),
        badBody,
      ).toEqual([]);
    }
  });

  it('validates Matrix sections (impact bullets, evidence fallback, placeholder guard, 5-col results, unverified variants, update log edges) and PR template update log', () => {
    const bulletImpactAnd5Col = `### PR 差分検証記録

| 項目 | 記入内容 |
| --- | --- |
| 比較元 SHA（base） | \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |

#### 影響範囲と選定理由

- \`docs/a.md\` 直接変更
* \`docs/b.md\` 参照確認
- 該当なし

#### 再検証対象と実施結果

| 対象 | 観点 | 実施結果の要約 | 判定 | 証跡 ID |
| --- | --- | --- | --- | --- |
| 短い行 | 観点 | 要約 | 合格 |
|  | X-01 | 要約 | 合格 | EV-1 |
| リポジトリ全体 | X-01 | 未実施 | 未検証 | EV-1 |
| リポジトリ全体 | X-01 | すべて合格 | 合格 | なし |

#### 証跡の要約と保管先

| 証跡 ID | 要約 | 原本の保管先と保持期限 | 秘密情報除外確認 |
| --- | --- | --- | --- |
| なし | 空 | なし | 未確認 |
| EV-10 | CI 実行ログ終了コード 0 | GitHub Actions | 確認済み |

#### 未検証の必須項目と理由

| 対象 | 理由 |
| --- | --- |
| なし | なし |
| X-11 | 実機未実施 |
`;
    const parsedBullet = parseVerificationRecord({
      kind: 'comment',
      id: 530,
      authorLogin: 'author-user',
      body: bulletImpactAnd5Col,
    });
    expect(parsedBullet).toHaveLength(1);
    expect(parsedBullet[0]).toMatchObject({
      impactEntries: ['docs/a.md 直接変更', 'docs/b.md 参照確認'],
      verifiedResultCount: 1,
      hasConcreteEvidence: true,
      hasUnverifiedItems: true,
      unverifiedItems: ['X-11（実機未実施）'],
    });
    expect(parsedBullet[0].coverageEntries).toHaveLength(1);

    const strippedUnverified = bulletImpactAnd5Col.slice(
      0,
      bulletImpactAnd5Col.indexOf('#### 未検証の必須項目と理由'),
    );
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 531,
        authorLogin: 'author-user',
        body: strippedUnverified.replace(
          '| EV-10 | CI 実行ログ終了コード 0 | GitHub Actions | 確認済み |',
          '| EV-10 |  | GitHub Actions | 確認済み |',
        ),
      }),
    ).toEqual([]);

    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 5315,
        authorLogin: 'author-user',
        body: strippedUnverified.replace(
          /#### 証跡の要約と保管先[\s\S]*/,
          '#### 証跡の要約と保管先\n\n独立した証跡台帳で管理している場合は、本表の代わりに証跡台帳へのリンクと参照する証跡 ID 一覧を記入しても構いません。\n\n証跡台帳: https://example.com/ledger（EV-10）\n',
        ),
      }),
    ).toHaveLength(1);

    const rowEvidenceOnly = `### PR 差分検証記録

| 項目 | 記入内容 |
| --- | --- |
| 比較元 SHA（base） | \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |

#### 影響先と選定理由

| 影響先 | 選定理由 |
| --- | --- |
| docs/a.md | 直接変更 |

#### 再検証対象と実施結果

| 対象 | 観点・項目 ID | 検証方法 | 実施結果の要約 | 判定 | 証跡 ID |
| --- | --- | --- | --- | --- | --- |
| リポジトリ全体 | X-01 | 実行確認 | 合格 | 合格 | EV-99 |
`;
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 5316,
        authorLogin: 'author-user',
        body: rowEvidenceOnly,
      }),
    ).toHaveLength(1);

    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 5317,
        authorLogin: 'author-user',
        body: rowEvidenceOnly.replace(
          `| 比較元 SHA（base） | \`${BASE_A}\` |\n`,
          '',
        ),
      }),
    ).toEqual([]);
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 5318,
        authorLogin: 'author-user',
        body: rowEvidenceOnly.replace(
          `| 対象 SHA（head） | \`${HEAD_1}\` |\n`,
          '',
        ),
      }),
    ).toEqual([]);

    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 5319,
        authorLogin: 'author-user',
        body: rowEvidenceOnly.replace(
          `\`${BASE_A}\``,
          `\`${BASE_A}\` <base SHA>`,
        ),
      }),
    ).toEqual([]);
    expect(
      parseVerificationRecord({
        kind: 'pr-body',
        id: 0,
        authorLogin: 'author-user',
        body: makePrTemplateBody({
          shaCell: `base: \`${BASE_A}\` / head: \`${HEAD_1}\` <placeholder>`,
        }),
      }),
    ).toEqual([]);

    const unverifiedTableOnly = `### PR 差分検証記録

| 項目 | 記入内容 |
| --- | --- |
| 比較元 SHA（base） | \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |

#### 影響先と選定理由

| 影響先 | 選定理由 |
| --- | --- |
| docs/a.md | 直接変更 |

#### 未検証の必須項目と理由

| 対象・観点・項目 ID | 区分 | 未検証の理由 | PR レビュー可否と公開への影響 |
| --- | --- | --- | --- |
| X-11 | 必須 | 実機 GitHub Actions 未実施 | PR レビュー可 |
`;
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 53191,
        authorLogin: 'author-user',
        body: unverifiedTableOnly,
      }),
    ).toHaveLength(1);

    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 532,
        authorLogin: 'author-user',
        body: strippedUnverified.replace(
          /#### 証跡の要約と保管先[\s\S]*/,
          '#### 証跡の要約と保管先\n\n独立した証跡台帳で管理している場合は、本表の代わりに証跡台帳へのリンクと参照する証跡 ID 一覧を記入しても構いません。\n',
        ),
      }),
    ).toEqual([]);

    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 533,
        authorLogin: 'author-user',
        body: strippedUnverified.replace(
          '| リポジトリ全体 | X-01 | すべて合格 | 合格 | なし |',
          '| リポジトリ全体 | X-01 | すべて合格 | 合格 | `<EV-xxxx>` |',
        ),
      }),
    ).toEqual([]);

    const bulletUnverifiedOnly = `### PR 差分検証記録

| 項目 | 記入内容 |
| --- | --- |
| 比較元 SHA（base） | \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |

#### 影響先と選定理由

| 影響先 | 選定理由 |
| --- | --- |
| docs/a.md | なし |
| docs/b.md | 直接変更 |

#### 未検証の必須項目と理由

- 該当なし
- X-11: 実機 GitHub Actions 未実施
`;
    const parsedUnverifiedOnly = parseVerificationRecord({
      kind: 'comment',
      id: 534,
      authorLogin: 'author-user',
      body: bulletUnverifiedOnly,
    });
    expect(parsedUnverifiedOnly).toHaveLength(1);
    expect(parsedUnverifiedOnly[0]).toMatchObject({
      impactEntries: ['docs/b.md: 直接変更'],
      verifiedResultCount: 0,
      hasConcreteEvidence: false,
      hasUnverifiedItems: true,
      unverifiedItems: ['X-11: 実機 GitHub Actions 未実施'],
    });

    const templateWithLog = `${makePrTemplateBody()}
#### 更新ログ

| 日時 | 段階 | 対象 SHA | 更新内容 |
| --- | --- | --- | --- |
| 2026-12-18 | 短い行 | \`${HEAD_1}\` |
| 未定 | 追加 | \`${HEAD_2}\` | 日付に数字なし |
| 2026-12-19 | 追加 | なし | SHA なし |
| 2026-12-19 | base 更新 | base: \`${BASE_B}\` | 統合候補: \`${MERGE_SHA}\` で確認 |
`;
    const parsedTemplateLog = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'author-user',
      body: templateWithLog,
    });
    expect(parsedTemplateLog).toHaveLength(1);
    expect(parsedTemplateLog[0].coverageEntries).toEqual([
      {
        baseSha: BASE_A,
        headSha: HEAD_1,
        mergeCandidateSha: null,
        entryIndex: 0,
        fromUpdateLog: false,
      },
      {
        baseSha: BASE_B,
        headSha: HEAD_1,
        mergeCandidateSha: MERGE_SHA,
        entryIndex: 1,
        fromUpdateLog: true,
        date: '2026-12-19',
        stage: 'base 更新',
        description: `統合候補: ${MERGE_SHA} で確認`,
      },
    ]);
  });
});

describe('evaluateVerificationRecords', () => {
  it('tracks full PR lifecycle: CLI PR without record -> missing -> valid body or comment clears -> edit/delete restores missing', () => {
    const cliPr = makePr({
      body: 'CLI で作成した PR です。テンプレートなし。',
    });

    const initial = evaluateVerificationRecords({ pr: cliPr, comments: [] });
    expect(initial.status).toBe('missing');
    expect(initial.recordValid).toBe(false);
    expect(initial.releaseApproved).toBe(false);

    const withBodyRecord = evaluateVerificationRecords({
      pr: makePr({ body: makePrTemplateBody() }),
      comments: [],
    });
    expect(withBodyRecord.status).toBe('current');
    expect(withBodyRecord.recordValid).toBe(true);
    expect(withBodyRecord.matchedRecord?.sourceKind).toBe('pr-body');

    const validComment = makeComment({
      id: 301,
      body: makeMatrixRecord({ unverifiedSection: '該当なし' }),
    });
    const withCommentRecord = evaluateVerificationRecords({
      pr: cliPr,
      comments: [validComment],
    });
    expect(withCommentRecord.status).toBe('current');
    expect(withCommentRecord.recordValid).toBe(true);
    expect(withCommentRecord.hasUnverifiedItems).toBe(false);
    expect(withCommentRecord.matchedRecord?.sourceId).toBe(301);

    const afterInvalidEdit = evaluateVerificationRecords({
      pr: cliPr,
      comments: [{ ...validComment, body: '削除しました' }],
    });
    expect(afterInvalidEdit.status).toBe('missing');

    const afterDelete = evaluateVerificationRecords({
      pr: cliPr,
      comments: [],
    });
    expect(afterDelete.status).toBe('missing');
  });

  it('handles base-only update (#52 scenario: same head, base advances from 3d0513c to a5b813f) and clears via update log in the same guide comment', () => {
    const initialPr = makePr({ number: 52, baseSha: BASE_A, headSha: HEAD_1 });
    const recordComment = makeComment({
      id: 401,
      body: makeMatrixRecord({ baseSha: BASE_A, headSha: HEAD_1 }),
    });

    const impact = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/content/chapters/05-app-and-browser.mdx' },
        { status: 'M', path: 'src/pages/reference.astro' },
        { status: 'A', path: 'solutions/05-app-and-browser/mock-me.e2e.ts' },
        { status: 'M', path: 'tracking/docs-map.json' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });

    const eval1 = evaluateVerificationRecords({
      pr: initialPr,
      comments: [recordComment],
    });
    expect(eval1.status).toBe('current');
    const plan1 = planVerificationGuide({
      pr: initialPr,
      comments: [recordComment],
      evaluation: eval1,
      impact,
    });
    expect(plan1.kind).toBe('create');
    if (plan1.kind !== 'create') throw new Error('expected create');
    const botComment: PullRequestComment = {
      id: 900,
      user: { login: DEFAULT_BOT_LOGIN, type: 'Bot' },
      body: plan1.body,
    };

    const rebasedBasePr = makePr({
      number: 52,
      baseSha: BASE_B,
      headSha: HEAD_1,
    });
    const eval2 = evaluateVerificationRecords({
      pr: rebasedBasePr,
      comments: [recordComment, botComment],
    });
    expect(eval2.status).toBe('stale-base');
    expect(eval2.recordValid).toBe(false);
    expect(eval2.lastRecordedBaseSha).toBe(BASE_A);
    expect(eval2.lastRecordedHeadSha).toBe(HEAD_1);
    expect(eval2.latestRecord?.sourceId).toBe(401);

    const plan2 = planVerificationGuide({
      pr: rebasedBasePr,
      comments: [recordComment, botComment],
      evaluation: eval2,
      impact,
    });
    expect(plan2.kind).toBe('edit');
    if (plan2.kind !== 'edit') throw new Error('expected edit');
    expect(plan2.commentId).toBe(900);
    expect(plan2.body).toContain('base 更新に伴う最新候補の再確認待ち');
    expect(plan2.body).toContain(`前回の有効な記録 | コメント #401`);
    expect(plan2.body).toContain(BASE_A);
    expect(plan2.body).toContain(BASE_B);
    const staleBaseBotComment: PullRequestComment = {
      ...botComment,
      body: plan2.body,
    };

    const updatedRecordComment = makeComment({
      id: 401,
      body: makeMatrixRecord({
        baseSha: BASE_A,
        headSha: HEAD_1,
        updateLogRows: [
          `| 2026-12-18 | PR 作成前（実装者） | \`${HEAD_1}\` | 初回記入 |`,
          `| 2026-12-19 | マージ前（公開担当） | \`${HEAD_1}\` | base \`${BASE_B}\` の最新統合候補で再確認し合格 |`,
        ].join('\n'),
      }),
    });
    const eval3 = evaluateVerificationRecords({
      pr: rebasedBasePr,
      comments: [updatedRecordComment, staleBaseBotComment],
    });
    expect(eval3.status).toBe('current');
    expect(eval3.recordValid).toBe(true);
    expect(eval3.matchedRecord?.fromUpdateLog).toBe(true);

    const plan3 = planVerificationGuide({
      pr: rebasedBasePr,
      comments: [updatedRecordComment, staleBaseBotComment],
      evaluation: eval3,
      impact,
    });
    expect(plan3.kind).toBe('edit');
    if (plan3.kind !== 'edit') throw new Error('expected edit');
    expect(plan3.commentId).toBe(900);
    expect(plan3.body).toContain('有効な記録を確認済み');
    expect(
      findBotGuideComments([
        updatedRecordComment,
        { ...staleBaseBotComment, body: plan3.body },
      ]),
    ).toHaveLength(1);
  });

  it('detects stale-head after additional commit push, preserves lastRecordedHeadSha, and clears when update log records the new head', () => {
    const prAfterPush = makePr({ baseSha: BASE_A, headSha: HEAD_2 });
    const oldComment = makeComment({
      id: 501,
      body: makeMatrixRecord({ baseSha: BASE_A, headSha: HEAD_1 }),
    });

    const stale = evaluateVerificationRecords({
      pr: prAfterPush,
      comments: [oldComment],
      prCommitShas: [HEAD_1, HEAD_2],
    });
    expect(stale.status).toBe('stale-head');
    expect(stale.lastRecordedHeadSha).toBe(HEAD_1);
    expect(stale.lastRecordedBaseSha).toBe(BASE_A);

    const updatedComment = makeComment({
      id: 501,
      body: makeMatrixRecord({
        baseSha: BASE_A,
        headSha: HEAD_1,
        updateLogRows: [
          `| 2026-12-18 | PR 作成前（実装者） | \`${HEAD_1}\` | 初回記入 |`,
          `| 2026-12-19 | 追加コミット（実装者） | \`${HEAD_2}\` | 修正後に再確認して合格 |`,
        ].join('\n'),
      }),
    });
    const cleared = evaluateVerificationRecords({
      pr: prAfterPush,
      comments: [updatedComment],
      prCommitShas: [HEAD_1, HEAD_2],
    });
    expect(cleared.status).toBe('current');
    expect(cleared.recordValid).toBe(true);
    expect(cleared.lastRecordedHeadSha).toBe(HEAD_2);

    const prAtHead3 = makePr({
      baseSha: BASE_A,
      headSha: HEAD_3,
      body: makePrTemplateBody({
        shaCell: `base: \`${BASE_A}\` / head: \`${HEAD_2}\``,
      }),
    });
    const staleAtHead3 = evaluateVerificationRecords({
      pr: prAtHead3,
      comments: [oldComment],
      prCommitShas: [HEAD_1, HEAD_2, HEAD_3],
    });
    expect(staleAtHead3.status).toBe('stale-head');
    expect(staleAtHead3.lastRecordedHeadSha).toBe(HEAD_2);
  });

  it('ignores unauthorized third-party verification records and bot comments', () => {
    const pr = makePr({
      user: { login: 'pr-owner', type: 'User' },
      authorAssociation: 'OWNER',
      body: EMPTY_PR_TEMPLATE,
    });
    const strangerComment = makeComment({
      id: 601,
      user: { login: 'external-driveby', type: 'User' },
      authorAssociation: 'NONE',
      body: makeMatrixRecord(),
    });
    const botComment = makeComment({
      id: 602,
      user: { login: 'some-helper[bot]', type: 'Bot' },
      authorAssociation: 'NONE',
      body: makeMatrixRecord(),
    });

    const result = evaluateVerificationRecords({
      pr,
      comments: [strangerComment, botComment],
    });
    expect(result.status).toBe('missing');
    expect(result.validRecords).toEqual([]);
    expect(result.rejectedSources).toContainEqual({
      sourceKind: 'comment',
      sourceId: 601,
      reason: 'unauthorized-author',
    });
    expect(result.rejectedSources).toContainEqual({
      sourceKind: 'comment',
      sourceId: 602,
      reason: 'bot-source',
    });
  });

  it('accepts valid record with unverified reason while keeping release approval strictly separate', () => {
    const pr = makePr({
      body: makePrTemplateBody({
        resultCell: '',
        unverifiedCell:
          'X-11: 実機 GitHub Actions 未実施（公開担当へ引き継ぎ）',
      }),
    });
    const evaluation = evaluateVerificationRecords({ pr, comments: [] });
    expect(evaluation.status).toBe('current');
    expect(evaluation.recordValid).toBe(true);
    expect(evaluation.hasUnverifiedItems).toBe(true);
    expect(evaluation.releaseApproved).toBe(false);

    const impact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const guide = renderVerificationGuide({ pr, evaluation, impact });
    expect(guide).toContain('有効な記録を確認済み');
    expect(guide).toContain('未検証の必須項目 | あり（理由の記載を確認済み）');
    expect(guide).toContain('公開可否の承認とは別管理');
  });

  it('handles ambiguous vs unambiguous short SHAs and rejects < 7 char SHAs', () => {
    const shortBody = makePrTemplateBody({
      shaCell: `base: \`${BASE_A.slice(0, 7)}\` / head: \`${HEAD_1.slice(0, 7)}\``,
    });
    const pr = makePr({ body: shortBody });

    const unambiguous = evaluateVerificationRecords({
      pr,
      comments: [],
      prCommitShas: [HEAD_1],
    });
    expect(unambiguous.status).toBe('current');
    expect(unambiguous.usedShortSha).toBe(true);
    expect(unambiguous.ambiguousSha).toBe(false);

    const ambiguousHead = evaluateVerificationRecords({
      pr,
      comments: [],
      prCommitShas: [HEAD_1, COLLIDING_HEAD_OTHER],
    });
    expect(ambiguousHead.status).toBe('ambiguous-sha');
    expect(ambiguousHead.ambiguousSha).toBe(true);
    expect(ambiguousHead.recordValid).toBe(false);

    const ambiguousBase = evaluateVerificationRecords({
      pr,
      comments: [],
      prCommitShas: [HEAD_1],
      extraKnownShas: [COLLIDING_BASE_OTHER],
    });
    expect(ambiguousBase.status).toBe('ambiguous-sha');
    expect(ambiguousBase.ambiguousSha).toBe(true);

    const impact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const ambiguousGuide = renderVerificationGuide({
      pr,
      evaluation: ambiguousHead,
      impact,
    });
    expect(ambiguousGuide).toContain('短縮 SHA が一意に特定できません');
    expect(ambiguousGuide).toContain('40 文字の完全な SHA');

    const tooShortPr = makePr({
      body: makePrTemplateBody({
        shaCell: `base: \`${BASE_A.slice(0, 6)}\` / head: \`${HEAD_1.slice(0, 6)}\``,
      }),
    });
    expect(
      evaluateVerificationRecords({ pr: tooShortPr, comments: [] }).status,
    ).toBe('missing');
  });

  it('returns exact missing shape, tracks invalid vs empty rejectedSources, supports snake_case associations, verifierLogins, mergeCandidateSha collisions, short-SHA flags, and commit ordering', () => {
    const missing = evaluateVerificationRecords({
      pr: makePr({ body: null, mergeCandidateSha: null }),
      comments: [
        { id: 701, user: null, body: null, author_association: 'NONE' },
        { id: 702, user: { login: 'author-user', type: 'User' }, body: '   ' },
        {
          id: 703,
          user: { login: 'author-user', type: 'User' },
          body: 'これは通常のコメントです。',
        },
      ],
    });
    expect(missing).toEqual({
      status: 'missing',
      recordValid: false,
      releaseApproved: false,
      ambiguousSha: false,
      usedShortSha: false,
      hasUnverifiedItems: false,
      matchedRecord: null,
      latestRecord: null,
      lastRecordedHeadSha: null,
      lastRecordedBaseSha: null,
      validRecords: [],
      rejectedSources: [
        { sourceKind: 'comment', sourceId: 701, reason: 'unauthorized-author' },
        {
          sourceKind: 'comment',
          sourceId: 703,
          reason: 'invalid-or-incomplete-record',
        },
      ],
    });

    const viaSnakeAssoc = evaluateVerificationRecords({
      pr: makePr({ body: '' }),
      comments: [
        {
          id: 710,
          user: { login: 'maintainer-user', type: 'User' },
          author_association: 'MEMBER',
          body: makeMatrixRecord(),
        },
      ],
    });
    expect(viaSnakeAssoc.status).toBe('current');
    expect(viaSnakeAssoc.matchedRecord?.unverifiedItems).toEqual([
      'X-11（実機 GitHub Actions）（本 PR 範囲外の引き継ぎ事項）',
    ]);

    const viaVerifier = evaluateVerificationRecords({
      pr: makePr({ body: '' }),
      comments: [
        {
          id: 711,
          user: { login: 'qa-verifier', type: 'User' },
          author_association: 'NONE',
          body: makePrTemplateBody(),
        },
      ],
      verifierLogins: ['qa-verifier'],
    });
    expect(viaVerifier.status).toBe('current');
    expect(viaVerifier.matchedRecord?.sourceId).toBe(711);

    const collidingMerge = evaluateVerificationRecords({
      pr: makePr({
        mergeCandidateSha: COLLIDING_HEAD_OTHER,
        body: makePrTemplateBody({
          shaCell: `base: \`${BASE_A}\` / head: \`${HEAD_1.slice(0, 7)}\``,
        }),
      }),
      comments: [],
    });
    expect(collidingMerge.status).toBe('ambiguous-sha');
    expect(collidingMerge.usedShortSha).toBe(true);

    const trimmedExtraCollision = evaluateVerificationRecords({
      pr: makePr({
        body: makePrTemplateBody({
          shaCell: `base: \`${BASE_A.slice(0, 7)}\` / head: \`${HEAD_1}\``,
        }),
      }),
      comments: [],
      extraKnownShas: [`  ${COLLIDING_BASE_OTHER.toUpperCase()}  `],
    });
    expect(trimmedExtraCollision.status).toBe('ambiguous-sha');
    expect(trimmedExtraCollision.usedShortSha).toBe(true);

    const onlyShortBase = evaluateVerificationRecords({
      pr: makePr({
        body: makePrTemplateBody({
          shaCell: `base: \`${BASE_A.slice(0, 7)}\` / head: \`${HEAD_1}\``,
        }),
      }),
      comments: [],
    });
    expect(onlyShortBase.status).toBe('current');
    expect(onlyShortBase.usedShortSha).toBe(true);

    const onlyShortHead = evaluateVerificationRecords({
      pr: makePr({
        body: makePrTemplateBody({
          shaCell: `base: \`${BASE_A}\` / head: \`${HEAD_1.slice(0, 7)}\``,
        }),
      }),
      comments: [],
    });
    expect(onlyShortHead.status).toBe('current');
    expect(onlyShortHead.usedShortSha).toBe(true);

    const ambHeadBadBase = evaluateVerificationRecords({
      pr: makePr({
        baseSha: BASE_B,
        headSha: HEAD_1,
        body: makePrTemplateBody({
          shaCell: `base: \`${BASE_A}\` / head: \`${HEAD_1.slice(0, 7)}\``,
        }),
      }),
      comments: [],
      prCommitShas: [HEAD_1, COLLIDING_HEAD_OTHER],
    });
    expect(ambHeadBadBase.status).toBe('ambiguous-sha');

    const ambBaseOldHead = evaluateVerificationRecords({
      pr: makePr({
        baseSha: BASE_A,
        headSha: HEAD_2,
        body: makePrTemplateBody({
          shaCell: `base: \`${BASE_A.slice(0, 7)}\` / head: \`${HEAD_1}\``,
        }),
      }),
      comments: [],
      extraKnownShas: [COLLIDING_BASE_OTHER],
    });
    expect(ambBaseOldHead.status).toBe('stale-head');
    expect(ambBaseOldHead.lastRecordedBaseSha).toBe(BASE_A.slice(0, 7));
    expect(ambBaseOldHead.lastRecordedHeadSha).toBe(HEAD_1);

    const bothStale = evaluateVerificationRecords({
      pr: makePr({
        baseSha: BASE_B,
        headSha: HEAD_2,
        body: makePrTemplateBody({
          shaCell: `base: \`${BASE_A}\` / head: \`${HEAD_1}\``,
        }),
      }),
      comments: [],
    });
    expect(bothStale.status).toBe('stale-head');
    expect(bothStale.lastRecordedBaseSha).toBe(BASE_A);
    expect(bothStale.lastRecordedHeadSha).toBe(HEAD_1);

    const earlierCommentNewerCommit = makeComment({
      id: 720,
      body: makePrTemplateBody({
        shaCell: `base: \`${BASE_A}\` / head: \`${HEAD_2}\``,
      }),
    });
    const laterCommentOlderCommit = makeComment({
      id: 721,
      body: makePrTemplateBody({
        shaCell: `base: \`${BASE_A}\` / head: \`${HEAD_1}\``,
      }),
    });
    const orderedByCommit = evaluateVerificationRecords({
      pr: makePr({ baseSha: BASE_A, headSha: HEAD_3, body: '' }),
      comments: [earlierCommentNewerCommit, laterCommentOlderCommit],
      prCommitShas: [HEAD_1, HEAD_2, HEAD_3],
    });
    expect(orderedByCommit.status).toBe('stale-head');
    expect(orderedByCommit.lastRecordedHeadSha).toBe(HEAD_2);
    expect(orderedByCommit.latestRecord?.sourceId).toBe(720);

    const unknownShortA = makeComment({
      id: 730,
      body: makePrTemplateBody({
        shaCell: `base: \`${BASE_A}\` / head: \`1111111\``,
      }),
    });
    const unknownShortB = makeComment({
      id: 731,
      body: makePrTemplateBody({
        shaCell: `base: \`${BASE_A}\` / head: \`2222222\``,
      }),
    });
    const orderedBySeq = evaluateVerificationRecords({
      pr: makePr({ baseSha: BASE_A, headSha: HEAD_3, body: '' }),
      comments: [unknownShortA, unknownShortB],
      prCommitShas: [HEAD_1, HEAD_2, HEAD_3],
    });
    expect(orderedBySeq.status).toBe('stale-head');
    expect(orderedBySeq.lastRecordedHeadSha).toBe('2222222');
    expect(orderedBySeq.latestRecord?.sourceId).toBe(731);

    const knownBeatsUnknown = evaluateVerificationRecords({
      pr: makePr({ baseSha: BASE_A, headSha: HEAD_3, body: '' }),
      comments: [laterCommentOlderCommit, unknownShortB],
      prCommitShas: [HEAD_1, HEAD_2, HEAD_3],
    });
    expect(knownBeatsUnknown.lastRecordedHeadSha).toBe(HEAD_1);
    expect(knownBeatsUnknown.latestRecord?.sourceId).toBe(721);

    const knownAfterUnknown = evaluateVerificationRecords({
      pr: makePr({ baseSha: BASE_A, headSha: HEAD_3, body: '' }),
      comments: [unknownShortA, laterCommentOlderCommit],
      prCommitShas: [HEAD_1, HEAD_2, HEAD_3],
    });
    expect(knownAfterUnknown.lastRecordedHeadSha).toBe(HEAD_1);
    expect(knownAfterUnknown.latestRecord?.sourceId).toBe(721);
  });
});

describe('analyzeImpact', () => {
  it('maps diff (02-locators.mdx + reference.astro) to Chapter 02, adjacent chapters, learning path, UI checks, and X-04 not-applicable with reason', () => {
    const impact = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/content/chapters/02-locators.mdx' },
        { status: 'M', path: 'src/pages/reference.astro' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });

    expect(impact.diffIndeterminate).toBe(false);
    expect(impact.x04).toEqual({
      status: 'not-applicable',
      reason: '`src/lib/`・`scripts/lib/` の変更・移動なし（理由付き対象外）',
      paths: [],
    });
    expect(impact.chapters).toEqual([
      {
        slug: '02-locators',
        label: '第 02 章',
        prev: { slug: '01-setup-and-first-run', label: '第 01 章' },
        next: { slug: '03-expect', label: '第 03 章' },
        sources: ['src/content/chapters/02-locators.mdx'],
      },
    ]);
    expect(impact.requiresUiVerification).toBe(true);
    const chapterItem = impact.items.find(
      (i) => i.id === 'chapter:02-locators',
    );
    expect(chapterItem?.checks).toContain(
      '前後章との接続（前: 第 01 章 / 次: 第 03 章）',
    );
    expect(chapterItem?.checks).toContain('学習経路（観点 08・09）');
    expect(
      impact.items.find((i) => i.id === 'ui-verification')?.checks[0],
    ).toContain('X-05・X-06');
    expect(impact.unclassifiedPaths).toEqual([]);
  });

  it('maps diff (chapter 05 + solutions + reference page + tracking/docs-map.json) to Chapter 05, prev/next, X-05/X-06, X-07/X-08, and X-04 not-applicable', () => {
    const impact = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/content/chapters/05-app-and-browser.mdx' },
        { status: 'M', path: 'src/pages/reference.astro' },
        { status: 'M', path: 'solutions/05-app-and-browser/mock-me.e2e.ts' },
        { status: 'M', path: 'tracking/docs-map.json' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });

    expect(impact.x04.status).toBe('not-applicable');
    expect(impact.chapters).toEqual([
      {
        slug: '05-app-and-browser',
        label: '第 05 章',
        prev: { slug: '04-test-structure', label: '第 04 章' },
        next: { slug: '06-agent-steps', label: '第 06 章' },
        sources: [
          'solutions/05-app-and-browser/mock-me.e2e.ts',
          'src/content/chapters/05-app-and-browser.mdx',
        ],
      },
    ]);
    expect(
      impact.items.find((i) => i.id === 'chapter:05-app-and-browser')?.checks,
    ).toContain('解答例（観点 10）');
    expect(impact.items.find((i) => i.id === 'ui-verification')).toBeDefined();
    expect(impact.items.find((i) => i.id === 'tracking-deps')?.checks).toEqual([
      '`pnpm release:diff` 採否判断',
      'X-07・X-08（公式仕様準拠確認）',
      '影響章の再検証',
    ]);
  });

  it('maps diff (src/lib/*) to X-04 required', () => {
    const impact = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/lib/chapter-ts-snippets.ts' },
        { status: 'M', path: 'src/lib/chapter-ts-snippets.test.ts' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });

    expect(impact.x04).toEqual({
      status: 'required',
      reason:
        '`src/lib/` または `scripts/lib/` に変更・移動があるため `pnpm mutate`（X-04）を実行する',
      paths: [
        'src/lib/chapter-ts-snippets.test.ts',
        'src/lib/chapter-ts-snippets.ts',
      ],
    });
  });

  it('keeps doc/skill diff concise: includes docs and skills checks, X-04 not-applicable, and NO X-05/X-06', () => {
    const impact = analyzeImpact({
      prFiles: [
        { status: 'M', path: '.agents/skills/pr-verification/SKILL.md' },
        { status: 'M', path: 'docs/release-checklist.md' },
        { status: 'M', path: 'docs/curriculum-verification-matrix.md' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });

    expect(impact.x04.status).toBe('not-applicable');
    expect(impact.requiresUiVerification).toBe(false);
    expect(impact.items.map((item) => item.id)).toEqual([
      'baseline',
      'x04',
      'skills-hooks',
      'docs',
    ]);
  });

  it('triggers X-04 when renaming into OR out of src/lib/ or scripts/lib/', () => {
    const movedIn = analyzeImpact({
      prFiles: [
        { status: 'R', previousPath: 'docs/a.md', path: 'src/lib/a.ts' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(movedIn.x04.status).toBe('required');
    expect(movedIn.x04.paths).toEqual(['src/lib/a.ts']);
    expect(movedIn.items.find((i) => i.id === 'docs')).toBeDefined();

    const movedOut = analyzeImpact({
      prFiles: [
        { status: 'R', previousPath: 'src/lib/a.ts', path: 'docs/a.md' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(movedOut.x04.status).toBe('required');
    expect(movedOut.x04.paths).toEqual(['src/lib/a.ts']);
    expect(movedOut.items.find((i) => i.id === 'docs')).toBeDefined();

    const movedOutScriptsLib = analyzeImpact({
      prFiles: [
        {
          status: 'renamed',
          previousPath: 'scripts/lib/helper.mjs',
          path: 'scripts/helper.mjs',
        },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(movedOutScriptsLib.x04.status).toBe('required');
    expect(movedOutScriptsLib.x04.paths).toEqual(['scripts/lib/helper.mjs']);
  });

  it('maps chapter images via imageToChapters, prefix fallback, and flags unresolved images as 要確認', () => {
    const viaMap = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/assets/chapters/11/home-web-darwin.png' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
      imageToChapters: {
        'src/assets/chapters/11/home-web-darwin.png': [
          '11-page-objects-and-visual',
        ],
      },
    });
    expect(viaMap.requiresUiVerification).toBe(true);
    expect(viaMap.items.find((i) => i.id === 'chapter-assets')).toMatchObject({
      target: '章画像参照元（第 11 章（`11-page-objects-and-visual`））',
      checks: ['画像表示確認', 'X-05（ローカル画面操作）'],
      needsConfirmation: false,
    });
    expect(
      viaMap.items.find((i) => i.id === 'chapter-assets-unresolved'),
    ).toBeUndefined();

    const viaFallback = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/assets/chapters/11/home-web-darwin.png' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(
      viaFallback.items.find((i) => i.id === 'chapter-assets')?.target,
    ).toContain('11-page-objects-and-visual');

    const unresolved = analyzeImpact({
      prFiles: [{ status: 'A', path: 'src/assets/chapters/99/orphan.png' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(
      unresolved.items.find((i) => i.id === 'chapter-assets'),
    ).toBeUndefined();
    expect(
      unresolved.items.find((i) => i.id === 'chapter-assets-unresolved'),
    ).toMatchObject({
      needsConfirmation: true,
      paths: ['src/assets/chapters/99/orphan.png'],
    });
  });

  it('expands special src/lib consumer ripples including progress-store.ts and notes setup chapter Node.js premise', () => {
    const progressImpact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'src/lib/progress-store.ts' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(progressImpact.x04.status).toBe('required');
    expect(progressImpact.requiresUiVerification).toBe(true);
    const ripple = progressImpact.items.find(
      (i) => i.id === 'lib-progress-store',
    );
    expect(ripple?.target).toContain('index.astro');
    expect(ripple?.target).toContain('curriculum.astro');
    expect(ripple?.target).toContain('ChapterLayout.astro');
    expect(ripple?.target).toContain('ChapterProgressToggle.astro');
    expect(ripple?.checks).toEqual([
      '観点 13（データ保全）',
      '進捗の保存・再開確認',
      'X-05（ローカル画面操作）',
    ]);

    const otherLibRipples = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/lib/errors.ts' },
        { status: 'M', path: 'src/lib/search-controller.ts' },
        { status: 'M', path: 'src/lib/chapter-utils.ts' },
        { status: 'M', path: 'src/lib/release-lock.ts' },
        { status: 'M', path: 'src/lib/solutions.ts' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(otherLibRipples.items.map((i) => i.id)).toEqual(
      expect.arrayContaining([
        'lib-errors',
        'lib-search-controller',
        'lib-chapter-utils',
        'lib-release-lock',
        'lib-solutions',
      ]),
    );

    const setupImpact = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/content/chapters/setup.mdx' },
        { status: 'M', path: '.node-version' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(
      setupImpact.items.find((i) => i.id === 'chapter:setup')?.checks,
    ).toContain('第 00 章（Node.js 要件前提）および過去の「対象外」の見直し');
    expect(
      setupImpact.items.find((i) => i.id === 'common-config')?.checks,
    ).toContain('第 00 章を含む Node.js 要件前提の再評価');
  });

  it('marks diff fetch failure and truncation as indeterminate (確認不能) and NEVER marks X-04 as not-applicable', () => {
    for (const diffStatus of ['truncated', 'error'] as const) {
      const impact = analyzeImpact({
        prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
        diffStatus,
        diffErrorMessage: 'API limit reached',
        chapterOrder: CHAPTER_ORDER,
      });

      expect(impact.diffIndeterminate).toBe(true);
      expect(impact.x04.status).toBe('needs-confirmation');
      expect(impact.x04.reason).toContain('確認不能（要確認）');

      const pr = makePr();
      const evaluation = evaluateVerificationRecords({ pr, comments: [] });
      const guide = renderVerificationGuide({ pr, evaluation, impact });
      expect(guide).toContain('確認不能（要確認）');
      expect(guide).not.toContain('影響なし');
      expect(guide).not.toContain('対象外（理由を検証記録へ明記）');
    }
  });

  it('flags unclassified paths as 要確認 and never silently treats them as 対象外', () => {
    const impact = analyzeImpact({
      prFiles: [{ status: 'A', path: 'custom-tool/settings.yaml' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });

    expect(impact.unclassifiedPaths).toEqual(['custom-tool/settings.yaml']);
    expect(impact.items.find((i) => i.id === 'unclassified')).toMatchObject({
      target: '未分類パス（要確認）',
      needsConfirmation: true,
      paths: ['custom-tool/settings.yaml'],
    });
  });

  it('unions prFiles and sinceLastReviewFiles so delta paths are included in impact analysis', () => {
    const impact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      sinceLastReviewFiles: [
        { status: 'M', path: 'scripts/lib/pr-verification.mjs' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });

    expect(impact.sinceLastReviewPaths).toEqual([
      'scripts/lib/pr-verification.mjs',
    ]);
    expect(impact.x04.status).toBe('required');
  });

  it('classifies workflows, operational scripts, sync-skills overlap, and boundary chapters (first/last)', () => {
    const impact = analyzeImpact({
      prFiles: [
        { status: 'A', path: '.github/workflows/pr-verification.yml' },
        { status: 'A', path: 'scripts/pr-verification-check.mjs' },
        { status: 'M', path: '.github/scripts/sync-skills.sh' },
        {
          status: 'M',
          path: 'src/content/chapters/a1-appendix-tools-and-settings.mdx',
        },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });

    expect(impact.x04.status).toBe('not-applicable');
    expect(
      impact.items.find((i) => i.id === 'workflows-scripts')?.paths,
    ).toEqual([
      '.github/scripts/sync-skills.sh',
      '.github/workflows/pr-verification.yml',
      'scripts/pr-verification-check.mjs',
    ]);
    expect(impact.items.find((i) => i.id === 'skills-hooks')?.paths).toEqual([
      '.github/scripts/sync-skills.sh',
    ]);

    const manifestImpact = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'scripts/sync-skills.mjs' },
        { status: 'M', path: 'scripts/lib/skill-sync-manifest.json' },
        { status: 'M', path: 'scripts/lib/skill-sync-manifest.mjs' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(
      manifestImpact.items.find((i) => i.id === 'skills-hooks')?.paths,
    ).toEqual([
      'scripts/lib/skill-sync-manifest.json',
      'scripts/lib/skill-sync-manifest.mjs',
      'scripts/sync-skills.mjs',
    ]);
    expect(impact.chapters).toEqual([
      {
        slug: 'a1-appendix-tools-and-settings',
        label: '付録 A',
        prev: { slug: '12-ci-and-reporters', label: '第 12 章' },
        next: null,
        sources: ['src/content/chapters/a1-appendix-tools-and-settings.mdx'],
      },
    ]);
  });

  it('classifies every common config, root doc, lib consumer ripple, and static rule path with exact ImpactItem fields and path normalization', () => {
    const normalized = analyzeImpact({
      prFiles: [
        { status: 'M', path: './docs\\release-checklist.md' },
        { status: 'M', path: 'src\\lib\\custom.ts' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(normalized.touchedPaths).toEqual([
      'docs/release-checklist.md',
      'src/lib/custom.ts',
    ]);
    expect(normalized.unclassifiedPaths).toEqual([]);
    expect(normalized.items[0]).toEqual({
      id: 'baseline',
      category: 'baseline',
      target: 'リポジトリ全体（必須自動検査）',
      checks: [
        'X-01（`pnpm check`）',
        'X-02（`pnpm test`）',
        'X-03（`pnpm build`）',
      ],
      reason: 'すべての PR で必須',
      paths: [],
      needsConfirmation: false,
    });
    expect(normalized.items[1]).toEqual({
      id: 'x04',
      category: 'mutation',
      target: '変異テスト（X-04: `pnpm mutate`）',
      checks: ['X-04（`pnpm mutate`）を実行'],
      reason:
        '`src/lib/` または `scripts/lib/` に変更・移動があるため `pnpm mutate`（X-04）を実行する',
      paths: ['src/lib/custom.ts'],
      needsConfirmation: false,
    });

    const truncated = analyzeImpact({
      prFiles: [],
      diffStatus: 'truncated',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(truncated.items[1]).toEqual({
      id: 'x04',
      category: 'mutation',
      target: '変異テスト（X-04: `pnpm mutate`）',
      checks: ['確認不能（要確認）'],
      reason:
        '差分一覧が途中で打ち切られたため確認不能（要確認）。`src/lib/`・`scripts/lib/` の変更有無を手元の `git diff --name-status -M` で確認してください',
      paths: [],
      needsConfirmation: true,
    });
    const fetchErr = analyzeImpact({
      prFiles: [],
      diffStatus: 'error',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(fetchErr.items[1].reason).toBe(
      '差分一覧を取得できなかったため確認不能（要確認）。`src/lib/`・`scripts/lib/` の変更有無を手元の `git diff --name-status -M` で確認してください',
    );
    const notApp = analyzeImpact({
      prFiles: [{ status: 'M', path: 'README.md' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(notApp.items[1]).toMatchObject({
      checks: ['対象外（理由を検証記録へ明記）'],
      needsConfirmation: false,
    });

    const configPaths = [
      'astro.config.mjs',
      'ec.config.mjs',
      'wrangler.jsonc',
      'src/content.config.ts',
      'biome.json',
      'vitest.config.ts',
      'mutator.config.ts',
      'mutator.accepted.json',
      'tsconfig.json',
      'tsconfig.solutions.json',
    ];
    for (const path of configPaths) {
      const result = analyzeImpact({
        prFiles: [{ status: 'M', path }],
        diffStatus: 'ok',
        chapterOrder: CHAPTER_ORDER,
      });
      expect(result.unclassifiedPaths, path).toEqual([]);
      expect(
        result.items.find((i) => i.id === 'common-config'),
        path,
      ).toEqual({
        id: 'common-config',
        category: 'config',
        target: '共通設定・ビルド・検証設定',
        checks: ['共通設定の波及確認', '過去の「対象外」の見直し'],
        reason: '共通設定ファイルの変更に伴う全体波及確認',
        paths: [path],
        needsConfirmation: false,
      });
    }

    const docPaths = [
      'AGENTS.md',
      'CONTRIBUTING.md',
      'README.md',
      'GLOSSARY.md',
      'SECURITY.md',
      'CODE_OF_CONDUCT.md',
      '.github/PULL_REQUEST_TEMPLATE.md',
      '.github/ISSUE_TEMPLATE/bug.yml',
    ];
    for (const path of docPaths) {
      const result = analyzeImpact({
        prFiles: [{ status: 'M', path }],
        diffStatus: 'ok',
        chapterOrder: CHAPTER_ORDER,
      });
      expect(result.unclassifiedPaths, path).toEqual([]);
      expect(
        result.items.find((i) => i.id === 'docs'),
        path,
      ).toEqual({
        id: 'docs',
        category: 'docs',
        target: '運用文書・ドキュメント',
        checks: [
          '相対リンク実在確認',
          '禁止表記の確認',
          '`docs/release-checklist.md` との整合確認',
        ],
        reason: 'ドキュメント・テンプレートの変更',
        paths: [path],
        needsConfirmation: false,
      });
    }

    const expectedRipples = [
      {
        path: 'src/lib/progress-store.ts',
        id: 'lib-progress-store',
        target:
          '進捗保存・再開（`index.astro`・`curriculum.astro`・`ChapterLayout.astro`・`ChapterProgressToggle.astro`）',
        checks: [
          '観点 13（データ保全）',
          '進捗の保存・再開確認',
          'X-05（ローカル画面操作）',
        ],
        reason: '`src/lib/progress-store.ts` の変更に伴う利用側への波及',
        requiresUi: true,
      },
      {
        path: 'src/lib/errors.ts',
        id: 'lib-errors',
        target: 'エラーコード逆引き（`/errors/`）',
        checks: ['観点 05', 'X-05（ローカル画面操作）'],
        reason: '`src/lib/errors.ts` の変更に伴う `/errors/` ページへの波及',
        requiresUi: true,
      },
      {
        path: 'src/lib/search-controller.ts',
        id: 'lib-search-controller',
        target: 'サイト内検索（`SearchModal.astro`）',
        checks: ['サイト内検索の動作確認', 'X-05（ローカル画面操作）'],
        reason:
          '`src/lib/search-controller.ts` の変更に伴う検索モーダルへの波及',
        requiresUi: true,
      },
      {
        path: 'src/lib/chapter-utils.ts',
        id: 'lib-chapter-utils',
        target: 'カリキュラム一覧・学習経路',
        checks: ['観点 09（学習経路）', 'X-05（ローカル画面操作）'],
        reason: '`src/lib/chapter-utils.ts` の変更に伴う一覧・遷移への波及',
        requiresUi: true,
      },
      {
        path: 'src/lib/chapters.ts',
        id: 'lib-chapters',
        target: 'カリキュラム一覧・学習経路',
        checks: ['観点 09（学習経路）', 'X-05（ローカル画面操作）'],
        reason: '`src/lib/chapters.ts` の変更に伴う一覧・遷移への波及',
        requiresUi: true,
      },
      {
        path: 'src/lib/release-lock.ts',
        id: 'lib-release-lock',
        target: 'トップ・フッター版表示および基準リリース整合',
        checks: ['トップ・フッター版表示の確認', 'X-07・X-08（公式仕様準拠）'],
        reason:
          '`src/lib/release-lock.ts` の変更に伴う版表示とロック参照への波及',
        requiresUi: false,
      },
      {
        path: 'src/lib/solutions.ts',
        id: 'lib-solutions',
        target: '解答例表示',
        checks: ['観点 10（解答例表示・参照整合）'],
        reason: '`src/lib/solutions.ts` の変更に伴う解答例読み込みへの波及',
        requiresUi: false,
      },
    ];
    for (const expected of expectedRipples) {
      const result = analyzeImpact({
        prFiles: [{ status: 'M', path: expected.path }],
        diffStatus: 'ok',
        chapterOrder: CHAPTER_ORDER,
      });
      expect(result.requiresUiVerification, expected.path).toBe(
        expected.requiresUi,
      );
      expect(
        result.items.find((i) => i.id === expected.id),
        expected.path,
      ).toEqual({
        id: expected.id,
        category: 'lib-ripple',
        target: expected.target,
        checks: expected.checks,
        reason: expected.reason,
        paths: [expected.path],
        needsConfirmation: false,
      });
    }

    const uiRes = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/components/Nav.astro' },
        { status: 'M', path: 'src/layouts/Base.astro' },
        { status: 'M', path: 'src/styles/app.css' },
        { status: 'M', path: 'public/favicon.svg' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(uiRes.items.find((i) => i.id === 'ui-verification')).toEqual({
      id: 'ui-verification',
      category: 'ui',
      target: 'サイト UI・ページ・共通部品',
      checks: [
        'X-05・X-06（`verify-e2e-zero-to-hero` ローカル画面操作・キーボード操作・アクセシビリティ）',
      ],
      reason:
        'ページ・コンポーネント・レイアウト・スタイル・公開静的ファイルの変更・移動',
      paths: [
        'public/favicon.svg',
        'src/components/Nav.astro',
        'src/layouts/Base.astro',
        'src/styles/app.css',
      ],
      needsConfirmation: false,
    });

    for (const depPath of ['package.json', 'pnpm-lock.yaml']) {
      const depRes = analyzeImpact({
        prFiles: [{ status: 'M', path: depPath }],
        diffStatus: 'ok',
        chapterOrder: CHAPTER_ORDER,
      });
      expect(depRes.items.find((i) => i.id === 'tracking-deps')).toEqual({
        id: 'tracking-deps',
        category: 'tracking',
        target: '基準リリース・依存関係',
        checks: [
          '`pnpm release:diff` 採否判断',
          'X-07・X-08（公式仕様準拠確認）',
          '影響章の再検証',
        ],
        reason: '`tracking/`・`package.json`・`pnpm-lock.yaml` の変更',
        paths: [depPath],
        needsConfirmation: false,
      });
    }

    for (const skillPath of [
      '.agents/hooks/self-test.sh',
      '.agents/hooks.json',
      '.claude/skills/foo',
      '.codex/config.toml',
    ]) {
      const skillRes = analyzeImpact({
        prFiles: [{ status: 'M', path: skillPath }],
        diffStatus: 'ok',
        chapterOrder: CHAPTER_ORDER,
      });
      expect(skillRes.items.find((i) => i.id === 'skills-hooks')).toEqual({
        id: 'skills-hooks',
        category: 'skills',
        target: 'スキル・hook 定義',
        checks: [
          '`bash .github/scripts/sync-skills.sh --check`',
          '`bash .agents/hooks/self-test.sh`',
          '相対リンク・`.claude/skills/` シンボリックリンク実在確認',
        ],
        reason: 'スキル・hook 関連ファイルの変更',
        paths: [skillPath],
        needsConfirmation: false,
      });
    }

    const dependabotRes = analyzeImpact({
      prFiles: [{ status: 'M', path: '.github/dependabot.yml' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(
      dependabotRes.items.find((i) => i.id === 'workflows-scripts'),
    ).toEqual({
      id: 'workflows-scripts',
      category: 'workflows',
      target: 'ワークフロー・運用スクリプト',
      checks: ['権限最小化の確認', '起動条件の確認', '運用手順との整合確認'],
      reason: 'GitHub Actions ワークフロー・運用スクリプトの変更',
      paths: ['.github/dependabot.yml'],
      needsConfirmation: false,
    });

    const anchoredUnclassified = [
      'nested/src/pages/a.astro',
      'nested/tsconfig.json',
      'tsconfig.json.bak',
      'tsconfig/a.json',
      'nested/scripts/check.mjs',
      'scripts/check.mjs.bak',
      'nested/src/content/chapters/01.mdx',
      'src/content/chapters/01.mdx.bak',
      'nested/solutions/01/a.ts',
      'nested/src/assets/chapters/11/a.png',
    ];
    const anchorRes = analyzeImpact({
      prFiles: anchoredUnclassified.map((path) => ({ status: 'A', path })),
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(anchorRes.unclassifiedPaths).toEqual(
      [...anchoredUnclassified].sort(),
    );
    expect(anchorRes.items.find((i) => i.id === 'unclassified')).toEqual({
      id: 'unclassified',
      category: 'unclassified',
      target: '未分類パス（要確認）',
      checks: ['影響範囲と再検証対象を手動で特定（無断で対象外にしない）'],
      reason: '影響範囲表の既定カテゴリに該当しないパスが含まれるため要確認',
      paths: [...anchoredUnclassified].sort(),
      needsConfirmation: true,
    });
  });

  it('sorts known and unknown chapters, supports solution-only chapters, and splits resolved vs unresolved chapter assets', () => {
    const multiChapter = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/content/chapters/z-unknown.mdx' },
        { status: 'M', path: 'src/content/chapters/a-unknown.mdx' },
        { status: 'M', path: 'src/content/chapters/04-test-structure.mdx' },
        { status: 'M', path: 'solutions/03-expect/delayed-response.e2e.ts' },
        { status: 'M', path: 'src/content/chapters/setup.mdx' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(multiChapter.unclassifiedPaths).toEqual([]);
    expect(multiChapter.chapters.map((c) => c.slug)).toEqual([
      'setup',
      '03-expect',
      '04-test-structure',
      'a-unknown',
      'z-unknown',
    ]);
    expect(multiChapter.chapters[0].prev).toBeNull();
    expect(multiChapter.chapters[0].next).toEqual({
      slug: '00-typescript-basics',
      label: '第 00 章',
    });
    expect(
      multiChapter.items.find((i) => i.id === 'chapter:03-expect'),
    ).toEqual({
      id: 'chapter:03-expect',
      category: 'chapter',
      target: '第 03 章（`03-expect`）',
      checks: [
        '第 03 章（`03-expect`）の確認',
        '前後章との接続（前: 第 02 章 / 次: 第 04 章）',
        '学習経路（観点 08・09）',
        '解答例（観点 10）',
      ],
      reason: '章本文または解答例の変更・移動',
      paths: ['solutions/03-expect/delayed-response.e2e.ts'],
      needsConfirmation: false,
    });
    expect(
      multiChapter.items.find((i) => i.id === 'chapter:a-unknown'),
    ).toEqual({
      id: 'chapter:a-unknown',
      category: 'chapter',
      target: 'a-unknown（`a-unknown`）',
      checks: [
        'a-unknown（`a-unknown`）の確認',
        '前後章との接続',
        '学習経路（観点 08・09）',
      ],
      reason: '章本文または解答例の変更・移動',
      paths: ['src/content/chapters/a-unknown.mdx'],
      needsConfirmation: false,
    });

    const mixedAssets = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'src/assets/chapters/setup/intro.png' },
        { status: 'M', path: 'src/assets/chapters/shared/multi.png' },
        { status: 'M', path: 'src/assets/chapters/11/empty-map.png' },
        { status: 'A', path: 'src/assets/chapters/top-level.png' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
      imageToChapters: {
        'src/assets/chapters/shared/multi.png': ['unknown-ch', '02-locators'],
        'src/assets/chapters/11/empty-map.png': [],
      },
    });
    expect(mixedAssets.unclassifiedPaths).toEqual([]);
    expect(mixedAssets.items.find((i) => i.id === 'chapter-assets')).toEqual({
      id: 'chapter-assets',
      category: 'chapter-assets',
      target:
        '章画像参照元（第 02 章（`02-locators`）・第 11 章（`11-page-objects-and-visual`）・環境セットアップ（`setup`）・`unknown-ch`）',
      checks: ['画像表示確認', 'X-05（ローカル画面操作）'],
      reason: '`src/assets/chapters/` の画像変更・移動',
      paths: [
        'src/assets/chapters/11/empty-map.png',
        'src/assets/chapters/setup/intro.png',
        'src/assets/chapters/shared/multi.png',
      ],
      needsConfirmation: false,
    });
    expect(
      mixedAssets.items.find((i) => i.id === 'chapter-assets-unresolved'),
    ).toEqual({
      id: 'chapter-assets-unresolved',
      category: 'chapter-assets',
      target: '参照元の章が未特定の画像（要確認）',
      checks: ['参照元の章を特定して画像表示確認', 'X-05（ローカル画面操作）'],
      reason: '画像パスから参照元の章を自動特定できないため要確認',
      paths: ['src/assets/chapters/top-level.png'],
      needsConfirmation: true,
    });
  });
});

describe('extractChapterMetadata', () => {
  it('sorts chapters by frontmatter order and extracts asset image references', () => {
    const metadata = extractChapterMetadata([
      {
        slug: 'a1-appendix-tools-and-settings',
        content: `---\nchapterNumber: "A"\norder: 17\npart: "appendix"\n---\n本文`,
      },
      {
        slug: '11-page-objects-and-visual',
        content: `---\nchapterNumber: "11"\norder: 11\npart: "part-1"\n---\n![home](../../assets/chapters/11/home-web-darwin.png)\n![nav](../../assets/chapters/11/navigation-web-darwin.png)`,
      },
      {
        slug: 'setup',
        content: `---\nchapterNumber: "準備"\norder: -1\npart: "setup"\n---\n準備`,
      },
    ]);

    expect(metadata.chapterOrder).toEqual([
      { slug: 'setup', label: '環境セットアップ' },
      { slug: '11-page-objects-and-visual', label: '第 11 章' },
      { slug: 'a1-appendix-tools-and-settings', label: '付録 A' },
    ]);
    expect(metadata.imageToChapters).toEqual({
      'src/assets/chapters/11/home-web-darwin.png': [
        '11-page-objects-and-visual',
      ],
      'src/assets/chapters/11/navigation-web-darwin.png': [
        '11-page-objects-and-visual',
      ],
    });
  });

  it('handles missing frontmatter, non-numeric order, tied order tie-breakers, quotes, unknown part, shared assets, and relative/src asset paths', () => {
    const metadata = extractChapterMetadata([
      {
        slug: 'no-frontmatter',
        content: 'plain text ![a](src/assets/chapters/z/img.png)',
      },
      {
        slug: 'bad-order',
        content:
          "---\norder: abc\npart: 'custom'\nchapterNumber: '99'\n---\n![b](./assets/chapters/a/shared.png)",
      },
      {
        slug: 'tie-b',
        content:
          '---\norder: 5\npart: part-1\n  order: 0\n---\n![c](../assets/chapters/a/shared.png)',
      },
      {
        slug: 'tie-a',
        content:
          '---\norder: 5\npart: part-1\nchapterNumber: 05\n---\n![d](../../assets/chapters/a/shared.png)',
      },
    ]);

    expect(metadata.chapterOrder).toEqual([
      { slug: 'tie-a', label: '第 05 章' },
      { slug: 'tie-b', label: 'tie-b' },
      { slug: 'bad-order', label: 'bad-order' },
      { slug: 'no-frontmatter', label: 'no-frontmatter' },
    ]);
    expect(Object.keys(metadata.imageToChapters)).toEqual([
      'src/assets/chapters/a/shared.png',
      'src/assets/chapters/z/img.png',
    ]);
    expect(
      metadata.imageToChapters['src/assets/chapters/a/shared.png'],
    ).toEqual(['bad-order', 'tie-a', 'tie-b']);
  });
});

describe('planVerificationGuide', () => {
  const basePr = makePr();
  const docImpact = analyzeImpact({
    prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
    diffStatus: 'ok',
    chapterOrder: CHAPTER_ORDER,
  });

  it('creates once, returns noop when unchanged, edits in place on state change, and ignores spoofed non-bot markers', () => {
    const missingEval = evaluateVerificationRecords({
      pr: basePr,
      comments: [],
    });

    const spoofedComment: PullRequestComment = {
      id: 700,
      user: { login: 'author-user', type: 'User' },
      body: `${GUIDE_MARKER_PREFIX} {"version":1,"pr":76} -->\n偽のガイド`,
    };

    const firstPlan = planVerificationGuide({
      pr: basePr,
      comments: [spoofedComment],
      evaluation: missingEval,
      impact: docImpact,
    });
    expect(firstPlan.kind).toBe('create');
    if (firstPlan.kind !== 'create') throw new Error('expected create');
    expect(firstPlan.body.split('\n', 1)[0]).toBe(
      `${GUIDE_MARKER_PREFIX} {"version":1,"pr":76,"baseSha":"${BASE_A}","headSha":"${HEAD_1}","status":"missing"} -->`,
    );
    expect(firstPlan.body).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);

    const botComment: PullRequestComment = {
      id: 701,
      user: { login: DEFAULT_BOT_LOGIN, type: 'Bot' },
      body: firstPlan.body,
    };

    const secondPlan = planVerificationGuide({
      pr: basePr,
      comments: [spoofedComment, botComment],
      evaluation: missingEval,
      impact: docImpact,
    });
    expect(secondPlan).toEqual({
      kind: 'noop',
      reason: 'unchanged',
      commentId: 701,
    });

    const validComment = makeComment({
      id: 702,
      body: makeMatrixRecord({ unverifiedSection: '該当なし' }),
    });
    const currentEval = evaluateVerificationRecords({
      pr: basePr,
      comments: [spoofedComment, botComment, validComment],
    });
    const thirdPlan = planVerificationGuide({
      pr: basePr,
      comments: [spoofedComment, botComment, validComment],
      evaluation: currentEval,
      impact: docImpact,
    });
    expect(thirdPlan.kind).toBe('edit');
    if (thirdPlan.kind !== 'edit') throw new Error('expected edit');
    expect(thirdPlan.commentId).toBe(701);
    expect(thirdPlan.body.split('\n', 1)[0]).toBe(
      `${GUIDE_MARKER_PREFIX} {"version":1,"pr":76,"baseSha":"${BASE_A}","headSha":"${HEAD_1}","status":"current"} -->`,
    );
    expect(thirdPlan.body).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);
  });

  it('skips update (noop stale-run) without regressing when livePr headSha or baseSha moved ahead', () => {
    const missingEval = evaluateVerificationRecords({
      pr: basePr,
      comments: [],
    });

    expect(
      planVerificationGuide({
        pr: basePr,
        livePr: { baseSha: BASE_A, headSha: HEAD_2, body: basePr.body },
        comments: [],
        evaluation: missingEval,
        impact: docImpact,
      }),
    ).toEqual({ kind: 'noop', reason: 'stale-run' });

    expect(
      planVerificationGuide({
        pr: basePr,
        livePr: { baseSha: BASE_B, headSha: HEAD_1, body: basePr.body },
        comments: [],
        evaluation: missingEval,
        impact: docImpact,
      }),
    ).toEqual({ kind: 'noop', reason: 'stale-run' });
  });

  it('skips guide writes when the PR body changes without a SHA change', () => {
    const pr = makePr({ body: makeV3PrBody() });
    const evaluation = evaluateVerificationRecords({ pr, comments: [] });
    const input = { pr, comments: [], evaluation, impact: docImpact };
    const livePr = {
      baseRef: 'main',
      baseSha: BASE_A,
      headSha: HEAD_1,
      body: pr.body,
    };

    expect(planVerificationGuide({ ...input, livePr }).kind).toBe('create');
    expect(
      planVerificationGuide({
        ...input,
        livePr: { ...livePr, body: makeV3PrBody({ decision: '公開保留' }) },
      }),
    ).toEqual({ kind: 'noop', reason: 'stale-run' });
    expect(
      planVerificationGuide({ ...input, livePr: { ...livePr, body: null } }),
    ).toEqual({ kind: 'noop', reason: 'stale-run' });
  });

  it('treats a null and empty PR body as the same snapshot', () => {
    const pr = makePr({ body: '' });
    const evaluation = evaluateVerificationRecords({ pr, comments: [] });
    expect(
      planVerificationGuide({
        pr,
        livePr: {
          baseRef: 'main',
          baseSha: BASE_A,
          headSha: HEAD_1,
          body: null,
        },
        comments: [],
        evaluation,
        impact: docImpact,
      }).kind,
    ).toBe('create');
  });

  it('keeps rendered comment body within GitHub COMMENT_BODY_LIMIT even on huge diffs', () => {
    const hugeImpact = analyzeImpact({
      prFiles: Array.from({ length: 1500 }, (_, i) => ({
        status: 'M',
        path: `src/content/chapters/chapter-${String(i).padStart(4, '0')}.mdx`,
      })),
      diffStatus: 'ok',
      chapterOrder: Array.from({ length: 1500 }, (_, i) => ({
        slug: `chapter-${String(i).padStart(4, '0')}`,
        label: `第 ${i} 章`,
      })),
    });
    const missingEval = evaluateVerificationRecords({
      pr: basePr,
      comments: [],
    });
    const rendered = renderVerificationGuide({
      pr: basePr,
      evaluation: missingEval,
      impact: hugeImpact,
    });
    expect(rendered.length).toBeLessThanOrEqual(COMMENT_BODY_LIMIT);
    expect(rendered).toContain('文字数上限のため一部を省略しました');
  });

  it('renders stale-head delta paths, missing mergeCandidateSha, short-SHA reminder, and zero forbidden dashes across all states', () => {
    const prNoMerge = makePr({
      headSha: HEAD_2,
      mergeCandidateSha: null,
    });
    const staleHeadEval = evaluateVerificationRecords({
      pr: prNoMerge,
      comments: [makeComment({ id: 801, body: makeMatrixRecord() })],
      prCommitShas: [HEAD_1, HEAD_2],
    });
    const deltaImpact = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'docs/release-checklist.md' },
        { status: 'M', path: 'scripts/pr-verification-check.mjs' },
      ],
      sinceLastReviewFiles: [
        { status: 'M', path: 'scripts/pr-verification-check.mjs' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const staleGuide = renderVerificationGuide({
      pr: prNoMerge,
      evaluation: staleHeadEval,
      impact: deltaImpact,
    });
    expect(staleGuide).toContain('追加 push 後の旧記録');
    expect(staleGuide).toContain('未生成（GitHub 側の統合候補確認待ち）');
    expect(staleGuide).toContain(
      `前回記録（\`${HEAD_1}\`）以降の追加変更: \`scripts/pr-verification-check.mjs\``,
    );
    expect(staleGuide).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);

    const shortCurrentPr = makePr({
      body: makePrTemplateBody({
        shaCell: `base: \`${BASE_A.slice(0, 7)}\` / head: \`${HEAD_1.slice(0, 7)}\``,
      }),
    });
    const shortEval = evaluateVerificationRecords({
      pr: shortCurrentPr,
      comments: [],
    });
    const shortGuide = renderVerificationGuide({
      pr: shortCurrentPr,
      evaluation: shortEval,
      impact: docImpact,
    });
    expect(shortGuide).toContain('40 文字の完全な SHA');
    expect(shortGuide).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);
  });

  it('filters bot guide comments by login case, custom botLogin, line-1 marker, and null user/body', () => {
    const comments: PullRequestComment[] = [
      { id: 1, user: null, body: `${GUIDE_MARKER_PREFIX} -->` },
      { id: 2, user: { login: DEFAULT_BOT_LOGIN, type: 'Bot' }, body: null },
      {
        id: 3,
        user: { login: 'GITHUB-ACTIONS[BOT]', type: 'Bot' },
        body: `${GUIDE_MARKER_PREFIX} {"v":1} -->\nbody`,
      },
      {
        id: 4,
        user: { login: DEFAULT_BOT_LOGIN, type: 'Bot' },
        body: `prefix\n${GUIDE_MARKER_PREFIX} {"v":1} -->`,
      },
      {
        id: 5,
        user: { login: 'custom-bot[bot]', type: 'Bot' },
        body: `${GUIDE_MARKER_PREFIX} {"v":1} -->`,
      },
    ];
    expect(findBotGuideComments(comments).map((c) => c.id)).toEqual([3]);
    expect(
      findBotGuideComments(comments, 'CUSTOM-BOT[BOT]').map((c) => c.id),
    ).toEqual([5]);
  });

  it('renders exact sections, callouts, path list truncation boundaries, escaped table cells, and next-action text across all statuses and COMMENT_BODY_LIMIT boundary', () => {
    const sixDocsImpact = analyzeImpact({
      prFiles: [
        { status: 'M', path: 'docs/a.md' },
        { status: 'M', path: 'docs/b.md' },
        { status: 'M', path: 'docs/c.md' },
        { status: 'M', path: 'docs/d.md' },
        { status: 'M', path: 'docs/e.md' },
        { status: 'M', path: 'docs/f.md' },
        { status: 'A', path: 'weird/a|b|c\nd\ne.txt' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const prBodyCurrentPr = makePr({
      user: { login: '', type: 'User' },
      body: makePrTemplateBody(),
    });
    const currentEval = evaluateVerificationRecords({
      pr: prBodyCurrentPr,
      comments: [],
    });
    const currentGuide = renderVerificationGuide({
      pr: prBodyCurrentPr,
      evaluation: currentEval,
      impact: sixDocsImpact,
    });
    expect(currentGuide).toContain(
      `### PR 差分検証ガイド（有効な記録を確認済み）\n\n| 項目 | 状態 |\n| --- | --- |\n| 記録状態 | 有効な記録を確認済み |\n| 比較元 SHA（base） | \`${BASE_A}\` |\n| 対象 SHA（head） | \`${HEAD_1}\` |\n| 統合候補 SHA | \`${MERGE_SHA}\` |\n| 確認した記録 | PR 本文 |\n| 未検証の必須項目 | なし |`,
    );
    expect(currentGuide).toContain(
      '#### 変更差分から抽出した確認候補\n\n| 対象・区分 | 確認内容 | 理由・該当パス |\n| --- | --- | --- |\n| リポジトリ全体（必須自動検査） | X-01（`pnpm check`） / X-02（`pnpm test`） / X-03（`pnpm build`） | すべての PR で必須 |',
    );
    expect(currentGuide).toContain(
      'ドキュメント・テンプレートの変更（`docs/a.md`、`docs/b.md`、`docs/c.md`、`docs/d.md`、`docs/e.md` 他 1 件）',
    );
    expect(currentGuide).toContain('`weird/a\\|b\\|c<br>d<br>e.txt`');
    expect(currentGuide).toContain('#### 次のアクション');
    expect(currentGuide).toContain(
      '現在の `base`・`head` に対する差分検証記録を確認済みです。',
    );
    expect(currentGuide).not.toContain('未検証の必須項目が残っているため');
    expect(currentGuide).not.toContain('**確認不能（要確認）**');
    expect(currentGuide).not.toContain('**要確認**: 短縮 SHA');
    expect(currentGuide).not.toContain('補足: 現在の記録は短縮 SHA');
    expect(currentGuide).not.toContain('以降の追加変更:');
    expect(currentGuide).not.toContain('すべての PR で必須（');

    const fiveDocsImpact = analyzeImpact({
      prFiles: ['a', 'b', 'c', 'd', 'e'].map((ch) => ({
        status: 'M',
        path: `docs/${ch}.md`,
      })),
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const fiveDocsGuide = renderVerificationGuide({
      pr: prBodyCurrentPr,
      evaluation: currentEval,
      impact: fiveDocsImpact,
    });
    expect(fiveDocsGuide).toContain(
      '（`docs/a.md`、`docs/b.md`、`docs/c.md`、`docs/d.md`、`docs/e.md`）',
    );
    expect(fiveDocsGuide).not.toContain('他 ');

    const unverifiedPr = makePr({
      body: makePrTemplateBody({ unverifiedCell: 'X-11: 未実施' }),
    });
    const unverifiedGuide = renderVerificationGuide({
      pr: unverifiedPr,
      evaluation: evaluateVerificationRecords({
        pr: unverifiedPr,
        comments: [],
      }),
      impact: docImpact,
    });
    expect(unverifiedGuide).toContain(
      '| 確認した記録 | PR 本文（author-user） |',
    );
    expect(unverifiedGuide).toContain(
      '現在の `base`・`head` に対する差分検証記録を確認済みです。未検証の必須項目が残っているため、公開前判定では引き継ぎ内容を確認してください。',
    );

    const missingEval = evaluateVerificationRecords({
      pr: basePr,
      comments: [],
    });
    const indeterminateNoMsg = analyzeImpact({
      prFiles: [],
      diffStatus: 'error',
      diffErrorMessage: null,
      chapterOrder: CHAPTER_ORDER,
    });
    const missingGuideNoMsg = renderVerificationGuide({
      pr: basePr,
      evaluation: missingEval,
      impact: indeterminateNoMsg,
    });
    expect(missingGuideNoMsg).toContain('### PR 差分検証ガイド（記録なし）');
    expect(missingGuideNoMsg).toContain(
      `> **確認不能（要確認）**: 差分ファイル一覧を完全に取得できなかったため、影響範囲と X-04 を自動確定できません。手元で \`git diff --name-status -M ${BASE_A}...${HEAD_1}\` を確認してください。`,
    );
    expect(missingGuideNoMsg).toContain(
      'PR 本文の `### 差分検証メモ` を記入するとこの案内が更新されます',
    );

    const indeterminateWithMsg = analyzeImpact({
      prFiles: [],
      diffStatus: 'truncated',
      diffErrorMessage: '3000 件上限',
      chapterOrder: CHAPTER_ORDER,
    });
    const missingGuideWithMsg = renderVerificationGuide({
      pr: basePr,
      evaluation: missingEval,
      impact: indeterminateWithMsg,
    });
    expect(missingGuideWithMsg).toContain(
      '自動確定できません（3000 件上限）。',
    );

    const staleHeadPr = makePr({ headSha: HEAD_2 });
    const staleHeadEval = evaluateVerificationRecords({
      pr: staleHeadPr,
      comments: [makeComment({ id: 850, body: makeMatrixRecord() })],
      prCommitShas: [HEAD_1, HEAD_2],
    });
    const elevenDeltaImpact = analyzeImpact({
      prFiles: [],
      sinceLastReviewFiles: Array.from({ length: 11 }, (_, i) => ({
        status: 'M',
        path: `docs/f${String(i).padStart(2, '0')}.md`,
      })),
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const staleHeadGuide = renderVerificationGuide({
      pr: staleHeadPr,
      evaluation: staleHeadEval,
      impact: elevenDeltaImpact,
    });
    expect(staleHeadGuide).toContain('他 1 件');
    expect(staleHeadGuide).toContain(
      `前回の有効な記録（\`${HEAD_1}\`）の後に追加コミットが入っています。`,
    );
    expect(staleHeadGuide).toContain(
      `最新 \`head\`（\`${HEAD_2}\`）へ更新してください`,
    );

    const staleBasePr = makePr({ baseSha: BASE_B, headSha: HEAD_1 });
    const staleBaseEval = evaluateVerificationRecords({
      pr: staleBasePr,
      comments: [makeComment({ id: 851, body: makeMatrixRecord() })],
    });
    const staleBaseGuide = renderVerificationGuide({
      pr: staleBasePr,
      evaluation: staleBaseEval,
      impact: docImpact,
    });
    expect(staleBaseGuide).toContain(
      `\`head\`（\`${HEAD_1}\`）は同じですが、比較元 \`base\` が \`${BASE_A}\` から \`${BASE_B}\` へ進んでいます`,
    );

    const ambPr = makePr({
      body: makePrTemplateBody({
        shaCell: `base: \`${BASE_A.slice(0, 7)}\` / head: \`${HEAD_1.slice(0, 7)}\``,
      }),
    });
    const ambEval = evaluateVerificationRecords({
      pr: ambPr,
      comments: [],
      prCommitShas: [HEAD_1, COLLIDING_HEAD_OTHER],
    });
    const ambGuide = renderVerificationGuide({
      pr: ambPr,
      evaluation: ambEval,
      impact: docImpact,
    });
    expect(ambGuide).toContain('### PR 差分検証ガイド（短縮 SHA 要確認）');
    expect(ambGuide).toContain(
      '> **要確認**: 短縮 SHA が一意に特定できません。',
    );
    expect(ambGuide).not.toContain(
      '> 補足: 現在の記録は短縮 SHA で一致しています。',
    );
    expect(ambGuide).toContain(
      `短縮 SHA を、40 文字の完全な SHA（base: \`${BASE_A}\`、head: \`${HEAD_1}\`）へ書き換えてください。`,
    );

    const baseLen = renderVerificationGuide({
      pr: basePr,
      evaluation: missingEval,
      impact: {
        ...docImpact,
        diffIndeterminate: true,
        diffErrorMessage: 'X',
      },
    }).length;
    const exactFitMsg = 'X'.repeat(COMMENT_BODY_LIMIT - baseLen + 1);
    const exactFitGuide = renderVerificationGuide({
      pr: basePr,
      evaluation: missingEval,
      impact: {
        ...docImpact,
        diffIndeterminate: true,
        diffErrorMessage: exactFitMsg,
      },
    });
    expect(exactFitGuide.length).toBe(COMMENT_BODY_LIMIT);
    expect(exactFitGuide).not.toContain('文字数上限のため一部を省略しました');

    const overByOneGuide = renderVerificationGuide({
      pr: basePr,
      evaluation: missingEval,
      impact: {
        ...docImpact,
        diffIndeterminate: true,
        diffErrorMessage: `${exactFitMsg}Y`,
      },
    });
    expect(overByOneGuide.length).toBe(COMMENT_BODY_LIMIT);
    expect(overByOneGuide).toContain('文字数上限のため一部を省略しました');

    const crlfBotComment: PullRequestComment = {
      id: 950,
      user: { login: DEFAULT_BOT_LOGIN, type: 'Bot' },
      body: renderVerificationGuide({
        pr: basePr,
        evaluation: missingEval,
        impact: docImpact,
      }).replaceAll('\n', '\r\n'),
    };
    expect(
      planVerificationGuide({
        pr: basePr,
        livePr: {
          baseRef: 'main',
          baseSha: BASE_A.toUpperCase(),
          headSha: HEAD_1.toUpperCase(),
          body: basePr.body,
        },
        comments: [crlfBotComment],
        evaluation: missingEval,
        impact: docImpact,
      }),
    ).toEqual({ kind: 'noop', reason: 'unchanged', commentId: 950 });
  });
});

const DEPLOYED_A = '1111111000000000000000000000000000000001';
const DEPLOYED_B = '2222222000000000000000000000000000000002';
const HOLD_EVENT_1 = 'CE_lADONtest0000001';
const HOLD_EVENT_2 = 'CE_lADONtest0000002';

function makeV3PrBody({
  lastDeployedSha = `\`${DEPLOYED_A}\``,
  baseSha = `\`${BASE_A}\``,
  headSha = `\`${HEAD_1}\``,
  holdEventId = `\`${HOLD_EVENT_1}\``,
  decision = '公開可能',
  impact = '`docs/release-checklist.md` の更新確認',
  result = '`pnpm check`・`pnpm test`・`pnpm build` 合格（EV-100）',
  unverified = 'なし（公開時必須の観点 18・X-14 はデプロイ後に確認）',
  extraBody = '',
} = {}) {
  return `## 変更内容

v3 の更新です。${extraBody ? `\n\n${extraBody}` : ''}

### 差分検証メモ

| 項目 | 内容 |
| --- | --- |
| 前回配信 SHA | ${lastDeployedSha} |
| base SHA | ${baseSha} |
| head SHA | ${headSha} |
| 保留解除基準 | ${holdEventId} |
| 影響範囲と選定理由 | ${impact} |
| 公開前必須結果 | 合格 |
| 確認結果・証跡リンク | ${result} |
| 未検証の必須項目と理由 | ${unverified} |
| 公開前判定 | ${decision} |
`;
}

describe('v3 PR-body canonical release fields, 不合格 rejection, and Viewpoint 18 boilerplate exclusion', () => {
  it('parses 前回配信 SHA, 保留解除基準 (ClosedEvent.id), and 公開前判定 in both ### 差分検証メモ and ### PR 差分検証記録', () => {
    const prBodyParsed = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: makeV3PrBody(),
    });
    expect(prBodyParsed).toHaveLength(1);
    expect(prBodyParsed[0]).toMatchObject({
      format: 'pr-template',
      lastDeployedSha: DEPLOYED_A,
      baseSha: BASE_A,
      headSha: HEAD_1,
      holdEventId: HOLD_EVENT_1,
      preReleaseDecision: '公開可能',
      hasConcreteEvidence: true,
      hasFailedResult: false,
      hasUnverifiedItems: false,
      unverifiedItems: [],
    });

    const combinedShaPrBody = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: `### 差分検証メモ

| 項目 | 内容 |
| --- | --- |
| 前回配信 SHA・比較元 SHA・対象 SHA | 前回配信: \`${DEPLOYED_B}\` / base: \`${BASE_A}\` / head: \`${HEAD_1}\` |
| 保留解除基準 | \`MDExOkNsb3NlZEV2ZW50OTk5\` |
| 公開前判定 | 公開保留（確認中） |
| 影響範囲と選定理由 | \`docs/release-checklist.md\` |
| 確認結果・証跡リンク | \`pnpm check\` 合格 |
| 未検証の必須項目と理由 | なし |
`,
    });
    expect(combinedShaPrBody).toHaveLength(1);
    expect(combinedShaPrBody[0]).toMatchObject({
      lastDeployedSha: DEPLOYED_B,
      baseSha: BASE_A,
      headSha: HEAD_1,
      holdEventId: 'MDExOkNsb3NlZEV2ZW50OTk5',
      preReleaseDecision: '公開保留',
    });

    const orderedThreeShaPrBody = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: makePrTemplateBody({
        shaCell: `\`${DEPLOYED_A}\` / \`${BASE_A}\` / \`${HEAD_1}\``,
      }),
    });
    expect(orderedThreeShaPrBody).toHaveLength(1);
    expect(orderedThreeShaPrBody[0]).toMatchObject({
      lastDeployedSha: DEPLOYED_A,
      baseSha: BASE_A,
      headSha: HEAD_1,
    });

    const matrixComment = parseVerificationRecord({
      kind: 'comment',
      id: 9901,
      authorLogin: 'rymetry',
      authorAssociation: 'OWNER',
      body: `### PR 差分検証記録

| 項目 | 記入内容 |
| --- | --- |
| 前回配信 SHA | \`${DEPLOYED_A}\` |
| 比較元 SHA（base） | \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |
| 保留解除基準 | \`${HOLD_EVENT_2}\` |
| 公開前判定 | \`公開可能\` |

#### 影響先と選定理由

| 影響先 | 選定理由 |
| --- | --- |
| docs/release-checklist.md | 直接変更 |

#### 再検証対象と実施結果

| 対象 | 観点・項目 ID | 検証方法 | 実施結果の要約 | 判定 | 証跡 ID |
| --- | --- | --- | --- | --- | --- |
| リポジトリ全体 | X-01・X-02・X-03 | 実行確認 | すべて終了コード 0 | 合格 | EV-501 |

#### 未検証の必須項目と理由

| 対象・観点・項目 ID | 区分 | 未検証の理由 | PR レビュー可否と公開への影響 |
| --- | --- | --- | --- |
| 公開環境（配信版）・観点 18・X-14 | 公開時必須 | 公開前必須はすべて充足し、デプロイ後の確認待ちのみ | PR レビュー可 |
`,
    });
    expect(matrixComment).toHaveLength(1);
    expect(matrixComment[0]).toMatchObject({
      format: 'matrix',
      lastDeployedSha: DEPLOYED_A,
      baseSha: BASE_A,
      headSha: HEAD_1,
      holdEventId: HOLD_EVENT_2,
      preReleaseDecision: '公開可能',
      verifiedResultCount: 1,
      hasFailedResult: false,
      hasUnverifiedItems: false,
      unverifiedItems: [],
    });

    // Ambiguous / unfilled 公開前判定 & 公開保留中 holdEventId resolve to null
    const unfilledDecision = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: makeV3PrBody({
        lastDeployedSha: 'なし',
        holdEventId: '公開保留中',
        decision: '公開可能 / 公開保留',
      }),
    });
    expect(unfilledDecision).toHaveLength(1);
    expect(unfilledDecision[0]).toMatchObject({
      lastDeployedSha: null,
      holdEventId: null,
      preReleaseDecision: null,
    });

    // Placeholders, none/empty values, and unrecognized decision values resolve to null
    for (const [holdEventId, decision] of [
      ['<CE_kwDOExample1>', '<公開可能>'],
      ['なし', 'なし'],
      ['', ''],
      ['公開保留中', '確認待ち'],
    ]) {
      const parsed = parseVerificationRecord({
        kind: 'pr-body',
        id: 0,
        authorLogin: 'rymetry',
        body: makeV3PrBody({ holdEventId, decision }),
      });
      expect(parsed, `${holdEventId}/${decision}`).toHaveLength(1);
      expect(parsed[0].holdEventId, holdEventId).toBeNull();
      expect(parsed[0].preReleaseDecision, decision).toBeNull();
    }

    // Labeled SHA aliases (前回実配信, 基準), 3-part slash fallback, key variations, and bullet unverified stripping
    const labeledAliases = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: `### 差分検証メモ

| 項目 | 内容 |
| --- | --- |
| 前回実配信・比較元 | 前回実配信: \`${DEPLOYED_A}\` / base: \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |
| 備考 | abcdef1 |
| 影響範囲と選定理由 | \`docs/release-checklist.md\` |
| 確認結果・証跡リンク | 未検証 |
| 未検証の必須項目と理由 | -   X-11: 実機未実施<br>*  X-12 - 確認待ち |
`,
    });
    expect(labeledAliases).toHaveLength(1);
    expect(labeledAliases[0]).toMatchObject({
      lastDeployedSha: DEPLOYED_A,
      baseSha: BASE_A,
      headSha: HEAD_1,
      mergeCandidateSha: null,
      verifiedResultCount: 0,
      hasConcreteEvidence: false,
      hasUnverifiedItems: true,
      unverifiedItems: ['X-11: 実機未実施', 'X-12 - 確認待ち'],
    });

    const basisLabel = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: makePrTemplateBody({
        shaCell: `基準: \`${DEPLOYED_B}\` / base: \`${BASE_A}\` / head: \`${HEAD_1}\``,
      }),
    });
    expect(basisLabel).toHaveLength(1);
    expect(basisLabel[0].lastDeployedSha).toBe(DEPLOYED_B);

    const prevDeployWithoutShaWord = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: `### 差分検証メモ

| 項目 | 内容 |
| --- | --- |
| 前回配信 | \`${DEPLOYED_A}\` |
| 比較元 SHA（base） | \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |
| 影響範囲と選定理由 | \`docs/release-checklist.md\` |
| 確認結果・証跡リンク | \`pnpm check\` 合格 |
`,
    });
    expect(prevDeployWithoutShaWord).toHaveLength(1);
    expect(prevDeployWithoutShaWord[0].lastDeployedSha).toBe(DEPLOYED_A);

    const threePartNoneAndUpper = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: makePrTemplateBody({
        shaCell: `\`${DEPLOYED_A.toUpperCase()}\` // \`${BASE_A}\` ・ \`${HEAD_1}\``,
      }),
    });
    expect(threePartNoneAndUpper[0]).toMatchObject({
      lastDeployedSha: DEPLOYED_A,
      baseSha: BASE_A,
      headSha: HEAD_1,
    });

    const threePartNoPrev = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: makePrTemplateBody({
        shaCell: `なし / \`${BASE_A}\` / \`${HEAD_1}\``,
      }),
    });
    expect(threePartNoPrev[0]).toMatchObject({
      lastDeployedSha: null,
      baseSha: BASE_A,
      headSha: HEAD_1,
    });

    expect(
      parseVerificationRecord({
        kind: 'pr-body',
        id: 0,
        authorLogin: 'rymetry',
        body: makePrTemplateBody({
          shaCell: `\`${BASE_A}\` / \`${HEAD_1}\``,
        }),
      }),
    ).toEqual([]);

    // Matrix parser edges: missing impact section, 3-column & 2-column & bullet unverified sections,
    // non-decision row mentioning 公開保留, missing evidence section with 証跡 ID=なし, incomplete impact rows
    const matrixNoImpact = `### PR 差分検証記録

| 項目 | 記入内容 |
| --- | --- |
| 比較元 SHA（base） | \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |

#### 再検証対象と実施結果

| 対象 | 観点・項目 ID | 検証方法 | 実施結果の要約 | 判定 | 証跡 ID |
| --- | --- | --- | --- | --- | --- |
| リポジトリ全体 | X-01 | 実行確認 | 合格 | 合格 | EV-1 |
`;
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 9902,
        authorLogin: 'rymetry',
        body: matrixNoImpact,
      }),
    ).toEqual([]);

    const matrixThreeColPostDeploy = `### PR 差分検証記録

| 項目 | 記入内容 |
| --- | --- |
| 備考 | 公開保留の可能性あり |
| 公開前判定 | 公開可能 |
| 比較元 SHA（base） | \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |

#### 影響先と選定理由

| 影響先 | 選定理由 |
| --- | --- |
| docs/release-checklist.md | 直接変更 |

#### 再検証対象と実施結果

| 対象 | 観点・項目 ID | 検証方法 | 実施結果の要約 | 判定 | 証跡 ID |
| --- | --- | --- | --- | --- | --- |
| リポジトリ全体 | X-01 | 実行確認 | 合格 | 合格 | EV-1 |

#### 未検証の必須項目と理由

| 対象 | 区分 | 理由 |
| --- | --- | --- |
| 配信版確認 | 公開時必須 | 確認待ち |
`;
    const parsedThreeCol = parseVerificationRecord({
      kind: 'comment',
      id: 9903,
      authorLogin: 'rymetry',
      body: matrixThreeColPostDeploy,
    });
    expect(parsedThreeCol).toHaveLength(1);
    expect(parsedThreeCol[0]).toMatchObject({
      preReleaseDecision: '公開可能',
      hasUnverifiedItems: false,
      unverifiedItems: [],
    });

    const matrixTwoColUnverified = matrixThreeColPostDeploy.replace(
      `| 対象 | 区分 | 理由 |
| --- | --- | --- |
| 配信版確認 | 公開時必須 | 確認待ち |`,
      `| 対象 | 理由 |
| --- | --- |
| X-11 | 実機未実施 |`,
    );
    const parsedTwoCol = parseVerificationRecord({
      kind: 'comment',
      id: 9904,
      authorLogin: 'rymetry',
      body: matrixTwoColUnverified,
    });
    expect(parsedTwoCol).toHaveLength(1);
    expect(parsedTwoCol[0].unverifiedItems).toEqual(['X-11（実機未実施）']);

    const matrixBulletBoilerplate = matrixThreeColPostDeploy.replace(
      `| 対象 | 区分 | 理由 |
| --- | --- | --- |
| 配信版確認 | 公開時必須 | 確認待ち |`,
      '- 観点 18（デプロイ後確認）',
    );
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 9905,
        authorLogin: 'rymetry',
        body: matrixBulletBoilerplate,
      })[0].unverifiedItems,
    ).toEqual([]);

    const matrixNoEvidence = matrixThreeColPostDeploy.replace(
      '| リポジトリ全体 | X-01 | 実行確認 | 合格 | 合格 | EV-1 |',
      '| リポジトリ全体 | X-01 | 実行確認 | 合格 | 合格 | なし |',
    );
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 9906,
        authorLogin: 'rymetry',
        body: matrixNoEvidence,
      }),
    ).toEqual([]);

    for (const badImpactRow of [
      '| docs/release-checklist.md | なし |',
      '| なし | 直接変更 |',
      '| docs/release-checklist.md | <理由> |',
    ]) {
      expect(
        parseVerificationRecord({
          kind: 'comment',
          id: 9907,
          authorLogin: 'rymetry',
          body: matrixThreeColPostDeploy.replace(
            '| docs/release-checklist.md | 直接変更 |',
            badImpactRow,
          ),
        }),
      ).toEqual([]);
    }
  });

  it('rejects 不合格 in ### 差分検証メモ and never counts 不合格 rows in ### PR 差分検証記録 verifiedResultCount', () => {
    for (const failedBody of [
      makeV3PrBody({ result: '不合格', unverified: 'なし' }),
      makeV3PrBody({
        result: '`pnpm test` 不合格（2 件失敗）',
        unverified: 'なし',
      }),
      makeV3PrBody({
        result: 'X-01 合格 / X-02 不合格',
        unverified: 'X-11: 実機未実施',
      }),
    ]) {
      expect(
        parseVerificationRecord({
          kind: 'pr-body',
          id: 0,
          authorLogin: 'rymetry',
          body: failedBody,
        }),
      ).toEqual([]);
    }

    const matrixOnlyFail = `### PR 差分検証記録

| 項目 | 記入内容 |
| --- | --- |
| 比較元 SHA（base） | \`${BASE_A}\` |
| 対象 SHA（head） | \`${HEAD_1}\` |

#### 影響先と選定理由

| 影響先 | 選定理由 |
| --- | --- |
| docs/release-checklist.md | 直接変更 |

#### 再検証対象と実施結果

| 対象 | 観点・項目 ID | 検証方法 | 実施結果の要約 | 判定 | 証跡 ID |
| --- | --- | --- | --- | --- | --- |
| リポジトリ全体 | X-02 | 実行確認 | テスト失敗 1 件 | 不合格 | EV-900 |
`;
    expect(
      parseVerificationRecord({
        kind: 'comment',
        id: 9910,
        authorLogin: 'rymetry',
        body: matrixOnlyFail,
      }),
    ).toEqual([]);

    const matrixPassAndFail = matrixOnlyFail.replace(
      '| リポジトリ全体 | X-02 | 実行確認 | テスト失敗 1 件 | 不合格 | EV-900 |',
      '| リポジトリ全体 | X-01 | 実行確認 | check 合格 | 合格 | EV-901 |\n| リポジトリ全体 | X-02 | 実行確認 | テスト失敗 1 件 | 不合格 | EV-902 |',
    );
    const parsedMixed = parseVerificationRecord({
      kind: 'comment',
      id: 9911,
      authorLogin: 'rymetry',
      body: matrixPassAndFail,
    });
    expect(parsedMixed).toHaveLength(1);
    expect(parsedMixed[0]).toMatchObject({
      verifiedResultCount: 1,
      hasConcreteEvidence: true,
      hasFailedResult: true,
    });
  });

  it('excludes Viewpoint 18 post-deploy boilerplate from hasUnverifiedItems in BOTH pr-template and matrix while preserving real pre-release unverified items', () => {
    for (const boilerplate of [
      '観点 18（デプロイ後に公開環境で確認）',
      'X-14（公開時必須）',
      '公開時必須のみ',
      '観点 18・公開時必須（公開前必須はすべて充足し、デプロイ後の確認待ちのみ）',
    ]) {
      const withPass = parseVerificationRecord({
        kind: 'pr-body',
        id: 0,
        authorLogin: 'rymetry',
        body: makeV3PrBody({ unverified: boilerplate }),
      });
      expect(withPass, boilerplate).toHaveLength(1);
      expect(withPass[0].hasUnverifiedItems, boilerplate).toBe(false);
      expect(withPass[0].unverifiedItems, boilerplate).toEqual([]);

      // Boilerplate alone without passing evidence must NOT make a record valid
      const withoutPass = parseVerificationRecord({
        kind: 'pr-body',
        id: 0,
        authorLogin: 'rymetry',
        body: makeV3PrBody({ result: '未検証', unverified: boilerplate }),
      });
      expect(withoutPass, boilerplate).toEqual([]);
    }

    // Mixed or non-Viewpoint-18 text must remain hasUnverifiedItems: true (matching deploy-gate classifyUnverifiedItems)
    for (const preReleaseUnverified of [
      '公開前必須はすべて充足し、デプロイ後の確認待ちのみ',
      '観点 18 は配信後、X-04 変異テスト未検証',
      '観点 18 は配信後、変異テスト未実施',
    ]) {
      const parsed = parseVerificationRecord({
        kind: 'pr-body',
        id: 0,
        authorLogin: 'rymetry',
        body: makeV3PrBody({ unverified: preReleaseUnverified }),
      });
      expect(parsed, preReleaseUnverified).toHaveLength(1);
      expect(parsed[0].hasUnverifiedItems, preReleaseUnverified).toBe(true);
      expect(parsed[0].unverifiedItems, preReleaseUnverified).toEqual([
        preReleaseUnverified,
      ]);
    }

    // Multi-line mixed cell keeps X-11 and drops Viewpoint 18 line
    const mixedLines = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: makeV3PrBody({
        unverified:
          'X-11: 実機 GitHub Actions 未実施<br>観点 18（デプロイ後の確認待ち）',
      }),
    });
    expect(mixedLines).toHaveLength(1);
    expect(mixedLines[0].hasUnverifiedItems).toBe(true);
    expect(mixedLines[0].unverifiedItems).toEqual([
      'X-11: 実機 GitHub Actions 未実施',
    ]);

    // Single-line mixed mentioning X-11 AND 観点 18 must NOT be falsely excluded
    const mixedSingleLine = parseVerificationRecord({
      kind: 'pr-body',
      id: 0,
      authorLogin: 'rymetry',
      body: makeV3PrBody({
        unverified: 'X-11 未実施 / 観点 18 デプロイ後確認待ち',
      }),
    });
    expect(mixedSingleLine).toHaveLength(1);
    expect(mixedSingleLine[0].hasUnverifiedItems).toBe(true);

    // Matrix record with BOTH X-11 row and Viewpoint 18 row retains only X-11
    const matrixBoth = parseVerificationRecord({
      kind: 'comment',
      id: 9920,
      authorLogin: 'rymetry',
      body: makeMatrixRecord({
        unverifiedSection: `| 対象・観点・項目 ID | 区分 | 未検証の理由 | PR レビュー可否と公開への影響 |
| --- | --- | --- | --- |
| X-11（実機 GitHub Actions） | 必須 | 本 PR 範囲外の引き継ぎ事項 | PR レビュー可 |
| 公開環境（配信版）・観点 18・X-14 | 公開時必須 | 公開前必須はすべて充足し、デプロイ後の確認待ちのみ | PR レビュー可 |`,
      }),
    });
    expect(matrixBoth).toHaveLength(1);
    expect(matrixBoth[0].hasUnverifiedItems).toBe(true);
    expect(matrixBoth[0].unverifiedItems).toEqual([
      'X-11（実機 GitHub Actions）（本 PR 範囲外の引き継ぎ事項）',
    ]);
  });
});

describe('v3 Hold Issue evaluation, deployment selection, closing keyword guard, and standalone owner hold comments', () => {
  it('evaluates GraphQL Hold Issue state strictly and fails closed on invalid close events', () => {
    expect(
      evaluateHoldIssueState(
        {
          number: 80,
          state: 'OPEN',
          stateReason: null,
          author: { login: 'rymetry' },
          timelineItems: { nodes: [] },
        },
        ['rymetry'],
      ),
    ).toEqual({
      holdState: '公開保留中',
      holdEventId: null,
      holdIssueNumber: 80,
      holdFetchError: null,
    });

    expect(
      evaluateHoldIssueState(
        {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'Rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-18T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
              {
                id: HOLD_EVENT_2,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'Rymetry' },
                closer: null,
              },
            ],
          },
        },
        ['rymetry'],
      ),
    ).toEqual({
      holdState: '公開可能',
      holdEventId: HOLD_EVENT_2,
      holdIssueNumber: 80,
      holdFetchError: null,
    });

    // Fail-closed cases: auto-closed by PR, NOT_PLANNED, non-owner actor, non-owner author, empty timeline
    const failClosedCases = [
      {
        label: 'closer is PullRequest',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: { __typename: 'PullRequest' },
              },
            ],
          },
        },
      },
      {
        label: 'stateReason is NOT_PLANNED',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'NOT_PLANNED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
      },
      {
        label: 'non-owner closer actor',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'stranger' },
                closer: null,
              },
            ],
          },
        },
      },
      {
        label: 'non-owner issue author',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'stranger' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
      },
      {
        label: 'missing ClosedEvent',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: { nodes: [] },
        },
      },
    ];
    for (const tc of failClosedCases) {
      const res = evaluateHoldIssueState(tc.issue, ['rymetry']);
      expect(res.holdState, tc.label).toBe('公開保留中');
      expect(res.holdEventId, tc.label).toBeNull();
      expect(res.holdFetchError, tc.label).toBeTruthy();
    }

    expect(evaluateHoldIssueState(null, ['rymetry'])).toEqual({
      holdState: '未取得',
      holdEventId: null,
      holdIssueNumber: null,
      holdFetchError: '公開保留管理 Issue を取得できませんでした',
    });
    expect(
      evaluateHoldIssueState({ number: 80, state: 'OPEN' }, ['', '  ']),
    ).toEqual({
      holdState: '未取得',
      holdEventId: null,
      holdIssueNumber: 80,
      holdFetchError: 'RELEASE_OWNERS が未設定のため検証できませんでした',
    });

    // Unknown or null state / invalid issue number fail closed as 公開保留中 via shared evaluateHoldIssue
    expect(
      evaluateHoldIssueState(
        {
          number: 80,
          state: null,
          author: { login: 'rymetry' },
        },
        ['rymetry'],
      ),
    ).toMatchObject({
      holdState: '公開保留中',
      holdEventId: null,
      holdIssueNumber: 80,
    });
    expect(
      evaluateHoldIssueState(
        {
          number: 0,
          state: 'DRAFT',
          author: { login: 'rymetry' },
        },
        ['rymetry'],
      ),
    ).toMatchObject({
      holdState: '公開保留中',
      holdEventId: null,
      holdIssueNumber: null,
    });

    // Null author, null timelineItems, null actor fail closed as 公開保留中
    expect(
      evaluateHoldIssueState({ number: 1.5, state: 'CLOSED', author: null }, [
        'rymetry',
      ]),
    ).toMatchObject({
      holdState: '公開保留中',
      holdIssueNumber: null,
    });
    expect(
      evaluateHoldIssueState(
        {
          number: 1,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: null,
        },
        ['rymetry'],
      ),
    ).toMatchObject({
      holdState: '公開保留中',
      holdEventId: null,
      holdIssueNumber: 1,
    });
    expect(
      evaluateHoldIssueState(
        {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: null,
                closer: null,
              },
            ],
          },
        },
        ['rymetry'],
      ),
    ).toMatchObject({
      holdState: '公開保留中',
      holdEventId: null,
    });

    // Normalized trimmed fields and case-insensitive owners succeed when COMPLETED + valid createdAt + closer: null
    expect(
      evaluateHoldIssueState(
        {
          number: 1,
          state: '  closed  ',
          stateReason: '  completed  ',
          author: { login: '  Rymetry  ' },
          timelineItems: {
            nodes: [
              {
                id: `  ${HOLD_EVENT_1}  `,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: '  rymetry  ' },
                closer: null,
              },
            ],
          },
        },
        ['', '  ', '  Rymetry  '],
      ),
    ).toEqual({
      holdState: '公開可能',
      holdEventId: HOLD_EVENT_1,
      holdIssueNumber: 1,
      holdFetchError: null,
    });

    // Round 1 regressions (B-P1-3): stateReason: null, missing/invalid createdAt, undefined closer,
    // corrupt trailing ClosedEvent missing id, and expectedIssueNumber/expectedRepo mismatch MUST fail closed
    const round1HoldRejectCases: Array<{
      label: string;
      issue: {
        isPullRequest?: boolean;
        repo?: string | null;
        number: number;
        state: string;
        stateReason: string | null;
        author: { login: string };
        timelineItems: {
          nodes: Array<{
            id?: string | null;
            createdAt?: string | null;
            actor?: { login?: string | null } | null;
            closer?: { __typename?: string | null } | null;
          } | null>;
        };
      };
      options?: {
        expectedRepo?: string;
        expectedIssueNumber?: number;
      };
    }> = [
      {
        label: 'stateReason: null',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: null,
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
      },
      {
        label: 'missing createdAt',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
      },
      {
        label: 'invalid createdAt',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19 00:00:00',
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
      },
      {
        label: 'closer: undefined (omitted)',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'rymetry' },
              },
            ],
          },
        },
      },
      {
        label:
          'corrupt trailing ClosedEvent with id: null must NOT fall back to older event',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-18T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
              {
                id: null,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
      },
      {
        label:
          'corrupt trailing ClosedEvent with whitespace id must NOT fall back to older event',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-18T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
              {
                id: '   ',
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
      },
      {
        label: 'trailing null timeline node must NOT fall back to older event',
        issue: {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-18T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
              null,
            ],
          },
        },
      },
      {
        label: 'expectedIssueNumber mismatch',
        issue: {
          number: 81,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
        options: {
          expectedRepo: 'rymetry/e2e-zero-to-hero',
          expectedIssueNumber: 80,
        },
      },
      {
        label: 'expectedRepo mismatch',
        issue: {
          repo: 'other-org/other-repo',
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
        options: {
          expectedRepo: 'rymetry/e2e-zero-to-hero',
          expectedIssueNumber: 80,
        },
      },
      {
        label: 'isPullRequest true must fail closed',
        issue: {
          isPullRequest: true,
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'rymetry' },
                closer: null,
              },
            ],
          },
        },
        options: {
          expectedRepo: 'rymetry/e2e-zero-to-hero',
          expectedIssueNumber: 80,
        },
      },
    ];
    for (const tc of round1HoldRejectCases) {
      const res = evaluateHoldIssueState(tc.issue, ['rymetry'], tc.options);
      expect(res.holdState, tc.label).toBe('公開保留中');
      expect(res.holdEventId, tc.label).toBeNull();
      expect(res.holdFetchError, tc.label).toBeTruthy();

      const rawNodes = tc.issue.timelineItems?.nodes ?? [];
      const rawLast = rawNodes.length > 0 ? rawNodes.at(-1) : null;
      const gateRes = evaluateHoldIssue(
        {
          isPullRequest: tc.issue.isPullRequest === true,
          repo: tc.issue.repo ?? tc.options?.expectedRepo ?? 'local/repo',
          number: tc.issue.number,
          author: tc.issue.author?.login ?? null,
          state: tc.issue.state,
          stateReason: tc.issue.stateReason,
          latestClosedEvent: rawLast
            ? {
                id: rawLast.id ?? null,
                createdAt: rawLast.createdAt ?? null,
                actor: rawLast.actor?.login ?? null,
                closer: rawLast.closer,
              }
            : null,
        },
        {
          expectedRepo: tc.options?.expectedRepo ?? 'local/repo',
          expectedIssueNumber:
            tc.options?.expectedIssueNumber ?? tc.issue.number,
          owners: ['rymetry'],
        },
      );
      expect(gateRes.blocksDeploy, `parity:${tc.label}`).toBe(true);
      expect(gateRes.holdEventId, `parity:${tc.label}`).toBeNull();
    }

    // Matching expectedRepo + expectedIssueNumber succeeds cleanly
    expect(
      evaluateHoldIssueState(
        {
          number: 80,
          state: 'CLOSED',
          stateReason: 'COMPLETED',
          author: { login: 'rymetry' },
          timelineItems: {
            nodes: [
              {
                id: HOLD_EVENT_1,
                createdAt: '2026-12-19T00:00:00Z',
                actor: { login: 'RYMETRY' },
                closer: null,
              },
            ],
          },
        },
        ['rymetry'],
        { expectedRepo: 'rymetry/e2e-zero-to-hero', expectedIssueNumber: 80 },
      ),
    ).toEqual({
      holdState: '公開可能',
      holdEventId: HOLD_EVENT_1,
      holdIssueNumber: 80,
      holdFetchError: null,
    });
  });

  it('parses deploy record payloads and status descriptions strictly', () => {
    const payload = { schema: DEPLOY_RECORD_SCHEMA, deployEventId: 'ev-1' };
    expect(parseDeployRecordPayload(payload)).toEqual(payload);
    expect(parseDeployRecordPayload(JSON.stringify(payload))).toEqual(payload);
    expect(
      parseDeployRecordPayload(JSON.stringify(JSON.stringify(payload))),
    ).toEqual(payload);
    expect(
      parseDeployRecordPayload(
        JSON.stringify(JSON.stringify(JSON.stringify(payload))),
      ),
    ).toBeNull();
    for (const bad of [
      null,
      undefined,
      '',
      '   ',
      '{bad-json',
      '[]',
      '123',
      [],
      123,
    ]) {
      expect(parseDeployRecordPayload(bad)).toBeNull();
    }

    expect(
      parseDeployStatusDescription(
        'v1 at=2026-12-19T01:23:45.000Z ver=cf-ver-101 dep=cf-dep-202',
      ),
    ).toEqual({
      cfDeployedAt: '2026-12-19T01:23:45.000Z',
      cloudflareVersionId: 'cf-ver-101',
      cloudflareDeploymentId: 'cf-dep-202',
    });
    expect(
      parseDeployStatusDescription('at=not-a-date ver=none dep=-'),
    ).toEqual({
      cfDeployedAt: null,
      cloudflareVersionId: null,
      cloudflareDeploymentId: null,
    });
    expect(parseDeployStatusDescription('ver=- dep=none')).toEqual({
      cfDeployedAt: null,
      cloudflareVersionId: null,
      cloudflareDeploymentId: null,
    });
    expect(
      parseDeployStatusDescription(
        'cat=2026-12-19T01:23:45.000Z over=cf-ver-9 dep=cf-dep-9',
      ),
    ).toEqual({
      cfDeployedAt: null,
      cloudflareVersionId: null,
      cloudflareDeploymentId: 'cf-dep-9',
    });
    expect(parseDeployStatusDescription('indep=cf-dep-9')).toEqual({
      cfDeployedAt: null,
      cloudflareVersionId: null,
      cloudflareDeploymentId: null,
    });
    for (const empty of [null, undefined, '', '   ', 'v1']) {
      expect(parseDeployStatusDescription(empty)).toEqual({
        cfDeployedAt: null,
        cloudflareVersionId: null,
        cloudflareDeploymentId: null,
      });
    }
  });

  it('selects latest production-release deploy-record-v2 SUCCESS deployment by real cfDeployedAt including baseline', () => {
    const latestState = deriveGuideDeploymentState([
      // Newer createdAt, older cfDeployedAt -> loses to real cfDeployedAt
      {
        id: 50,
        sha: DEPLOYED_A,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T01:00:00Z ver=v1 dep=d1',
        payload: JSON.stringify({
          schema: DEPLOY_RECORD_SCHEMA,
          deployEventId: 'seed-baseline-1',
          deployMode: 'baseline',
          targetSha: DEPLOYED_A,
        }),
        createdAt: '2026-12-19T09:00:00Z',
      },
      // Real latest cfDeployedAt (double-encoded JSON string payload)
      {
        id: 49,
        sha: DEPLOYED_B,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T03:00:00Z ver=v2 dep=d2',
        payload: JSON.stringify(
          JSON.stringify({
            schema: DEPLOY_RECORD_SCHEMA,
            deployEventId: 'deploy-run-49',
            deployRequestId: 'req-49',
            deployMode: 'forward',
            targetSha: DEPLOYED_B,
          }),
        ),
        createdAt: '2026-12-19T03:00:05Z',
      },
      // In-progress deployment with newer timestamp -> ignored
      {
        id: 51,
        sha: HEAD_1,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'IN_PROGRESS',
        latestDescription: 'v1 at=2026-12-19T04:00:00Z',
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployEventId: 'deploy-run-51',
        },
        createdAt: '2026-12-19T04:00:00Z',
      },
      // Wrong schema -> ignored
      {
        id: 52,
        sha: HEAD_2,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'SUCCESS',
        payload: {
          schema: 'deploy-record-v1',
          cfDeployedAt: '2026-12-19T05:00:00Z',
        },
        createdAt: '2026-12-19T05:00:00Z',
      },
    ]);

    expect(latestState.ok).toBe(true);
    expect(latestState.unresolved.map((dep) => dep.databaseId)).toEqual([51]);
    expect(latestState.lastDeployed).toMatchObject({
      sha: DEPLOYED_B,
      cfDeployedAt: '2026-12-19T03:00:00Z',
      deployMode: 'forward',
      deployRequestId: 'req-49',
      databaseId: 49,
    });

    // Baseline alone still provides lastDeployedSha
    const baselineOnly = latestGuideDeployment([
      {
        id: 1,
        sha: DEPLOYED_A,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'success',
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployEventId: 'seed-1',
          deployMode: 'baseline',
          targetSha: DEPLOYED_A,
          cfDeployedAt: '2026-12-18T12:00:00Z',
        },
      },
    ]);
    expect(baselineOnly?.sha).toBe(DEPLOYED_A);
    expect(baselineOnly?.deployMode).toBe('baseline');

    // Empty / filtered deployments return null
    expect(latestGuideDeployment([])).toBeNull();
    expect(
      latestGuideDeployment([
        {
          id: 10,
          sha: DEPLOYED_A,
          environment: 'production',
          latestState: 'SUCCESS',
          payload: { schema: DEPLOY_RECORD_SCHEMA },
        },
        {
          id: 11,
          sha: 'short-sha',
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          payload: { schema: DEPLOY_RECORD_SCHEMA },
        },
        {
          id: 12,
          sha: null as unknown as string,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          payload: { schema: DEPLOY_RECORD_SCHEMA },
        },
        {
          id: 13,
          sha: DEPLOYED_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: null,
          payload: { schema: DEPLOY_RECORD_SCHEMA },
        },
      ]),
    ).toBeNull();

    // Missing or non-baseline-only cfDeployedAt fails closed (never falls back to latestStatusCreatedAt / createdAt)
    for (const invalidDep of [
      {
        id: 0,
        sha: DEPLOYED_A,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'SUCCESS',
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          targetSha: DEPLOYED_A,
          deployEventId: '   ',
          deployRequestId: '  req-77  ',
          deployMode: '   ',
        },
        createdAt: 'not-a-date',
      },
      {
        id: 10,
        sha: DEPLOYED_A,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'SUCCESS',
        latestStatusCreatedAt: '2026-12-19T05:00:00Z',
        createdAt: '2026-12-19T05:00:00Z',
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          targetSha: DEPLOYED_A,
          deployMode: 'forward',
          cfDeployedAt: '2026-12-19T05:00:00Z',
        },
      },
    ]) {
      expect(latestGuideDeployment([invalidDep])).toBeNull();
      const statusRes = deriveGuideDeploymentState([invalidDep]);
      expect(statusRes.ok).toBe(false);
      expect(statusRes.lastDeployed).toBeNull();
      expect(statusRes.reason).toBe('MISSING_OR_INVALID_CF_DEPLOYED_AT');
    }

    // Noncanonical SHA does not become a valid production record; ties use the database ID.
    expect(
      latestGuideDeployment([
        {
          id: 0,
          sha: `  ${DEPLOYED_A.toUpperCase()}  `,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T04:00:00Z ver=v0 dep=d0',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            targetSha: DEPLOYED_A,
            deployEventId: '   ',
            deployRequestId: '  req-77  ',
            deployMode: '   ',
          },
          createdAt: 'not-a-date',
        },
      ]),
    ).toBeNull();

    expect(
      latestGuideDeployment([
        {
          id: 10,
          sha: DEPLOYED_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T05:00:00Z ver=v10 dep=d10',
          latestStatusCreatedAt: '2026-12-19T09:00:00Z',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            targetSha: DEPLOYED_A,
            deployEventId: '   ',
            deployRequestId: '   ',
            deployMode: '  early-deploy  ',
          },
        },
        {
          id: 25,
          sha: DEPLOYED_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T05:00:00Z ver=v25 dep=d25',
          latestStatusCreatedAt: '2026-12-19T05:00:00Z',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            targetSha: DEPLOYED_B,
            deployEventId: '',
            deployRequestId: null,
          },
        },
        {
          id: 0,
          sha: HEAD_1,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T05:00:00Z ver=v0 dep=d0',
          latestStatusCreatedAt: '2026-12-19T05:00:00Z',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            targetSha: HEAD_1,
            deployEventId: '  ev-zero  ',
          },
        },
      ]),
    ).toMatchObject({
      sha: DEPLOYED_B,
      cfDeployedAt: '2026-12-19T05:00:00Z',
      deployMode: 'unknown',
      databaseId: 25,
    });

    // A successful record's database ID is retained by the shared state.
    expect(
      latestGuideDeployment([
        {
          id: 1.5,
          sha: DEPLOYED_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T06:00:00Z ver=vf dep=df',
          createdAt: '2026-12-19T09:00:00Z',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            targetSha: DEPLOYED_A,
            deployEventId: '  ev-float  ',
          },
        },
      ]),
    ).toMatchObject({
      sha: DEPLOYED_A,
      cfDeployedAt: '2026-12-19T06:00:00Z',
      deployMode: 'unknown',
      databaseId: 1.5,
    });
  });

  it('detects closing keywords for Hold Issue while ignoring comments, fenced code, longer issue numbers, duplicates, and invalid bounds', () => {
    expect(
      detectHoldIssueClosingKeywords(
        'Fixes #80\nfixes #80\nResolves: rymetry/e2e-zero-to-hero#80\nclosed https://github.com/rymetry/e2e-zero-to-hero/issues/80',
        80,
      ),
    ).toEqual([
      'Fixes #80',
      'Resolves: rymetry/e2e-zero-to-hero#80',
      'closed https://github.com/rymetry/e2e-zero-to-hero/issues/80',
    ]);
    expect(detectHoldIssueClosingKeywords('Fixes #1', 1)).toEqual(['Fixes #1']);

    expect(
      detectHoldIssueClosingKeywords(
        '<!-- Closes #80 -->\n```\nCloses #80\n```\nCloses #800\n関連: #80',
        80,
      ),
    ).toEqual([]);
    for (const [body, num] of [
      ['Closes #80', null],
      ['Closes #0', 0],
      ['Closes #-1', -1],
      ['Closes #1', 1.5],
      [null, 80],
      [undefined, 80],
      ['   ', 80],
    ] as const) {
      expect(detectHoldIssueClosingKeywords(body, num)).toEqual([]);
    }
  });

  it('detects owner hold comments including structured records when PR body decision is 公開可能', () => {
    const ownerHoldComment = makeComment({
      id: 801,
      user: { login: 'rymetry', type: 'User' },
      authorAssociation: 'OWNER',
      body: 'やはり公開保留にします。',
    });
    const ownerCancelComment = makeComment({
      id: 802,
      user: { login: 'rymetry', type: 'User' },
      authorAssociation: 'OWNER',
      body: '自動配信を取消したいです。',
    });
    const nonOwnerComment = makeComment({
      id: 803,
      user: { login: 'external-user', type: 'User' },
      authorAssociation: 'NONE',
      body: '公開保留にしてください',
    });
    const matrixComment = makeComment({
      id: 804,
      user: { login: 'rymetry', type: 'User' },
      authorAssociation: 'OWNER',
      body: makeMatrixRecord(), // contains "公開前判定は公開保留" inside structured table
    });
    const botComment = makeComment({
      id: 805,
      user: { login: DEFAULT_BOT_LOGIN, type: 'Bot' },
      body: '公開保留中',
    });

    const comments = [
      ownerHoldComment,
      ownerCancelComment,
      nonOwnerComment,
      matrixComment,
      botComment,
    ];

    expect(
      findStandaloneOwnerHoldComments({
        comments,
        prBodyDecision: '公開可能',
        releaseOwners: ['rymetry'],
      }),
    ).toEqual([
      { id: 801, authorLogin: 'rymetry' },
      { id: 802, authorLogin: 'rymetry' },
      { id: 804, authorLogin: 'rymetry' },
    ]);

    expect(
      findStandaloneOwnerHoldComments({
        comments,
        prBodyDecision: '公開保留',
        releaseOwners: ['rymetry'],
      }),
    ).toEqual([]);

    expect(
      extractPrBodyReleaseFields(makeV3PrBody({ result: '<未記入>' })),
    ).toEqual({
      preReleaseDecision: '公開可能',
      lastDeployedSha: DEPLOYED_A,
      baseSha: BASE_A,
      headSha: HEAD_1,
      holdEventId: HOLD_EVENT_1,
    });

    // Empty, non-string, and matrix-only bodies return all-null fields
    const emptyReleaseFields: ReturnType<typeof extractPrBodyReleaseFields> = {
      lastDeployedSha: null,
      baseSha: null,
      headSha: null,
      holdEventId: null,
      preReleaseDecision: null,
    };
    for (const body of [
      null,
      undefined,
      '   ',
      'plain PR description',
      makeMatrixRecord(),
    ]) {
      expect(extractPrBodyReleaseFields(body)).toEqual(emptyReleaseFields);
    }

    // Single-field extraction for each of the 5 release fields + preserving filled block before trailing empty template
    const singleFieldCases: Array<
      [string, Partial<typeof emptyReleaseFields>]
    > = [
      [
        `### 差分検証メモ\n\n| 項目 | 内容 |\n| --- | --- |\n| 前回配信 SHA | \`${DEPLOYED_A}\` |\n`,
        { lastDeployedSha: DEPLOYED_A },
      ],
      [
        `### 差分検証メモ\n\n| 項目 | 内容 |\n| --- | --- |\n| 比較元 SHA（base） | \`${BASE_A}\` |\n`,
        { baseSha: BASE_A },
      ],
      [
        `### 差分検証メモ\n\n| 項目 | 内容 |\n| --- | --- |\n| 対象 SHA（head） | \`${HEAD_1}\` |\n`,
        { headSha: HEAD_1 },
      ],
      [
        `### 差分検証メモ\n\n| 項目 | 内容 |\n| --- | --- |\n| 保留解除基準 | \`${HOLD_EVENT_1}\` |\n`,
        { holdEventId: HOLD_EVENT_1 },
      ],
      [
        '### 差分検証メモ\n\n| 項目 | 内容 |\n| --- | --- |\n| 備考 | 公開保留の検討 |\n| 公開前判定 | 公開可能 |\n',
        { preReleaseDecision: '公開可能' },
      ],
    ];
    for (const [snippet, expected] of singleFieldCases) {
      expect(
        extractPrBodyReleaseFields(`${snippet}\n\n${EMPTY_PR_TEMPLATE}`),
      ).toEqual({
        ...emptyReleaseFields,
        ...expected,
      });
    }

    // findStandaloneOwnerHoldComments: fallback to OWNER association when releaseOwners omitted,
    // bot masquerading as owner excluded, null body/user, fenced/commented text, and ordinary owner comments ignored
    expect(
      findStandaloneOwnerHoldComments({
        comments: [
          makeComment({
            id: 810,
            user: { login: '  Rymetry  ', type: 'User' },
            authorAssociation: 'OWNER',
            body: 'やはり公開保留にします',
          }),
          makeComment({
            id: 811,
            user: null,
            authorAssociation: undefined,
            author_association: 'OWNER',
            body: '自動配信を取消します',
          }),
          makeComment({
            id: 812,
            user: { login: 'member-user', type: 'User' },
            authorAssociation: 'MEMBER',
            body: '公開保留にしてください',
          }),
          makeComment({
            id: 813,
            user: { login: 'rymetry', type: 'User' },
            authorAssociation: 'OWNER',
            body: null,
          }),
          makeComment({
            id: 814,
            user: { login: 'rymetry', type: 'User' },
            authorAssociation: 'OWNER',
            body: '   ',
          }),
          makeComment({
            id: 815,
            user: { login: 'rymetry', type: 'User' },
            authorAssociation: 'OWNER',
            body: 'LGTM です',
          }),
          makeComment({
            id: 816,
            user: { login: 'rymetry', type: 'User' },
            authorAssociation: 'OWNER',
            body: '<!-- 公開保留 -->\n```\n取消\n```',
          }),
          makeComment({
            id: 817,
            user: { login: 'rymetry', type: 'Bot' },
            authorAssociation: 'OWNER',
            body: '公開保留',
          }),
        ],
        prBodyDecision: '公開可能',
      }),
    ).toEqual([
      { id: 810, authorLogin: 'Rymetry' },
      { id: 811, authorLogin: '' },
    ]);

    // Trimmed releaseOwners with empty entries + Bot user with owner login excluded
    expect(
      findStandaloneOwnerHoldComments({
        comments: [
          makeComment({
            id: 820,
            user: { login: '  Rymetry  ', type: 'User' },
            authorAssociation: 'NONE',
            body: '公開保留',
          }),
          makeComment({
            id: 821,
            user: { login: 'rymetry', type: 'Bot' },
            authorAssociation: 'OWNER',
            body: '公開保留',
          }),
        ],
        prBodyDecision: '公開可能',
        releaseOwners: ['', '  ', '  rymetry  '],
      }),
    ).toEqual([{ id: 820, authorLogin: 'Rymetry' }]);
  });
});

describe('v3 releaseContext guide rendering, cumulative impact, and auto-deploy readiness preview', () => {
  const readyReleaseContext: ReleaseContext = {
    repoFullName: 'rymetry/e2e-zero-to-hero',
    holdState: '公開可能',
    holdIssueNumber: 80,
    holdEventId: HOLD_EVENT_1,
    lastDeployedSha: DEPLOYED_A,
    lastDeployedAt: '2026-12-19T01:00:00Z',
    undeployedCommits: [{ sha: BASE_A, subject: 'docs: update checklist' }],
    undeployedPullRequests: [
      { number: 75, title: 'docs: update checklist', authorLogin: 'rymetry' },
    ],
    cumulativeDiffStatus: 'ok',
    releaseOwners: ['rymetry'],
  };

  it('requires main, a complete live deployment state, successful CI and an audited decision for a positive guide', () => {
    const pr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody(),
    });
    const evaluation = evaluateVerificationRecords({ pr, comments: [] });
    const evaluate = (
      overrides: Partial<PullRequestMeta>,
      context = readyReleaseContext,
    ) =>
      evaluateAutoDeployReadiness({
        pr: { ...pr, ...overrides },
        evaluation,
        releaseContext: context,
      });
    expect(evaluate({}).eligible).toBe(true);
    expect(evaluate({ baseRef: 'feature' }).reasons).toEqual([
      'main 向けの PR が自動配信対象です',
    ]);
    expect(
      evaluate({}, { ...readyReleaseContext, unresolvedDeployment: true })
        .reasons,
    ).toEqual(['未確定の本番配信記録あり（UNRESOLVED_IN_FLIGHT_DEPLOYMENT）']);
    expect(
      evaluate({ audit: { ok: false, reason: 'UNTRUSTED_EDIT_HISTORY' } })
        .reasons,
    ).toEqual([
      'PR 本文の編集履歴・判定時刻を確認できません（UNTRUSTED_EDIT_HISTORY）',
    ]);
    expect(evaluate({ requiredCheckPassed: false }).reasons).toEqual([
      '最新 head の必須 CI 成功を確認できません（REQUIRED_CI_CHECK_NOT_PASSED）',
    ]);
  });

  it('checks the decision timestamp and trusts only the latest successful mandatory check at the head', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';
    const pr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody(),
    });
    const parsed = parseCanonicalPrMemo(pr.body, repoFullName);
    if (!parsed.ok) throw new Error(parsed.reason);
    const state = {
      ...readyReleaseContext,
      repoFullName,
      holdReleasedAt: '2026-12-19T01:00:00Z',
    };
    const node = {
      body: pr.body,
      createdAt: '2026-12-19T01:20:00Z',
      lastEditedAt: null,
      baseRefOid: BASE_A,
      headRefOid: HEAD_1,
      author: { login: 'rymetry' },
      editor: null,
      userContentEdits: { totalCount: 0, nodes: [] },
    };
    const evaluate = (fields: Record<string, unknown>) =>
      auditPrDecision(
        pr,
        parsed.memo,
        state,
        () => ({
          data: { repository: { pullRequest: { ...node, ...fields } } },
        }),
        '2026-12-19T02:00:00Z',
      );
    expect(evaluate({}).ok).toBe(true);
    expect(evaluate({ createdAt: state.holdReleasedAt })).toEqual({
      ok: false,
      reason: 'DECISION_BEFORE_HOLD_RELEASE',
    });
    expect(
      evaluate({ userContentEdits: { totalCount: 1, nodes: [] } }),
    ).toEqual({ ok: false, reason: 'UNPROVABLE_EDIT_HISTORY' });
    const oldRevision = {
      createdAt: '2026-12-19T00:55:00Z',
      deletedAt: null,
      editor: { login: 'rymetry' },
      diff: makeV3PrBody({ decision: '公開保留' }),
    };
    const newRevision = {
      createdAt: '2026-12-19T01:20:00Z',
      deletedAt: null,
      editor: { login: 'rymetry' },
      diff: pr.body,
    };
    const edited = {
      createdAt: '2026-12-19T00:50:00Z',
      lastEditedAt: newRevision.createdAt,
      editor: { login: 'rymetry' },
      userContentEdits: { totalCount: 2, nodes: [newRevision, oldRevision] },
    };
    expect(evaluate(edited)).toEqual({
      ok: true,
      reason: 'EXPLICIT_DECISION_UPDATE',
      decisionEstablishedAt: newRevision.createdAt,
      decisionEstablishedMs: Date.parse(newRevision.createdAt),
    });
    expect(
      evaluate({
        ...edited,
        userContentEdits: {
          totalCount: 2,
          nodes: [
            newRevision,
            { ...oldRevision, editor: { login: 'stranger' } },
          ],
        },
      }),
    ).toEqual({ ok: false, reason: 'UNTRUSTED_EDIT_HISTORY' });
    const check = {
      id: 3,
      name: 'check',
      app: { id: 15368 },
      head_sha: HEAD_1,
      status: 'completed',
      conclusion: 'success',
    };
    expect(
      checkCurrentHead(HEAD_1, repoFullName, () => ({ check_runs: [check] })),
    ).toBe(true);
    expect(
      checkCurrentHead(HEAD_1, repoFullName, () => ({
        check_runs: [check, { ...check, id: 4, conclusion: 'failure' }],
      })),
    ).toBe(false);
    expect(
      checkCurrentHead(HEAD_1, repoFullName, () => ({
        check_runs: [{ ...check, head_sha: HEAD_2 }],
      })),
    ).toBe(false);
  });

  it('looks up all undeployed commits beyond twenty and keeps missing lookup errors explicit', () => {
    const commits = Array.from({ length: 21 }, (_, i) => ({
      sha: (i + 1).toString(16).padStart(40, '0'),
    }));
    const compare = {
      status: 'ahead',
      total_commits: commits.length,
      commits,
      files: [],
    };
    const fetch = (args: string[]) => {
      if (args[1].includes('/compare/')) return compare;
      const sha = args[1].split('/commits/')[1].split('/')[0];
      if (args[1].endsWith('page=1'))
        return [
          {
            number: Number.parseInt(sha, 16),
            base: { ref: 'main' },
            merged_at: '2026-12-19T01:00:00Z',
          },
        ];
      return [];
    };
    const result = fetchUndeployedCumulativeBestEffort(
      DEPLOYED_A,
      BASE_A,
      fetch,
    );
    expect(result.cumulativeDiffStatus).toBe('ok');
    expect(result.undeployedPullRequests.map((p) => p.number)).toEqual(
      Array.from({ length: 21 }, (_, i) => i + 1),
    );
    const failed = fetchUndeployedCumulativeBestEffort(
      DEPLOYED_A,
      BASE_A,
      () => {
        throw new Error('gh secret command');
      },
    );
    expect(failed.cumulativeDiffStatus).toBe('error');
    expect(failed.cumulativeDiffErrorMessage).not.toContain('secret command');
  });

  it('rejects foreign PR or head in both completed comment and run references', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';
    const comment = {
      id: 8,
      user: { login: 'rymetry', type: 'User' },
      body: boundEvidenceBody('合格'),
      issue_url: EVIDENCE_ISSUE_URL,
      created_at: '2026-04-10T01:00:00Z',
      updated_at: '2026-04-10T01:00:00Z',
    };
    const run = {
      id: 9,
      status: 'completed',
      conclusion: 'success',
      head_sha: HEAD_1,
      pull_requests: [{ number: 78 }],
    };
    const check = (changes: { headSha?: string; prNumber?: number } = {}) =>
      verifyPrEvidenceReferences({
        headSha: HEAD_1,
        prNumber: 78,
        evidenceRefs: [
          { kind: 'comment', commentId: 8, repo: repoFullName },
          { kind: 'run', runId: 9, repo: repoFullName },
        ],
        repoFullName,
        releaseOwners: ['rymetry'],
        prComments: [comment],
        ghFn: () => run,
        ...changes,
      });
    expect(check()).toEqual({ status: 'verified', reasons: [] });
    for (const changes of [{ headSha: HEAD_2 }, { prNumber: 79 }]) {
      expect(check(changes)).toEqual({
        status: 'invalid',
        reasons: [
          '参照コメントの PR・head SHA・公開前必須結果が一致しません',
          '参照 Actions run #9 が成功完了していません (completed/success)',
        ],
      });
    }
  });

  it('includes undeployedCumulativeFiles in analyzeImpact and triggers X-04 when cumulative diff touches scripts/lib/', () => {
    const impact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      undeployedCumulativeFiles: [
        { status: 'M', path: 'scripts/lib/post-deploy-reminder.mjs' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    expect(impact.undeployedCumulativePaths).toEqual([
      'scripts/lib/post-deploy-reminder.mjs',
    ]);
    expect(impact.x04.status).toBe('required');
    expect(impact.x04.paths).toEqual(['scripts/lib/post-deploy-reminder.mjs']);
  });

  it('evaluates auto-deploy readiness and renders release state, ready-to-paste snippet, closing warning, and standalone owner hold attention notice', () => {
    const eligiblePr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody(),
    });
    const eligibleEval = evaluateVerificationRecords({
      pr: eligiblePr,
      comments: [],
    });
    const cumulativeImpact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      undeployedCumulativeFiles: [
        { status: 'M', path: 'scripts/lib/post-deploy-reminder.mjs' },
      ],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });

    expect(
      evaluateAutoDeployReadiness({
        pr: eligiblePr,
        evaluation: eligibleEval,
        releaseContext: readyReleaseContext,
      }),
    ).toMatchObject({ eligible: true });

    // Standalone owner hold comment + closing keyword warning
    const prWithClosing = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody({ extraBody: 'Closes #80' }),
    });
    const closingEval = evaluateVerificationRecords({
      pr: prWithClosing,
      comments: [],
    });
    const ownerRevokeComment = makeComment({
      id: 951,
      user: { login: 'rymetry', type: 'User' },
      authorAssociation: 'OWNER',
      body: 'マージ前に公開保留へ戻します。',
    });

    const plan = planVerificationGuide({
      pr: prWithClosing,
      comments: [ownerRevokeComment],
      evaluation: closingEval,
      impact: cumulativeImpact,
      releaseContext: readyReleaseContext,
    });
    expect(plan.kind).toBe('create');
    if (plan.kind !== 'create') throw new Error('expected create');
    const guide = plan.body;

    // Release state & cumulative diff
    expect(guide).toContain('公開可能（#80）');
    expect(guide).toContain(DEPLOYED_A);
    expect(guide).toContain(HOLD_EVENT_1);
    expect(guide).toContain('1 コミット / 1 PR');
    expect(guide).toContain('#75 docs: update checklist (rymetry)');
    expect(guide).toContain(
      '未配信累積差分（前回配信 SHA から `base` まで）の変更ファイル 1 件',
    );
    // Closing keyword warning & readiness block
    expect(guide).toContain(
      '公開保留管理 Issue `#80` への自動クローズキーワード（`Closes #80`）',
    );
    expect(guide).toContain(
      '自動配信対象（マージ後に本番配信ワークフローの対象になります）',
    );
    // Standalone owner comment attention notice
    expect(guide).toContain('単独コメントでは自動配信は取り消されません');
    expect(guide).toContain('コメント #951（rymetry）');
    expect(guide).toContain('`公開前判定` を `公開保留` へ更新してください');
    expect(guide).toContain(
      '固定の公開保留管理 Issue（#80） を reopen してください',
    );
    // Ready-to-paste snippet pre-filled with 40-char SHAs & holdEventId (canonical .github/PULL_REQUEST_TEMPLATE.md keys)
    expect(guide).toContain(`| 前回配信 SHA | \`${DEPLOYED_A}\` |`);
    expect(guide).toContain(`| base SHA | \`${BASE_A}\` |`);
    expect(guide).toContain(`| head SHA | \`${HEAD_1}\` |`);
    expect(guide).toContain(`| 保留解除基準 | \`${HOLD_EVENT_1}\` |`);
    // Forbidden dashes check
    expect(guide).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);

    // Round-trip: extract the rendered ready-to-paste snippet, fill placeholders, and confirm auto-deploy eligible!
    const snippetMatch = /```markdown\n([\s\S]*?)\n```/.exec(guide);
    expect(snippetMatch).not.toBeNull();
    const filledFromSnippet = (snippetMatch?.[1] ?? '')
      .replace('<公開可能 / 公開保留>', '公開可能')
      .replace('<合格 / 不合格 / 未検証>', '合格')
      .replace(
        '<変更箇所、影響する章・機能・経路と選定理由>',
        '`docs/release-checklist.md` の直接変更',
      )
      .replace(
        '<実施した確認結果と証跡要約または証跡リンク>',
        '`pnpm check`・`pnpm test`・`pnpm build` 合格',
      );
    const roundTripPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: filledFromSnippet,
    });
    const roundTripEval = evaluateVerificationRecords({
      pr: roundTripPr,
      comments: [],
    });
    expect(roundTripEval.status).toBe('current');
    expect(roundTripEval.hasUnverifiedItems).toBe(false);
    expect(
      evaluateAutoDeployReadiness({
        pr: roundTripPr,
        evaluation: roundTripEval,
        releaseContext: readyReleaseContext,
      }).eligible,
    ).toBe(true);
  });

  it('blocks auto-deploy readiness with specific reasons for hold, comment-only, decision=公開保留, mismatched SHA/holdEventId, unverified, short SHA, and bot PR', () => {
    const checkReason = (
      pr: PullRequestMeta,
      comments: PullRequestComment[],
      ctx: ReleaseContext,
      expectedSubstring: string,
    ) => {
      const ev = evaluateVerificationRecords({ pr, comments });
      const res = evaluateAutoDeployReadiness({
        pr,
        evaluation: ev,
        releaseContext: ctx,
      });
      expect(res.eligible, expectedSubstring).toBe(false);
      expect(res.label, expectedSubstring).toContain(expectedSubstring);
    };

    const okPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody(),
    });

    checkReason(
      okPr,
      [],
      { ...readyReleaseContext, holdState: '公開保留中', holdEventId: null },
      '固定管理 Issue により公開保留中',
    );
    checkReason(
      okPr,
      [],
      { ...readyReleaseContext, holdState: '未取得', holdEventId: null },
      '公開保留状態が未取得',
    );
    checkReason(
      makePr({ user: { login: 'rymetry', type: 'User' }, body: '' }),
      [
        makeComment({
          id: 960,
          body: makeMatrixRecord({ unverifiedSection: '該当なし' }),
        }),
      ],
      readyReleaseContext,
      'コメントのみでは自動配信対象外',
    );
    checkReason(
      makePr({
        user: { login: 'rymetry', type: 'User' },
        body: makeV3PrBody({ decision: '公開保留' }),
      }),
      [],
      readyReleaseContext,
      'PR 本文の公開前判定が「公開保留」',
    );
    checkReason(
      makePr({
        user: { login: 'rymetry', type: 'User' },
        body: makeV3PrBody({ lastDeployedSha: `\`${DEPLOYED_B}\`` }),
      }),
      [],
      readyReleaseContext,
      '前回配信 SHA が最新の本番配信 SHA',
    );
    checkReason(
      makePr({
        user: { login: 'rymetry', type: 'User' },
        body: makeV3PrBody({ holdEventId: `\`${HOLD_EVENT_2}\`` }),
      }),
      [],
      readyReleaseContext,
      '保留解除基準が最新の ClosedEvent.id と一致しない',
    );
    checkReason(
      makePr({
        user: { login: 'rymetry', type: 'User' },
        body: makeV3PrBody({ unverified: 'X-11: 実機未実施' }),
      }),
      [],
      readyReleaseContext,
      '未検証の公開前必須項目が残っている',
    );
    checkReason(
      makePr({
        user: { login: 'rymetry', type: 'User' },
        body: makeV3PrBody({
          baseSha: `\`${BASE_A.slice(0, 7)}\``,
          headSha: `\`${HEAD_1.slice(0, 7)}\``,
        }),
      }),
      [],
      readyReleaseContext,
      '最新の 40 桁 SHA と一致しない',
    );
    checkReason(
      makePr({
        user: { login: 'renovate[bot]', type: 'Bot' },
        body: makeV3PrBody(),
      }),
      [],
      readyReleaseContext,
      'Bot 作成 PR のため自動配信対象外',
    );

    // Hold-active snippet pre-fills 公開保留中
    const holdGuide = renderVerificationGuide({
      pr: makePr({ body: '' }),
      evaluation: evaluateVerificationRecords({
        pr: makePr({ body: '' }),
        comments: [],
      }),
      impact: analyzeImpact({
        prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
        diffStatus: 'ok',
        chapterOrder: CHAPTER_ORDER,
      }),
      releaseContext: {
        holdState: '公開保留中',
        holdIssueNumber: 80,
        holdEventId: null,
        lastDeployedSha: null,
      },
    });
    expect(holdGuide).toContain(
      '| 前回配信 SHA | なし（基準登録後に再記入） |',
    );
    expect(holdGuide).toContain('seed-baseline');
    expect(holdGuide).toContain('| 保留解除基準 | 公開保留中 |');
    expect(holdGuide).toContain(
      '| 最新の保留解除基準（ClosedEvent.id） | 公開保留中（解除後に確定） |',
    );
    expect(holdGuide).toContain(
      '| 前回配信 SHA（本番） | なし（初回配信前または未登録） |',
    );
    expect(holdGuide).toContain(
      '| 未配信の累積範囲（前回配信..base） | 基準なし（初回配信前または未取得） |',
    );
    expect(holdGuide).not.toContain('自動クローズキーワード');
    expect(holdGuide).not.toContain(
      '単独コメントでは自動配信は取り消されません',
    );
    expect(holdGuide).not.toContain('未配信 PR（');
    expect(holdGuide).not.toContain('未配信コミット（');
    expect(holdGuide).not.toContain('未配信累積差分（前回配信 SHA から');
    expect(holdGuide).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);
  });

  it('covers all auto-deploy readiness branches (deployFetchError, first deploy, missing decision/evidence, failed record, format/source filtering, multi-block ordering, SHA mismatches)', () => {
    const okPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody(),
    });
    const okEval = evaluateVerificationRecords({ pr: okPr, comments: [] });

    // Full eligible result shape including normalized uppercase/trimmed SHAs
    expect(
      evaluateAutoDeployReadiness({
        pr: makePr({
          baseSha: `  ${BASE_A.toUpperCase()}  `,
          headSha: `  ${HEAD_1.toUpperCase()}  `,
          user: { login: 'rymetry', type: 'User' },
          body: makeV3PrBody(),
        }),
        evaluation: okEval,
        releaseContext: {
          ...readyReleaseContext,
          lastDeployedSha: `  ${DEPLOYED_A.toUpperCase()}  `,
        },
      }),
    ).toEqual({
      eligible: true,
      reasons: [],
      label: '自動配信対象（マージ後に本番配信ワークフローの対象になります）',
    });

    // deployFetchError blocks with 本番配信履歴が未取得 and skips lastDeployedSha mismatch check
    expect(
      evaluateAutoDeployReadiness({
        pr: okPr,
        evaluation: okEval,
        releaseContext: {
          ...readyReleaseContext,
          lastDeployedSha: null,
          deployFetchError: 'GitHub API 500',
        },
      }),
    ).toEqual({
      eligible: false,
      reasons: ['本番配信履歴が未取得'],
      label: 'マージのみ（理由: 本番配信履歴が未取得）',
    });

    // No deploy history yet (B-P1-1): lastDeployedSha === null MUST NEVER be eligible: true
    const firstDeployPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody({ lastDeployedSha: 'なし' }),
    });
    const firstDeployEval = evaluateVerificationRecords({
      pr: firstDeployPr,
      comments: [],
    });
    const firstDeployReadiness = evaluateAutoDeployReadiness({
      pr: firstDeployPr,
      evaluation: firstDeployEval,
      releaseContext: { ...readyReleaseContext, lastDeployedSha: null },
    });
    expect(firstDeployReadiness.eligible).toBe(false);
    expect(firstDeployReadiness.reasons).toEqual(
      expect.arrayContaining([
        expect.stringContaining('BASELINE_NOT_ESTABLISHED'),
      ]),
    );

    const shaWithoutBaselineReadiness = evaluateAutoDeployReadiness({
      pr: okPr,
      evaluation: okEval,
      releaseContext: { ...readyReleaseContext, lastDeployedSha: null },
    });
    expect(shaWithoutBaselineReadiness.eligible).toBe(false);
    expect(shaWithoutBaselineReadiness.reasons).toEqual(
      expect.arrayContaining([
        expect.stringContaining('BASELINE_NOT_ESTABLISHED'),
      ]),
    );

    // B-P1-2: holdState === '公開可能' with missing/null/blank holdEventId MUST fail closed
    for (const missingHoldEventId of [null, undefined, '', '   ']) {
      const missingHoldIdRes = evaluateAutoDeployReadiness({
        pr: okPr,
        evaluation: okEval,
        releaseContext: {
          ...readyReleaseContext,
          holdState: '公開可能',
          holdEventId: missingHoldEventId,
        },
      });
      expect(missingHoldIdRes.eligible, String(missingHoldEventId)).toBe(false);
      expect(missingHoldIdRes.label, String(missingHoldEventId)).toContain(
        '保留解除基準',
      );
    }

    // B-P2-14: prAuthor not in releaseOwners MUST fail closed with UNTRUSTED_PR_AUTHOR
    const untrustedAuthorRes = evaluateAutoDeployReadiness({
      pr: okPr,
      evaluation: okEval,
      releaseContext: readyReleaseContext,
      prAuthor: 'external-contributor',
    });
    expect(untrustedAuthorRes.eligible).toBe(false);
    expect(untrustedAuthorRes.reasons).toEqual(
      expect.arrayContaining([expect.stringContaining('UNTRUSTED_PR_AUTHOR')]),
    );

    const untrustedPrUserRes = evaluateAutoDeployReadiness({
      pr: makePr({
        user: { login: 'external-contributor', type: 'User' },
        body: makeV3PrBody(),
      }),
      evaluation: okEval,
      releaseContext: readyReleaseContext,
    });
    expect(untrustedPrUserRes.eligible).toBe(false);
    expect(untrustedPrUserRes.reasons).toEqual(
      expect.arrayContaining([expect.stringContaining('UNTRUSTED_PR_AUTHOR')]),
    );

    // Case-insensitive owner match succeeds; absent owners cannot authorize deployment
    expect(
      evaluateAutoDeployReadiness({
        pr: okPr,
        evaluation: okEval,
        releaseContext: readyReleaseContext,
        prAuthor: 'Rymetry',
      }).eligible,
    ).toBe(true);
    expect(
      evaluateAutoDeployReadiness({
        pr: okPr,
        evaluation: okEval,
        releaseContext: { ...readyReleaseContext, releaseOwners: [] },
        prAuthor: 'external-contributor',
      }).eligible,
    ).toBe(false);

    // planVerificationGuide propagates prAuthor into readiness display
    const untrustedPlan = planVerificationGuide({
      pr: okPr,
      prAuthor: 'external-contributor',
      comments: [],
      evaluation: okEval,
      impact: analyzeImpact({
        prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
        diffStatus: 'ok',
        chapterOrder: CHAPTER_ORDER,
      }),
      releaseContext: readyReleaseContext,
    });
    expect(untrustedPlan.kind).toBe('create');
    if (untrustedPlan.kind === 'create') {
      expect(untrustedPlan.body).toContain('UNTRUSTED_PR_AUTHOR');
    }

    // A failed result in the canonical memo is rejected
    expect(
      evaluateAutoDeployReadiness({
        pr: { ...okPr, body: makeV3PrBody({ result: 'pnpm test 不合格' }) },
        evaluation: okEval,
        releaseContext: readyReleaseContext,
      }).reasons,
    ).toEqual([
      '合格の確認結果・証跡が記入されていない、または失敗・失効・未完了の記述が含まれている',
    ]);

    // Report the authoritative gate's first rejection for multiple invalid fields
    const noEvidenceNoDecisionPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody({
        decision: '確認待ち',
        result: '未検証',
        unverified: 'X-11: 実機未実施',
      }),
    });
    const noEvidenceRes = evaluateAutoDeployReadiness({
      pr: noEvidenceNoDecisionPr,
      evaluation: evaluateVerificationRecords({
        pr: noEvidenceNoDecisionPr,
        comments: [],
      }),
      releaseContext: readyReleaseContext,
    });
    expect(noEvidenceRes).toEqual({
      eligible: false,
      reasons: ['PR 本文の公開前判定が未記入'],
      label: 'マージのみ（理由: PR 本文の公開前判定が未記入）',
    });

    // Zero valid records -> exact message without comment-only parenthetical
    const emptyPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: '',
    });
    expect(
      evaluateAutoDeployReadiness({
        pr: emptyPr,
        evaluation: evaluateVerificationRecords({ pr: emptyPr, comments: [] }),
        releaseContext: readyReleaseContext,
      }).reasons,
    ).toEqual(['PR 本文の ### 差分検証メモに有効な記録がない']);

    // Matrix in PR body and pr-template in comment must NOT satisfy pr-body pr-template requirement
    const matrixInBodyPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeMatrixRecord({ unverifiedSection: '該当なし' }),
    });
    expect(
      evaluateAutoDeployReadiness({
        pr: matrixInBodyPr,
        evaluation: evaluateVerificationRecords({
          pr: matrixInBodyPr,
          comments: [],
        }),
        releaseContext: readyReleaseContext,
      }).reasons,
    ).toEqual([
      'PR 本文の ### 差分検証メモに有効な記録がない（コメントのみでは自動配信対象外）',
    ]);

    expect(
      evaluateAutoDeployReadiness({
        pr: emptyPr,
        evaluation: evaluateVerificationRecords({
          pr: emptyPr,
          comments: [makeComment({ id: 970, body: makeV3PrBody() })],
        }),
        releaseContext: readyReleaseContext,
      }).reasons,
    ).toEqual([
      'PR 本文の ### 差分検証メモに有効な記録がない（コメントのみでは自動配信対象外）',
    ]);

    // Multiple ### 差分検証メモ sections in PR body MUST be rejected to match deploy-gate canonical memo parsing
    const multiBlockPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: `${makeV3PrBody({ decision: '公開保留' })}\n\n${makeV3PrBody({ decision: '公開可能' })}`,
    });
    expect(
      evaluateAutoDeployReadiness({
        pr: multiBlockPr,
        evaluation: evaluateVerificationRecords({
          pr: multiBlockPr,
          comments: [],
        }),
        releaseContext: readyReleaseContext,
      }),
    ).toMatchObject({
      eligible: false,
      reasons: [
        'PR 本文に ### 差分検証メモが複数あるため自動配信対象外（単一セクションへ統合してください）',
      ],
    });

    // Update-log entry alone (without updating head SHA in ### 差分検証メモ table) satisfies PR review
    // but MUST NOT pass auto-deploy readiness (matches deploy-gate canonical memo check)
    const updateLogPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: `${makeV3PrBody({ headSha: `\`${HEAD_2}\`` })}\n#### 更新ログ\n\n| 日時 | 段階 | 対象 SHA | 内容 |\n| --- | --- | --- | --- |\n| 2026-12-19 | 追加コミット | \`${HEAD_1}\` | 最新確認 |\n`,
    });
    const updateLogEval = evaluateVerificationRecords({
      pr: updateLogPr,
      comments: [],
    });
    expect(updateLogEval.status).toBe('current');
    expect(
      evaluateAutoDeployReadiness({
        pr: updateLogPr,
        evaluation: updateLogEval,
        releaseContext: readyReleaseContext,
      }),
    ).toMatchObject({
      eligible: false,
      reasons: [
        'PR 本文の base SHA または head SHA が最新の 40 桁 SHA と一致しない',
      ],
    });

    // Duplicate row, missing impact summary, missing unverified field, and external evidence URL are rejected cleanly
    const dupRowPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: `${makeV3PrBody()}| 公開前判定 | 公開可能 |\n`,
    });
    expect(
      evaluateAutoDeployReadiness({
        pr: dupRowPr,
        evaluation: evaluateVerificationRecords({ pr: dupRowPr, comments: [] }),
        releaseContext: readyReleaseContext,
      }),
    ).toMatchObject({
      eligible: false,
      reasons: ['PR 本文の ### 差分検証メモに重複した項目行がある'],
    });

    const missingImpactPr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody({ impact: '', unverified: '' }),
    });
    expect(
      evaluateAutoDeployReadiness({
        pr: missingImpactPr,
        evaluation: evaluateVerificationRecords({
          pr: missingImpactPr,
          comments: [],
        }),
        releaseContext: readyReleaseContext,
      }),
    ).toMatchObject({
      eligible: false,
      reasons: ['影響範囲と選定理由が記入されていない'],
    });

    // Individual 40-char SHA match/length clauses (mismatched base only, mismatched head only, short base only, short head only)
    for (const overrides of [
      { baseSha: `\`${BASE_B}\``, headSha: `\`${HEAD_1}\`` },
      { baseSha: `\`${BASE_A}\``, headSha: `\`${HEAD_2}\`` },
      { baseSha: `\`${BASE_A.slice(0, 7)}\``, headSha: `\`${HEAD_1}\`` },
      { baseSha: `\`${BASE_A}\``, headSha: `\`${HEAD_1.slice(0, 7)}\`` },
    ]) {
      const mismatchPr = makePr({
        user: { login: 'rymetry', type: 'User' },
        body: makeV3PrBody(overrides),
      });
      expect(
        evaluateAutoDeployReadiness({
          pr: mismatchPr,
          evaluation: evaluateVerificationRecords({
            pr: mismatchPr,
            comments: [],
          }),
          releaseContext: readyReleaseContext,
        }).reasons,
      ).toEqual([
        'PR 本文の base SHA または head SHA が最新の 40 桁 SHA と一致しない',
      ]);
    }

    // Hold-active with non-null holdEventId does not emit holdEventId mismatch reason
    expect(
      evaluateAutoDeployReadiness({
        pr: makePr({
          user: { login: 'rymetry', type: 'User' },
          body: makeV3PrBody({ holdEventId: '公開保留中' }),
        }),
        evaluation: evaluateVerificationRecords({
          pr: makePr({
            user: { login: 'rymetry', type: 'User' },
            body: makeV3PrBody({ holdEventId: '公開保留中' }),
          }),
          comments: [],
        }),
        releaseContext: {
          ...readyReleaseContext,
          holdState: '公開保留中',
          holdEventId: HOLD_EVENT_2,
        },
      }).reasons,
    ).toEqual(['固定管理 Issue により公開保留中']);
  });

  it('renders releaseContext guide variants: multi-comment standalone hold without issue number, fetch errors, equal base/deployed SHA, truncated/error cumulative diff, and 10-item list limits', () => {
    const baseImpact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });

    // 1) Multiple standalone owner hold comments (one with login, one with null user via OWNER association),
    //    no holdIssueNumber, holdState=公開可能 with null holdEventId, lastDeployedSha === baseSha without lastDeployedAt
    const prReady = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody({ extraBody: 'Closes #80\nFixes #80' }),
    });
    const evalReady = evaluateVerificationRecords({
      pr: prReady,
      comments: [],
    });
    const guideNoIssueNum = renderVerificationGuide({
      pr: prReady,
      evaluation: evalReady,
      impact: baseImpact,
      comments: [
        makeComment({
          id: 951,
          user: { login: 'rymetry', type: 'User' },
          authorAssociation: 'OWNER',
          body: '公開保留にします',
        }),
        makeComment({
          id: 952,
          user: null,
          authorAssociation: 'OWNER',
          body: '取消します',
        }),
      ],
      releaseContext: {
        holdState: '公開可能',
        holdIssueNumber: null,
        holdEventId: null,
        lastDeployedSha: BASE_A.toUpperCase(),
        lastDeployedAt: null,
        undeployedCommits: [],
        undeployedPullRequests: [],
        cumulativeDiffStatus: 'ok',
        releaseOwners: [],
      },
    });
    expect(guideNoIssueNum).toContain(
      'オーナーによる単独コメント（コメント #951（rymetry）、コメント #952）',
    );
    expect(guideNoIssueNum).toContain(
      '固定の公開保留管理 Issue を reopen してください。',
    );
    expect(guideNoIssueNum).toContain('| 現在の公開状態 | 公開可能 |');
    expect(guideNoIssueNum).toContain(
      `| 前回配信 SHA（本番） | \`${BASE_A.toUpperCase()}\` |`,
    );
    expect(guideNoIssueNum).toContain(
      '| 最新の保留解除基準（ClosedEvent.id） | なし（履歴なし） |',
    );
    expect(guideNoIssueNum).toContain(
      '| 未配信の累積範囲（前回配信..base） | なし（base SHA は前回配信 SHA と一致） |',
    );
    expect(guideNoIssueNum).toContain('| 保留解除基準 | なし |');

    // 2) Multiple closing keywords joined with 、, holdFetchError + deployFetchError -> 未取得 snippet cells
    const guideErrors = renderVerificationGuide({
      pr: prReady,
      evaluation: evalReady,
      impact: baseImpact,
      releaseContext: {
        holdState: '未取得',
        holdIssueNumber: 80,
        holdEventId: null,
        holdFetchError: 'GraphQL timeout',
        lastDeployedSha: null,
        deployFetchError: 'deployments API 503',
      },
    });
    expect(guideErrors).toContain('（`Closes #80`、`Fixes #80`）');
    expect(guideErrors).toContain(
      '| 現在の公開状態 | 未取得（#80）（GraphQL timeout） |',
    );
    expect(guideErrors).toContain(
      '| 前回配信 SHA（本番） | 未取得（deployments API 503） |',
    );
    expect(guideErrors).toContain(
      '| 最新の保留解除基準（ClosedEvent.id） | 未取得 |',
    );
    expect(guideErrors).toContain('| 前回配信 SHA | 未取得 |');
    expect(guideErrors).toContain('| 保留解除基準 | 未取得 |');

    // 3) cumulativeDiffStatus='truncated' with message AND 'error' without message
    const guideTruncated = renderVerificationGuide({
      pr: prReady,
      evaluation: evalReady,
      impact: baseImpact,
      releaseContext: {
        ...readyReleaseContext,
        cumulativeDiffStatus: 'truncated',
        cumulativeDiffErrorMessage: '300件上限超過',
        undeployedCommits: [],
        undeployedPullRequests: [],
      },
    });
    expect(guideTruncated).toContain(
      '| 未配信の累積範囲（前回配信..base） | 確認不能（要確認: 300件上限超過） |',
    );
    expect(guideTruncated).toContain(
      `未配信累積差分を完全に取得できませんでした（300件上限超過）。手元で \`git diff --name-status -M ${DEPLOYED_A}...${BASE_A}\` を確認してください。`,
    );

    const guideDiffError = renderVerificationGuide({
      pr: prReady,
      evaluation: evalReady,
      impact: baseImpact,
      releaseContext: {
        ...readyReleaseContext,
        cumulativeDiffStatus: 'error',
        cumulativeDiffErrorMessage: null,
        undeployedCommits: [],
        undeployedPullRequests: [],
      },
    });
    expect(guideDiffError).toContain(
      '| 未配信の累積範囲（前回配信..base） | 確認不能（要確認） |',
    );
    expect(guideDiffError).toContain(
      `未配信累積差分を完全に取得できませんでした。手元で \`git diff --name-status -M ${DEPLOYED_A}...${BASE_A}\` を確認してください。`,
    );

    // 4) Undeployed PRs & commits: exact 10 boundary (no overflow), 12 PRs + 11 commits (overflow + null authorLogin), and single-kind lists
    const tenPrs = Array.from({ length: 10 }, (_, idx) => ({
      number: 100 + idx,
      title: `pr-${idx + 1}`,
      authorLogin: idx === 0 ? null : 'rymetry',
    }));
    const tenCommits = Array.from({ length: 10 }, (_, idx) => ({
      sha: `${idx.toString(16).padStart(7, '0')}${'a'.repeat(33)}`,
      subject: `commit-${idx + 1}`,
    }));
    const guideExact10 = renderVerificationGuide({
      pr: prReady,
      evaluation: evalReady,
      impact: baseImpact,
      releaseContext: {
        ...readyReleaseContext,
        undeployedPullRequests: tenPrs,
        undeployedCommits: tenCommits,
      },
    });
    expect(guideExact10).toContain('未配信 PR（10 件）:');
    expect(guideExact10).toContain('\n- #100 pr-1\n');
    expect(guideExact10).toContain('\n- #101 pr-2 (rymetry)\n');
    expect(guideExact10).toContain('未配信コミット（10 件）:');
    expect(guideExact10).not.toContain('- 他 ');

    const twelvePrs = [
      ...tenPrs,
      { number: 110, title: 'pr-11', authorLogin: 'rymetry' },
      { number: 111, title: 'pr-12', authorLogin: 'rymetry' },
    ];
    const elevenCommits = [
      ...tenCommits,
      { sha: 'b'.repeat(40), subject: 'commit-11' },
    ];
    const guideOverflow = renderVerificationGuide({
      pr: prReady,
      evaluation: evalReady,
      impact: baseImpact,
      releaseContext: {
        ...readyReleaseContext,
        undeployedPullRequests: twelvePrs,
        undeployedCommits: elevenCommits,
      },
    });
    expect(guideOverflow).toContain('未配信 PR（12 件）:');
    expect(guideOverflow).toContain('- 他 2 件');
    expect(guideOverflow).not.toContain('#110 pr-11');
    expect(guideOverflow).toContain('未配信コミット（11 件）:');
    expect(guideOverflow).toContain('- 他 1 件');
    expect(guideOverflow).not.toContain('commit-11');

    // Only undeployed commits (0 PRs) and only undeployed PRs (0 commits)
    const guideCommitsOnly = renderVerificationGuide({
      pr: prReady,
      evaluation: evalReady,
      impact: baseImpact,
      releaseContext: {
        ...readyReleaseContext,
        undeployedPullRequests: [],
        undeployedCommits: tenCommits.slice(0, 1),
      },
    });
    expect(guideCommitsOnly).not.toContain('未配信 PR（');
    expect(guideCommitsOnly).toContain('未配信コミット（1 件）:');

    const guidePrsOnly = renderVerificationGuide({
      pr: prReady,
      evaluation: evalReady,
      impact: baseImpact,
      releaseContext: {
        ...readyReleaseContext,
        undeployedPullRequests: tenPrs.slice(0, 1),
        undeployedCommits: [],
      },
    });
    expect(guidePrsOnly).toContain('未配信 PR（1 件）:');
    expect(guidePrsOnly).not.toContain('未配信コミット（');
  });

  it('never falls back to GitHub registration timestamp when cfDeployedAt is invalid', () => {
    const selected = latestGuideDeployment([
      {
        id: 101,
        sha: 'a'.repeat(40),
        environment: 'production-release',
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T01:00:00Z ver=v1 dep=d1',
        latestStatusCreatedAt: '2026-12-19T01:00:01Z',
        createdAt: '2026-12-19T01:00:00Z',
        payload: {
          schema: 'deploy-record-v2',
          deployMode: 'forward',
          deployRequestId: 'req-a',
          targetSha: 'a'.repeat(40),
        },
      },
      {
        id: 102,
        sha: 'b'.repeat(40),
        environment: 'production-release',
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=not-a-timestamp ver=v2 dep=d2',
        latestStatusCreatedAt: '2026-12-19T02:00:01Z',
        createdAt: '2026-12-19T02:00:00Z',
        payload: {
          schema: 'deploy-record-v2',
          deployMode: 'forward',
          deployRequestId: 'req-b',
          targetSha: 'b'.repeat(40),
        },
      },
    ]);
    expect(selected).toBeNull();
  });

  it('consolidates duplicate bot guide comments instead of returning noop', () => {
    const pr = makePr({
      number: 78,
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      user: { login: 'rymetry', type: 'User' },
      body: '',
    });
    const evaluation = evaluateVerificationRecords({
      pr,
      comments: [],
      prCommitShas: [pr.headSha],
    });
    const impact = analyzeImpact({
      prFiles: [{ status: 'modified', path: 'README.md' }],
      diffStatus: 'ok',
      chapterOrder: [],
    });
    const firstPlan = planVerificationGuide({
      pr,
      evaluation,
      impact,
      comments: [],
    });
    expect(firstPlan.kind).toBe('create');
    if (firstPlan.kind !== 'create') return;

    // Duplicate comments with unchanged primary body -> consolidate (never noop)
    const duplicatePlan = planVerificationGuide({
      pr,
      evaluation,
      impact,
      comments: [
        {
          id: 501,
          body: firstPlan.body,
          user: { login: 'github-actions[bot]', type: 'Bot' },
        },
        {
          id: 502,
          body: firstPlan.body,
          user: { login: 'github-actions[bot]', type: 'Bot' },
        },
      ],
    });
    expect(duplicatePlan).toEqual({
      kind: 'consolidate',
      commentId: 501,
      deleteCommentIds: [502],
    });

    // Duplicate comments when primary body also needs an update -> edit + deleteCommentIds
    const duplicateEditPlan = planVerificationGuide({
      pr,
      evaluation,
      impact,
      comments: [
        {
          id: 501,
          body: `${GUIDE_MARKER_PREFIX} {"version":1,"pr":78} -->\noutdated`,
          user: { login: 'github-actions[bot]', type: 'Bot' },
        },
        {
          id: 502,
          body: firstPlan.body,
          user: { login: 'github-actions[bot]', type: 'Bot' },
        },
        {
          id: 503,
          body: firstPlan.body,
          user: { login: 'github-actions[bot]', type: 'Bot' },
        },
      ],
    });
    expect(duplicateEditPlan).toEqual({
      kind: 'edit',
      commentId: 501,
      body: firstPlan.body,
      deleteCommentIds: [502, 503],
    });
  });

  it('maintains cross-module parity between evaluateAutoDeployReadiness and deploy-gate evaluateNormalPrRelease', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';
    const owners = ['rymetry'];

    const holdStateGate = evaluateHoldIssue(
      {
        number: 80,
        repo: repoFullName,
        isPullRequest: false,
        author: 'rymetry',
        state: 'CLOSED',
        stateReason: 'COMPLETED',
        latestClosedEvent: {
          id: HOLD_EVENT_1,
          createdAt: '2026-12-19T01:00:00Z',
          actor: 'rymetry',
          closer: null,
        },
      },
      { expectedRepo: repoFullName, expectedIssueNumber: 80, owners },
    );
    const holdStateGuide = evaluateHoldIssueState(
      {
        number: 80,
        state: 'CLOSED',
        stateReason: 'COMPLETED',
        author: { login: 'rymetry' },
        timelineItems: {
          nodes: [
            {
              id: HOLD_EVENT_1,
              createdAt: '2026-12-19T01:00:00Z',
              actor: { login: 'rymetry' },
              closer: null,
            },
          ],
        },
      },
      owners,
    );
    expect(holdStateGate.kind).toBe('RELEASED');
    expect(holdStateGuide.holdState).toBe('公開可能');
    expect(holdStateGuide.holdEventId).toBe(holdStateGate.holdEventId);

    const deploymentPayload = {
      schema: DEPLOY_RECORD_SCHEMA,
      deployMode: 'forward',
      deployRequestId: 'req-live-1',
      targetSha: DEPLOYED_A,
    };
    const liveStateGate = deriveLiveDeploymentState([
      {
        databaseId: 10,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: DEPLOYED_A,
        payload: deploymentPayload,
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T00:30:00Z ver=cf-v1 dep=cf-d1',
      },
    ]);
    const liveStateGuide = deriveGuideDeploymentState([
      {
        id: 10,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: DEPLOYED_A,
        payload: deploymentPayload,
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T00:30:00Z ver=cf-v1 dep=cf-d1',
      },
    ]);
    expect(liveStateGate.ok).toBe(true);
    expect(liveStateGuide.ok).toBe(true);
    expect(liveStateGuide.lastDeployed?.sha).toBe(
      liveStateGate.lastDeployed?.sha,
    );
    expect(liveStateGuide.lastDeployed?.cfDeployedAt).toBe(
      liveStateGate.lastDeployed?.cfDeployedAt,
    );

    // Invalid cfDeployedAt fails closed in BOTH deploy-gate and pr-verification
    const corruptGate = deriveLiveDeploymentState([
      {
        databaseId: 11,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: DEPLOYED_B,
        payload: { ...deploymentPayload, targetSha: DEPLOYED_B },
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=not-a-timestamp ver=cf-v2 dep=cf-d2',
      },
    ]);
    const corruptGuide = deriveGuideDeploymentState([
      {
        id: 11,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: DEPLOYED_B,
        payload: { ...deploymentPayload, targetSha: DEPLOYED_B },
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=not-a-timestamp ver=cf-v2 dep=cf-d2',
        latestStatusCreatedAt: '2026-12-19T02:00:00Z',
        createdAt: '2026-12-19T02:00:00Z',
      },
    ]);
    expect(corruptGate.ok).toBe(false);
    expect(corruptGuide.ok).toBe(false);
    expect(corruptGuide.lastDeployed).toBeNull();

    const evidenceContext = {
      commentsById: new Map([
        [
          987654,
          {
            exists: true,
            author: 'rymetry',
            editor: null,
            createdAt: '2026-12-19T01:30:00Z',
            lastEditedAt: null,
            edits: [],
            editsTotalCount: 0,
            body: boundEvidenceBody('pnpm check・pnpm test・pnpm build 合格'),
            issue_url: EVIDENCE_ISSUE_URL,
          },
        ],
      ]),
      runsById: new Map([
        [
          123456,
          {
            exists: true,
            status: 'completed',
            conclusion: 'success',
            head_sha: HEAD_1,
            pull_requests: [{ number: 78 }],
          },
        ],
      ]),
    };

    const isAncestorFn = (ancestor: string, descendant: string) => {
      if (ancestor === MERGE_SHA && descendant === DEPLOYED_A) return false;
      if (ancestor === DEPLOYED_A && descendant === MERGE_SHA) return true;
      return false;
    };

    const parityReleaseContext: ReleaseContext = {
      holdState: holdStateGuide.holdState,
      holdIssueNumber: 80,
      holdEventId: holdStateGuide.holdEventId,
      lastDeployedSha: liveStateGuide.lastDeployed?.sha ?? null,
      lastDeployedAt: liveStateGuide.lastDeployed?.cfDeployedAt ?? null,
      releaseOwners: owners,
      repoFullName,
    };

    const validSameRepoBody = makeV3PrBody({
      result:
        'https://github.com/rymetry/e2e-zero-to-hero/actions/runs/123456 と #issuecomment-987654 合格',
      unverified: 'なし',
    });

    const cases: Array<{
      name: string;
      body: string;
      repoOverride?: string;
      expectedAllowed: boolean;
      expectedGateReason: string;
      expectedReadinessReason?: string;
    }> = [
      {
        name: 'valid canonical memo with unverified=なし',
        body: validSameRepoBody,
        expectedAllowed: true,
        expectedGateReason: 'ELIGIBLE',
      },
      {
        name: 'valid Viewpoint-18-only memo',
        body: makeV3PrBody({
          result:
            'https://github.com/rymetry/e2e-zero-to-hero/actions/runs/123456 合格',
          unverified: 'なし（公開時必須の観点 18・X-14 はデプロイ後に確認）',
        }),
        expectedAllowed: true,
        expectedGateReason: 'ELIGIBLE',
      },
      {
        name: 'mixed unverified: 観点 18 は配信後、X-04 変異テスト未検証',
        body: makeV3PrBody({
          result:
            'https://github.com/rymetry/e2e-zero-to-hero/actions/runs/123456 合格',
          unverified: '観点 18 は配信後、X-04 変異テスト未検証',
        }),
        expectedAllowed: false,
        expectedGateReason: 'REQUIRED_ITEMS_UNVERIFIED',
        expectedReadinessReason: '未検証の公開前必須項目が残っている',
      },
      {
        name: 'external repo comment URL alongside valid same-repo run URL',
        body: makeV3PrBody({
          result:
            'https://github.com/rymetry/e2e-zero-to-hero/actions/runs/123456 参考 https://github.com/other-org/other-repo/issues/1#issuecomment-999',
          unverified: 'なし',
        }),
        expectedAllowed: false,
        expectedGateReason: 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE',
        expectedReadinessReason:
          '確認結果・証跡リンクに同一リポジトリ以外の GitHub URL が含まれている（外部参考リンクは ## 参考 等の別セクションへ記載してください）',
      },
      {
        name: 'external repo Actions run URL alongside valid same-repo comment ref',
        body: makeV3PrBody({
          result:
            '#issuecomment-987654 参考 https://github.com/other-org/other-repo/actions/runs/777777',
          unverified: 'なし',
        }),
        expectedAllowed: false,
        expectedGateReason: 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE',
        expectedReadinessReason:
          '確認結果・証跡リンクに同一リポジトリ以外の GitHub URL が含まれている（外部参考リンクは ## 参考 等の別セクションへ記載してください）',
      },
      {
        name: 'same-repo URL rejected when repoFullName points to a different repository',
        body: validSameRepoBody,
        repoOverride: 'other-org/fork-repo',
        expectedAllowed: false,
        expectedGateReason: 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE',
        expectedReadinessReason:
          '確認結果・証跡リンクに同一リポジトリ以外の GitHub URL が含まれている（外部参考リンクは ## 参考 等の別セクションへ記載してください）',
      },
      {
        name: 'HTML-commented memo',
        body: `<!--\n${validSameRepoBody}\n-->`,
        expectedAllowed: false,
        expectedGateReason: 'MISSING_MEMO_SECTION',
        expectedReadinessReason: 'PR 本文の ### 差分検証メモに有効な記録がない',
      },
      {
        name: 'fenced-code memo',
        body: `\`\`\`markdown\n${validSameRepoBody}\n\`\`\``,
        expectedAllowed: false,
        expectedGateReason: 'MISSING_MEMO_SECTION',
        expectedReadinessReason: 'PR 本文の ### 差分検証メモに有効な記録がない',
      },
      {
        name: 'multiple ### 差分検証メモ sections',
        body: `${validSameRepoBody}\n\n${validSameRepoBody}`,
        expectedAllowed: false,
        expectedGateReason: 'MULTIPLE_MEMO_SECTIONS',
        expectedReadinessReason:
          'PR 本文に ### 差分検証メモが複数あるため自動配信対象外（単一セクションへ統合してください）',
      },
    ];

    expect(cases.length).toBeGreaterThan(0);

    for (const tc of cases) {
      const effectiveRepo = tc.repoOverride ?? repoFullName;
      const prMeta = makePr({
        number: 78,
        baseSha: BASE_A,
        headSha: HEAD_1,
        user: { login: 'rymetry', type: 'User' },
        body: tc.body,
      });
      const evaluation = evaluateVerificationRecords({
        pr: prMeta,
        comments: [],
      });
      const readiness = evaluateAutoDeployReadiness({
        pr: prMeta,
        evaluation,
        releaseContext: {
          ...parityReleaseContext,
          repoFullName: effectiveRepo,
        },
        evidenceVerification: { status: 'verified', reasons: [] },
      });
      const gateResult = evaluateNormalPrRelease({
        repoFullName: effectiveRepo,
        pr: {
          number: 78,
          body: tc.body,
          createdAt: '2026-12-19T01:20:00Z',
          lastEditedAt: null,
          mergedAt: '2026-12-19T02:00:00Z',
          mergedBy: 'rymetry',
          mergeCommitSha: MERGE_SHA,
          firstParentSha: BASE_A,
          baseSha: BASE_A,
          headSha: HEAD_1,
          mergeTreeSha: HEAD_3,
          headTreeSha: HEAD_3,
          author: 'rymetry',
          editor: null,
          edits: [],
          editsTotalCount: 0,
          requiredCheckPassed: true,
        },
        evidenceContext,
        holdState: holdStateGate,
        liveState: liveStateGate,
        isAncestorFn,
        owners,
      });

      expect(readiness.eligible, tc.name).toBe(tc.expectedAllowed);
      expect(gateResult.ok, tc.name).toBe(tc.expectedAllowed);
      expect(readiness.eligible, tc.name).toBe(gateResult.ok);
      expect(gateResult.reason, tc.name).toBe(tc.expectedGateReason);
      if (tc.expectedReadinessReason) {
        expect(readiness.reasons, tc.name).toContain(
          tc.expectedReadinessReason,
        );
      }
    }
  });

  it('deployment SHA/targetSha validation, deterministic guide comment sort, and cumulativeDiffStatus indeterminate propagation', () => {
    // 1) B-P2-14: Invalid SHA or mismatched/invalid payload.targetSha on SUCCESS record fails closed
    const validDep = {
      id: 201,
      sha: DEPLOYED_A,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      latestState: 'SUCCESS',
      latestDescription: 'v1 at=2026-12-19T01:00:00Z ver=v1 dep=d1',
      payload: {
        schema: DEPLOY_RECORD_SCHEMA,
        deployMode: 'forward',
        targetSha: DEPLOYED_A,
      },
    };
    expect(deriveGuideDeploymentState([validDep])).toMatchObject({
      ok: true,
      lastDeployed: {
        sha: DEPLOYED_A,
        cfDeployedAt: '2026-12-19T01:00:00Z',
        deployMode: 'forward',
        databaseId: 201,
      },
      reason: 'OK',
      unresolved: [],
    });
    expect(
      deriveGuideDeploymentState([
        {
          ...validDep,
          sha: HEAD_1,
          payload: { ...validDep.payload, targetSha: HEAD_1.toUpperCase() },
        },
      ]),
    ).toMatchObject({
      ok: false,
      reason: 'INVALID_SUCCESS_DEPLOYMENT_SHA',
      lastDeployed: null,
    });

    for (const [label, badDep] of [
      [
        'invalid short sha alongside valid deployment',
        {
          id: 202,
          sha: 'short-sha',
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T02:00:00Z ver=v2 dep=d2',
          payload: { schema: DEPLOY_RECORD_SCHEMA, deployMode: 'forward' },
        },
      ],
      [
        'mismatched payload.targetSha',
        {
          id: 203,
          sha: DEPLOYED_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T02:00:00Z ver=v2 dep=d2',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'forward',
            targetSha: DEPLOYED_B,
          },
        },
      ],
      [
        'null payload.targetSha',
        {
          id: 204,
          sha: DEPLOYED_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T02:00:00Z ver=v2 dep=d2',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'forward',
            targetSha: null,
          },
        },
      ],
      [
        'invalid short payload.targetSha',
        {
          id: 205,
          sha: DEPLOYED_A,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T02:00:00Z ver=v2 dep=d2',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'forward',
            targetSha: DEPLOYED_A.slice(0, 7),
          },
        },
      ],
    ] as const) {
      const res = deriveGuideDeploymentState([validDep, badDep]);
      expect(res.ok, label).toBe(false);
      expect(res.lastDeployed, label).toBeNull();
      expect(res.reason, label).toContain('INVALID_SUCCESS_DEPLOYMENT_SHA');
    }

    // 2) B-P2-10: findBotGuideComments sorts deterministically by numeric id ascending
    const unsortedBotComments: PullRequestComment[] = [
      {
        id: 503,
        user: { login: DEFAULT_BOT_LOGIN, type: 'Bot' },
        body: `${GUIDE_MARKER_PREFIX} {"version":1} -->\nthird`,
      },
      {
        id: 501,
        user: { login: DEFAULT_BOT_LOGIN, type: 'Bot' },
        body: `${GUIDE_MARKER_PREFIX} {"version":1} -->\nfirst`,
      },
      {
        id: 502,
        user: { login: DEFAULT_BOT_LOGIN, type: 'Bot' },
        body: `${GUIDE_MARKER_PREFIX} {"version":1} -->\nsecond`,
      },
    ];
    expect(findBotGuideComments(unsortedBotComments).map((c) => c.id)).toEqual([
      501, 502, 503,
    ]);

    // planVerificationGuide deterministically keeps lowest comment id (501) and deletes [502, 503]
    const prForSort = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody(),
    });
    const evalForSort = evaluateVerificationRecords({
      pr: prForSort,
      comments: [],
    });
    const impactForSort = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const sortedPlan = planVerificationGuide({
      pr: prForSort,
      comments: unsortedBotComments,
      evaluation: evalForSort,
      impact: impactForSort,
    });
    expect(sortedPlan.kind).toBe('edit');
    if (sortedPlan.kind === 'edit') {
      expect(sortedPlan.commentId).toBe(501);
      expect(sortedPlan.deleteCommentIds).toEqual([502, 503]);
    }

    // 3) B-P2-15: cumulativeDiffStatus (truncated/error/behind/diverged) makes impact indeterminate
    //    and NEVER classifies X-04 as not-applicable (対象外)
    for (const cumulativeDiffStatus of [
      'truncated',
      'error',
      'behind',
      'diverged',
    ] as const) {
      const impact = analyzeImpact({
        prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
        diffStatus: 'ok',
        cumulativeDiffStatus,
        cumulativeDiffErrorMessage: `status=${cumulativeDiffStatus}`,
        chapterOrder: CHAPTER_ORDER,
      });
      expect(impact.diffIndeterminate, cumulativeDiffStatus).toBe(true);
      expect(impact.x04.status, cumulativeDiffStatus).toBe(
        'needs-confirmation',
      );
      expect(
        impact.items.find((i) => i.id === 'x04')?.checks,
        cumulativeDiffStatus,
      ).toEqual(['確認不能（要確認）']);

      const pr = makePr({
        user: { login: 'rymetry', type: 'User' },
        body: makeV3PrBody(),
      });
      const evaluation = evaluateVerificationRecords({ pr, comments: [] });
      const guide = renderVerificationGuide({
        pr,
        evaluation,
        impact,
        releaseContext: {
          ...readyReleaseContext,
          cumulativeDiffStatus,
          cumulativeDiffErrorMessage: `status=${cumulativeDiffStatus}`,
        },
      });
      expect(guide, cumulativeDiffStatus).toContain('確認不能（要確認）');
      expect(guide, cumulativeDiffStatus).not.toContain(
        '対象外（理由を検証記録へ明記）',
      );
      expect(guide, cumulativeDiffStatus).not.toMatch(
        /\u2014|(?<=\s)\u2013(?=\s)/,
      );
    }

    // Defensive check: even if analyzeImpact did not receive cumulativeDiffStatus,
    // renderVerificationGuide with diverged releaseContext never renders 対象外 for X-04
    const okOnlyImpact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const defensiveGuide = renderVerificationGuide({
      pr: prForSort,
      evaluation: evalForSort,
      impact: okOnlyImpact,
      releaseContext: {
        ...readyReleaseContext,
        lastDeployedSha: null,
        deployFetchError: 'GraphQL deployments failed',
        cumulativeDiffStatus: 'error',
        cumulativeDiffErrorMessage: '取得失敗',
      },
    });
    expect(defensiveGuide).toContain('確認不能（要確認）');
    expect(defensiveGuide).not.toContain('対象外（理由を検証記録へ明記）');
    expect(defensiveGuide).not.toContain('null...');
  });

  it('idempotent 404 deleteComment, strict GraphQL deployments.nodes check, and behind/diverged cumulative compare classification', () => {
    // 1) deleteComment treats HTTP 404 as idempotent success, returns true on delete, rethrows non-404
    const deletedCalls: string[][] = [];
    expect(
      deleteComment(123, ((_cmd: string, args: string[]) => {
        deletedCalls.push(args);
        return '';
      }) as never),
    ).toBe(true);
    expect(deletedCalls).toHaveLength(1);

    const err404 = Object.assign(new Error('Command failed'), {
      stderr: 'gh: Not Found (HTTP 404)',
      stdout: '{"message":"Not Found","status":"404"}',
    });
    expect(
      deleteComment(123, (() => {
        throw err404;
      }) as never),
    ).toBe(false);

    const err500 = Object.assign(new Error('Command failed'), {
      stderr: 'gh: Internal Server Error (HTTP 500)',
    });
    expect(() =>
      deleteComment(123, (() => {
        throw err500;
      }) as never),
    ).toThrow('Command failed');

    // 2) fetchProductionDeploymentsGraphql throws when deployments or deployments.nodes is missing/non-array
    for (const [label, badResponse] of [
      ['null data', { data: null }],
      ['missing repository', { data: { repository: null } }],
      ['missing deployments', { data: { repository: {} } }],
      ['null deployments', { data: { repository: { deployments: null } } }],
      [
        'missing nodes',
        { data: { repository: { deployments: { pageInfo: {} } } } },
      ],
      [
        'non-array nodes',
        { data: { repository: { deployments: { nodes: 'bad' } } } },
      ],
    ] as const) {
      expect(
        () =>
          fetchProductionDeploymentsGraphql(
            'rymetry',
            'e2e-zero-to-hero',
            () => badResponse,
          ),
        label,
      ).toThrow(/deployments\.nodes/);
    }

    // Valid empty nodes array succeeds cleanly
    expect(
      fetchProductionDeploymentsGraphql('rymetry', 'e2e-zero-to-hero', () => ({
        data: {
          repository: {
            deployments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [],
            },
          },
        },
      })),
    ).toEqual([]);

    // 3) fetchUndeployedCumulativeBestEffort classifies behind and diverged compare statuses
    const behindRes = fetchUndeployedCumulativeBestEffort(
      DEPLOYED_A,
      BASE_A,
      () => ({
        status: 'behind',
        files: [],
        commits: [],
      }),
    );
    expect(behindRes.cumulativeDiffStatus).toBe('behind');
    expect(behindRes.cumulativeDiffErrorMessage).toContain('behind');

    const divergedRes = fetchUndeployedCumulativeBestEffort(
      DEPLOYED_A,
      BASE_A,
      () => ({
        status: 'diverged',
        files: [{ status: 'modified', filename: 'README.md' }],
        commits: [],
      }),
    );
    expect(divergedRes.cumulativeDiffStatus).toBe('diverged');
    expect(divergedRes.cumulativeDiffErrorMessage).toContain('diverged');
  });

  it('fails closed with UNTRUSTED_PR_AUTHOR when prAuthor is empty, null, or missing under non-empty releaseOwners and when releaseOwners is empty', () => {
    const validBody = makeV3PrBody();
    const basePr = makePr({
      user: { login: 'rymetry', type: 'User' },
      body: validBody,
    });
    const baseEval = evaluateVerificationRecords({
      pr: basePr,
      comments: [],
    });

    for (const [label, input] of [
      [
        'explicit empty string prAuthor',
        { pr: basePr, prAuthor: '' as string | null | undefined },
      ],
      [
        'explicit whitespace-only prAuthor',
        { pr: basePr, prAuthor: '   ' as string | null | undefined },
      ],
      [
        'explicit null prAuthor',
        { pr: basePr, prAuthor: null as string | null | undefined },
      ],
      [
        'omitted prAuthor with empty pr.user.login',
        {
          pr: makePr({
            user: { login: '', type: 'User' },
            body: validBody,
          }),
          prAuthor: undefined,
        },
      ],
      [
        'omitted prAuthor with missing pr.user',
        {
          pr: {
            baseRef: 'main',
            baseSha: BASE_A,
            headSha: HEAD_1,
            body: validBody,
          },
          prAuthor: undefined,
        },
      ],
    ] as const) {
      const res = evaluateAutoDeployReadiness({
        pr: input.pr,
        evaluation: baseEval,
        releaseContext: readyReleaseContext,
        ...(input.prAuthor !== undefined ? { prAuthor: input.prAuthor } : {}),
      });
      expect(res.eligible, label).toBe(false);
      expect(res.reasons, label).toEqual([
        'PR 作成者が RELEASE_OWNERS に含まれないため自動配信対象外（UNTRUSTED_PR_AUTHOR）',
      ]);
    }

    // Empty releaseOwners still skips the PR author check even when prAuthor is empty or null
    for (const emptyAuthor of ['', null, 'external-contributor'] as const) {
      const skippedRes = evaluateAutoDeployReadiness({
        pr: basePr,
        evaluation: baseEval,
        releaseContext: { ...readyReleaseContext, releaseOwners: [] },
        prAuthor: emptyAuthor,
      });
      expect(skippedRes.eligible, String(emptyAuthor)).toBe(false);
      expect(skippedRes.reasons, String(emptyAuthor)).toEqual([
        'PR 作成者が RELEASE_OWNERS に含まれないため自動配信対象外（UNTRUSTED_PR_AUTHOR）',
      ]);
    }

    // Non-Dependabot Bot PR reports bot reason without duplicate UNTRUSTED_PR_AUTHOR
    const botPr = makePr({
      user: { login: 'renovate[bot]', type: 'Bot' },
      body: validBody,
    });
    const botRes = evaluateAutoDeployReadiness({
      pr: botPr,
      evaluation: baseEval,
      releaseContext: readyReleaseContext,
    });
    expect(botRes.eligible).toBe(false);
    expect(botRes.reasons).toEqual(['Bot 作成 PR のため自動配信対象外']);
  });

  it('requires payload.targetSha unconditionally on SUCCESS deployments and fails closed with INVALID_SUCCESS_DEPLOYMENT_SHA when omitted', () => {
    const validDep = {
      id: 301,
      sha: DEPLOYED_A,
      environment: DEPLOY_RECORD_ENVIRONMENT,
      latestState: 'SUCCESS',
      latestDescription: 'v1 at=2026-12-19T01:00:00Z ver=v1 dep=d1',
      payload: {
        schema: DEPLOY_RECORD_SCHEMA,
        deployMode: 'forward',
        targetSha: DEPLOYED_A,
      },
    };

    for (const [label, badDep] of [
      [
        'omitted targetSha on forward SUCCESS deployment',
        {
          id: 302,
          sha: DEPLOYED_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T02:00:00Z ver=v2 dep=d2',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'forward',
          },
        },
      ],
      [
        'explicit undefined targetSha on forward SUCCESS deployment',
        {
          id: 303,
          sha: DEPLOYED_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T02:00:00Z ver=v2 dep=d2',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'forward',
            targetSha: undefined,
          },
        },
      ],
      [
        'omitted targetSha on baseline SUCCESS deployment',
        {
          id: 304,
          sha: DEPLOYED_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'baseline',
            cfDeployedAt: '2026-12-19T02:00:00Z',
          },
        },
      ],
      [
        'empty targetSha on SUCCESS deployment',
        {
          id: 305,
          sha: DEPLOYED_B,
          environment: DEPLOY_RECORD_ENVIRONMENT,
          latestState: 'SUCCESS',
          latestDescription: 'v1 at=2026-12-19T02:00:00Z ver=v2 dep=d2',
          payload: {
            schema: DEPLOY_RECORD_SCHEMA,
            deployMode: 'forward',
            targetSha: '   ',
          },
        },
      ],
    ] as const) {
      const statusRes = deriveGuideDeploymentState([validDep, badDep]);
      expect(statusRes.ok, label).toBe(false);
      expect(statusRes.lastDeployed, label).toBeNull();
      expect(statusRes.reason, label).toContain(
        'INVALID_SUCCESS_DEPLOYMENT_SHA',
      );
      expect(latestGuideDeployment([badDep]), label).toBeNull();
    }

    // Cross-module parity with deploy-gate deriveLiveDeploymentState on omitted targetSha
    const gateRes = deriveLiveDeploymentState([
      {
        databaseId: 302,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: DEPLOYED_B,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'forward',
        },
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T02:00:00Z ver=v2 dep=d2',
      },
    ]);
    expect(gateRes.ok).toBe(false);
    expect(gateRes.reason).toBe('INVALID_SUCCESS_DEPLOYMENT_SHA');

    // In-progress record retains last known deployed SHA but marks unresolved state.
    const withInProgress = deriveGuideDeploymentState([
      validDep,
      {
        id: 306,
        sha: DEPLOYED_B,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        latestState: 'IN_PROGRESS',
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'forward',
        },
      },
    ]);
    expect(withInProgress.ok).toBe(true);
    expect(withInProgress.lastDeployed?.sha).toBe(DEPLOYED_A);
    expect(withInProgress.unresolved.map((dep) => dep.databaseId)).toEqual([
      306,
    ]);
  });

  it('hardens deleteComment HTTP 404 detection against wrapped non-404 errors mentioning 404', () => {
    // Wrapped non-404 errors mentioning 404 MUST throw
    for (const [label, errorObj] of [
      [
        'JSON stdout status 500 with 404 Not Found message',
        Object.assign(new Error('Command failed'), {
          stdout: '{"message":"ref 404 Not Found","status":"500"}',
          stderr: 'gh: ref 404 Not Found (HTTP 500)',
        }),
      ],
      [
        'JSON stdout status 403 string with HTTP 404 message',
        Object.assign(new Error('Command failed'), {
          stdout: '{"message":"Upstream HTTP 404","status":"403"}',
          stderr: '',
        }),
      ],
      [
        'JSON stdout numeric status 403 with 404 Not Found message',
        Object.assign(new Error('Command failed'), {
          stdout: '{"message":"ref 404 Not Found","status":403}',
        }),
      ],
      [
        'Buffer JSON stdout status 500 with 404 Not Found message',
        Object.assign(new Error('Command failed'), {
          stdout: Buffer.from('{"message":"ref 404 Not Found","status":"500"}'),
        }),
      ],
      [
        'stderr wrapped HTTP 404 with trailing HTTP 403',
        Object.assign(new Error('Command failed'), {
          stderr: 'gh: Upstream HTTP 404 wrapped (HTTP 403)\n',
        }),
      ],
      [
        'Buffer stderr wrapped 404 Not Found with trailing HTTP 502',
        Object.assign(new Error('Command failed'), {
          stderr: Buffer.from('gh: Upstream 404 Not Found (HTTP 502)\n'),
        }),
      ],
      [
        'non-JSON stdout mentioning 404 with trailing HTTP 500 in stderr',
        Object.assign(new Error('Command failed'), {
          stdout: 'upstream returned 404 Not Found',
          stderr: 'gh: Bad Gateway (HTTP 500)',
        }),
      ],
      [
        'message-only wrapped HTTP 404 with trailing HTTP 403',
        new Error('gh: Upstream HTTP 404 wrapped (HTTP 403)'),
      ],
      [
        'plain HTTP 403 error',
        Object.assign(new Error('Command failed'), {
          stdout: '{"message":"Forbidden","status":"403"}',
          stderr: 'gh: Forbidden (HTTP 403)',
        }),
      ],
      [
        'plain HTTP 500 error',
        Object.assign(new Error('Command failed'), {
          stderr: 'gh: Internal Server Error (HTTP 500)',
        }),
      ],
      [
        'multiline stderr HTTP 502 with stdout mentioning 404 Not Found',
        Object.assign(new Error('Command failed'), {
          stdout: '{"message":"upstream returned 404 Not Found"}',
          stderr: 'gh: Bad Gateway (HTTP 502)\nRequest ID: ABC123\n',
        }),
      ],
      [
        'empty stdout with stderr JSON status 500 mentioning 404 Not Found',
        Object.assign(new Error('Command failed'), {
          stdout: '',
          stderr: '{"message":"404 Not Found","status":500}',
        }),
      ],
    ] as const) {
      expect(
        () =>
          deleteComment(456, (() => {
            throw errorObj;
          }) as never),
        label,
      ).toThrow();
    }

    // Genuine 404 errors MUST return false
    for (const [label, errorObj] of [
      [
        'JSON stdout string status 404',
        Object.assign(new Error('Command failed'), {
          stdout: '{"message":"Not Found","status":"404"}',
          stderr: 'gh: Not Found (HTTP 404)',
        }),
      ],
      [
        'JSON stdout numeric status 404',
        Object.assign(new Error('Command failed'), {
          stdout: '{"message":"Not Found","status":404}',
        }),
      ],
      [
        'stderr trailing HTTP 404 without stdout',
        Object.assign(new Error('Command failed'), {
          stderr: 'gh: Not Found (HTTP 404)\n',
        }),
      ],
      [
        'multiline stderr HTTP 404 with trailing Request ID line',
        Object.assign(new Error('Command failed'), {
          stderr: 'gh: Not Found (HTTP 404)\nRequest ID: ABC123\n',
        }),
      ],
      [
        'empty stdout with stderr JSON status 404',
        Object.assign(new Error('Command failed'), {
          stdout: '',
          stderr: '{"message":"Not Found","status":404}',
        }),
      ],
      [
        'fallback 404 Not Found when no explicit status is present',
        new Error('404 Not Found'),
      ],
    ] as const) {
      expect(
        deleteComment(456, (() => {
          throw errorObj;
        }) as never),
        label,
      ).toBe(false);
    }
  });

  it('fetches repository.nameWithOwner in Hold Issue GraphQL query and fails closed on repository rename or mismatch', () => {
    const capturedQueries: string[] = [];
    const makeHoldIssueResponse = (
      nameWithOwner: string | null | undefined,
    ) => ({
      data: {
        repository: {
          ...(nameWithOwner !== undefined ? { nameWithOwner } : {}),
          issue: {
            number: 80,
            state: 'CLOSED',
            stateReason: 'COMPLETED',
            author: { login: 'rymetry' },
            timelineItems: {
              nodes: [
                {
                  id: HOLD_EVENT_1,
                  createdAt: '2026-12-19T01:00:00Z',
                  actor: { login: 'rymetry' },
                  closer: null,
                },
              ],
            },
          },
        },
      },
    });

    // Matching repository.nameWithOwner succeeds and requests nameWithOwner in GraphQL query
    const matchingIssue = fetchHoldIssueGraphql(
      'rymetry',
      'e2e-zero-to-hero',
      80,
      (args) => {
        const queryArg = args.find((arg) => arg.startsWith('query='));
        if (queryArg) capturedQueries.push(queryArg);
        return makeHoldIssueResponse('rymetry/e2e-zero-to-hero');
      },
    );
    expect(capturedQueries).toHaveLength(1);
    expect(capturedQueries[0]).toMatch(
      /repository\(owner:\s*\$owner,\s*name:\s*\$name\)\s*\{[\s\S]*\bnameWithOwner\b[\s\S]*issue\(number:\s*\$number\)/,
    );
    expect(matchingIssue?.repo).toBe('rymetry/e2e-zero-to-hero');
    expect(
      evaluateHoldIssueState(matchingIssue, ['rymetry'], {
        expectedRepo: 'rymetry/e2e-zero-to-hero',
        expectedIssueNumber: 80,
      }),
    ).toEqual({
      holdState: '公開可能',
      holdEventId: HOLD_EVENT_1,
      holdIssueNumber: 80,
      holdFetchError: null,
    });

    // Repository rename/redirect mismatch MUST fail closed identically to deploy-production.mjs
    const renamedIssue = fetchHoldIssueGraphql(
      'rymetry',
      'e2e-zero-to-hero',
      80,
      () => makeHoldIssueResponse('renamed-org/e2e-zero-to-hero'),
    );
    expect(renamedIssue?.repo).toBe('renamed-org/e2e-zero-to-hero');
    const renamedEval = evaluateHoldIssueState(renamedIssue, ['rymetry'], {
      expectedRepo: 'rymetry/e2e-zero-to-hero',
      expectedIssueNumber: 80,
    });
    expect(renamedEval.holdState).toBe('公開保留中');
    expect(renamedEval.holdEventId).toBeNull();
    expect(renamedEval.holdFetchError).toBeTruthy();

    // Missing or null repository.nameWithOwner MUST also fail closed (never fall back to expectedRepo)
    for (const [label, missingName] of [
      ['null nameWithOwner', null],
      ['omitted nameWithOwner', undefined],
    ] as const) {
      const missingRepoIssue = fetchHoldIssueGraphql(
        'rymetry',
        'e2e-zero-to-hero',
        80,
        () => makeHoldIssueResponse(missingName),
      );
      const missingEval = evaluateHoldIssueState(
        missingRepoIssue,
        ['rymetry'],
        {
          expectedRepo: 'rymetry/e2e-zero-to-hero',
          expectedIssueNumber: 80,
        },
      );
      expect(missingEval.holdState, label).toBe('公開保留中');
      expect(missingEval.holdEventId, label).toBeNull();
      expect(missingEval.holdFetchError, label).toBeTruthy();
    }

    // Null issue returns null; GraphQL errors throw
    expect(
      fetchHoldIssueGraphql('rymetry', 'e2e-zero-to-hero', 80, () => ({
        data: {
          repository: {
            nameWithOwner: 'rymetry/e2e-zero-to-hero',
            issue: null,
          },
        },
      })),
    ).toBeNull();
    expect(() =>
      fetchHoldIssueGraphql('rymetry', 'e2e-zero-to-hero', 80, () => ({
        errors: [{ message: 'GraphQL hold fetch failed' }],
      })),
    ).toThrow('GraphQL hold fetch failed');
  });

  it('unifies placeholder, failure, and unverified classification across evaluateVerificationRecords, evaluateAutoDeployReadiness, and evaluateNormalPrRelease', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';
    const owners = ['rymetry'];

    const holdStateGate = evaluateHoldIssue(
      {
        number: 80,
        repo: repoFullName,
        isPullRequest: false,
        author: 'rymetry',
        state: 'CLOSED',
        stateReason: 'COMPLETED',
        latestClosedEvent: {
          id: HOLD_EVENT_1,
          createdAt: '2026-12-19T01:00:00Z',
          actor: 'rymetry',
          closer: null,
        },
      },
      { expectedRepo: repoFullName, expectedIssueNumber: 80, owners },
    );
    const liveStateGate = deriveLiveDeploymentState([
      {
        databaseId: 10,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: DEPLOYED_A,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'forward',
          deployRequestId: 'req-p1-1',
          targetSha: DEPLOYED_A,
        },
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T00:30:00Z ver=cf-v1 dep=cf-d1',
      },
    ]);
    const isAncestorFn = (ancestor: string, descendant: string) => {
      if (ancestor === MERGE_SHA && descendant === DEPLOYED_A) return false;
      if (ancestor === DEPLOYED_A && descendant === MERGE_SHA) return true;
      return false;
    };
    const emptyEvidenceContext = {
      commentsById: new Map(),
      runsById: new Map(),
    };
    const releaseCtx: ReleaseContext = {
      ...readyReleaseContext,
      repoFullName,
    };

    const runGate = (body: string) =>
      evaluateNormalPrRelease({
        repoFullName,
        pr: {
          number: 78,
          body,
          createdAt: '2026-12-19T01:20:00Z',
          lastEditedAt: null,
          mergedAt: '2026-12-19T02:00:00Z',
          mergedBy: 'rymetry',
          mergeCommitSha: MERGE_SHA,
          firstParentSha: BASE_A,
          baseSha: BASE_A,
          headSha: HEAD_1,
          mergeTreeSha: HEAD_3,
          headTreeSha: HEAD_3,
          author: 'rymetry',
          editor: null,
          edits: [],
          editsTotalCount: 0,
          requiredCheckPassed: true,
        },
        evidenceContext: emptyEvidenceContext,
        holdState: holdStateGate,
        liveState: liveStateGate,
        isAncestorFn,
        owners,
      });

    const cases: Array<{
      label: string;
      body: string;
      expectedRecordStatus: 'current' | 'missing';
      expectedHasUnverified: boolean;
      expectedAutoDeploy: boolean;
      expectedGateReason: string;
    }> = [
      {
        label: 'unfilled impact and evidence placeholders',
        body: makeV3PrBody({
          impact: '<変更箇所、影響する章・機能・経路と選定理由>',
          result: '<実施した確認結果と証跡要約または証跡リンク>',
        }),
        expectedRecordStatus: 'missing',
        expectedHasUnverified: false,
        expectedAutoDeploy: false,
        expectedGateReason: 'IMPACT_SUMMARY_MISSING',
      },
      {
        label: 'unfilled evidence placeholder with filled impact',
        body: makeV3PrBody({
          impact: '`docs/release-checklist.md` の直接変更',
          result: '<実施した確認結果と証跡要約または証跡リンク>',
        }),
        expectedRecordStatus: 'missing',
        expectedHasUnverified: false,
        expectedAutoDeploy: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        label: '例: placeholder in impact summary',
        body: makeV3PrBody({
          impact: '例: docs/release-checklist.md の変更',
        }),
        expectedRecordStatus: 'missing',
        expectedHasUnverified: false,
        expectedAutoDeploy: false,
        expectedGateReason: 'IMPACT_SUMMARY_MISSING',
      },
      {
        label: 'TBD placeholder in evidence',
        body: makeV3PrBody({
          result: 'TBD',
        }),
        expectedRecordStatus: 'missing',
        expectedHasUnverified: false,
        expectedAutoDeploy: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        label: '(未記入) placeholder in unverified field',
        body: makeV3PrBody({
          unverified: '(未記入)',
        }),
        expectedRecordStatus: 'missing',
        expectedHasUnverified: false,
        expectedAutoDeploy: false,
        expectedGateReason: 'UNVERIFIED_FIELD_MISSING',
      },
      {
        label: 'なし in impact summary',
        body: makeV3PrBody({ impact: 'なし' }),
        expectedRecordStatus: 'missing',
        expectedHasUnverified: false,
        expectedAutoDeploy: false,
        expectedGateReason: 'IMPACT_SUMMARY_MISSING',
      },
      {
        label: 'なし in evidence cell',
        body: makeV3PrBody({ result: 'なし' }),
        expectedRecordStatus: 'missing',
        expectedHasUnverified: false,
        expectedAutoDeploy: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        label: 'pnpm test 失敗 in evidence cell',
        body: makeV3PrBody({ result: 'pnpm test 失敗' }),
        expectedRecordStatus: 'missing',
        expectedHasUnverified: false,
        expectedAutoDeploy: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        label: 'FAILED in evidence cell',
        body: makeV3PrBody({ result: 'pnpm test FAILED (1 failure)' }),
        expectedRecordStatus: 'missing',
        expectedHasUnverified: false,
        expectedAutoDeploy: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        label: '観点 18 と実機 E2E は未検証 (mixed pre-release unverified)',
        body: makeV3PrBody({ unverified: '観点 18 と実機 E2E は未検証' }),
        expectedRecordStatus: 'current',
        expectedHasUnverified: true,
        expectedAutoDeploy: false,
        expectedGateReason: 'REQUIRED_ITEMS_UNVERIFIED',
      },
      {
        label: 'valid local prose without URLs and negated zero failures',
        body: makeV3PrBody({
          impact: '`docs/release-checklist.md` の直接変更と相対リンク確認',
          result: '`pnpm check`・`pnpm test`・`pnpm build` 合格（失敗 0 件）',
          unverified: 'なし',
        }),
        expectedRecordStatus: 'current',
        expectedHasUnverified: false,
        expectedAutoDeploy: true,
        expectedGateReason: 'ELIGIBLE',
      },
    ];

    expect(cases.length).toBeGreaterThan(0);

    for (const tc of cases) {
      const prMeta = makePr({
        number: 78,
        baseSha: BASE_A,
        headSha: HEAD_1,
        user: { login: 'rymetry', type: 'User' },
        body: tc.body,
      });
      const evaluation = evaluateVerificationRecords({
        pr: prMeta,
        comments: [],
      });
      const readiness = evaluateAutoDeployReadiness({
        pr: prMeta,
        evaluation,
        releaseContext: releaseCtx,
      });
      const gateResult = runGate(tc.body);

      expect(evaluation.status, tc.label).toBe(tc.expectedRecordStatus);
      expect(evaluation.hasUnverifiedItems, tc.label).toBe(
        tc.expectedHasUnverified,
      );
      expect(readiness.eligible, tc.label).toBe(tc.expectedAutoDeploy);
      expect(gateResult.ok, tc.label).toBe(tc.expectedAutoDeploy);
      expect(gateResult.reason, tc.label).toBe(tc.expectedGateReason);
    }

    // Guide-to-gate integration test: extract real template snippet rendered by planVerificationGuide,
    // replace ONLY <公開可能 / 公開保留> -> 公開可能, and confirm BOTH guide readiness and deploy-gate reject it.
    const emptyPr = makePr({
      number: 78,
      baseSha: BASE_A,
      headSha: HEAD_1,
      user: { login: 'rymetry', type: 'User' },
      body: '',
    });
    const emptyEval = evaluateVerificationRecords({
      pr: emptyPr,
      comments: [],
    });
    const baseImpact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const guidePlan = planVerificationGuide({
      pr: emptyPr,
      comments: [],
      evaluation: emptyEval,
      impact: baseImpact,
      releaseContext: releaseCtx,
    });
    expect(guidePlan.kind).toBe('create');
    if (guidePlan.kind !== 'create') throw new Error('expected create');
    expect(guidePlan.body).toBe(
      renderVerificationGuide({
        pr: emptyPr,
        comments: [],
        evaluation: emptyEval,
        impact: baseImpact,
        releaseContext: releaseCtx,
      }),
    );

    const snippetMatch = /```markdown\n([\s\S]*?)\n```/.exec(guidePlan.body);
    expect(snippetMatch).not.toBeNull();
    const decisionOnlyBody = (snippetMatch?.[1] ?? '').replace(
      '<公開可能 / 公開保留>',
      '公開可能',
    );
    expect(decisionOnlyBody).toContain('### 差分検証メモ');
    expect(decisionOnlyBody).toContain('| 公開前判定 | 公開可能 |');
    expect(decisionOnlyBody).toContain(
      '<変更箇所、影響する章・機能・経路と選定理由>',
    );
    expect(decisionOnlyBody).toContain(
      '<実施した確認結果と証跡要約または証跡リンク>',
    );

    const decisionOnlyPr = makePr({
      number: 78,
      baseSha: BASE_A,
      headSha: HEAD_1,
      user: { login: 'rymetry', type: 'User' },
      body: decisionOnlyBody,
    });
    const decisionOnlyEval = evaluateVerificationRecords({
      pr: decisionOnlyPr,
      comments: [],
    });
    const decisionOnlyReadiness = evaluateAutoDeployReadiness({
      pr: decisionOnlyPr,
      evaluation: decisionOnlyEval,
      releaseContext: releaseCtx,
    });
    const decisionOnlyGate = runGate(decisionOnlyBody);

    expect(decisionOnlyEval.status).toBe('missing');
    expect(decisionOnlyEval.recordValid).toBe(false);
    expect(decisionOnlyReadiness.eligible).toBe(false);
    expect(decisionOnlyReadiness.reasons).toContain(
      '影響範囲と選定理由が記入されていない',
    );
    expect(decisionOnlyGate.ok).toBe(false);
    expect(decisionOnlyGate.reason).toBe('IMPACT_SUMMARY_MISSING');

    // Filling all placeholders with valid local prose makes BOTH guide readiness and deploy-gate pass
    const completedSnippetBody = decisionOnlyBody
      .replace('<合格 / 不合格 / 未検証>', '合格')
      .replace(
        '<変更箇所、影響する章・機能・経路と選定理由>',
        '`docs/release-checklist.md` の直接変更',
      )
      .replace(
        '<実施した確認結果と証跡要約または証跡リンク>',
        '`pnpm check`・`pnpm test`・`pnpm build` 合格',
      );
    const completedPr = makePr({
      number: 78,
      baseSha: BASE_A,
      headSha: HEAD_1,
      user: { login: 'rymetry', type: 'User' },
      body: completedSnippetBody,
    });
    const completedEval = evaluateVerificationRecords({
      pr: completedPr,
      comments: [],
    });
    const completedReadiness = evaluateAutoDeployReadiness({
      pr: completedPr,
      evaluation: completedEval,
      releaseContext: releaseCtx,
    });
    const completedGate = runGate(completedSnippetBody);

    expect(completedEval.status).toBe('current');
    expect(completedReadiness.eligible).toBe(true);
    expect(completedGate.ok).toBe(true);
    expect(completedGate.reason).toBe('ELIGIBLE');
  });

  it('verifies referenced same-repo comments and Actions runs in verifyPrEvidenceReferences and gates evaluateAutoDeployReadiness', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';

    // 1) Zero refs -> status: 'none' with zero API calls
    const zeroCalls: string[][] = [];
    expect(
      verifyPrEvidenceReferences({
        prNumber: 78,
        headSha: HEAD_1,
        evidenceRefs: [],
        prComments: [],
        repoFullName,
        releaseOwners: ['rymetry'],
        ghFn: (args) => {
          zeroCalls.push(args);
          return {};
        },
      }),
    ).toEqual({ status: 'none', reasons: [] });
    expect(zeroCalls).toHaveLength(0);

    // 2) Same-PR comment resolved from already-fetched prComments without calling ghFn
    const samePrCalls: string[][] = [];
    expect(
      verifyPrEvidenceReferences({
        prNumber: 78,
        headSha: HEAD_1,
        evidenceRefs: [
          { kind: 'comment', commentId: 7001, repo: repoFullName },
        ],
        prComments: [
          {
            id: 7001,
            user: { login: 'Rymetry', type: 'User' },
            body: boundEvidenceBody('pnpm check・pnpm test・pnpm build 合格'),
            issue_url: EVIDENCE_ISSUE_URL,
            created_at: '2026-04-10T01:00:00Z',
            updated_at: '2026-04-10T01:00:00Z',
          },
        ],
        repoFullName,
        releaseOwners: ['rymetry'],
        ghFn: (args) => {
          samePrCalls.push(args);
          return {};
        },
      }),
    ).toEqual({ status: 'verified', reasons: [] });
    expect(samePrCalls).toHaveLength(0);

    // 3) Same-PR comment with untrusted author -> invalid (EVIDENCE_COMMENT_UNTRUSTED_AUTHOR)
    const untrustedCommentRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'comment', commentId: 7002, repo: repoFullName }],
      prComments: [
        {
          id: 7002,
          user: { login: 'stranger', type: 'User' },
          body: boundEvidenceBody('pnpm check 合格'),
          issue_url: EVIDENCE_ISSUE_URL,
        },
      ],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw new Error('should not call API for same-PR comment');
      },
    });
    expect(untrustedCommentRes.status).toBe('invalid');
    expect(untrustedCommentRes.reasons).toEqual([
      expect.stringContaining('EVIDENCE_COMMENT_UNTRUSTED_AUTHOR'),
    ]);

    // 4) Same-PR comment with empty HTML comment and empty code fence -> invalid (EVIDENCE_COMMENT_EMPTY)
    const emptyCommentRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'comment', commentId: 7003, repo: repoFullName }],
      prComments: [
        {
          id: 7003,
          user: { login: 'rymetry', type: 'User' },
          body: '<!-- only comment -->\n```\n```',
          created_at: '2026-04-10T01:00:00Z',
          updated_at: '2026-04-10T01:00:00Z',
        },
      ],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw new Error('should not call API');
      },
    });
    expect(emptyCommentRes.status).toBe('invalid');
    expect(emptyCommentRes.reasons).toEqual([
      expect.stringContaining('EVIDENCE_COMMENT_EMPTY'),
    ]);

    // 5) Same-PR comment with failed/unverified body -> invalid (EVIDENCE_COMMENT_FAILED_OR_INVALIDATED)
    const failedCommentRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'comment', commentId: 7004, repo: repoFullName }],
      prComments: [
        {
          id: 7004,
          user: { login: 'rymetry', type: 'User' },
          body: 'X-02 不合格（再修正中）',
        },
      ],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw new Error('should not call API');
      },
    });
    expect(failedCommentRes.status).toBe('invalid');
    expect(failedCommentRes.reasons).toEqual([
      expect.stringContaining('EVIDENCE_COMMENT_FAILED_OR_INVALIDATED'),
    ]);

    // 6) Cross-issue comment (not in prComments) -> fetches via issues/comments API
    const fetchedApiPaths: string[] = [];
    const crossCommentRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'comment', commentId: 8001, repo: repoFullName }],
      prComments: [],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: (args) => {
        fetchedApiPaths.push(args.join(' '));
        return {
          id: 8001,
          user: { login: 'rymetry', type: 'User' },
          body: boundEvidenceBody('pnpm check・pnpm test・pnpm build 合格'),
          issue_url: EVIDENCE_ISSUE_URL,
          created_at: '2026-04-10T01:00:00Z',
          updated_at: '2026-04-10T01:00:00Z',
        };
      },
    });
    expect(crossCommentRes).toEqual({ status: 'verified', reasons: [] });
    expect(fetchedApiPaths).toEqual([
      `api repos/${repoFullName}/issues/comments/8001`,
    ]);

    // 7) Deleted / missing comment (HTTP 404) -> invalid (EVIDENCE_COMMENT_MISSING)
    const err404 = Object.assign(new Error('Command failed'), {
      stdout: '{"message":"Not Found","status":"404"}',
      stderr: 'gh: Not Found (HTTP 404)',
    });
    const missingCommentRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'comment', commentId: 8002, repo: repoFullName }],
      prComments: [],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw err404;
      },
    });
    expect(missingCommentRes.status).toBe('invalid');
    expect(missingCommentRes.reasons).toEqual([
      '参照コメント #issuecomment-8002 が存在しないか削除済みです (EVIDENCE_COMMENT_MISSING)',
    ]);

    // 8) Comment API error (HTTP 500, including wrapped 404 text) -> unverified
    const err500 = Object.assign(new Error('Command failed'), {
      stdout: '{"message":"upstream 404 Not Found","status":"500"}',
      stderr: 'gh: Internal Server Error (HTTP 500)',
    });
    const errorCommentRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'comment', commentId: 8003, repo: repoFullName }],
      prComments: [],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw err500;
      },
    });
    expect(errorCommentRes.status).toBe('unverified');
    expect(errorCommentRes.reasons).toEqual([
      '参照コメント #issuecomment-8003 を照会できませんでした',
    ]);

    // 9) Actions run completed + success -> verified
    const runApiPaths: string[] = [];
    const okRunRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'run', runId: 9001, repo: repoFullName }],
      prComments: [],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: (args) => {
        runApiPaths.push(args.join(' '));
        return {
          id: 9001,
          status: 'completed',
          conclusion: 'success',
          head_sha: HEAD_1,
          pull_requests: [{ number: 78 }],
        };
      },
    });
    expect(okRunRes).toEqual({ status: 'verified', reasons: [] });
    expect(runApiPaths).toEqual([
      `api repos/${repoFullName}/actions/runs/9001`,
    ]);

    // 10) Actions run missing (HTTP 404) -> invalid (EVIDENCE_RUN_MISSING)
    const missingRunRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'run', runId: 9002, repo: repoFullName }],
      prComments: [],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw err404;
      },
    });
    expect(missingRunRes.status).toBe('invalid');
    expect(missingRunRes.reasons).toEqual([
      '参照 Actions run #9002 が存在しません (EVIDENCE_RUN_MISSING)',
    ]);

    // 11) Actions run failed or in_progress -> invalid with status/conclusion
    const failedRunRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [
        { kind: 'run', runId: 9003, repo: repoFullName },
        { kind: 'run', runId: 9004, repo: repoFullName },
      ],
      prComments: [],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: (args) =>
        args[1].endsWith('/9003')
          ? { id: 9003, status: 'completed', conclusion: 'failure' }
          : { id: 9004, status: 'in_progress', conclusion: null },
    });
    expect(failedRunRes.status).toBe('invalid');
    expect(failedRunRes.reasons).toEqual([
      '参照 Actions run #9003 が成功完了していません (completed/failure)',
      '参照 Actions run #9004 が成功完了していません (in_progress/none)',
    ]);

    // 12) Actions run API error (403/500) -> unverified
    const err403 = Object.assign(new Error('Command failed'), {
      stdout:
        '{"message":"Resource not accessible by integration","status":"403"}',
      stderr: 'gh: Resource not accessible by integration (HTTP 403)',
    });
    const unverifiedRunRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'run', runId: 9005, repo: repoFullName }],
      prComments: [],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw err403;
      },
    });
    expect(unverifiedRunRes.status).toBe('unverified');
    expect(unverifiedRunRes.reasons).toEqual([
      '参照 Actions run #9005 を未照合（マージ後の配信ゲートで確認されます）',
    ]);

    // 13) Mixed invalid + unverified -> status: 'invalid' with all reasons
    const mixedRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [
        { kind: 'comment', commentId: 8002, repo: repoFullName },
        { kind: 'run', runId: 9005, repo: repoFullName },
      ],
      prComments: [],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: (args) => {
        if (args[1].includes('comments/8002')) throw err404;
        throw err403;
      },
    });
    expect(mixedRes.status).toBe('invalid');
    expect(mixedRes.reasons).toHaveLength(2);

    // 14) evaluateAutoDeployReadiness integration with evidenceVerification
    const prWithRefs = makePr({
      number: 78,
      baseSha: BASE_A,
      headSha: HEAD_1,
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody({
        result:
          'https://github.com/rymetry/e2e-zero-to-hero/actions/runs/9001 と #issuecomment-7001 合格',
      }),
    });
    const evalWithRefs = evaluateVerificationRecords({
      pr: prWithRefs,
      comments: [],
    });

    // Omitted evidenceVerification MUST NOT claim eligible: true or 自動配信対象
    const uncheckedReadiness = evaluateAutoDeployReadiness({
      pr: prWithRefs,
      evaluation: evalWithRefs,
      releaseContext: { ...readyReleaseContext, repoFullName },
    });
    expect(uncheckedReadiness.eligible).toBe(false);
    expect(uncheckedReadiness.reasons).toEqual([
      '参照証跡（コメント / Actions run）が未照合のためマージ後の配信ゲートで最終確認されます',
    ]);
    expect(uncheckedReadiness.label).not.toContain('自動配信対象');
    expect(uncheckedReadiness.label).toContain('確認待ち');

    // status: 'invalid' blocks with exact invalid reasons and マージのみ label
    const invalidReadiness = evaluateAutoDeployReadiness({
      pr: prWithRefs,
      evaluation: evalWithRefs,
      releaseContext: { ...readyReleaseContext, repoFullName },
      evidenceVerification: missingCommentRes,
    });
    expect(invalidReadiness.eligible).toBe(false);
    expect(invalidReadiness.reasons).toEqual(missingCommentRes.reasons);
    expect(invalidReadiness.label).toContain('マージのみ');
    expect(invalidReadiness.label).toContain('EVIDENCE_COMMENT_MISSING');

    // status: 'unverified' blocks with pending label (never claims 自動配信対象)
    const unverifiedReadiness = evaluateAutoDeployReadiness({
      pr: prWithRefs,
      evaluation: evalWithRefs,
      releaseContext: { ...readyReleaseContext, repoFullName },
      evidenceVerification: unverifiedRunRes,
    });
    expect(unverifiedReadiness.eligible).toBe(false);
    expect(unverifiedReadiness.reasons).toEqual(unverifiedRunRes.reasons);
    expect(unverifiedReadiness.label).not.toContain('自動配信対象');
    expect(unverifiedReadiness.label).toContain('確認待ち');

    // status: 'none' when evidenceRefs are present still fails closed as pending
    const noneWithRefsReadiness = evaluateAutoDeployReadiness({
      pr: prWithRefs,
      evaluation: evalWithRefs,
      releaseContext: { ...readyReleaseContext, repoFullName },
      evidenceVerification: { status: 'none', reasons: [] },
    });
    expect(noneWithRefsReadiness.eligible).toBe(false);
    expect(noneWithRefsReadiness.label).not.toContain('自動配信対象');

    // status: 'unverified' combined with a hard blocker (decision=公開保留) uses マージのみ label
    const heldPrWithRefs = makePr({
      number: 78,
      baseSha: BASE_A,
      headSha: HEAD_1,
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody({
        decision: '公開保留',
        result:
          'https://github.com/rymetry/e2e-zero-to-hero/actions/runs/9001 合格',
      }),
    });
    const heldWithUnverifiedRef = evaluateAutoDeployReadiness({
      pr: heldPrWithRefs,
      evaluation: evaluateVerificationRecords({
        pr: heldPrWithRefs,
        comments: [],
      }),
      releaseContext: { ...readyReleaseContext, repoFullName },
      evidenceVerification: unverifiedRunRes,
    });
    expect(heldWithUnverifiedRef.eligible).toBe(false);
    expect(heldWithUnverifiedRef.label).toContain('マージのみ');
    expect(heldWithUnverifiedRef.reasons).toContain(
      'PR 本文の公開前判定が「公開保留」',
    );
    expect(heldWithUnverifiedRef.reasons).toContain(
      unverifiedRunRes.reasons[0],
    );

    // status: 'verified' allows eligible: true
    const verifiedReadiness = evaluateAutoDeployReadiness({
      pr: prWithRefs,
      evaluation: evalWithRefs,
      releaseContext: { ...readyReleaseContext, repoFullName },
      evidenceVerification: { status: 'verified', reasons: [] },
    });
    expect(verifiedReadiness.eligible).toBe(true);
    expect(verifiedReadiness.reasons).toEqual([]);

    // planVerificationGuide propagates evidenceVerification into rendered guide comment
    const guideWithInvalidRef = planVerificationGuide({
      pr: prWithRefs,
      comments: [],
      evaluation: evalWithRefs,
      impact: analyzeImpact({
        prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
        diffStatus: 'ok',
        chapterOrder: CHAPTER_ORDER,
      }),
      releaseContext: { ...readyReleaseContext, repoFullName },
      evidenceVerification: missingRunRes,
    });
    expect(guideWithInvalidRef.kind).toBe('create');
    if (guideWithInvalidRef.kind === 'create') {
      expect(guideWithInvalidRef.body).toContain('EVIDENCE_RUN_MISSING');
      expect(guideWithInvalidRef.body).not.toContain(
        '| マージ後の自動配信見込み | 自動配信対象',
      );
      expect(guideWithInvalidRef.body).not.toMatch(
        /\u2014|(?<=\s)\u2013(?=\s)/,
      );
    }
  });

  it('distinguishes genuine Dependabot PRs from other bots and renders accurate Dependabot guidance without demanding normal-PR memo', () => {
    // 1) isDependabotPr strictly requires type === 'Bot' and dependabot[bot] / dependabot login
    expect(
      isDependabotPr({ user: { login: 'dependabot[bot]', type: 'Bot' } }),
    ).toBe(true);
    expect(
      isDependabotPr({ user: { login: 'Dependabot[BOT]', type: 'Bot' } }),
    ).toBe(true);
    expect(isDependabotPr({ user: { login: 'dependabot', type: 'Bot' } })).toBe(
      true,
    );
    expect(
      isDependabotPr({ user: { login: 'dependabot[bot]', type: 'User' } }),
    ).toBe(false);
    expect(
      isDependabotPr({ user: { login: 'dependabot', type: 'User' } }),
    ).toBe(false);
    expect(
      isDependabotPr({ user: { login: 'renovate[bot]', type: 'Bot' } }),
    ).toBe(false);
    expect(
      isDependabotPr({ user: { login: 'github-actions[bot]', type: 'Bot' } }),
    ).toBe(false);
    expect(isDependabotPr({ user: { login: 'rymetry', type: 'User' } })).toBe(
      false,
    );

    const depPr = makePr({
      number: 91,
      user: { login: 'dependabot[bot]', type: 'Bot' },
      body: 'Bumps vitest from 5.1.1 to 5.1.2.',
    });
    const depEval = evaluateVerificationRecords({ pr: depPr, comments: [] });

    // 2) Hold state = 公開可能
    const depReleased = evaluateAutoDeployReadiness({
      pr: depPr,
      evaluation: depEval,
      releaseContext: readyReleaseContext,
    });
    expect(depReleased.eligible).toBe(false);
    expect(depReleased.reasons).toEqual([
      'Dependabot PR のため通常 PR の差分検証メモは不要です（公開可能状態かつ保留解除後の自動マージ対象依存のみの連続更新で、必須 CI 成功・未配信の通常変更なしの場合に自動配信対象）',
    ]);
    expect(depReleased.label).toBe(
      'Dependabot 自動配信条件に依存（公開可能状態・対象依存のみ・必須 CI 成功時に自動配信対象。通常 PR の差分検証メモ記入は不要）',
    );
    expect(depReleased.label).not.toContain('Bot 作成 PR のため自動配信対象外');
    expect(depReleased.label).not.toContain(
      'PR 本文の ### 差分検証メモに有効な記録がない',
    );

    // 3) Hold state = 公開保留中
    const depHeld = evaluateAutoDeployReadiness({
      pr: depPr,
      evaluation: depEval,
      releaseContext: {
        ...readyReleaseContext,
        holdState: '公開保留中',
        holdEventId: null,
      },
    });
    expect(depHeld.eligible).toBe(false);
    expect(depHeld.reasons).toEqual([
      '公開保留中のため本番配信は停止（対象依存の自動マージ自体は継続されます）',
    ]);
    expect(depHeld.label).toContain('本番配信は停止');
    expect(depHeld.label).toContain('自動マージ自体は継続');
    expect(depHeld.label).not.toContain('Bot 作成 PR のため自動配信対象外');

    // 4) Hold state = 未取得
    const depUnknownHold = evaluateAutoDeployReadiness({
      pr: depPr,
      evaluation: depEval,
      releaseContext: {
        ...readyReleaseContext,
        holdState: '未取得',
        holdEventId: null,
      },
    });
    expect(depUnknownHold.eligible).toBe(false);
    expect(depUnknownHold.reasons).toEqual([
      '公開保留状態が未取得（Dependabot 自動配信の可否はマージ後の配信ゲートで判定されます）',
    ]);
    expect(depUnknownHold.label).not.toContain(
      'Bot 作成 PR のため自動配信対象外',
    );

    // 5) Non-Dependabot bots and spoofed User login still receive Bot 作成 PR のため自動配信対象外
    for (const botUser of [
      { login: 'renovate[bot]', type: 'Bot' },
      { login: 'github-actions[bot]', type: 'Bot' },
      { login: 'dependabot[bot]', type: 'User' },
    ]) {
      const otherBotPr = makePr({
        user: botUser,
        body: makeV3PrBody(),
      });
      const res = evaluateAutoDeployReadiness({
        pr: otherBotPr,
        evaluation: evaluateVerificationRecords({
          pr: otherBotPr,
          comments: [],
        }),
        releaseContext: readyReleaseContext,
      });
      expect(res.eligible, `${botUser.login}:${botUser.type}`).toBe(false);
      expect(res.reasons, `${botUser.login}:${botUser.type}`).toContain(
        'Bot 作成 PR のため自動配信対象外',
      );
    }

    // 6) renderVerificationGuide for Dependabot PR omits normal-PR ### 差分検証メモ snippet and gives accurate next action
    const depGuide = renderVerificationGuide({
      pr: depPr,
      evaluation: depEval,
      impact: analyzeImpact({
        prFiles: [{ status: 'M', path: 'pnpm-lock.yaml' }],
        diffStatus: 'ok',
        chapterOrder: CHAPTER_ORDER,
      }),
      releaseContext: readyReleaseContext,
    });
    expect(depGuide).toContain('Dependabot 自動配信条件に依存');
    expect(depGuide).not.toContain('Bot 作成 PR のため自動配信対象外');
    expect(depGuide).not.toContain(
      'PR 本文に貼り付けられる <code>### 差分検証メモ</code> ひな形',
    );
    expect(depGuide).toContain('通常 PR 向けの `### 差分検証メモ` 記入は不要');
    expect(depGuide).not.toMatch(/\u2014|(?<=\s)\u2013(?=\s)/);
  });

  it('maintains 3-evaluator parity for unified none and empty tokens across impact and evidence', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';
    const owners = ['rymetry'];

    const holdStateGate = evaluateHoldIssue(
      {
        number: 80,
        repo: repoFullName,
        isPullRequest: false,
        author: 'rymetry',
        state: 'CLOSED',
        stateReason: 'COMPLETED',
        latestClosedEvent: {
          id: HOLD_EVENT_1,
          createdAt: '2026-12-19T01:00:00Z',
          actor: 'rymetry',
          closer: null,
        },
      },
      { expectedRepo: repoFullName, expectedIssueNumber: 80, owners },
    );
    const liveStateGate = deriveLiveDeploymentState([
      {
        databaseId: 10,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: DEPLOYED_A,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'forward',
          deployRequestId: 'req-parity-final',
          targetSha: DEPLOYED_A,
        },
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T00:30:00Z ver=cf-v1 dep=cf-d1',
      },
    ]);
    const isAncestorFn = (ancestor: string, descendant: string) => {
      if (ancestor === MERGE_SHA && descendant === DEPLOYED_A) return false;
      if (ancestor === DEPLOYED_A && descendant === MERGE_SHA) return true;
      return false;
    };
    const emptyEvidenceContext = {
      commentsById: new Map(),
      runsById: new Map(),
    };
    const releaseCtx: ReleaseContext = {
      ...readyReleaseContext,
      repoFullName,
    };

    const runGate = (body: string) =>
      evaluateNormalPrRelease({
        repoFullName,
        pr: {
          number: 78,
          body,
          createdAt: '2026-12-19T01:20:00Z',
          lastEditedAt: null,
          mergedAt: '2026-12-19T02:00:00Z',
          mergedBy: 'rymetry',
          mergeCommitSha: MERGE_SHA,
          firstParentSha: BASE_A,
          baseSha: BASE_A,
          headSha: HEAD_1,
          mergeTreeSha: HEAD_3,
          headTreeSha: HEAD_3,
          author: 'rymetry',
          editor: null,
          edits: [],
          editsTotalCount: 0,
          requiredCheckPassed: true,
        },
        evidenceContext: emptyEvidenceContext,
        holdState: holdStateGate,
        liveState: liveStateGate,
        isAncestorFn,
        owners,
      });

    // 1) Unified isNoneOrEmptyValue tokens across impact and evidence in all 3 evaluators
    const noneOrEmptyTokens = [
      '特になし',
      '未記入',
      '（未記入）',
      '--',
      '---',
      '\\|',
      '|',
      '||',
      '\\|\\|',
      ':--',
      '**特になし**',
      '~~none~~',
      '_なし_',
    ];
    expect(noneOrEmptyTokens.length).toBeGreaterThan(0);

    for (const token of noneOrEmptyTokens) {
      const impactBody = makeV3PrBody({ impact: token });
      const impactPr = makePr({
        number: 78,
        baseSha: BASE_A,
        headSha: HEAD_1,
        user: { login: 'rymetry', type: 'User' },
        body: impactBody,
      });
      const impactEval = evaluateVerificationRecords({
        pr: impactPr,
        comments: [],
      });
      const impactReadiness = evaluateAutoDeployReadiness({
        pr: impactPr,
        evaluation: impactEval,
        releaseContext: releaseCtx,
      });
      const impactGate = runGate(impactBody);

      expect(impactEval.status, `impact:${token}`).toBe('missing');
      expect(impactEval.recordValid, `impact:${token}`).toBe(false);
      expect(impactReadiness.eligible, `impact:${token}`).toBe(false);
      expect(impactReadiness.reasons, `impact:${token}`).toContain(
        '影響範囲と選定理由が記入されていない',
      );
      expect(impactGate.ok, `impact:${token}`).toBe(false);
      expect(impactGate.reason, `impact:${token}`).toBe(
        'IMPACT_SUMMARY_MISSING',
      );

      const resultBody = makeV3PrBody({ result: token });
      const resultPr = makePr({
        number: 78,
        baseSha: BASE_A,
        headSha: HEAD_1,
        user: { login: 'rymetry', type: 'User' },
        body: resultBody,
      });
      const resultEval = evaluateVerificationRecords({
        pr: resultPr,
        comments: [],
      });
      const resultReadiness = evaluateAutoDeployReadiness({
        pr: resultPr,
        evaluation: resultEval,
        releaseContext: releaseCtx,
      });
      const resultGate = runGate(resultBody);

      expect(resultEval.status, `result:${token}`).toBe('missing');
      expect(resultEval.recordValid, `result:${token}`).toBe(false);
      expect(resultReadiness.eligible, `result:${token}`).toBe(false);
      expect(resultReadiness.reasons, `result:${token}`).toContain(
        '合格の確認結果・証跡が記入されていない、または失敗・失効・未完了の記述が含まれている',
      );
      expect(resultGate.ok, `result:${token}`).toBe(false);
      expect(resultGate.reason, `result:${token}`).toBe(
        'EVIDENCE_INVALID_OR_FAILED',
      );

      // The first rejection is the missing impact summary when both fields are empty
      const bothBody = makeV3PrBody({ impact: token, result: token });
      const bothPr = makePr({
        number: 78,
        baseSha: BASE_A,
        headSha: HEAD_1,
        user: { login: 'rymetry', type: 'User' },
        body: bothBody,
      });
      const bothReadiness = evaluateAutoDeployReadiness({
        pr: bothPr,
        evaluation: evaluateVerificationRecords({ pr: bothPr, comments: [] }),
        releaseContext: releaseCtx,
      });
      expect(bothReadiness.eligible, `both:${token}`).toBe(false);
      expect(bothReadiness.reasons, `both:${token}`).toEqual([
        '影響範囲と選定理由が記入されていない',
      ]);
    }
  });

  it('rejects failure signals with pipes or placeholders and empty or comment-only unverified cells consistently across all 3 evaluators', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';
    const owners = ['rymetry'];

    const holdStateGate = evaluateHoldIssue(
      {
        number: 80,
        repo: repoFullName,
        isPullRequest: false,
        author: 'rymetry',
        state: 'CLOSED',
        stateReason: 'COMPLETED',
        latestClosedEvent: {
          id: HOLD_EVENT_1,
          createdAt: '2026-12-19T01:00:00Z',
          actor: 'rymetry',
          closer: null,
        },
      },
      { expectedRepo: repoFullName, expectedIssueNumber: 80, owners },
    );
    const liveStateGate = deriveLiveDeploymentState([
      {
        databaseId: 10,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: DEPLOYED_A,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'forward',
          deployRequestId: 'req-parity-item2',
          targetSha: DEPLOYED_A,
        },
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T00:30:00Z ver=cf-v1 dep=cf-d1',
      },
    ]);
    const isAncestorFn = (ancestor: string, descendant: string) => {
      if (ancestor === MERGE_SHA && descendant === DEPLOYED_A) return false;
      if (ancestor === DEPLOYED_A && descendant === MERGE_SHA) return true;
      return false;
    };
    const emptyEvidenceContext = {
      commentsById: new Map(),
      runsById: new Map(),
    };
    const releaseCtx: ReleaseContext = {
      ...readyReleaseContext,
      repoFullName,
    };

    const runGate = (body: string) =>
      evaluateNormalPrRelease({
        repoFullName,
        pr: {
          number: 78,
          body,
          createdAt: '2026-12-19T01:20:00Z',
          lastEditedAt: null,
          mergedAt: '2026-12-19T02:00:00Z',
          mergedBy: 'rymetry',
          mergeCommitSha: MERGE_SHA,
          firstParentSha: BASE_A,
          baseSha: BASE_A,
          headSha: HEAD_1,
          mergeTreeSha: HEAD_3,
          headTreeSha: HEAD_3,
          author: 'rymetry',
          editor: null,
          edits: [],
          editsTotalCount: 0,
          requiredCheckPassed: true,
        },
        evidenceContext: emptyEvidenceContext,
        holdState: holdStateGate,
        liveState: liveStateGate,
        isAncestorFn,
        owners,
      });

    // 1) Failure signals in evidence cell reject consistently across all 3 evaluators (even with pipes, placeholders, or unverified items)
    const failureCases = [
      {
        label: 'pnpm test 失敗',
        body: makeV3PrBody({ result: 'pnpm test 失敗' }),
        expectedReadinessReason:
          '合格の確認結果・証跡が記入されていない、または失敗・失効・未完了の記述が含まれている',
      },
      {
        label: 'pnpm check 合格 | pnpm test 失敗 (unescaped pipe)',
        body: makeV3PrBody({ result: 'pnpm check 合格 | pnpm test 失敗' }),
        expectedReadinessReason:
          '合格の確認結果・証跡が記入されていない、または失敗・失効・未完了の記述が含まれている',
      },
      {
        label: 'pnpm test 失敗 with placeholder and unverified reason',
        body: makeV3PrBody({
          result: 'pnpm test 失敗（<EV-xxxx>）',
          unverified: 'X-11: 実機未実施',
        }),
        expectedReadinessReason:
          '合格の確認結果・証跡が記入されていない、または失敗・失効・未完了の記述が含まれている',
      },
      {
        label: 'TBD with unverified reason',
        body: makeV3PrBody({
          result: 'TBD',
          unverified: 'X-11: 実機未実施',
        }),
        expectedReadinessReason:
          '合格の確認結果・証跡が記入されていない、または失敗・失効・未完了の記述が含まれている',
      },
    ];
    expect(failureCases.length).toBeGreaterThan(0);

    for (const tc of failureCases) {
      const prMeta = makePr({
        number: 78,
        baseSha: BASE_A,
        headSha: HEAD_1,
        user: { login: 'rymetry', type: 'User' },
        body: tc.body,
      });
      const evaluation = evaluateVerificationRecords({
        pr: prMeta,
        comments: [],
      });
      const readiness = evaluateAutoDeployReadiness({
        pr: prMeta,
        evaluation,
        releaseContext: releaseCtx,
      });
      const gate = runGate(tc.body);

      expect(evaluation.status, tc.label).toBe('missing');
      expect(evaluation.recordValid, tc.label).toBe(false);
      expect(readiness.eligible, tc.label).toBe(false);
      expect(readiness.reasons, tc.label).toContain(tc.expectedReadinessReason);
      expect(gate.ok, tc.label).toBe(false);
      expect(gate.reason, tc.label).toBe('EVIDENCE_INVALID_OR_FAILED');
    }

    // 2) Empty and comment-only 未検証の必須項目と理由 cells MUST NOT be treated as clean hasUnverifiedItems: false
    const emptyUnverifiedCells = [
      '',
      ' ',
      '   \t  ',
      '<!-- comment -->',
      '<!-- なし、または未検証の必須項目と理由 -->',
      '<br>',
    ];
    expect(emptyUnverifiedCells.length).toBeGreaterThan(0);

    for (const cell of emptyUnverifiedCells) {
      const body = makeV3PrBody({ unverified: cell });
      const prMeta = makePr({
        number: 78,
        baseSha: BASE_A,
        headSha: HEAD_1,
        user: { login: 'rymetry', type: 'User' },
        body,
      });
      const evaluation = evaluateVerificationRecords({
        pr: prMeta,
        comments: [],
      });
      const readiness = evaluateAutoDeployReadiness({
        pr: prMeta,
        evaluation,
        releaseContext: releaseCtx,
      });
      const gate = runGate(body);

      expect(evaluation.status, `unverified:${JSON.stringify(cell)}`).toBe(
        'missing',
      );
      expect(evaluation.recordValid, `unverified:${JSON.stringify(cell)}`).toBe(
        false,
      );
      expect(readiness.eligible, `unverified:${JSON.stringify(cell)}`).toBe(
        false,
      );
      expect(readiness.reasons, `unverified:${JSON.stringify(cell)}`).toContain(
        '未検証の必須項目と理由が未記入',
      );
      expect(gate.ok, `unverified:${JSON.stringify(cell)}`).toBe(false);
      expect(gate.reason, `unverified:${JSON.stringify(cell)}`).toBe(
        'UNVERIFIED_FIELD_MISSING',
      );
    }

    // Paired positive control: valid body with explicit なし passes all 3 evaluators
    const validBody = makeV3PrBody({ unverified: 'なし' });
    const validPr = makePr({
      number: 78,
      baseSha: BASE_A,
      headSha: HEAD_1,
      user: { login: 'rymetry', type: 'User' },
      body: validBody,
    });
    const validEval = evaluateVerificationRecords({
      pr: validPr,
      comments: [],
    });
    const validReadiness = evaluateAutoDeployReadiness({
      pr: validPr,
      evaluation: validEval,
      releaseContext: releaseCtx,
    });
    const validGate = runGate(validBody);

    expect(validEval.status).toBe('current');
    expect(validEval.hasUnverifiedItems).toBe(false);
    expect(validReadiness.eligible).toBe(true);
    expect(validReadiness.reasons).toEqual([]);
    expect(validGate.ok).toBe(true);
    expect(validGate.reason).toBe('ELIGIBLE');
  });

  it('fails closed on empty releaseOwners in validateReferencedEvidenceComment and verifyPrEvidenceReferences', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';
    const expectedReason =
      'RELEASE_OWNERS が未設定のため参照コメントの作成者を検証できませんでした';

    // Direct unit check on validateReferencedEvidenceComment: empty or blank releaseOwners -> unverified: true
    for (const emptyOwners of [[], ['   ', '']]) {
      expect(
        validateReferencedEvidenceComment({
          commentId: 7101,
          authorLogin: 'rymetry',
          body: 'pnpm check・pnpm test・pnpm build 合格',
          releaseOwners: emptyOwners,
        }),
      ).toEqual({
        ok: false,
        unverified: true,
        reason: expectedReason,
      });

      // Invalid/empty comment body under empty releaseOwners still fails hard without unverified: true
      const invalidBodyUnderEmptyOwners = validateReferencedEvidenceComment({
        commentId: 7102,
        authorLogin: 'rymetry',
        body: 'X-02 不合格',
        releaseOwners: emptyOwners,
      });
      expect(invalidBodyUnderEmptyOwners).toEqual({
        ok: false,
        reason:
          '参照コメント #issuecomment-7102 に不合格・失効または公開前必須の未検証が含まれます (EVIDENCE_COMMENT_FAILED_OR_INVALIDATED)',
      });
    }

    // Paired positive check when releaseOwners is populated
    expect(
      validateReferencedEvidenceComment({
        commentId: 7101,
        authorLogin: 'rymetry',
        body: 'pnpm check・pnpm test・pnpm build 合格',
        releaseOwners: ['rymetry'],
      }),
    ).toEqual({ ok: true, reason: null });

    // verifyPrEvidenceReferences with releaseOwners: [] MUST return status: 'unverified' (never 'verified')
    const samePrEmptyOwnersRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'comment', commentId: 7101, repo: repoFullName }],
      prComments: [
        {
          id: 7101,
          user: { login: 'rymetry', type: 'User' },
          body: boundEvidenceBody('pnpm check・pnpm test・pnpm build 合格'),
          issue_url: EVIDENCE_ISSUE_URL,
        },
      ],
      repoFullName,
      releaseOwners: [],
      ghFn: () => {
        throw new Error('should not call ghFn for same-PR comment');
      },
    });
    expect(samePrEmptyOwnersRes).toEqual({
      status: 'unverified',
      reasons: [expectedReason],
    });

    // Cross-issue fetched comments (2 refs) with releaseOwners: [] return deduplicated 'unverified' reason
    const fetchedEmptyOwnersRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [
        { kind: 'comment', commentId: 7103, repo: repoFullName },
        { kind: 'comment', commentId: 7104, repo: repoFullName },
      ],
      prComments: [],
      repoFullName,
      releaseOwners: [],
      ghFn: (args) => ({
        id: args[1].endsWith('/7103') ? 7103 : 7104,
        user: { login: 'rymetry', type: 'User' },
        body: boundEvidenceBody('pnpm check 合格'),
        issue_url: EVIDENCE_ISSUE_URL,
      }),
    });
    expect(fetchedEmptyOwnersRes).toEqual({
      status: 'unverified',
      reasons: [expectedReason],
    });

    // Feeding this result into evaluateAutoDeployReadiness blocks auto-deploy (pending label, never eligible)
    const prWithCommentRef = makePr({
      number: 78,
      baseSha: BASE_A,
      headSha: HEAD_1,
      user: { login: 'rymetry', type: 'User' },
      body: makeV3PrBody({ result: '#issuecomment-7101 合格' }),
    });
    const readiness = evaluateAutoDeployReadiness({
      pr: prWithCommentRef,
      evaluation: evaluateVerificationRecords({
        pr: prWithCommentRef,
        comments: [],
      }),
      releaseContext: {
        ...readyReleaseContext,
        repoFullName,
        releaseOwners: [],
      },
      evidenceVerification: samePrEmptyOwnersRes,
    });
    expect(readiness.eligible).toBe(false);
    expect(readiness.reasons).toEqual([
      'PR 作成者が RELEASE_OWNERS に含まれないため自動配信対象外（UNTRUSTED_PR_AUTHOR）',
      expectedReason,
    ]);
    expect(readiness.label).toContain('マージのみ');
  });

  it('rejects cross-repo references in verifyPrEvidenceReferences with ZERO ghFn calls', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';

    // 1) Cross-repo comment and run refs (even if prComments has a colliding commentId) -> invalid with ZERO ghFn calls
    const ghCalls: string[][] = [];
    const crossRepoRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [
        { kind: 'comment', commentId: 7201, repo: 'evil/repo' },
        { kind: 'run', runId: 9201, repo: 'evil/repo' },
      ],
      prComments: [
        {
          id: 7201,
          user: { login: 'rymetry', type: 'User' },
          body: boundEvidenceBody('pnpm check 合格'),
          issue_url: EVIDENCE_ISSUE_URL,
          created_at: '2026-04-10T01:00:00Z',
          updated_at: '2026-04-10T01:00:00Z',
        },
      ],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: (args) => {
        ghCalls.push(args);
        return {};
      },
    });
    expect(crossRepoRes).toEqual({
      status: 'invalid',
      reasons: [
        '同一リポジトリ以外の参照 (evil/repo) は検証対象外です (EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE)',
        '同一リポジトリ以外の参照 (evil/repo) は検証対象外です (EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE)',
      ],
    });
    expect(ghCalls).toHaveLength(0);

    // 2) Missing/blank/non-string ref.repo or missing repoFullName also fail closed with ZERO ghFn calls
    const emptyRepoCalls: string[][] = [];
    const emptyRefRepoRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [
        { kind: 'run', runId: 9202, repo: '' },
        {
          kind: 'comment',
          commentId: 7202,
          repo: undefined as unknown as string,
        },
      ],
      prComments: [],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: (args) => {
        emptyRepoCalls.push(args);
        return {};
      },
    });
    expect(emptyRefRepoRes.status).toBe('invalid');
    expect(emptyRefRepoRes.reasons).toEqual([
      '同一リポジトリ以外の参照 () は検証対象外です (EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE)',
      '同一リポジトリ以外の参照 (undefined) は検証対象外です (EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE)',
    ]);
    expect(emptyRepoCalls).toHaveLength(0);

    const missingTargetRepoRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'run', runId: 9203, repo: repoFullName }],
      prComments: [],
      repoFullName: null,
      releaseOwners: ['rymetry'],
      ghFn: (args) => {
        emptyRepoCalls.push(args);
        return {};
      },
    });
    expect(missingTargetRepoRes.status).toBe('invalid');
    expect(missingTargetRepoRes.reasons).toEqual([
      `同一リポジトリ以外の参照 (${repoFullName}) は検証対象外です (EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE)`,
    ]);
    expect(emptyRepoCalls).toHaveLength(0);

    // 3) Paired positive case: case-insensitive same-repo match succeeds
    const sameRepoCaseCalls: string[][] = [];
    const sameRepoCaseRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [
        {
          kind: 'comment',
          commentId: 7201,
          repo: 'Rymetry/E2E-Zero-To-Hero',
        },
        {
          kind: 'run',
          runId: 9204,
          repo: '  RYMETRY/e2e-zero-to-hero  ',
        },
      ],
      prComments: [
        {
          id: 7201,
          user: { login: 'rymetry', type: 'User' },
          body: boundEvidenceBody('pnpm check 合格'),
          issue_url: EVIDENCE_ISSUE_URL,
          created_at: '2026-04-10T01:00:00Z',
          updated_at: '2026-04-10T01:00:00Z',
        },
      ],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: (args) => {
        sameRepoCaseCalls.push(args);
        return {
          id: 9204,
          status: 'completed',
          conclusion: 'success',
          head_sha: HEAD_1,
          pull_requests: [{ number: 78 }],
        };
      },
    });
    expect(sameRepoCaseRes).toEqual({ status: 'verified', reasons: [] });
    expect(sameRepoCaseCalls).toEqual([
      ['api', `repos/${repoFullName}/actions/runs/9204`],
    ]);
  });

  it('maintains 3-evaluator parity on unverified cell values (特になし accepted; --- / | / \\| rejected)', () => {
    const prevSha = '1'.repeat(40);
    const baseSha = '2'.repeat(40);
    const headSha = '3'.repeat(40);
    const treeSha = '4'.repeat(40);
    const repo = 'rymetry/e2e-zero-to-hero';
    const makePrBody = (unverifiedVal: string) =>
      [
        '### 差分検証メモ',
        '',
        '| 項目 | 内容 |',
        '| --- | --- |',
        `| 前回配信 SHA | \`${prevSha}\` |`,
        `| base SHA | \`${baseSha}\` |`,
        `| head SHA | \`${headSha}\` |`,
        '| 保留解除基準 | `CE_1` |',
        '| 影響範囲と選定理由 | `scripts/lib/deploy-gate.mjs` を変更 |',
        '| 公開前必須結果 | 合格 |',
        '| 確認結果・証跡リンク | pnpm check / pnpm test 合格 |',
        `| 未検証の必須項目と理由 | ${unverifiedVal} |`,
        '| 公開前判定 | 公開可能 |',
      ].join('\n');

    const releaseContext = {
      repoFullName: repo,
      releaseOwners: ['rymetry'],
      holdState: '公開可能' as const,
      holdEventId: 'CE_1',
      holdIssueNumber: 90,
      holdFetchError: null,
      lastDeployedSha: prevSha,
      deployFetchError: null,
      undeployedCommitCount: 0,
      undeployedPrs: [],
      cumulativeFiles: [],
      cumulativeDiffStatus: 'ok' as const,
      cumulativePrLookupFailedCount: 0,
      cumulativePrLookupTruncatedCount: 0,
    };

    const runAllThree = (unverifiedVal: string) => {
      const body = makePrBody(unverifiedVal);
      const pr = {
        audit: { ok: true, reason: 'UNEDITED_CREATED_AT' },
        requiredCheckPassed: true,
        number: 78,
        baseRef: 'main',
        baseSha,
        headSha,
        body,
        user: { login: 'rymetry', type: 'User' },
      };
      const evaluation = evaluateVerificationRecords({
        pr,
        comments: [],
      });
      const readiness = evaluateAutoDeployReadiness({
        pr,
        evaluation,
        releaseContext,
        repoFullName: repo,
        prAuthor: 'rymetry',
      });
      const gate = evaluateNormalPrRelease({
        repoFullName: repo,
        pr: {
          number: 78,
          author: 'rymetry',
          editor: 'rymetry',
          body,
          createdAt: '2026-12-19T01:05:00Z',
          lastEditedAt: null,
          edits: [],
          editsTotalCount: 0,
          baseSha,
          headSha,
          mergeCommitSha: headSha,
          firstParentSha: baseSha,
          mergeTreeSha: treeSha,
          headTreeSha: treeSha,
          mergedAt: '2026-12-19T01:10:00Z',
          mergedBy: 'rymetry',
          requiredCheckPassed: true,
        },
        evidenceContext: { commentsById: new Map(), runsById: new Map() },
        holdState: {
          kind: 'RELEASED',
          blocksDeploy: false,
          reason: 'HOLD_RELEASED',
          holdEventId: 'CE_1',
          holdReleasedAt: '2026-12-19T01:00:00Z',
          holdReleasedMs: Date.parse('2026-12-19T01:00:00Z'),
        },
        expectedHoldEventId: 'CE_1',
        liveState: {
          ok: true,
          reason: 'OK',
          lastDeployed: {
            databaseId: 1,
            sha: prevSha,
            deployMode: 'baseline',
            deployRequestId: 'baseline-1',
            cfDeployedAt: '2026-12-19T00:00:00Z',
            cfDeployedMs: Date.parse('2026-12-19T00:00:00Z'),
            cfVersionId: null,
            cfDeploymentId: null,
            rollbackFromSha: null,
            rollbackToVersionId: null,
          },
          lastRollback: null,
          succeeded: [],
          unresolved: [],
        },
        isAncestorFn: (a, b) =>
          a === prevSha && (b === baseSha || b === headSha),
        owners: ['rymetry'],
      });
      return {
        recordStatus: evaluation.status,
        readinessEligible: readiness.eligible,
        gateOk: gate.ok,
      };
    };

    expect(runAllThree('特になし')).toEqual({
      recordStatus: 'current',
      readinessEligible: true,
      gateOk: true,
    });

    for (const invalidUnverified of ['---', '|', '\\|', '--']) {
      expect(runAllThree(invalidUnverified), invalidUnverified).toEqual({
        recordStatus: 'missing',
        readinessEligible: false,
        gateOk: false,
      });
    }
  });

  it('treats edited or timestamp-missing referenced comments as unverified in verifyPrEvidenceReferences and planVerificationGuide while keeping invalid comments invalid', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';
    const baseImpact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const releaseCtx: ReleaseContext = {
      ...readyReleaseContext,
      repoFullName,
    };

    const makeRefPr = (commentId: number) =>
      makePr({
        number: 78,
        baseSha: BASE_A,
        headSha: HEAD_1,
        user: { login: 'rymetry', type: 'User' },
        body: makeV3PrBody({
          result: `#issuecomment-${commentId} 合格`,
        }),
      });

    // (a) Edited owner comment (updated_at > created_at) -> unverified, guide renders 配信ゲート確認待ち (NOT 自動配信対象)
    const editedSamePrRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [
        { kind: 'comment', commentId: 7301, repo: repoFullName },
        { kind: 'comment', commentId: 7301, repo: repoFullName },
      ],
      prComments: [
        {
          id: 7301,
          user: { login: 'rymetry', type: 'User' },
          body: boundEvidenceBody('pnpm check 合格'),
          issue_url: EVIDENCE_ISSUE_URL,
          created_at: '2026-04-10T01:00:00Z',
          updated_at: '2026-04-10T01:05:00Z',
        },
      ],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw new Error('should not call ghFn for same-PR comment');
      },
    });
    expect(editedSamePrRes).toEqual({
      status: 'unverified',
      reasons: [
        '参照コメント #issuecomment-7301 は編集済みのため、編集履歴はマージ後の配信ゲートで確認されます',
      ],
    });

    // Cross-issue fetched edited comment and updated_at < created_at skew also become unverified
    const editedFetchedRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [
        { kind: 'comment', commentId: 7302, repo: repoFullName },
        { kind: 'comment', commentId: 7303, repo: repoFullName },
      ],
      prComments: [],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: (args) =>
        args[1].endsWith('/7302')
          ? {
              id: 7302,
              user: { login: 'rymetry', type: 'User' },
              body: boundEvidenceBody('pnpm check 合格'),
              issue_url: EVIDENCE_ISSUE_URL,
              created_at: '2026-04-10T01:00:00Z',
              updated_at: '2026-04-10T01:00:01Z',
            }
          : {
              id: 7303,
              user: { login: 'rymetry', type: 'User' },
              body: boundEvidenceBody('pnpm check 合格'),
              issue_url: EVIDENCE_ISSUE_URL,
              created_at: '2026-04-10T01:05:00Z',
              updated_at: '2026-04-10T01:00:00Z',
            },
    });
    expect(editedFetchedRes).toEqual({
      status: 'unverified',
      reasons: [
        '参照コメント #issuecomment-7302 は編集済みのため、編集履歴はマージ後の配信ゲートで確認されます',
        '参照コメント #issuecomment-7303 は編集済みのため、編集履歴はマージ後の配信ゲートで確認されます',
      ],
    });

    const editedPr = makeRefPr(7301);
    const editedEval = evaluateVerificationRecords({
      pr: editedPr,
      comments: [],
    });
    const editedReadiness = evaluateAutoDeployReadiness({
      pr: editedPr,
      evaluation: editedEval,
      releaseContext: releaseCtx,
      evidenceVerification: editedSamePrRes,
    });
    expect(editedReadiness.eligible).toBe(false);
    expect(editedReadiness.label).toContain('配信ゲート確認待ち');
    expect(editedReadiness.label).not.toContain('自動配信対象');

    const editedGuidePlan = planVerificationGuide({
      pr: editedPr,
      comments: [],
      evaluation: editedEval,
      impact: baseImpact,
      releaseContext: releaseCtx,
      evidenceVerification: editedSamePrRes,
    });
    expect(editedGuidePlan.kind).toBe('create');
    if (editedGuidePlan.kind !== 'create') throw new Error('expected create');
    expect(editedGuidePlan.body).toContain(
      '| マージ後の自動配信見込み | 配信ゲート確認待ち',
    );
    expect(editedGuidePlan.body).toContain(
      '参照コメント #issuecomment-7301 は編集済みのため、編集履歴はマージ後の配信ゲートで確認されます',
    );
    expect(editedGuidePlan.body).not.toContain(
      '| マージ後の自動配信見込み | 自動配信対象',
    );

    // (b) Missing or invalid created_at / updated_at -> unverified (deduplicated)
    const missingOrInvalidTimestampCases: Array<{
      label: string;
      commentId: number;
      created_at?: string | null;
      updated_at?: string | null;
    }> = [
      { label: 'both omitted', commentId: 7311 },
      {
        label: 'updated_at null',
        commentId: 7312,
        created_at: '2026-04-10T01:00:00Z',
        updated_at: null,
      },
      {
        label: 'created_at null',
        commentId: 7313,
        created_at: null,
        updated_at: '2026-04-10T01:00:00Z',
      },
      {
        label: 'created_at malformed',
        commentId: 7314,
        created_at: 'not-a-timestamp',
        updated_at: '2026-04-10T01:00:00Z',
      },
      {
        label: 'updated_at impossible calendar date',
        commentId: 7315,
        created_at: '2026-04-10T01:00:00Z',
        updated_at: '2026-02-30T01:00:00Z',
      },
    ];
    expect(missingOrInvalidTimestampCases.length).toBeGreaterThan(0);

    for (const tc of missingOrInvalidTimestampCases) {
      const res = verifyPrEvidenceReferences({
        prNumber: 78,
        headSha: HEAD_1,
        evidenceRefs: [
          { kind: 'comment', commentId: tc.commentId, repo: repoFullName },
          { kind: 'comment', commentId: tc.commentId, repo: repoFullName },
        ],
        prComments: [
          {
            id: tc.commentId,
            user: { login: 'rymetry', type: 'User' },
            body: boundEvidenceBody('pnpm check 合格'),
            issue_url: EVIDENCE_ISSUE_URL,
            ...(tc.created_at !== undefined
              ? { created_at: tc.created_at }
              : {}),
            ...(tc.updated_at !== undefined
              ? { updated_at: tc.updated_at }
              : {}),
          },
        ],
        repoFullName,
        releaseOwners: ['rymetry'],
        ghFn: () => {
          throw new Error('should not call ghFn');
        },
      });
      expect(res, tc.label).toEqual({
        status: 'unverified',
        reasons: [
          `参照コメント #issuecomment-${tc.commentId} の作成・更新日時を確認できないため、編集履歴はマージ後の配信ゲートで確認されます`,
        ],
      });
    }

    // (c) Edited comment with failing body (X-04 不合格) or untrusted author -> STILL invalid (NOT unverified)
    const editedFailedRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'comment', commentId: 7321, repo: repoFullName }],
      prComments: [
        {
          id: 7321,
          user: { login: 'rymetry', type: 'User' },
          body: 'X-04 不合格',
          created_at: '2026-04-10T01:00:00Z',
          updated_at: '2026-04-10T02:00:00Z',
        },
      ],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw new Error('should not call ghFn');
      },
    });
    expect(editedFailedRes).toEqual({
      status: 'invalid',
      reasons: [
        '参照コメント #issuecomment-7321 に不合格・失効または公開前必須の未検証が含まれます (EVIDENCE_COMMENT_FAILED_OR_INVALIDATED)',
      ],
    });

    const editedUntrustedRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [{ kind: 'comment', commentId: 7322, repo: repoFullName }],
      prComments: [
        {
          id: 7322,
          user: { login: 'stranger', type: 'User' },
          body: boundEvidenceBody('pnpm check 合格'),
          issue_url: EVIDENCE_ISSUE_URL,
          created_at: '2026-04-10T01:00:00Z',
          updated_at: '2026-04-10T02:00:00Z',
        },
      ],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw new Error('should not call ghFn');
      },
    });
    expect(editedUntrustedRes).toEqual({
      status: 'invalid',
      reasons: [
        '参照コメント #issuecomment-7322 の作成者が許可オーナー外です (EVIDENCE_COMMENT_UNTRUSTED_AUTHOR)',
      ],
    });

    // (d) Unedited owner comment (created_at === updated_at, including equivalent TZ offset) -> verified & 自動配信対象
    const uneditedRes = verifyPrEvidenceReferences({
      prNumber: 78,
      headSha: HEAD_1,
      evidenceRefs: [
        { kind: 'comment', commentId: 7331, repo: repoFullName },
        { kind: 'comment', commentId: 7332, repo: repoFullName },
      ],
      prComments: [
        {
          id: 7331,
          user: { login: 'rymetry', type: 'User' },
          body: boundEvidenceBody('pnpm check 合格'),
          issue_url: EVIDENCE_ISSUE_URL,
          created_at: '2026-04-10T01:00:00Z',
          updated_at: '2026-04-10T01:00:00Z',
        },
        {
          id: 7332,
          user: { login: 'rymetry', type: 'User' },
          body: boundEvidenceBody('pnpm test 合格'),
          issue_url: EVIDENCE_ISSUE_URL,
          created_at: '2026-04-10T01:00:00Z',
          updated_at: '2026-04-10T10:00:00+09:00',
        },
      ],
      repoFullName,
      releaseOwners: ['rymetry'],
      ghFn: () => {
        throw new Error('should not call ghFn');
      },
    });
    expect(uneditedRes).toEqual({ status: 'verified', reasons: [] });

    const uneditedPr = makeRefPr(7331);
    const uneditedEval = evaluateVerificationRecords({
      pr: uneditedPr,
      comments: [],
    });
    const uneditedGuidePlan = planVerificationGuide({
      pr: uneditedPr,
      comments: [],
      evaluation: uneditedEval,
      impact: baseImpact,
      releaseContext: releaseCtx,
      evidenceVerification: uneditedRes,
    });
    expect(uneditedGuidePlan.kind).toBe('create');
    if (uneditedGuidePlan.kind !== 'create') throw new Error('expected create');
    expect(uneditedGuidePlan.body).toContain(
      '| マージ後の自動配信見込み | 自動配信対象',
    );
  });

  it('inspects fenced logs inside referenced evidence comments while keeping parseCanonicalPrMemo ignoring fenced memo examples', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';
    const checkCommentBody = (commentId: number, body: string) =>
      verifyPrEvidenceReferences({
        prNumber: 78,
        headSha: HEAD_1,
        evidenceRefs: [{ kind: 'comment', commentId, repo: repoFullName }],
        prComments: [
          {
            id: commentId,
            user: { login: 'rymetry', type: 'User' },
            body,
            issue_url: EVIDENCE_ISSUE_URL,
            created_at: '2026-04-10T01:00:00Z',
            updated_at: '2026-04-10T01:00:00Z',
          },
        ],
        repoFullName,
        releaseOwners: ['rymetry'],
        ghFn: () => {
          throw new Error('should not call ghFn');
        },
      });

    // 1) Empty HTML comment + empty code fence -> invalid (EVIDENCE_COMMENT_EMPTY)
    const emptyFenceBody = '<!-- only comment -->\n```\n```';
    expect(verifyEvidenceCommentBody(emptyFenceBody)).toEqual({
      ok: false,
      reason: 'EVIDENCE_COMMENT_EMPTY',
    });
    const emptyFenceRes = checkCommentBody(7401, emptyFenceBody);
    expect(emptyFenceRes.status).toBe('invalid');
    expect(emptyFenceRes.reasons).toEqual([
      '参照コメント #issuecomment-7401 に可視本文がありません (EVIDENCE_COMMENT_EMPTY)',
    ]);

    // 2) Intro-only lead-in alone or with empty code fence -> invalid (EVIDENCE_COMMENT_EMPTY)
    const introOnlyBodies = [
      '検証結果は以下の通りです。',
      '検証結果は以下の通りです。\n```text\n\n```',
    ];
    expect(introOnlyBodies.length).toBeGreaterThan(0);
    for (const [idx, body] of introOnlyBodies.entries()) {
      expect(verifyEvidenceCommentBody(body), body).toEqual({
        ok: false,
        reason: 'EVIDENCE_COMMENT_EMPTY',
      });
      const res = checkCommentBody(7402 + idx, body);
      expect(res.status, body).toBe('invalid');
      expect(res.reasons, body).toEqual([
        `参照コメント #issuecomment-${7402 + idx} に可視本文がありません (EVIDENCE_COMMENT_EMPTY)`,
      ]);
    }

    // 3) Intro + code fence containing X-04 不合格 -> invalid (EVIDENCE_COMMENT_FAILED_OR_INVALIDATED)
    const failedFenceBody =
      '検証結果は以下の通りです。\n```text\nX-04 不合格\n```';
    expect(verifyEvidenceCommentBody(failedFenceBody)).toEqual({
      ok: false,
      reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
    });
    const failedFenceRes = checkCommentBody(7404, failedFenceBody);
    expect(failedFenceRes.status).toBe('invalid');
    expect(failedFenceRes.reasons).toEqual([
      '参照コメント #issuecomment-7404 に不合格・失効または公開前必須の未検証が含まれます (EVIDENCE_COMMENT_FAILED_OR_INVALIDATED)',
    ]);

    // 4) Passing summary + passing fenced log -> verified
    const passingFenceBody =
      'pnpm check 合格\n```text\n36 passed (36)\n0 failed\n```';
    expect(verifyEvidenceCommentBody(passingFenceBody)).toEqual({
      ok: true,
      reason: 'OK',
    });
    expect(checkCommentBody(7405, boundEvidenceBody(passingFenceBody))).toEqual(
      {
        status: 'verified',
        reasons: [],
      },
    );

    // 5) Filled official verification matrix (matching docs/curriculum-verification-matrix.md lines 415-426) -> verified
    const filledOfficialMatrixBody = [
      '### PR 差分検証記録',
      '',
      '| 項目 | 記入内容 |',
      '| --- | --- |',
      `| 基準 SHA（前回公開判定） | \`${DEPLOYED_A}\` |`,
      `| 比較元 SHA（base） | \`${BASE_A}\` |`,
      `| 対象 SHA（head） | \`${HEAD_1}\` |`,
      '| 変更点の要約 | `scripts/pr-verification-check.mjs` の参照コメント検証を補強 |',
      '',
      '#### 再検証対象と実施結果',
      '',
      '| 対象 | 観点・項目 ID | 検証方法 | 実施結果の要約 | 判定 | 証跡 ID |',
      '| --- | --- | --- | --- | --- | --- |',
      '| リポジトリ全体 | X-01・X-02・X-03 | 実行確認 | `pnpm check`・`pnpm test`・`pnpm build` 合格（0 failed） | 合格 | `EV-0101` |',
      '',
      '#### 証跡の要約と保管先',
      '',
      '| 証跡 ID | 要約 | 原本の保管先と保持期限 | 秘密情報除外確認 |',
      '| --- | --- | --- | --- |',
      '| `EV-0101` | `pnpm test` 終了コード 0（全件合格） | 本 PR コメント（永続） | 確認済み |',
      '',
      '#### 再利用した過去明細と根拠',
      '',
      '| 対象・観点 | 再利用元 SHA | 証跡 ID | 再利用が有効である根拠 |',
      '| --- | --- | --- | --- |',
      `| 第 01 章・観点 01 | \`${DEPLOYED_A}\` | \`EV-0099\` | 対象コード、依存関係、実行条件、証跡に変更と失効がないため |`,
      '',
      '#### 未検証の必須項目と理由',
      '',
      '| 対象・観点・項目 ID | 区分 | 未検証の理由 | PR レビュー可否と公開への影響 |',
      '| --- | --- | --- | --- |',
      '| 公開環境（配信版）・観点 18・X-14 | 公開時必須 | 公開前必須はすべて充足し、デプロイ後の確認待ちのみ | PR レビュー可。公開前判定は公開可能、配信後状態は未配信（配信後の確認中は配信済み・未検証） |',
    ].join('\n');
    expect(verifyEvidenceCommentBody(filledOfficialMatrixBody)).toEqual({
      ok: true,
      reason: 'OK',
    });
    expect(
      checkCommentBody(7406, boundEvidenceBody(filledOfficialMatrixBody)),
    ).toEqual({
      status: 'verified',
      reasons: [],
    });

    // Paired negative control: adding a pre-release required unverified row in the same matrix fails
    const matrixWithPreReleaseUnverified = `${filledOfficialMatrixBody}\n| X-11 実機 CI | 必須 | 実機未実施 | PR レビュー可。公開前判定は公開保留、配信後状態は未配信 |`;
    expect(verifyEvidenceCommentBody(matrixWithPreReleaseUnverified)).toEqual({
      ok: false,
      reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
    });
    expect(checkCommentBody(7407, matrixWithPreReleaseUnverified).status).toBe(
      'invalid',
    );

    // 6) PR body parseCanonicalPrMemo STILL ignores fenced ### 差分検証メモ examples
    const fencedOnlyPrBody = [
      '## 変更内容',
      '',
      '```markdown',
      makeV3PrBody(),
      '```',
    ].join('\n');
    expect(parseCanonicalPrMemo(fencedOnlyPrBody, repoFullName)).toEqual({
      ok: false,
      reason: 'MISSING_MEMO_SECTION',
    });

    const realPlusFencedExamplePrBody = [
      '## 変更内容',
      '',
      '```markdown',
      makeV3PrBody({ decision: '公開保留', result: 'X-04 不合格' }),
      '```',
      '',
      makeV3PrBody({ decision: '公開可能', result: 'pnpm check 合格' }),
    ].join('\n');
    const parsedRealMemo = parseCanonicalPrMemo(
      realPlusFencedExamplePrBody,
      repoFullName,
    );
    expect(parsedRealMemo.ok).toBe(true);
    if (!parsedRealMemo.ok) throw new Error('expected ok memo');
    expect(parsedRealMemo.memo.decision).toBe('公開可能');
    expect(parsedRealMemo.memo.evidenceCell).toBe('pnpm check 合格');
  });

  it('maintains 3-evaluator parity across evaluateVerificationRecords, planVerificationGuide, and evaluateNormalPrRelease for labeled failure counts and valid zero-failure summaries', () => {
    const repoFullName = 'rymetry/e2e-zero-to-hero';
    const owners = ['rymetry'];
    const baseImpact = analyzeImpact({
      prFiles: [{ status: 'M', path: 'docs/release-checklist.md' }],
      diffStatus: 'ok',
      chapterOrder: CHAPTER_ORDER,
    });
    const releaseCtx: ReleaseContext = {
      ...readyReleaseContext,
      repoFullName,
    };

    const holdStateGate = evaluateHoldIssue(
      {
        number: 80,
        repo: repoFullName,
        isPullRequest: false,
        author: 'rymetry',
        state: 'CLOSED',
        stateReason: 'COMPLETED',
        latestClosedEvent: {
          id: HOLD_EVENT_1,
          createdAt: '2026-12-19T01:00:00Z',
          actor: 'rymetry',
          closer: null,
        },
      },
      { expectedRepo: repoFullName, expectedIssueNumber: 80, owners },
    );
    const liveStateGate = deriveLiveDeploymentState([
      {
        databaseId: 10,
        environment: DEPLOY_RECORD_ENVIRONMENT,
        sha: DEPLOYED_A,
        payload: {
          schema: DEPLOY_RECORD_SCHEMA,
          deployMode: 'forward',
          deployRequestId: 'req-p1-1-parity',
          targetSha: DEPLOYED_A,
        },
        latestState: 'SUCCESS',
        latestDescription: 'v1 at=2026-12-19T00:30:00Z ver=cf-v1 dep=cf-d1',
      },
    ]);
    const isAncestorFn = (ancestor: string, descendant: string) => {
      if (ancestor === MERGE_SHA && descendant === DEPLOYED_A) return false;
      if (ancestor === DEPLOYED_A && descendant === MERGE_SHA) return true;
      return false;
    };

    const matrix: ReadonlyArray<{
      resultText: string;
      expectedRecordStatus: 'current' | 'missing';
      expectedEligible: boolean;
      expectedGateReason: 'ELIGIBLE' | 'EVIDENCE_INVALID_OR_FAILED';
    }> = [
      {
        resultText: '成功: 1 失敗: 0',
        expectedRecordStatus: 'current',
        expectedEligible: true,
        expectedGateReason: 'ELIGIBLE',
      },
      {
        resultText: '1 failed 0 passed',
        expectedRecordStatus: 'missing',
        expectedEligible: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        resultText: '1 failed, 0 passed',
        expectedRecordStatus: 'missing',
        expectedEligible: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        resultText: '0 failed 1 passed',
        expectedRecordStatus: 'current',
        expectedEligible: true,
        expectedGateReason: 'ELIGIBLE',
      },
      {
        resultText: '1件の失敗 0件の成功',
        expectedRecordStatus: 'missing',
        expectedEligible: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        resultText: '2 passed 1 failed 0 skipped',
        expectedRecordStatus: 'missing',
        expectedEligible: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        resultText: '2 passed 0 failed 0 skipped',
        expectedRecordStatus: 'current',
        expectedEligible: true,
        expectedGateReason: 'ELIGIBLE',
      },
      {
        resultText: '失敗: 1',
        expectedRecordStatus: 'missing',
        expectedEligible: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        resultText: '成功: 0 失敗: 1',
        expectedRecordStatus: 'missing',
        expectedEligible: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        resultText: '成功: 0 未確認: 1',
        expectedRecordStatus: 'missing',
        expectedEligible: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        resultText: 'passed: 0 failed: 1',
        expectedRecordStatus: 'missing',
        expectedEligible: false,
        expectedGateReason: 'EVIDENCE_INVALID_OR_FAILED',
      },
      {
        resultText: '0 failed',
        expectedRecordStatus: 'current',
        expectedEligible: true,
        expectedGateReason: 'ELIGIBLE',
      },
      {
        resultText: '失敗は0件',
        expectedRecordStatus: 'current',
        expectedEligible: true,
        expectedGateReason: 'ELIGIBLE',
      },
    ];
    expect(matrix.length).toBeGreaterThan(0);

    for (const tc of matrix) {
      const body = makeV3PrBody({ result: tc.resultText });
      const prMeta = makePr({
        number: 78,
        baseSha: BASE_A,
        headSha: HEAD_1,
        user: { login: 'rymetry', type: 'User' },
        body,
      });

      const evaluation = evaluateVerificationRecords({
        pr: prMeta,
        comments: [],
      });
      const readiness = evaluateAutoDeployReadiness({
        pr: prMeta,
        evaluation,
        releaseContext: releaseCtx,
      });
      const guidePlan = planVerificationGuide({
        pr: prMeta,
        comments: [],
        evaluation,
        impact: baseImpact,
        releaseContext: releaseCtx,
      });
      const gateResult = evaluateNormalPrRelease({
        repoFullName,
        pr: {
          number: 78,
          body,
          createdAt: '2026-12-19T01:20:00Z',
          lastEditedAt: null,
          mergedAt: '2026-12-19T02:00:00Z',
          mergedBy: 'rymetry',
          mergeCommitSha: MERGE_SHA,
          firstParentSha: BASE_A,
          baseSha: BASE_A,
          headSha: HEAD_1,
          mergeTreeSha: HEAD_3,
          headTreeSha: HEAD_3,
          author: 'rymetry',
          editor: null,
          edits: [],
          editsTotalCount: 0,
          requiredCheckPassed: true,
        },
        evidenceContext: { commentsById: new Map(), runsById: new Map() },
        holdState: holdStateGate,
        liveState: liveStateGate,
        isAncestorFn,
        owners,
      });

      expect(evaluation.status, tc.resultText).toBe(tc.expectedRecordStatus);
      expect(evaluation.recordValid, tc.resultText).toBe(tc.expectedEligible);
      expect(readiness.eligible, tc.resultText).toBe(tc.expectedEligible);
      expect(guidePlan.kind, tc.resultText).toBe('create');
      if (guidePlan.kind !== 'create') throw new Error('expected create');
      if (tc.expectedEligible) {
        expect(guidePlan.body, tc.resultText).toContain(
          '| マージ後の自動配信見込み | 自動配信対象',
        );
      } else {
        expect(guidePlan.body, tc.resultText).not.toContain(
          '| マージ後の自動配信見込み | 自動配信対象',
        );
        expect(guidePlan.body, tc.resultText).toContain(
          '| マージ後の自動配信見込み | マージのみ',
        );
      }
      expect(gateResult.ok, tc.resultText).toBe(tc.expectedEligible);
      expect(gateResult.reason, tc.resultText).toBe(tc.expectedGateReason);
    }
  });

  it('shows 配信ゲート確認待ち (never 自動配信対象) with re-check guidance when cumulativeDiffStatus is behind, diverged, truncated, or error', () => {
    const body = [
      '### 差分検証メモ',
      '',
      '| 項目 | 内容 |',
      '| --- | --- |',
      `| 前回配信 SHA | \`${DEPLOYED_A}\` |`,
      `| base SHA | \`${BASE_A}\` |`,
      `| head SHA | \`${HEAD_1}\` |`,
      `| 保留解除基準 | \`${HOLD_EVENT_1}\` |`,
      '| 影響範囲と選定理由 | scripts/ |',
      '| 公開前必須結果 | 合格 |',
      '| 確認結果・証跡リンク | pnpm check 合格 |',
      '| 未検証の必須項目と理由 | なし（公開時必須の観点 18・X-14 はデプロイ後に確認） |',
      '| 公開前判定 | 公開可能 |',
    ].join('\n');
    const pr = {
      number: 78,
      audit: { ok: true, reason: 'UNEDITED_CREATED_AT' },
      requiredCheckPassed: true,
      baseRef: 'main',
      baseSha: BASE_A,
      headSha: HEAD_1,
      mergeCommitSha: MERGE_SHA,
      body,
      updatedAt: '2026-12-19T01:30:00Z',
      user: { login: 'rymetry', type: 'User' },
      repoFullName: 'rymetry/e2e-zero-to-hero',
    };
    const evaluation = evaluateVerificationRecords({
      pr,
      comments: [],
      prCommitShas: [HEAD_1],
    });
    expect(evaluation.status).toBe('current');

    for (const status of [
      'behind',
      'diverged',
      'truncated',
      'error',
    ] as const) {
      const releaseContext = {
        ...readyReleaseContext,
        repoFullName: 'rymetry/e2e-zero-to-hero',
        cumulativeDiffStatus: status,
        cumulativeDiffErrorMessage: `status=${status}`,
      };
      const readiness = evaluateAutoDeployReadiness({
        pr,
        evaluation,
        releaseContext,
      });
      expect(readiness.eligible, status).toBe(false);
      expect(readiness.label, status).toContain('配信ゲート確認待ち');
      expect(readiness.label, status).not.toContain('自動配信対象');
      if (status === 'behind' || status === 'diverged') {
        expect(readiness.label, status).toContain(
          'base ブランチを前回配信 SHA の子孫となる最新 main へ更新',
        );
      }

      const plan = planVerificationGuide({
        pr,
        comments: [],
        evaluation,
        impact: analyzeImpact({
          prFiles: [
            {
              status: 'modified',
              path: 'scripts/lib/release-shared.mjs',
              previousPath: null,
            },
          ],
          diffStatus: 'ok',
          chapterOrder: [],
          imageToChapters: {},
        }),
        releaseContext,
      });
      expect(plan.kind, status).toBe('create');
      if (plan.kind === 'create') {
        expect(plan.body, status).toContain('確認不能');
        expect(plan.body, status).toContain('配信ゲート確認待ち');
        expect(plan.body, status).not.toContain(
          '| マージ後の自動配信見込み | 自動配信対象',
        );
      }
    }
  });
});
