import {
  deriveLiveDeploymentState,
  matchesRecordedDeployment,
} from './deploy-gate.mjs';
import { evaluateGraphqlHoldIssue } from './release-hold.mjs';
import {
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  evaluateMemoForRelease,
  extractRealCfDeploymentMeta,
  inspectEvidenceCommentBody,
  isSha40,
  isTrustedOwner,
  parseCanonicalPrMemo,
  parseDeploymentPayload,
  stripVisibleMarkdownIgnoredRegions,
  validateCanonicalMemoContent,
  verifyEvidenceCommentBody,
} from './release-shared.mjs';

export {
  DEPLOY_RECORD_ENVIRONMENT,
  DEPLOY_RECORD_SCHEMA,
  verifyEvidenceCommentBody,
};

/**
 * @typedef {'公開保留中' | '公開可能' | '未取得'} ReleaseHoldState
 *
 * @typedef {{
 *   number: number,
 *   baseSha: string,
 *   headSha: string,
 *   baseRef?: string,
 *   audit?: { ok: boolean, reason: string, decisionEstablishedAt?: string },
 *   requiredCheckPassed?: boolean,
 *   mergeCandidateSha?: string | null,
 *   repoFullName?: string | null,
 *   user: { login: string, type?: string | null },
 *   authorAssociation?: string | null,
 *   body: string | null | undefined,
 * }} PullRequestMeta
 *
 * @typedef {{
 *   id: number,
 *   body: string | null | undefined,
 *   user: { login: string, type?: string | null } | null | undefined,
 *   authorAssociation?: string | null,
 *   author_association?: string | null,
 *   createdAt?: string | null,
 *   created_at?: string | null,
 *   updatedAt?: string | null,
 *   updated_at?: string | null,
 * }} PullRequestComment
 *
 * @typedef {{
 *   status: 'current' | 'baseline-pending' | 'stale-base' | 'stale-head' | 'missing' | 'invalid-format',
 *   parsedMemo: ReturnType<typeof parseCanonicalPrMemo>,
 *   hasComments: boolean,
 *   lastRecordedHeadSha: string | null,
 *   lastRecordedBaseSha: string | null,
 * }} RecordEvaluation
 *
 * @typedef {{
 *   status: string,
 *   path: string,
 *   previousPath?: string | null,
 * }} DiffEntry
 *
 * @typedef {{
 *   slug: string,
 *   label: string,
 * }} ChapterOrderEntry
 *
 * @typedef {'ok' | 'truncated' | 'error' | 'behind' | 'diverged' | 'not-applicable'} CumulativeDiffStatus
 *
 * @typedef {{
 *   prFiles: readonly DiffEntry[],
 *   sinceLastReviewFiles?: readonly DiffEntry[],
 *   undeployedCumulativeFiles?: readonly DiffEntry[],
 *   diffStatus: 'ok' | 'truncated' | 'error',
 *   diffErrorMessage?: string | null,
 *   cumulativeDiffStatus?: CumulativeDiffStatus,
 *   cumulativeDiffErrorMessage?: string | null,
 *   chapterOrder: readonly ChapterOrderEntry[],
 *   imageToChapters?: Readonly<Record<string, readonly string[]>>,
 * }} ImpactInput
 *
 * @typedef {{
 *   status: 'required' | 'not-applicable' | 'needs-confirmation',
 *   reason: string,
 *   paths: string[],
 * }} X04Assessment
 *
 * @typedef {{
 *   id: string,
 *   category: string,
 *   target: string,
 *   checks: string[],
 *   reason: string,
 *   paths: string[],
 *   needsConfirmation: boolean,
 * }} ImpactItem
 *
 * @typedef {{
 *   slug: string,
 *   label: string,
 *   prev: ChapterOrderEntry | null,
 *   next: ChapterOrderEntry | null,
 *   sources: string[],
 * }} ChapterImpact
 *
 * @typedef {{
 *   diffStatus: 'ok' | 'truncated' | 'error',
 *   diffIndeterminate: boolean,
 *   diffErrorMessage: string | null,
 *   touchedPaths: string[],
 *   sinceLastReviewPaths: string[],
 *   undeployedCumulativePaths: string[],
 *   baselineChecks: string[],
 *   x04: X04Assessment,
 *   chapters: ChapterImpact[],
 *   requiresUiVerification: boolean,
 *   items: ImpactItem[],
 *   unclassifiedPaths: string[],
 * }} ImpactAnalysis
 *
 * @typedef {{
 *   sha: string,
 *   subject: string,
 * }} UndeployedCommit
 *
 * @typedef {{
 *   number: number,
 *   title: string,
 *   authorLogin?: string | null,
 * }} UndeployedPullRequest
 *
 * @typedef {{
 *   holdState: ReleaseHoldState,
 *   holdIssueNumber?: number | null,
 *   holdEventId?: string | null,
 *   lastDeployedSha?: string | null,
 *   lastDeployedAt?: string | null,
 *   recordedAncestorOfLive?: boolean | null,
 *   recordedAncestryError?: string | null,
 *   undeployedCommits?: readonly UndeployedCommit[],
 *   undeployedPullRequests?: readonly UndeployedPullRequest[],
 *   cumulativeDiffStatus?: CumulativeDiffStatus,
 *   cumulativeDiffErrorMessage?: string | null,
 *   releaseOwners?: readonly string[],
 *   repoFullName?: string | null,
 *   holdFetchError?: string | null,
 *   deployFetchError?: string | null,
 *   unresolvedDeployment?: boolean,
 *   dependabotPolicy?: { eligible: boolean, reasonCode: string },
 *   autoMergeStatus?: { paused: boolean, reason: string },
 * }} ReleaseContext
 *
 * @typedef {{
 *   eligible: boolean,
 *   reasons: string[],
 *   label: string,
 * }} AutoDeployReadiness
 *
 * @typedef {{
 *   status: 'none' | 'verified' | 'invalid' | 'unverified',
 *   reasons: string[],
 * }} EvidenceVerificationResult
 *
 * @typedef {{
 *   id: number,
 *   authorLogin: string,
 * }} StandaloneOwnerHoldComment
 *
 * @typedef {import('./release-hold.mjs').GraphqlHoldIssue} GraphqlHoldIssue
 *
 * @typedef {{
 *   id: number,
 *   sha: string,
 *   environment: string,
 *   latestState: string | null,
 *   latestDescription?: string | null,
 *   latestStatusCreatedAt?: string | null,
 *   payload?: Record<string, unknown> | string | null,
 *   createdAt?: string | null,
 * }} ProductionReleaseDeploymentNode
 *
 * @typedef {{
 *   kind: 'create',
 *   body: string,
 * } | {
 *   kind: 'edit',
 *   commentId: number,
 *   body: string,
 *   deleteCommentIds?: number[],
 * } | {
 *   kind: 'consolidate',
 *   commentId: number,
 *   deleteCommentIds: number[],
 * } | {
 *   kind: 'noop',
 *   reason: 'stale-run' | 'unchanged',
 *   commentId?: number,
 * }} GuidePlan
 */

export const GUIDE_MARKER_PREFIX = '<!-- pr-verification:guide';
export const DEFAULT_BOT_LOGIN = 'github-actions[bot]';
export const COMMENT_BODY_LIMIT = 65536;

const BOT_COMMENT_PREFIXES = [GUIDE_MARKER_PREFIX, '<!-- post-deploy-check:'];

const BASELINE_PENDING = 'なし（基準登録後に再記入）';
const STANDALONE_HOLD_COMMENT_PATTERN =
  /(?:公開(?:前判定|可能(?:の判定)?|許可)?|配信|リリース|デプロイ)(?:を|は|の|に|から)?(?:一時|いったん|一旦)?(?:保留|取り?消|撤回|中止|停止|キャンセル|止め|取り?下げ|見送|見合わせ|しないで)|^取り?消/g;
const HOLD_REFERENCE_OR_NEGATION =
  /^(?:し?線|管理|(?:を|の|は|でしたが)?解除|の(?:手順|動作)|では|に?し?(?:ない|ません)|しなく|を取り?消)/;

const FRONTMATTER_BLOCK_PATTERN = /^---\n([\s\S]*?)\n---(?=\n|$)/;
const ASSET_CHAPTER_REF_PATTERN =
  /(?:src\/|\.\.?\/)assets\/chapters\/([A-Za-z0-9._/-]+)/g;

const COMMON_CONFIG_PATHS = new Set([
  '.node-version',
  'astro.config.mjs',
  'ec.config.mjs',
  'wrangler.jsonc',
  'src/content.config.ts',
  'biome.json',
  'vitest.config.ts',
  'mutator.config.ts',
  'mutator.accepted.json',
]);

const DOC_ROOT_PATHS = new Set([
  'AGENTS.md',
  'CONTRIBUTING.md',
  'README.md',
  'GLOSSARY.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
]);

/** @type {Readonly<Record<string, { id: string, target: string, checks: string[], reason: string, requiresUi: boolean }>>} */
const LIB_CONSUMER_RIPPLES = {
  'src/lib/progress-store.ts': {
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
  'src/lib/errors.ts': {
    id: 'lib-errors',
    target: 'エラーコード逆引き（`/errors/`）',
    checks: ['観点 05', 'X-05（ローカル画面操作）'],
    reason: '`src/lib/errors.ts` の変更に伴う `/errors/` ページへの波及',
    requiresUi: true,
  },
  'src/lib/search-controller.ts': {
    id: 'lib-search-controller',
    target: 'サイト内検索（`SearchModal.astro`）',
    checks: ['サイト内検索の動作確認', 'X-05（ローカル画面操作）'],
    reason: '`src/lib/search-controller.ts` の変更に伴う検索モーダルへの波及',
    requiresUi: true,
  },
  'src/lib/chapter-utils.ts': {
    id: 'lib-chapter-utils',
    target: 'カリキュラム一覧・学習経路',
    checks: ['観点 09（学習経路）', 'X-05（ローカル画面操作）'],
    reason: '`src/lib/chapter-utils.ts` の変更に伴う一覧・遷移への波及',
    requiresUi: true,
  },
  'src/lib/chapters.ts': {
    id: 'lib-chapters',
    target: 'カリキュラム一覧・学習経路',
    checks: ['観点 09（学習経路）', 'X-05（ローカル画面操作）'],
    reason: '`src/lib/chapters.ts` の変更に伴う一覧・遷移への波及',
    requiresUi: true,
  },
  'src/lib/release-lock.ts': {
    id: 'lib-release-lock',
    target: 'トップ・フッター版表示および基準リリース整合',
    checks: ['トップ・フッター版表示の確認', 'X-07・X-08（公式仕様準拠）'],
    reason: '`src/lib/release-lock.ts` の変更に伴う版表示とロック参照への波及',
    requiresUi: false,
  },
  'src/lib/solutions.ts': {
    id: 'lib-solutions',
    target: '解答例表示',
    checks: ['観点 10（解答例表示・参照整合）'],
    reason: '`src/lib/solutions.ts` の変更に伴う解答例読み込みへの波及',
    requiresUi: false,
  },
};

/** @type {ReadonlyArray<{ id: string, category: string, match: (path: string) => boolean, target: string, checks: (paths: string[]) => string[], reason: string, requiresUi?: boolean }>} */
const STATIC_IMPACT_RULES = [
  {
    id: 'ui-verification',
    category: 'ui',
    match: (path) =>
      /^(?:src\/(?:pages|components|layouts|styles)|public)\//.test(path),
    target: 'サイト UI・ページ・共通部品',
    checks: () => [
      'X-05・X-06（`verify-e2e-zero-to-hero` ローカル画面操作・キーボード操作・アクセシビリティ）',
    ],
    reason:
      'ページ・コンポーネント・レイアウト・スタイル・公開静的ファイルの変更・移動',
    requiresUi: true,
  },
  {
    id: 'tracking-deps',
    category: 'tracking',
    match: (path) =>
      path.startsWith('tracking/') ||
      path === 'package.json' ||
      path === 'pnpm-lock.yaml',
    target: '基準リリース・依存関係',
    checks: () => [
      '`pnpm release:diff` 採否判断',
      'X-07・X-08（公式仕様準拠確認）',
      '影響章の再検証',
    ],
    reason: '`tracking/`・`package.json`・`pnpm-lock.yaml` の変更',
  },
  {
    id: 'common-config',
    category: 'config',
    match: (path) =>
      COMMON_CONFIG_PATHS.has(path) ||
      /^tsconfig(?:\.[^/]+)?\.json$/.test(path),
    target: '共通設定・ビルド・検証設定',
    checks: (paths) => [
      '共通設定の波及確認',
      '過去の「対象外」の見直し',
      ...(paths.includes('.node-version')
        ? ['第 00 章を含む Node.js 要件前提の再評価']
        : []),
    ],
    reason: '共通設定ファイルの変更に伴う全体波及確認',
  },
  {
    id: 'skills-hooks',
    category: 'skills',
    match: (path) =>
      path.startsWith('.agents/') ||
      path.startsWith('.claude/') ||
      path.startsWith('.codex/') ||
      path.startsWith('.github/scripts/') ||
      path === 'scripts/sync-skills.mjs' ||
      path.startsWith('scripts/lib/skill-sync-manifest.'),
    target: 'スキル・hook 定義',
    checks: () => [
      '`bash .github/scripts/sync-skills.sh --check`',
      '`bash .agents/hooks/self-test.sh`',
      '`bash .github/scripts/test-pre-push.sh`',
      '相対リンク・`.claude/skills/` シンボリックリンク実在確認',
    ],
    reason: 'スキル・hook 関連ファイルの変更',
  },
  {
    id: 'docs',
    category: 'docs',
    match: (path) =>
      path.startsWith('docs/') ||
      DOC_ROOT_PATHS.has(path) ||
      path.startsWith('.github/ISSUE_TEMPLATE/'),
    target: '運用文書・ドキュメント',
    checks: () => [
      '相対リンク実在確認',
      '禁止表記の確認',
      '`docs/release-checklist.md` との整合確認',
    ],
    reason: 'ドキュメント・テンプレートの変更',
  },
  {
    id: 'workflows-scripts',
    category: 'workflows',
    match: (path) =>
      path.startsWith('.github/workflows/') ||
      path.startsWith('.github/scripts/') ||
      path === '.github/dependabot.yml' ||
      path.startsWith('tools/wrangler/') ||
      /^scripts\/[^/]+\.mjs$/.test(path),
    target: 'ワークフロー・運用スクリプト',
    checks: () => [
      '権限最小化の確認',
      '起動条件の確認',
      '運用手順との整合確認',
    ],
    reason: 'GitHub Actions ワークフロー・運用スクリプトの変更',
  },
];

/** @type {Readonly<Record<RecordEvaluation["status"], string>>} */
const STATUS_LABELS = {
  current: '有効な記録を確認済み',
  'baseline-pending': '記録あり（前回配信 SHA の記入待ち）',
  missing: '記録なし',
  'invalid-format': '書式の修正が必要',
  'stale-head': '追加 push 後の旧記録',
  'stale-base': 'base 更新に伴う最新候補の再確認待ち',
};

/** @param {string} text */
function normalizeNewlines(text) {
  return text.replace(/\r\n?/g, '\n');
}

/** @param {string} text */
function firstLine(text) {
  return normalizeNewlines(text).split('\n', 1)[0];
}

/** @param {string} rawPath */
function normalizeRepoPath(rawPath) {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** @param {string} text */
function hasBotPrefix(text) {
  const trimmed = text.trimStart();
  return BOT_COMMENT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/**
 * @param {{ authorLogin?: string | null, authorType?: string | null, body?: string | null }} source
 * @returns {boolean}
 */
export function isBotSource(source) {
  if (source.authorType === 'Bot') return true;
  const login = (source.authorLogin ?? '').trim().toLowerCase();
  if (login.endsWith('[bot]')) return true;
  return hasBotPrefix(source.body ?? '');
}

/**
 * PR 作成者が正規の Dependabot（`type === 'Bot'` かつ login が `dependabot[bot]` または `dependabot`）かを判定する。
 * @param {{ user?: { login?: string | null, type?: string | null } | null } | null | undefined} pr
 * @returns {boolean}
 */
export function isDependabotPr(pr) {
  if (pr?.user?.type !== 'Bot') return false;
  const login = (pr.user.login ?? '').trim().toLowerCase();
  return login === 'dependabot[bot]' || login === 'dependabot';
}

/**
 * 参照証跡コメント 1 件の作成者権限と本文妥当性を検証する。
 * @param {{
 *   commentId: number,
 *   authorLogin: string | null | undefined,
 *   body: string | null | undefined,
 *   releaseOwners?: readonly string[],
 * }} input
 * @returns {{ ok: true, reason: null } | { ok: false, unverified?: boolean, reason: string }}
 */
export function validateReferencedEvidenceComment({
  commentId,
  authorLogin,
  body,
  releaseOwners = [],
}) {
  const hasReleaseOwners =
    Array.isArray(releaseOwners) &&
    releaseOwners.some(
      (owner) => typeof owner === 'string' && owner.trim().length > 0,
    );
  if (hasReleaseOwners && !isTrustedOwner(authorLogin ?? '', releaseOwners)) {
    return {
      ok: false,
      reason: `参照コメント #issuecomment-${commentId} の作成者が許可オーナー外です (EVIDENCE_COMMENT_UNTRUSTED_AUTHOR)`,
    };
  }
  const bodyCheck = inspectEvidenceCommentBody(body);
  if (!bodyCheck.ok) {
    return {
      ok: false,
      reason:
        bodyCheck.reason === 'EVIDENCE_COMMENT_EMPTY'
          ? `参照コメント #issuecomment-${commentId} に可視本文がありません (EVIDENCE_COMMENT_EMPTY)`
          : 'diagnostic' in bodyCheck
            ? `参照コメント #issuecomment-${commentId} の ${bodyCheck.diagnostic} (${bodyCheck.reason})`
            : `参照コメント #issuecomment-${commentId} の列見出し（項目・内容または記入内容）と区切り行を確認し、同じ表に head SHA と公開前必須結果を記入してください。公開前判定を含める場合は公開可能に限ります (EVIDENCE_COMMENT_FAILED_OR_INVALIDATED)`,
    };
  }
  if (!hasReleaseOwners) {
    return {
      ok: false,
      unverified: true,
      reason:
        'RELEASE_OWNERS が未設定のため参照コメントの作成者を検証できませんでした',
    };
  }
  return { ok: true, reason: null };
}

/**
 * @param {{ pr: PullRequestMeta, comments: readonly PullRequestComment[] }} input
 * @returns {RecordEvaluation}
 */
export function evaluateVerificationRecords({ pr, comments }) {
  const parsedMemo = parseCanonicalPrMemo(
    pr.body ?? '',
    pr.repoFullName ?? '',
    pr.number,
  );
  const memo = parsedMemo.ok ? parsedMemo.memo : null;
  const result = {
    parsedMemo,
    hasComments: comments.some(
      (comment) =>
        !isBotSource({
          authorLogin: comment.user?.login,
          authorType: comment.user?.type,
          body: comment.body,
        }),
    ),
    lastRecordedHeadSha: memo && isSha40(memo.headSha) ? memo.headSha : null,
    lastRecordedBaseSha: memo && isSha40(memo.baseSha) ? memo.baseSha : null,
  };
  if (!parsedMemo.ok && parsedMemo.diagnostic)
    return { ...result, status: 'invalid-format' };
  if (
    !parsedMemo.ok ||
    !result.lastRecordedHeadSha ||
    !result.lastRecordedBaseSha
  ) {
    return { ...result, status: 'missing' };
  }
  if (result.lastRecordedHeadSha !== pr.headSha.trim().toLowerCase())
    return { ...result, status: 'stale-head' };
  if (result.lastRecordedBaseSha !== pr.baseSha.trim().toLowerCase())
    return { ...result, status: 'stale-base' };
  const content = validateCanonicalMemoContent(parsedMemo);
  if (!content.ok && content.reason === 'EVIDENCE_REFERENCE_INVALID')
    return { ...result, status: 'invalid-format' };
  const complete =
    (content.ok || content.reason === 'REQUIRED_RESULT_NOT_PASSED') &&
    ['合格', '不合格', '未検証'].includes(parsedMemo.memo.requiredResult) &&
    ['公開可能', '公開保留'].includes(parsedMemo.memo.decision) &&
    Boolean(parsedMemo.memo.holdEventId);
  if (!complete) return { ...result, status: 'missing' };
  const recorded = parsedMemo.memo.lastDeployedSha;
  if (recorded === BASELINE_PENDING || recorded === 'なし')
    return { ...result, status: 'baseline-pending' };
  return { ...result, status: isSha40(recorded) ? 'current' : 'missing' };
}

/** @param {import('./release-shared.mjs').ReviewRow[]} notes */
function findReviewLines(notes) {
  return notes
    .filter(
      ({ value, label }) =>
        label === '表の外' ||
        /例[:：]|未記入|\bTBD\b|<(?!https?:\/\/)[^<>]+>|赤のまま|失敗|未実施|失効|不合格|公開保留|未検証|未確認|\bfail(?:ed|ure|ures)?\b|exit\s+[1-9]/i.test(
          value,
        ),
    )
    .map(({ line, label }) => `PR 本文 ${line} 行目（${label}）`);
}

/** @param {string} frontmatter */
function parseFrontmatterFields(frontmatter) {
  /** @type {Record<string, string>} */
  const fields = {};
  for (const line of frontmatter.split('\n')) {
    const match = /^([A-Za-z]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    fields[match[1]] = match[2].trim().replace(/^["']|["']$/g, '');
  }
  return fields;
}

/**
 * @param {readonly { slug: string, content: string }[]} chapterFiles
 * @returns {{ chapterOrder: ChapterOrderEntry[], imageToChapters: Record<string, string[]> }}
 */
export function extractChapterMetadata(chapterFiles) {
  /** @type {Array<{ slug: string, label: string, order: number }>} */
  const parsedChapters = [];
  /** @type {Map<string, Set<string>>} */
  const assetRefs = new Map();

  for (const file of chapterFiles) {
    const frontmatterMatch = FRONTMATTER_BLOCK_PATTERN.exec(
      normalizeNewlines(file.content),
    );
    const fields = frontmatterMatch
      ? parseFrontmatterFields(frontmatterMatch[1])
      : {};

    const order =
      fields.order && /^-?\d+$/.test(fields.order)
        ? Number(fields.order)
        : Number.MAX_SAFE_INTEGER;
    const part = fields.part ?? '';
    const chapterNumber = fields.chapterNumber ?? '';

    let label = file.slug;
    if (part === 'setup') {
      label = '環境セットアップ';
    } else if (part === 'appendix' && chapterNumber) {
      label = `付録 ${chapterNumber}`;
    } else if (part === 'part-1' && chapterNumber) {
      label = `第 ${chapterNumber} 章`;
    }

    parsedChapters.push({ slug: file.slug, label, order });

    for (const match of file.content.matchAll(ASSET_CHAPTER_REF_PATTERN)) {
      const assetPath = `src/assets/chapters/${match[1]}`;
      let chapters = assetRefs.get(assetPath);
      if (!chapters) {
        chapters = new Set();
        assetRefs.set(assetPath, chapters);
      }
      chapters.add(file.slug);
    }
  }

  parsedChapters.sort((a, b) =>
    a.order !== b.order ? a.order - b.order : a.slug.localeCompare(b.slug),
  );

  /** @type {Record<string, string[]>} */
  const imageToChapters = {};
  for (const [assetPath, slugs] of [...assetRefs.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    imageToChapters[assetPath] = [...slugs].sort();
  }

  return {
    chapterOrder: parsedChapters.map(({ slug, label }) => ({ slug, label })),
    imageToChapters,
  };
}

/**
 * @param {readonly DiffEntry[]} entries
 * @returns {string[]}
 */
function collectTouchedPaths(entries) {
  /** @type {Set<string>} */
  const paths = new Set();
  for (const entry of entries) {
    if (entry.previousPath) {
      paths.add(normalizeRepoPath(entry.previousPath));
    }
    paths.add(normalizeRepoPath(entry.path));
  }
  return [...paths].sort();
}

/** @param {CumulativeDiffStatus | undefined} status */
function isCumulativeDiffIndeterminate(status) {
  return (
    status === 'truncated' ||
    status === 'error' ||
    status === 'behind' ||
    status === 'diverged'
  );
}

/**
 * @param {ImpactInput} input
 * @returns {ImpactAnalysis}
 */
export function analyzeImpact({
  prFiles,
  sinceLastReviewFiles = [],
  undeployedCumulativeFiles = [],
  diffStatus,
  diffErrorMessage = null,
  cumulativeDiffStatus = 'not-applicable',
  cumulativeDiffErrorMessage = null,
  chapterOrder,
  imageToChapters = {},
}) {
  const prDiffIndeterminate = diffStatus !== 'ok';
  const cumulativeDiffIndeterminate =
    isCumulativeDiffIndeterminate(cumulativeDiffStatus);
  const diffIndeterminate = prDiffIndeterminate || cumulativeDiffIndeterminate;
  const effectiveDiffErrorMessage =
    diffErrorMessage ??
    (cumulativeDiffIndeterminate ? cumulativeDiffErrorMessage : null);
  const sinceLastReviewPaths = collectTouchedPaths(sinceLastReviewFiles);
  const undeployedCumulativePaths = collectTouchedPaths(
    undeployedCumulativeFiles,
  );
  const touchedPaths = collectTouchedPaths([
    ...prFiles,
    ...sinceLastReviewFiles,
    ...undeployedCumulativeFiles,
  ]);

  const chapterIndexBySlug = new Map(
    chapterOrder.map((chapter, index) => [chapter.slug, index]),
  );

  /** @type {Map<string, Set<string>>} */
  const chapterSourcesBySlug = new Map();
  /** @param {string} slug @param {string} path */
  const addChapterSource = (slug, path) => {
    let sources = chapterSourcesBySlug.get(slug);
    if (!sources) {
      sources = new Set();
      chapterSourcesBySlug.set(slug, sources);
    }
    sources.add(path);
  };

  /** @type {string[]} */
  const chapterAssetPaths = [];
  /** @type {string[]} */
  const libPaths = [];
  const ruleBuckets = STATIC_IMPACT_RULES.map((rule) => ({
    rule,
    /** @type {string[]} */
    paths: [],
  }));
  /** @type {string[]} */
  const unclassifiedPaths = [];

  for (const path of touchedPaths) {
    let matchedAny = false;

    const chapterMatch = /^src\/content\/chapters\/([^/]+)\.mdx$/.exec(path);
    if (chapterMatch) {
      matchedAny = true;
      addChapterSource(chapterMatch[1], path);
    }

    const solutionMatch = /^solutions\/([^/]+)\//.exec(path);
    if (solutionMatch) {
      matchedAny = true;
      addChapterSource(solutionMatch[1], path);
    }

    if (path.startsWith('src/assets/chapters/')) {
      matchedAny = true;
      chapterAssetPaths.push(path);
    }

    if (path.startsWith('src/lib/') || path.startsWith('scripts/lib/')) {
      matchedAny = true;
      libPaths.push(path);
    }

    for (const bucket of ruleBuckets) {
      if (bucket.rule.match(path)) {
        matchedAny = true;
        bucket.paths.push(path);
      }
    }

    if (!matchedAny) {
      unclassifiedPaths.push(path);
    }
  }

  /** @type {X04Assessment} */
  let x04;
  if (prDiffIndeterminate) {
    x04 = {
      status: 'needs-confirmation',
      reason:
        diffStatus === 'truncated'
          ? '差分一覧が途中で打ち切られたため確認不能（要確認）。`src/lib/`・`scripts/lib/` の変更有無を手元の `git diff --name-status -M` で確認してください'
          : '差分一覧を取得できなかったため確認不能（要確認）。`src/lib/`・`scripts/lib/` の変更有無を手元の `git diff --name-status -M` で確認してください',
      paths: libPaths,
    };
  } else if (cumulativeDiffIndeterminate) {
    const cumulativeReasonByStatus = {
      behind:
        '比較元 base が前回配信 SHA より後方にあるため累積差分を確認不能（要確認）。`src/lib/`・`scripts/lib/` の変更有無を手元の `git diff --name-status -M` で確認してください',
      diverged:
        '前回配信 SHA と比較元 base の履歴が分岐しているため累積差分を確認不能（要確認）。`src/lib/`・`scripts/lib/` の変更有無を手元の `git diff --name-status -M` で確認してください',
      truncated:
        '未配信累積差分が途中で打ち切られたため確認不能（要確認）。`src/lib/`・`scripts/lib/` の変更有無を手元の `git diff --name-status -M` で確認してください',
      error:
        '未配信累積差分を取得できなかったため確認不能（要確認）。`src/lib/`・`scripts/lib/` の変更有無を手元の `git diff --name-status -M` で確認してください',
    };
    x04 = {
      status: 'needs-confirmation',
      reason:
        cumulativeReasonByStatus[
          /** @type {'behind' | 'diverged' | 'truncated' | 'error'} */ (
            cumulativeDiffStatus
          )
        ],
      paths: libPaths,
    };
  } else if (libPaths.length > 0) {
    x04 = {
      status: 'required',
      reason:
        '`src/lib/` または `scripts/lib/` に変更・移動があるため `pnpm mutate`（X-04）を実行する',
      paths: libPaths,
    };
  } else {
    x04 = {
      status: 'not-applicable',
      reason: '`src/lib/`・`scripts/lib/` の変更・移動なし（理由付き対象外）',
      paths: [],
    };
  }

  const baselineChecks = [
    'X-01（`pnpm check`）',
    'X-02（`pnpm test`）',
    'X-03（`pnpm build`）',
  ];

  /** @type {ImpactItem[]} */
  const items = [
    {
      id: 'baseline',
      category: 'baseline',
      target: 'リポジトリ全体（必須自動検査）',
      checks: baselineChecks,
      reason: 'すべての PR で必須',
      paths: [],
      needsConfirmation: false,
    },
    {
      id: 'x04',
      category: 'mutation',
      target: '変異テスト（X-04: `pnpm mutate`）',
      checks:
        x04.status === 'required'
          ? ['X-04（`pnpm mutate`）を実行']
          : x04.status === 'needs-confirmation'
            ? ['確認不能（要確認）']
            : ['対象外（理由を検証記録へ明記）'],
      reason: x04.reason,
      paths: x04.paths,
      needsConfirmation: x04.status === 'needs-confirmation',
    },
  ];

  /** @type {ChapterImpact[]} */
  const chapters = [];
  for (const [slug, sourceSet] of chapterSourcesBySlug) {
    const idx = chapterIndexBySlug.get(slug);
    const label = idx !== undefined ? chapterOrder[idx].label : slug;
    const prev = idx !== undefined && idx > 0 ? chapterOrder[idx - 1] : null;
    const next =
      idx !== undefined && idx < chapterOrder.length - 1
        ? chapterOrder[idx + 1]
        : null;
    const sources = [...sourceSet].sort();
    chapters.push({ slug, label, prev, next, sources });
  }
  chapters.sort((a, b) => {
    const idxA = chapterIndexBySlug.get(a.slug) ?? Number.MAX_SAFE_INTEGER;
    const idxB = chapterIndexBySlug.get(b.slug) ?? Number.MAX_SAFE_INTEGER;
    return idxA !== idxB ? idxA - idxB : a.slug.localeCompare(b.slug);
  });

  for (const chapter of chapters) {
    const adjacentLabels = [
      chapter.prev ? `前: ${chapter.prev.label}` : null,
      chapter.next ? `次: ${chapter.next.label}` : null,
    ].filter(Boolean);
    const checks = [
      `${chapter.label}（\`${chapter.slug}\`）の確認`,
      adjacentLabels.length > 0
        ? `前後章との接続（${adjacentLabels.join(' / ')}）`
        : '前後章との接続',
      '学習経路（観点 08・09）',
    ];
    if (chapter.sources.some((p) => p.startsWith('solutions/'))) {
      checks.push('解答例（観点 10）');
    }
    if (chapter.slug === 'setup') {
      checks.push('第 00 章（Node.js 要件前提）および過去の「対象外」の見直し');
    }
    items.push({
      id: `chapter:${chapter.slug}`,
      category: 'chapter',
      target: `${chapter.label}（\`${chapter.slug}\`）`,
      checks,
      reason: '章本文または解答例の変更・移動',
      paths: chapter.sources,
      needsConfirmation: false,
    });
  }

  let requiresUiVerification = false;

  if (chapterAssetPaths.length > 0) {
    requiresUiVerification = true;
    /** @type {Set<string>} */
    const matchedAssetChapters = new Set();
    /** @type {string[]} */
    const resolvedAssetPaths = [];
    /** @type {string[]} */
    const unresolvedAssetPaths = [];

    for (const assetPath of chapterAssetPaths) {
      const explicit = imageToChapters[assetPath];
      if (explicit && explicit.length > 0) {
        for (const slug of explicit) matchedAssetChapters.add(slug);
        resolvedAssetPaths.push(assetPath);
        continue;
      }
      const prefixMatch = /^src\/assets\/chapters\/([^/]+)\//.exec(assetPath);
      const fallbackSlugs = prefixMatch
        ? chapterOrder
            .filter(
              (chapter) =>
                chapter.slug === prefixMatch[1] ||
                chapter.slug.startsWith(`${prefixMatch[1]}-`),
            )
            .map((chapter) => chapter.slug)
        : [];
      if (fallbackSlugs.length > 0) {
        for (const slug of fallbackSlugs) matchedAssetChapters.add(slug);
        resolvedAssetPaths.push(assetPath);
      } else {
        unresolvedAssetPaths.push(assetPath);
      }
    }

    if (matchedAssetChapters.size > 0) {
      const chapterLabels = [...matchedAssetChapters].sort().map((slug) => {
        const idx = chapterIndexBySlug.get(slug);
        return idx !== undefined
          ? `${chapterOrder[idx].label}（\`${slug}\`）`
          : `\`${slug}\``;
      });
      items.push({
        id: 'chapter-assets',
        category: 'chapter-assets',
        target: `章画像参照元（${chapterLabels.join('・')}）`,
        checks: ['画像表示確認', 'X-05（ローカル画面操作）'],
        reason: '`src/assets/chapters/` の画像変更・移動',
        paths: resolvedAssetPaths,
        needsConfirmation: false,
      });
    }

    if (unresolvedAssetPaths.length > 0) {
      items.push({
        id: 'chapter-assets-unresolved',
        category: 'chapter-assets',
        target: '参照元の章が未特定の画像（要確認）',
        checks: [
          '参照元の章を特定して画像表示確認',
          'X-05（ローカル画面操作）',
        ],
        reason: '画像パスから参照元の章を自動特定できないため要確認',
        paths: unresolvedAssetPaths,
        needsConfirmation: true,
      });
    }
  }

  for (const path of libPaths) {
    const ripple = LIB_CONSUMER_RIPPLES[path];
    if (!ripple) continue;
    if (ripple.requiresUi) requiresUiVerification = true;
    items.push({
      id: ripple.id,
      category: 'lib-ripple',
      target: ripple.target,
      checks: [...ripple.checks],
      reason: ripple.reason,
      paths: [path],
      needsConfirmation: false,
    });
  }

  for (const { rule, paths } of ruleBuckets) {
    if (paths.length === 0) continue;
    if (rule.requiresUi) requiresUiVerification = true;
    items.push({
      id: rule.id,
      category: rule.category,
      target: rule.target,
      checks: rule.checks(paths),
      reason: rule.reason,
      paths,
      needsConfirmation: false,
    });
  }

  if (unclassifiedPaths.length > 0) {
    items.push({
      id: 'unclassified',
      category: 'unclassified',
      target: '未分類パス（要確認）',
      checks: ['影響範囲と再検証対象を手動で特定（無断で対象外にしない）'],
      reason: '影響範囲表の既定カテゴリに該当しないパスが含まれるため要確認',
      paths: unclassifiedPaths,
      needsConfirmation: true,
    });
  }

  return {
    diffStatus,
    diffIndeterminate,
    diffErrorMessage: effectiveDiffErrorMessage,
    touchedPaths,
    sinceLastReviewPaths,
    undeployedCumulativePaths,
    baselineChecks,
    x04,
    chapters,
    requiresUiVerification,
    items,
    unclassifiedPaths,
  };
}

/**
 * @param {readonly PullRequestComment[]} comments
 * @param {string} [botLogin]
 * @returns {PullRequestComment[]}
 */
export function findBotGuideComments(comments, botLogin = DEFAULT_BOT_LOGIN) {
  const expected = botLogin.toLowerCase();
  return comments
    .filter(
      (comment) =>
        typeof comment.body === 'string' &&
        (comment.user?.login ?? '').toLowerCase() === expected &&
        firstLine(comment.body).startsWith(GUIDE_MARKER_PREFIX),
    )
    .sort((a, b) => {
      const idA = Number.isFinite(a.id) ? a.id : Number.MAX_SAFE_INTEGER;
      const idB = Number.isFinite(b.id) ? b.id : Number.MAX_SAFE_INTEGER;
      return idA - idB;
    });
}

/** @param {string} text */
function escapeTableCell(text) {
  return text.replace(/\|/g, '\\|').replace(/\n/g, '<br>');
}

/**
 * @param {readonly string[]} paths
 * @param {number} [maxPaths]
 */
function formatPathList(paths, maxPaths = 5) {
  if (paths.length === 0) return '';
  const shown = paths.slice(0, maxPaths).map((path) => `\`${path}\``);
  const rest = paths.length - shown.length;
  return rest > 0 ? `${shown.join('、')} 他 ${rest} 件` : shown.join('、');
}

/**
 * GitHub Deployment の payload（オブジェクトまたは JSON 文字列）を解釈する。
 * @param {unknown} rawPayload
 * @returns {Record<string, unknown> | null}
 */
export function parseDeployRecordPayload(rawPayload) {
  return parseDeploymentPayload(rawPayload);
}

/**
 * DeploymentStatus の description（例: `v1 at=<iso> ver=<id> dep=<id>`）から
 * Cloudflare 実配信日時・Version ID・Deployment ID を抽出する。
 * @param {string | null | undefined} description
 * @returns {{ cfDeployedAt: string | null, cloudflareVersionId: string | null, cloudflareDeploymentId: string | null }}
 */
export function parseDeployStatusDescription(description) {
  const meta = extractRealCfDeploymentMeta({
    deployMode: null,
    latestDescription: description ?? null,
    payload: null,
  });
  return {
    cfDeployedAt: meta.cfDeployedAt,
    cloudflareVersionId: meta.cfVersionId,
    cloudflareDeploymentId: meta.cfDeploymentId,
  };
}

/** @param {ProductionReleaseDeploymentNode} dep */
export function toGuideDeploymentRecord(dep) {
  return {
    ...dep,
    databaseId: dep.id,
    payload: parseDeploymentPayload(dep.payload),
  };
}

/**
 * @param {readonly ProductionReleaseDeploymentNode[]} deployments
 */
export function deriveGuideDeploymentState(deployments) {
  return deriveLiveDeploymentState(deployments.map(toGuideDeploymentRecord));
}

/**
 * 固定の公開保留管理 Issue を共通判定で評価し、公開状態と最新の有効な ClosedEvent.id・解除時刻を返す。
 * 無効な close（非オーナー・自動 close・NOT_PLANNED・stateReason 欠損・不正な createdAt・
 * 末尾の破損 ClosedEvent 等）はすべて安全側で `公開保留中` とみなす。
 * @param {GraphqlHoldIssue | null | undefined} issue
 * @param {readonly string[]} releaseOwners
 * @param {{ expectedRepo?: string, expectedIssueNumber?: number }} [options]
 * @returns {{ holdState: ReleaseHoldState, holdEventId: string | null, holdReleasedAt: string | null, holdIssueNumber: number | null, holdFetchError: string | null }}
 */
export function evaluateHoldIssueState(issue, releaseOwners, options = {}) {
  const holdIssueNumber =
    issue &&
    Number.isInteger(issue.number) &&
    /** @type {number} */ (issue.number) > 0
      ? /** @type {number} */ (issue.number)
      : null;

  const expectedRepo = options?.expectedRepo ?? 'local/repo';
  const expectedIssueNumber =
    options?.expectedIssueNumber ?? issue?.number ?? null;

  const normalizedOwners = (Array.isArray(releaseOwners) ? releaseOwners : [])
    .filter((owner) => typeof owner === 'string')
    .map((owner) => owner.trim().toLowerCase())
    .filter(Boolean);

  const evaluated = evaluateGraphqlHoldIssue(
    issue ? { ...issue, repo: issue.repo ?? expectedRepo } : null,
    {
      expectedRepo,
      expectedIssueNumber: /** @type {number} */ (expectedIssueNumber),
      owners: releaseOwners,
    },
  );

  if (evaluated.kind === 'RELEASED') {
    return {
      holdState: '公開可能',
      holdEventId: evaluated.holdEventId,
      holdReleasedAt: evaluated.holdReleasedAt,
      holdIssueNumber,
      holdFetchError: null,
    };
  }

  if (evaluated.kind === 'OPEN') {
    return {
      holdState: '公開保留中',
      holdEventId: null,
      holdReleasedAt: null,
      holdIssueNumber,
      holdFetchError: null,
    };
  }

  if (evaluated.kind === 'INVALID_OR_UNAVAILABLE') {
    if (evaluated.reason === 'HOLD_ISSUE_UNAVAILABLE') {
      return {
        holdState: '未取得',
        holdEventId: null,
        holdReleasedAt: null,
        holdIssueNumber: null,
        holdFetchError: '公開保留管理 Issue を取得できませんでした',
      };
    }
    if (normalizedOwners.length === 0) {
      return {
        holdState: '未取得',
        holdEventId: null,
        holdReleasedAt: null,
        holdIssueNumber,
        holdFetchError: 'RELEASE_OWNERS が未設定のため検証できませんでした',
      };
    }
    return {
      holdState: '公開保留中',
      holdEventId: null,
      holdReleasedAt: null,
      holdIssueNumber,
      holdFetchError:
        '公開保留管理 Issue の作成者・番号・リポジトリが検証条件を満たさないため公開保留扱いです',
    };
  }

  return {
    holdState: '公開保留中',
    holdEventId: null,
    holdReleasedAt: null,
    holdIssueNumber,
    holdFetchError:
      '公開保留管理 Issue のクローズ状態または最新の ClosedEvent が信頼条件を満たさないため公開保留扱いです',
  };
}

/**
 * PR 本文に固定の公開保留管理 Issue を自動 close するキーワードが含まれていないか検出する。
 * @param {string | null | undefined} prBody
 * @param {number | null | undefined} holdIssueNumber
 * @returns {string[]}
 */
export function detectHoldIssueClosingKeywords(prBody, holdIssueNumber) {
  if (
    typeof prBody !== 'string' ||
    !prBody.trim() ||
    !Number.isInteger(holdIssueNumber) ||
    /** @type {number} */ (holdIssueNumber) <= 0
  ) {
    return [];
  }

  const cleaned = stripVisibleMarkdownIgnoredRegions(prBody);
  const pattern = new RegExp(
    `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s*(?:(?:[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+)?#${holdIssueNumber}|https?:\\/\\/github\\.com\\/[A-Za-z0-9_.-]+\\/[A-Za-z0-9_.-]+\\/issues\\/${holdIssueNumber})(?!\\d)`,
    'gi',
  );
  /** @type {string[]} */
  const matches = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const match of cleaned.matchAll(pattern)) {
    const value = match[0].trim();
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push(value);
  }
  return matches;
}

/**
 * PR 本文の `公開前判定` が `公開可能` のまま、オーナーが単独コメントで
 * 「公開保留」または「取消」を投稿していないか検出する。
 * @param {{
 *   comments: readonly PullRequestComment[],
 *   prBodyDecision: string | null,
 *   releaseOwners?: readonly string[],
 * }} input
 * @returns {StandaloneOwnerHoldComment[]}
 */
export function findStandaloneOwnerHoldComments({
  comments,
  prBodyDecision,
  releaseOwners = [],
}) {
  if (prBodyDecision !== '公開可能') return [];

  const hasConfiguredOwners = releaseOwners.some(
    (login) => typeof login === 'string' && login.trim().length > 0,
  );

  /** @type {StandaloneOwnerHoldComment[]} */
  const matches = [];
  for (const comment of comments) {
    const body = comment.body ?? '';
    if (!body.trim()) continue;
    const authorLogin = (comment.user?.login ?? '').trim();
    if (
      isBotSource({
        authorLogin,
        authorType: comment.user?.type,
        body,
      })
    ) {
      continue;
    }

    const assoc = comment.authorAssociation ?? comment.author_association;
    const isOwner = hasConfiguredOwners
      ? isTrustedOwner(authorLogin, releaseOwners)
      : assoc === 'OWNER';
    if (!isOwner) continue;

    const cleaned = stripVisibleMarkdownIgnoredRegions(body);
    // 証跡表の「未検証の理由」などに含まれる説明は、単独の停止依頼と区別する。
    const evidence =
      /^\s*\|\s*head SHA\s*\|/m.test(cleaned) &&
      /^\s*\|\s*公開前必須結果\s*\|/m.test(cleaned);
    const requested = cleaned.split('\n').some((line) => {
      const text = line.trim();
      if (text.startsWith('>')) return false;
      if (
        evidence &&
        text.startsWith('|') &&
        !/^\|\s*公開前判定\s*\|/.test(text)
      )
        return false;
      const plain = text.replace(/[\s*`_~]/g, '');
      for (const match of plain.matchAll(STANDALONE_HOLD_COMMENT_PATTERN)) {
        const rest = plain.slice(match.index + match[0].length);
        if (!HOLD_REFERENCE_OR_NEGATION.test(rest)) return true;
      }
      return false;
    });
    if (!requested) continue;

    matches.push({ id: comment.id, authorLogin });
  }
  return matches;
}

/**
 * マージ後の自動配信見込み（v3 PR 本文正本モデル）をプレビュー判定する。
 * `release-shared.mjs` の正本パーサ・内容検証を使って `deploy-gate.mjs` と同一の可否判定を行う。
 * @param {{
 *   pr: Pick<PullRequestMeta, 'baseSha' | 'headSha' | 'baseRef' | 'audit' | 'requiredCheckPassed'> & { body?: string | null, repoFullName?: string | null, user?: { login?: string | null, type?: string | null } },
 *   evaluation: RecordEvaluation,
 *   releaseContext: ReleaseContext,
 *   repoFullName?: string | null,
 *   prAuthor?: string | null,
 *   evidenceVerification?: EvidenceVerificationResult | null,
 * }} input
 * @returns {AutoDeployReadiness}
 */
export function evaluateAutoDeployReadiness({
  pr,
  evaluation,
  releaseContext,
  repoFullName,
  prAuthor,
  evidenceVerification = null,
}) {
  if (pr.baseRef !== 'main') {
    const reason = 'main 向けの PR が自動配信対象です';
    return {
      eligible: false,
      reasons: [reason],
      label: `マージのみ（理由: ${reason}）`,
    };
  }
  if (isDependabotPr(pr)) {
    const policy = releaseContext.dependabotPolicy;
    if (!policy?.eligible) {
      const reason = policy
        ? `手動確認が必要です（${policy.reasonCode}）`
        : '対象依存かどうかを Dependabot Auto-Merge で確認してください';
      return {
        eligible: false,
        reasons: [reason],
        label: `Dependabot 更新の確認待ち（${reason}）`,
      };
    }
    if (releaseContext.holdState === '公開保留中') {
      const reason = '公開保留中のため本番配信は停止しています';
      return {
        eligible: false,
        reasons: [reason],
        label: reason,
      };
    }
    if (releaseContext.holdState === '公開可能') {
      return {
        eligible: false,
        reasons: [
          'Dependabot PR のため通常 PR の差分検証メモは不要です（公開可能状態かつ保留解除後の自動マージ対象依存のみの連続更新で、必須 CI 成功・未配信の通常変更なしの場合に自動配信対象）',
        ],
        label:
          'Dependabot 自動配信条件に依存（公開可能状態・対象依存のみ・必須 CI 成功時に自動配信対象。通常 PR の差分検証メモ記入は不要）',
      };
    }
    const reason =
      '公開保留状態が未取得（Dependabot 自動配信の可否はマージ後の配信ゲートで判定されます）';
    return {
      eligible: false,
      reasons: [reason],
      label: `配信ゲート判定待ち（${reason}）`,
    };
  }

  /** @type {string[]} */
  const reasons = [];
  let onlyPendingEvidenceVerification = true;
  /** @param {string} reason */
  const pushHardReason = (reason) => {
    onlyPendingEvidenceVerification = false;
    reasons.push(reason);
  };

  const isBotPr = Boolean(
    pr.user &&
      isBotSource({
        authorLogin: pr.user.login,
        authorType: pr.user.type,
        body: '',
      }),
  );
  if (isBotPr) {
    pushHardReason('Bot 作成 PR のため自動配信対象外');
  }

  const effectivePrAuthor =
    prAuthor !== undefined ? prAuthor : (pr.user?.login ?? null);
  if (
    !isBotPr &&
    !isTrustedOwner(effectivePrAuthor, releaseContext.releaseOwners)
  ) {
    pushHardReason(
      'PR 作成者が RELEASE_OWNERS に含まれないため自動配信対象外（UNTRUSTED_PR_AUTHOR）',
    );
  }

  const expectedHoldEventId =
    typeof releaseContext.holdEventId === 'string'
      ? releaseContext.holdEventId.trim()
      : '';
  if (releaseContext.holdState === '公開保留中') {
    pushHardReason('固定管理 Issue により公開保留中');
  } else if (releaseContext.holdState === '公開可能') {
    if (expectedHoldEventId.length === 0) {
      pushHardReason(
        '保留解除基準（ClosedEvent.id）が未取得のため自動配信対象外',
      );
    }
  } else {
    pushHardReason('公開保留状態が未取得');
  }

  const liveDeployed = releaseContext.lastDeployedSha
    ? releaseContext.lastDeployedSha.trim().toLowerCase()
    : null;
  if (releaseContext.deployFetchError) {
    pushHardReason('本番配信履歴が未取得');
  } else if (!liveDeployed) {
    pushHardReason(
      '本番配信の基準（前回配信 SHA）が未登録のため自動配信対象外（BASELINE_NOT_ESTABLISHED: 基準登録後に再記入してください）',
    );
  }

  if (releaseContext.unresolvedDeployment) {
    pushHardReason(
      '未確定の本番配信記録あり（UNRESOLVED_IN_FLIGHT_DEPLOYMENT）',
    );
  }

  const resolvedRepo = (
    repoFullName ??
    releaseContext.repoFullName ??
    pr.repoFullName ??
    ''
  ).trim();
  if (!resolvedRepo) {
    pushHardReason('リポジトリ名を解決できませんでした');
  }
  const { parsedMemo } = evaluation;
  const decisionCheck = evaluateMemoForRelease(parsedMemo, {
    headSha: pr.headSha.trim().toLowerCase(),
    baseSha: pr.baseSha.trim().toLowerCase(),
    holdEventId: expectedHoldEventId,
  });
  const memoReasons = {
    EMPTY_PR_BODY: evaluation.hasComments
      ? 'PR 本文の ### 差分検証メモに有効な記録がない（コメントのみでは自動配信対象外）'
      : 'PR 本文の ### 差分検証メモに有効な記録がない',
    MISSING_MEMO_SECTION: evaluation.hasComments
      ? 'PR 本文の ### 差分検証メモに有効な記録がない（コメントのみでは自動配信対象外）'
      : 'PR 本文の ### 差分検証メモに有効な記録がない',
    PR_DECISION_HOLD: 'PR 本文の公開前判定が「公開保留」',
    PR_DECISION_NOT_RELEASABLE:
      'PR 本文の公開前判定には「公開可能」か「公開保留」を記入してください',
    HOLD_EVENT_ID_MISMATCH:
      'PR 本文の保留解除基準が最新の ClosedEvent.id と一致しない',
    RECORDED_HEAD_SHA_MISMATCH:
      'PR 本文の base SHA または head SHA が最新の 40 桁 SHA と一致しない',
    RECORDED_BASE_SHA_MISMATCH:
      'PR 本文の base SHA または head SHA が最新の 40 桁 SHA と一致しない',
    RECORDED_LAST_DEPLOYED_SHA_INVALID:
      'PR 本文の前回配信 SHA が最新の本番配信 SHA（40 桁）と一致しない',
    IMPACT_SUMMARY_MISSING: '影響範囲と選定理由が記入されていない',
    EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE:
      '確認結果・証跡リンクに同一リポジトリ以外の URL が含まれている（外部参考リンクは ## 参考 等の別セクションへ記載してください）',
    EVIDENCE_MISSING:
      '確認結果・証跡リンクに検証結果の要約または参照を記入してください',
    EVIDENCE_REFERENCE_INVALID:
      '確認結果・証跡リンクには検証結果の要約、同じ PR の証跡コメント（`#issuecomment-<id>` または URL）、同一リポジトリの許可された Actions run の URL が使えます。`#数字` は Issue 参照になるため、観点番号は「観点 3」のように書いてください。リンク先は同じ欄に直接記入し、その他のリンクはメモ外の `## 参考` に移してください',
    UNVERIFIED_FIELD_MISSING: '未検証の必須項目と理由が未記入',
    REQUIRED_RESULT_NOT_PASSED: '公開前必須結果が「合格」ではない',
  };
  if (
    !decisionCheck.ok &&
    !(
      decisionCheck.reason === 'HOLD_EVENT_ID_MISMATCH' &&
      releaseContext.holdState !== '公開可能'
    )
  ) {
    pushHardReason(
      (!parsedMemo.ok ? parsedMemo.diagnostic : undefined) ??
        memoReasons[decisionCheck.reason] ??
        `PR 本文の差分検証メモが公開条件を満たしていない（${decisionCheck.reason}）`,
    );
  }
  if (parsedMemo.ok) {
    const { memo } = parsedMemo;
    if (memo.evidenceRefs.length > 0) {
      if (!evidenceVerification || evidenceVerification.status === 'none') {
        reasons.push(
          '参照証跡（コメント / Actions run）が未照合のためマージ後の配信ゲートで最終確認されます',
        );
      } else if (evidenceVerification.status === 'invalid') {
        const invalidReasons =
          evidenceVerification.reasons.length > 0
            ? evidenceVerification.reasons
            : ['参照証跡（コメント / Actions run）が有効条件を満たしていない'];
        for (const reason of invalidReasons) {
          pushHardReason(reason);
        }
      } else if (evidenceVerification.status === 'unverified') {
        const unverifiedReasons =
          evidenceVerification.reasons.length > 0
            ? evidenceVerification.reasons
            : [
                '参照証跡（コメント / Actions run）が未照合のためマージ後の配信ゲートで最終確認されます',
              ];
        reasons.push(...unverifiedReasons);
      }
    }

    if (
      !releaseContext.deployFetchError &&
      liveDeployed &&
      isSha40(memo.lastDeployedSha)
    ) {
      const match = matchesRecordedDeployment({
        recordedSha: memo.lastDeployedSha,
        liveSha: liveDeployed,
        baseSha: pr.baseSha.trim().toLowerCase(),
        liveDeployedAt: releaseContext.lastDeployedAt,
        decisionEstablishedAt: pr.audit?.ok
          ? pr.audit.decisionEstablishedAt
          : undefined,
        isAncestorFn: (ancestor, descendant) => {
          if (ancestor !== liveDeployed)
            return releaseContext.recordedAncestorOfLive ?? null;
          if (
            ancestor === descendant ||
            releaseContext.cumulativeDiffStatus === 'ok'
          )
            return true;
          return null;
        },
      });
      const mismatch =
        'PR 本文の前回配信 SHA が最新の本番配信 SHA（40 桁）と一致しない';
      if (match === false) pushHardReason(mismatch);
      if (match === null) {
        const detail = releaseContext.recordedAncestryError;
        reasons.push(
          `${mismatch}ため、並行配信の時刻と祖先関係の確認待ちです${detail ? `（${detail}）` : ''}`,
        );
      }
    }
  }

  if (
    onlyPendingEvidenceVerification ||
    pr.audit?.reason.startsWith('AUDIT_UNAVAILABLE')
  ) {
    if (pr.audit?.ok !== true) {
      const auditReason = pr.audit?.reason ?? 'AUDIT_UNAVAILABLE';
      const reason =
        auditReason === 'AMBIGUOUS_DECISION_HISTORY'
          ? '過去の版で公開前判定を特定できません。「公開保留」で一度保存し、解除後に再検証してから「公開可能」に更新してください（AMBIGUOUS_DECISION_HISTORY）'
          : `PR 本文の編集履歴・判定時刻を確認できません（${auditReason}）`;
      if (auditReason.startsWith('AUDIT_UNAVAILABLE')) {
        reasons.push(reason);
      } else {
        pushHardReason(reason);
      }
    }
    if (pr.requiredCheckPassed !== true) {
      reasons.push(
        '最新 head の必須 CI 成功を確認できません（REQUIRED_CI_CHECK_NOT_PASSED）',
      );
    }
  }

  if (
    !releaseContext.deployFetchError &&
    liveDeployed &&
    liveDeployed.toLowerCase() !== pr.baseSha.trim().toLowerCase() &&
    isCumulativeDiffIndeterminate(releaseContext.cumulativeDiffStatus)
  ) {
    if (
      releaseContext.cumulativeDiffStatus === 'behind' ||
      releaseContext.cumulativeDiffStatus === 'diverged'
    ) {
      const detail = releaseContext.cumulativeDiffErrorMessage
        ? `${releaseContext.cumulativeDiffErrorMessage}。`
        : '';
      reasons.push(
        `未配信の累積差分に祖先関係の問題があるため配信ゲート確認待ちです（${detail}base ブランチを前回配信 SHA の子孫となる最新 main へ更新し、差分検証メモを再確認してください）`,
      );
    } else {
      const detail = releaseContext.cumulativeDiffErrorMessage
        ? `（${releaseContext.cumulativeDiffErrorMessage}）`
        : '';
      reasons.push(
        `未配信の累積差分を確認不能のため配信ゲート確認待ちです${detail}。差分範囲を再確認してください`,
      );
    }
  }

  if (reasons.length === 0) {
    return {
      eligible: true,
      reasons: [],
      label: '自動配信対象（マージ後に本番配信ワークフローの対象になります）',
    };
  }

  if (onlyPendingEvidenceVerification) {
    return {
      eligible: false,
      reasons,
      label: `配信ゲート確認待ち（理由: ${reasons.join(' / ')}）`,
    };
  }

  return {
    eligible: false,
    reasons,
    label: `マージのみ（理由: ${reasons.join(' / ')}）`,
  };
}

/**
 * PR 本文へそのまま貼り付けられる `### 差分検証メモ` ひな形（最新 40 桁 SHA・保留解除基準を記入済み）を生成する。
 * @param {{
 *   pr: Pick<PullRequestMeta, 'baseSha' | 'headSha'>,
 *   releaseContext: ReleaseContext,
 * }} input
 * @returns {string}
 */
function renderPrTemplateSnippet({ pr, releaseContext }) {
  const prevDeployCell = releaseContext.lastDeployedSha
    ? `\`${releaseContext.lastDeployedSha}\``
    : releaseContext.deployFetchError
      ? '未取得'
      : BASELINE_PENDING;

  const baselineNote =
    !releaseContext.lastDeployedSha && !releaseContext.deployFetchError
      ? [
          '',
          '> 注意: 本番配信の基準（前回配信 SHA）が未登録のため、このままでは自動配信の対象になりません。初回基準登録（`seed-baseline`）後に最新の 40 桁 SHA を `前回配信 SHA` へ再記入してください。',
        ]
      : [];

  let holdRefCell = '未取得';
  if (releaseContext.holdState === '公開保留中') {
    holdRefCell = '公開保留中';
  } else if (releaseContext.holdState === '公開可能') {
    holdRefCell = releaseContext.holdEventId
      ? `\`${releaseContext.holdEventId}\``
      : 'なし';
  }

  return [
    '<details>',
    '<summary>PR 本文に貼り付けられる <code>### 差分検証メモ</code> ひな形（最新 40 桁 SHA・保留解除基準を記入済み）</summary>',
    '',
    '```markdown',
    '### 差分検証メモ',
    '',
    '| 項目 | 内容 |',
    '| --- | --- |',
    `| 前回配信 SHA | ${prevDeployCell} |`,
    `| base SHA | \`${pr.baseSha}\` |`,
    `| head SHA | \`${pr.headSha}\` |`,
    `| 保留解除基準 | ${holdRefCell} |`,
    '| 影響範囲と選定理由 | <変更箇所、影響する章・機能・経路と選定理由> |',
    '| 公開前必須結果 | <合格 / 不合格 / 未検証> |',
    '| 確認結果・証跡リンク | <実施した確認結果と証跡要約または証跡リンク> |',
    '| 未検証の必須項目と理由 | なし（公開時必須の観点 18・X-14 はデプロイ後に確認） |',
    '| 公開前判定 | <公開可能 / 公開保留> |',
    '```',
    ...baselineNote,
    '',
    '</details>',
  ].join('\n');
}

/** @param {ReleaseContext['autoMergeStatus']} status */
function autoMergeLabel(status) {
  switch (status?.reason) {
    case 'ACTIVE':
      return '有効';
    case 'ACTIVE_WORKFLOW_FALLBACK':
      return '有効（停止変数は起動時に確認）';
    case 'WORKFLOW_DISABLED':
      return '停止中（ワークフローが無効）';
    case 'ENV_PAUSED':
    case 'LIVE_VAR_PAUSED':
      return '停止中（停止変数を設定済み）';
    default:
      return '確認不能';
  }
}

/**
 * @param {{
 *   pr: Pick<PullRequestMeta, 'number' | 'baseSha' | 'headSha' | 'mergeCandidateSha' | 'baseRef' | 'audit' | 'requiredCheckPassed'> & { body?: string | null, user?: { login?: string | null, type?: string | null } },
 *   evaluation: RecordEvaluation,
 *   impact: ImpactAnalysis,
 *   comments?: readonly PullRequestComment[],
 *   releaseContext?: ReleaseContext | null,
 *   prAuthor?: string | null,
 *   evidenceVerification?: EvidenceVerificationResult | null,
 * }} input
 * @returns {string}
 */
export function renderVerificationGuide({
  pr,
  evaluation,
  impact,
  comments = [],
  releaseContext = null,
  prAuthor,
  evidenceVerification = null,
}) {
  const markerPayload = JSON.stringify({
    version: 1,
    pr: pr.number,
    baseSha: pr.baseSha.toLowerCase(),
    headSha: pr.headSha.toLowerCase(),
    status: evaluation.status,
  });
  const marker = `${GUIDE_MARKER_PREFIX} ${markerPayload} -->`;
  const isDependabot = isDependabotPr(pr);
  const historyAction =
    evaluation.status === 'current' && !isDependabot && pr.audit?.ok === false
      ? {
          AMBIGUOUS_DECISION_HISTORY:
            '過去の版で公開判定を特定できません。正しい表で「公開保留」を保存し、解除後に再検証してから「公開可能」に更新してください。',
          UNPROVABLE_EDIT_HISTORY:
            '本文と全編集履歴を再取得してください。履歴の欠損や取得上限で確認できない場合は、新しい PR で差分を再検証してください。',
        }[pr.audit.reason]
      : undefined;
  const statusLabel = historyAction
    ? '公開判定の再確認が必要'
    : isDependabot && evaluation.status === 'missing'
      ? 'Dependabot の依存更新'
      : STATUS_LABELS[evaluation.status];

  const statusRows = [
    '| 項目 | 状態 |',
    '| --- | --- |',
    `| 記録状態 | ${statusLabel} |`,
    `| 比較元 SHA（base） | \`${pr.baseSha}\` |`,
    `| 対象 SHA（head） | \`${pr.headSha}\` |`,
    `| 統合候補 SHA | ${pr.mergeCandidateSha ? `\`${pr.mergeCandidateSha}\`` : '未生成（GitHub 側の統合候補確認待ち）'} |`,
  ];

  const memo = evaluation.parsedMemo.ok ? evaluation.parsedMemo.memo : null;
  if (
    (evaluation.status === 'current' ||
      evaluation.status === 'baseline-pending') &&
    memo
  ) {
    statusRows.push(
      '| 確認した記録 | PR 本文 |',
      `| 公開前必須結果 | ${memo.requiredResult} |`,
    );
  } else if (
    evaluation.status === 'stale-head' ||
    evaluation.status === 'stale-base'
  ) {
    statusRows.push(
      `| 前回の記録 | PR 本文（base: \`${evaluation.lastRecordedBaseSha}\` / head: \`${evaluation.lastRecordedHeadSha}\`） |`,
    );
  }
  /** @type {string[]} */
  const blocks = [
    `${marker}\n### PR 差分検証ガイド（${statusLabel}）`,
    statusRows.join('\n'),
  ];

  if (evaluation.parsedMemo.ok) {
    const warnings = findReviewLines(evaluation.parsedMemo.notes);
    if (warnings.length > 0) {
      blocks.push(
        `> **記録の確認**　${warnings.join('、')} の説明と集計を照合してください。必須項目の不合格・未検証は \`公開前必須結果\` に反映し、公開を取り消すときは \`公開前判定\` を \`公開保留\` に変更してください。自由文は自動配信の判定に使いません。`,
      );
    }
  }
  if (releaseContext) {
    const closingMatches = detectHoldIssueClosingKeywords(
      pr.body,
      releaseContext.holdIssueNumber,
    );
    if (closingMatches.length > 0 && releaseContext.holdIssueNumber) {
      const matchedList = closingMatches.map((m) => `\`${m}\``).join('、');
      blocks.push(
        `> **警告**: PR 本文に公開保留管理 Issue \`#${releaseContext.holdIssueNumber}\` への自動クローズキーワード（${matchedList}）が含まれています。このままマージすると公開保留管理 Issue が意図せず close され公開保留が解除される恐れがあるため、自動クローズキーワードを削除してください。`,
      );
    }

    const standaloneHoldComments = findStandaloneOwnerHoldComments({
      comments,
      prBodyDecision: memo?.decision ?? null,
      releaseOwners: releaseContext.releaseOwners,
    });
    if (standaloneHoldComments.length > 0) {
      const refs = standaloneHoldComments
        .map((item) =>
          item.authorLogin
            ? `コメント #${item.id}（${item.authorLogin}）`
            : `コメント #${item.id}`,
        )
        .join('、');
      const holdIssueRef = releaseContext.holdIssueNumber
        ? `（#${releaseContext.holdIssueNumber}）`
        : '';
      blocks.push(
        `> **注意（単独コメントでは自動配信は取り消されません）**: オーナーによる単独コメント（${refs}）に公開の保留や配信停止に関する記述がありますが、PR 本文の \`### 差分検証メモ\` にある \`公開前判定\` は依然として \`公開可能\` のままです。単独コメントは自動配信の正式な取消になりません。マージ前にこの PR の自動配信を止めるには PR 本文の \`### 差分検証メモ\` の \`公開前判定\` を \`公開保留\` へ更新してください。全体の配信停止やマージ後の停止には固定の公開保留管理 Issue${holdIssueRef} を reopen してください。`,
      );
    }

    const readiness = evaluateAutoDeployReadiness({
      pr,
      evaluation,
      releaseContext,
      prAuthor: prAuthor !== undefined ? prAuthor : (pr.user?.login ?? null),
      evidenceVerification,
    });

    const holdIssueTag = releaseContext.holdIssueNumber
      ? `（#${releaseContext.holdIssueNumber}）`
      : '';
    const holdStateText = releaseContext.holdFetchError
      ? `${releaseContext.holdState}${holdIssueTag}（${releaseContext.holdFetchError}）`
      : `${releaseContext.holdState}${holdIssueTag}`;

    const lastDeployText = releaseContext.lastDeployedSha
      ? releaseContext.lastDeployedAt
        ? `\`${releaseContext.lastDeployedSha}\`（${releaseContext.lastDeployedAt}）`
        : `\`${releaseContext.lastDeployedSha}\``
      : releaseContext.deployFetchError
        ? `未取得（${releaseContext.deployFetchError}）`
        : 'なし（初回配信前または未登録）';

    let holdEventText = '未取得';
    if (releaseContext.holdState === '公開保留中') {
      holdEventText = '公開保留中（解除後に確定）';
    } else if (releaseContext.holdState === '公開可能') {
      holdEventText = releaseContext.holdEventId
        ? `\`${releaseContext.holdEventId}\``
        : 'なし（履歴なし）';
    }

    const undeployedCommits = releaseContext.undeployedCommits ?? [];
    const undeployedPrs = releaseContext.undeployedPullRequests ?? [];
    let undeployedSummary = '基準なし（初回配信前または未取得）';
    if (releaseContext.lastDeployedSha) {
      if (
        releaseContext.lastDeployedSha.toLowerCase() ===
        pr.baseSha.toLowerCase()
      ) {
        undeployedSummary = 'なし（base SHA は前回配信 SHA と一致）';
      } else if (
        isCumulativeDiffIndeterminate(releaseContext.cumulativeDiffStatus)
      ) {
        undeployedSummary = releaseContext.cumulativeDiffErrorMessage
          ? `確認不能（要確認: ${releaseContext.cumulativeDiffErrorMessage}）`
          : '確認不能（要確認）';
      } else {
        undeployedSummary = `${undeployedCommits.length} コミット / ${undeployedPrs.length} PR`;
      }
    }

    const releaseRows = [
      '| 項目 | 値 |',
      '| --- | --- |',
      `| 現在の公開状態 | ${escapeTableCell(holdStateText)} |`,
      `| 前回配信 SHA（本番） | ${escapeTableCell(lastDeployText)} |`,
      `| 最新の保留解除基準（ClosedEvent.id） | ${escapeTableCell(holdEventText)} |`,
      `| 未配信の累積範囲（前回配信..base） | ${escapeTableCell(undeployedSummary)} |`,
      `| マージ後の自動配信見込み | ${escapeTableCell(readiness.label)} |`,
    ];

    if (isDependabot) {
      releaseRows.push(
        `| Dependabot 自動マージ設定 | ${autoMergeLabel(releaseContext.autoMergeStatus)} |`,
      );
    }
    blocks.push(
      '#### 公開ゲート・未配信累積差分の状態',
      releaseRows.join('\n'),
    );

    if (isCumulativeDiffIndeterminate(releaseContext.cumulativeDiffStatus)) {
      const detail = releaseContext.cumulativeDiffErrorMessage
        ? `（${releaseContext.cumulativeDiffErrorMessage}）`
        : '';
      const gitRangeHint = releaseContext.lastDeployedSha
        ? `手元で \`git diff --name-status -M ${releaseContext.lastDeployedSha}...${pr.baseSha}\` を確認してください。`
        : '本番配信履歴と手元の差分を確認してください。';
      blocks.push(
        `> **確認不能（要確認）**: 前回配信 SHA から \`base\` までの未配信累積差分を完全に取得できませんでした${detail}。${gitRangeHint}`,
      );
    }

    if (undeployedPrs.length > 0 || undeployedCommits.length > 0) {
      /** @type {string[]} */
      const detailLines = [];
      if (undeployedPrs.length > 0) {
        const shownPrs = undeployedPrs.slice(0, 10);
        detailLines.push(
          `未配信 PR（${undeployedPrs.length} 件）:`,
          ...shownPrs.map((item) => {
            const author = item.authorLogin ? ` (${item.authorLogin})` : '';
            return `- #${item.number} ${item.title}${author}`;
          }),
        );
        if (undeployedPrs.length > shownPrs.length) {
          detailLines.push(`- 他 ${undeployedPrs.length - shownPrs.length} 件`);
        }
      }
      if (undeployedCommits.length > 0) {
        const shownCommits = undeployedCommits.slice(0, 10);
        detailLines.push(
          `未配信コミット（${undeployedCommits.length} 件）:`,
          ...shownCommits.map(
            (commit) => `- \`${commit.sha.slice(0, 7)}\` ${commit.subject}`,
          ),
        );
        if (undeployedCommits.length > shownCommits.length) {
          detailLines.push(
            `- 他 ${undeployedCommits.length - shownCommits.length} 件`,
          );
        }
      }
      blocks.push(detailLines.join('\n'));
    }

    if (impact.undeployedCumulativePaths.length > 0) {
      blocks.push(
        `> 補足: 未配信累積差分（前回配信 SHA から \`base\` まで）の変更ファイル ${impact.undeployedCumulativePaths.length} 件（${formatPathList(impact.undeployedCumulativePaths, 10)}）も下の確認候補と X-04 判定に含めています。`,
      );
    }
  }

  const hasReleaseCumulativeIndeterminate = isCumulativeDiffIndeterminate(
    releaseContext?.cumulativeDiffStatus,
  );
  if (
    impact.diffIndeterminate &&
    (impact.diffStatus !== 'ok' || !hasReleaseCumulativeIndeterminate)
  ) {
    const detail = impact.diffErrorMessage
      ? `（${impact.diffErrorMessage}）`
      : '';
    blocks.push(
      `> **確認不能（要確認）**: 差分ファイル一覧を完全に取得できなかったため、影響範囲と X-04 を自動確定できません${detail}。手元で \`git diff --name-status -M ${pr.baseSha}...${pr.headSha}\` を確認してください。`,
    );
  }

  const impactTableRows = [
    '| 対象・区分 | 確認内容 | 理由・該当パス |',
    '| --- | --- | --- |',
    ...impact.items.map((item) => {
      const overrideX04Indeterminate =
        item.id === 'x04' &&
        hasReleaseCumulativeIndeterminate &&
        impact.x04.status === 'not-applicable';
      const checks = overrideX04Indeterminate
        ? ['確認不能（要確認）']
        : item.checks;
      const reason = overrideX04Indeterminate
        ? '未配信累積差分を完全に確認できないため確認不能（要確認）。`src/lib/`・`scripts/lib/` の変更有無を手元の `git diff --name-status -M` で確認してください'
        : item.reason;
      const pathText = formatPathList(item.paths);
      const reasonWithPaths = pathText ? `${reason}（${pathText}）` : reason;
      return `| ${escapeTableCell(item.target)} | ${escapeTableCell(checks.join(' / '))} | ${escapeTableCell(reasonWithPaths)} |`;
    }),
  ];
  blocks.push('#### 変更差分から抽出した確認候補', impactTableRows.join('\n'));

  if (
    impact.sinceLastReviewPaths.length > 0 &&
    evaluation.lastRecordedHeadSha
  ) {
    blocks.push(
      `前回記録（\`${evaluation.lastRecordedHeadSha}\`）以降の追加変更: ${formatPathList(impact.sinceLastReviewPaths, 10)}`,
    );
  }

  if (releaseContext && !isDependabot) {
    blocks.push(renderPrTemplateSnippet({ pr, releaseContext }));
  }

  let nextAction;
  if (isDependabot) {
    nextAction =
      releaseContext?.dependabotPolicy?.eligible &&
      releaseContext.autoMergeStatus?.paused === false
        ? '自動マージの対象依存です。必須 CI と予約状況を確認してください。保留解除後は未配信の通常変更が混入していないことも確認してください。'
        : 'Dependabot の更新内容を手動で確認し、必要な検証結果を記録してください。スキルの同期コミットがある場合は、そのコミットを含む最新 head の CI を確認してください。';
  } else if (historyAction) {
    nextAction = historyAction;
  } else if (evaluation.status === 'current') {
    nextAction = '現在の `base`・`head` に対する差分検証記録を確認済みです。';
  } else if (evaluation.status === 'baseline-pending') {
    nextAction =
      '基準登録後に `前回配信 SHA` を最新の 40 桁 SHA に更新し、保留解除後に `保留解除基準` と公開判定を再確認してください。';
  } else if (
    evaluation.status === 'missing' ||
    evaluation.status === 'invalid-format'
  ) {
    nextAction =
      'PR 本文の `### 差分検証メモ` を記入するとこの案内が更新されます。長い証跡はコメントに記載し、本文からコメント ID を参照できます。新しい記録には 40 文字の完全な SHA（比較元 `base` と対象 `head`）を記入してください。';
  } else if (evaluation.status === 'stale-head') {
    nextAction = `前回の有効な記録（\`${evaluation.lastRecordedHeadSha}\`）の後に追加コミットが入っています。前回記録からの差分と PR 全体差分を確認したうえで、PR 本文の \`### 差分検証メモ\` を最新 \`head\`（\`${pr.headSha}\`）へ更新してください。`;
  } else {
    nextAction = `\`head\`（\`${pr.headSha}\`）は同じですが、比較元 \`base\` が \`${evaluation.lastRecordedBaseSha}\` から \`${pr.baseSha}\` へ進んでいます（最新候補の再確認待ち）。最新の統合候補で影響先を確認し、PR 本文の \`### 差分検証メモ\` を新しい \`base\`（\`${pr.baseSha}\`）と \`head\`（\`${pr.headSha}\`）へ更新してください。`;
  }

  blocks.push(
    '#### 次のアクション',
    nextAction,
    '> 注意: 差分検証記録の確認は記録の有無と対象 SHA の整合を示すものであり、公開可否の承認とは別管理です。公開判定は `docs/release-checklist.md` に従って行います。',
  );

  const rendered = blocks.join('\n\n');
  if (rendered.length <= COMMENT_BODY_LIMIT) return rendered;

  const suffix = '\n\n（文字数上限のため一部を省略しました）';
  return `${rendered.slice(0, COMMENT_BODY_LIMIT - suffix.length)}${suffix}`;
}

/**
 * @param {{
 *   pr: Pick<PullRequestMeta, 'number' | 'baseSha' | 'headSha' | 'mergeCandidateSha' | 'baseRef' | 'audit' | 'requiredCheckPassed'> & { body?: string | null, user?: { login?: string | null, type?: string | null } },
 *   livePr?: Pick<PullRequestMeta, 'baseSha' | 'headSha' | 'body' | 'baseRef'> | null,
 *   comments: readonly PullRequestComment[],
 *   evaluation: RecordEvaluation,
 *   impact: ImpactAnalysis,
 *   releaseContext?: ReleaseContext | null,
 *   botLogin?: string,
 *   prAuthor?: string | null,
 *   evidenceVerification?: EvidenceVerificationResult | null,
 * }} input
 * @returns {GuidePlan}
 */
export function planVerificationGuide({
  pr,
  livePr = null,
  comments,
  evaluation,
  impact,
  releaseContext = null,
  botLogin = DEFAULT_BOT_LOGIN,
  prAuthor,
  evidenceVerification = null,
}) {
  if (
    livePr &&
    (livePr.baseSha.toLowerCase() !== pr.baseSha.toLowerCase() ||
      livePr.headSha.toLowerCase() !== pr.headSha.toLowerCase() ||
      livePr.baseRef !== pr.baseRef ||
      (livePr.body ?? '') !== (pr.body ?? ''))
  ) {
    return { kind: 'noop', reason: 'stale-run' };
  }

  const body = renderVerificationGuide({
    pr,
    evaluation,
    impact,
    comments,
    releaseContext,
    prAuthor,
    evidenceVerification,
  });
  const existingComments = findBotGuideComments(comments, botLogin);
  const target = existingComments[0];

  if (!target) {
    return { kind: 'create', body };
  }

  const duplicateIds = existingComments
    .slice(1)
    .map((comment) => comment.id)
    .filter((id) => Number.isInteger(id) && id > 0);

  if (normalizeNewlines(/** @type {string} */ (target.body)) === body) {
    if (duplicateIds.length > 0) {
      return {
        kind: 'consolidate',
        commentId: target.id,
        deleteCommentIds: duplicateIds,
      };
    }
    return { kind: 'noop', reason: 'unchanged', commentId: target.id };
  }

  if (duplicateIds.length > 0) {
    return {
      kind: 'edit',
      commentId: target.id,
      body,
      deleteCommentIds: duplicateIds,
    };
  }

  return { kind: 'edit', commentId: target.id, body };
}
