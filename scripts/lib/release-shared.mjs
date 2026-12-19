// 公開判定・配信履歴の共通ドメイン定義（deploy-gate / pr-verification / post-deploy-reminder の単一正本）。
// 外部 I/O を持たず、PR 案内・本番配信ゲート・配信後リマインドで同一の解釈を保証する。

export const DEPLOY_RECORD_ENVIRONMENT = 'production-release';
export const DEPLOY_RECORD_SCHEMA = 'deploy-record-v2';

const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const ISO_UTC_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MEMO_HEADING_PATTERN = /^###\s+差分検証メモ\s*$/gm;
const NEXT_HEADING_PATTERN = /^#{1,3}\s+/;

const UNVERIFIED_ALLOWED_NONE_PATTERN =
  /^(?:なし|該当なし|未検証なし|未検証項目なし|none|n\/a|-)$/i;
const VIEWPOINT18_SUBJECT_PATTERN = /(?:観点\s*18|X-14|公開時必須)/i;
const NON_POST_DEPLOY_REQUIRED_PATTERN =
  /(?:\bX-(?:0[1-9]|1[0-3])\b|観点\s*(?:[1-9]|1[0-7]|19|2[0-3])(?!\d)|変異テスト|pnpm\s+(?:check|test|build|mutate)|型検査|リンク検査|画面確認|キーボード|アクセシビリティ|スキル同期|ローカル動作|公式仕様|初回全件|不合格|失敗|失効|期限切れ|TODO|WIP|TBD|確認中)/i;
const HARD_FAILURE_OR_INVALID_PATTERN =
  /(?:不合格|TODO|WIP|失効|期限切れ|確認中)/i;
const EVIDENCE_FAILURE_OR_INVALID_PATTERN =
  /(?:不合格|未検証|TODO|WIP|失効|期限切れ|確認中)/i;
const PLACEHOLDER_PATTERN = /(?:<!--|<40桁|例:|\(未記入\)|TBD)/i;

const GITHUB_COMMENT_URL_PATTERN =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:issues|pull)\/(\d+)#issuecomment-(\d+)/g;
const SHORT_COMMENT_REF_PATTERN = /(?<![A-Za-z0-9_/-])#issuecomment-(\d+)\b/g;
const GITHUB_RUN_URL_PATTERN =
  /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)/g;

/**
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseStrictIsoMs(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!ISO_UTC_PATTERN.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSha40(value) {
  return typeof value === 'string' && SHA40_PATTERN.test(value);
}

/**
 * GitHub GraphQL の Deployment.payload（二重 JSON エンコード文字列を含む）を安全に展開する。
 * @param {unknown} rawPayload
 * @returns {Record<string, any> | null}
 */
export function parseDeploymentPayload(rawPayload) {
  let current = rawPayload;
  for (let pass = 0; pass < 2 && typeof current === 'string'; pass += 1) {
    const trimmed = current.trim();
    if (trimmed.length === 0) return null;
    try {
      current = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (
    typeof current === 'object' &&
    current !== null &&
    !Array.isArray(current)
  ) {
    return /** @type {Record<string, any>} */ (current);
  }
  return null;
}

/**
 * `key=value` の空白区切り構造化メッセージを解析する。重複キーや不正トークンは拒否する。
 * @param {unknown} message
 * @returns {{ ok: true, fields: Record<string, string> } | { ok: false, reason: string }}
 */
export function parseStructuredKeyValues(message) {
  if (typeof message !== 'string') {
    return { ok: false, reason: 'MESSAGE_NOT_STRING' };
  }
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'MESSAGE_EMPTY' };
  }
  /** @type {Record<string, string>} */
  const fields = {};
  const tokens = trimmed.split(/\s+/);
  for (const token of tokens) {
    if (token === 'v1') continue;
    const eq = token.indexOf('=');
    if (eq <= 0 || eq === token.length - 1) {
      return { ok: false, reason: 'MALFORMED_TOKEN' };
    }
    const key = token.slice(0, eq);
    const val = token.slice(eq + 1);
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) {
      return { ok: false, reason: 'INVALID_KEY' };
    }
    if (Object.hasOwn(fields, key)) {
      return { ok: false, reason: 'DUPLICATE_KEY' };
    }
    fields[key] = val;
  }
  return { ok: true, fields };
}

/** @param {string | undefined} raw */
function cleanMetaToken(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '-' || trimmed.toLowerCase() === 'none') {
    return null;
  }
  return trimmed;
}

/**
 * `production-release` Deployment から Cloudflare 実配信時刻（`cfDeployedAt`）と識別子だけを抽出する。
 * GitHub 側の登録時刻（`createdAt` / `latestStatusCreatedAt`）へは一切代替しない。
 * @param {{
 *   deployMode?: string | null,
 *   latestDescription?: string | null,
 *   payload?: Record<string, any> | null,
 * }} input
 * @returns {{
 *   cfDeployedAt: string | null,
 *   cfDeployedMs: number | null,
 *   cfVersionId: string | null,
 *   cfDeploymentId: string | null,
 * }}
 */
export function extractRealCfDeploymentMeta({
  deployMode,
  latestDescription,
  payload,
}) {
  const parsedDesc = parseStructuredKeyValues(latestDescription ?? '');
  const descHasAt = parsedDesc.ok && Object.hasOwn(parsedDesc.fields, 'at');
  let cfDeployedAt = null;
  if (descHasAt) {
    const rawAt = parsedDesc.fields.at;
    cfDeployedAt = parseStrictIsoMs(rawAt) !== null ? rawAt.trim() : null;
  } else if (
    deployMode === 'baseline' &&
    typeof payload?.cfDeployedAt === 'string'
  ) {
    cfDeployedAt =
      parseStrictIsoMs(payload.cfDeployedAt) !== null
        ? payload.cfDeployedAt.trim()
        : null;
  }

  const cfDeployedMs =
    cfDeployedAt !== null ? parseStrictIsoMs(cfDeployedAt) : null;
  const cfVersionId =
    (parsedDesc.ok ? cleanMetaToken(parsedDesc.fields.ver) : null) ??
    (deployMode === 'baseline' ? cleanMetaToken(payload?.cfVersionId) : null);
  const cfDeploymentId =
    (parsedDesc.ok ? cleanMetaToken(parsedDesc.fields.dep) : null) ??
    (deployMode === 'baseline'
      ? cleanMetaToken(payload?.cfDeploymentId)
      : null);

  return {
    cfDeployedAt,
    cfDeployedMs,
    cfVersionId,
    cfDeploymentId,
  };
}

/**
 * Markdown 本文からコードフェンス（``` / ~~~）と HTML コメント（<!-- ... -->、未閉鎖含む）を除いた可視本文を返す。
 * 例示ブロックやコメントアウト内の表を正本セクションとして誤認しないための前処理。
 * @param {string} markdown
 * @returns {string}
 */
export function stripVisibleMarkdownIgnoredRegions(markdown) {
  const lines = markdown.split(/\r?\n/);
  /** @type {string[]} */
  const withoutFences = [];
  /** @type {string | null} */
  let fenceChar = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar === null) {
      const open = /^\s*(`{3,}|~{3,})/.exec(line);
      if (open) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        withoutFences.push('');
        continue;
      }
      withoutFences.push(line);
    } else {
      const close = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (close.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      withoutFences.push('');
    }
  }

  const joined = withoutFences.join('\n');
  let withoutComments = joined.replace(/<!--[\s\S]*?-->/g, '');
  const unclosedCommentIdx = withoutComments.indexOf('<!--');
  if (unclosedCommentIdx !== -1) {
    withoutComments = withoutComments.slice(0, unclosedCommentIdx);
  }
  return withoutComments;
}

/**
 * 括弧（() / （））の外側の句読点・改行で節に分割する。
 * @param {string} text
 * @returns {string[]}
 */
function splitOutsideParentheses(text) {
  /** @type {string[]} */
  const clauses = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(' || ch === '（') {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ')' || ch === '）') {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (
      depth === 0 &&
      (ch === '、' ||
        ch === '。' ||
        ch === ',' ||
        ch === '，' ||
        ch === ';' ||
        ch === '；' ||
        ch === '\n' ||
        ch === '\r')
    ) {
      const trimmed = current.trim();
      if (trimmed.length > 0) clauses.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail.length > 0) clauses.push(tail);
  return clauses;
}

/** @param {string} text */
function stripInlineFormatting(text) {
  return text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^\s*[-*•]\s+/, '')
    .trim();
}

/**
 * `未検証の必須項目と理由` 欄（または証跡コメント内の未検証項目行）を分類する。
 * 観点 18（X-14・公開時必須）のデプロイ後確認待ちのみが残る場合に限り自動配信を許可し、
 * 公開前必須項目（X-01〜X-13・観点 1〜17・変異テスト等）が 1 件でも混在していれば拒否する。
 * @param {unknown} rawCell
 * @returns {{
 *   ok: boolean,
 *   reason: 'OK' | 'UNVERIFIED_FIELD_MISSING' | 'REQUIRED_ITEMS_UNVERIFIED',
 *   hasPreReleaseUnverified: boolean,
 *   hasPostDeployWaitingOnly: boolean,
 * }}
 */
export function classifyUnverifiedItems(rawCell) {
  if (typeof rawCell !== 'string') {
    return {
      ok: false,
      reason: 'UNVERIFIED_FIELD_MISSING',
      hasPreReleaseUnverified: true,
      hasPostDeployWaitingOnly: false,
    };
  }
  const normalized = stripInlineFormatting(rawCell);
  if (normalized.length === 0 || PLACEHOLDER_PATTERN.test(normalized)) {
    return {
      ok: false,
      reason: 'UNVERIFIED_FIELD_MISSING',
      hasPreReleaseUnverified: true,
      hasPostDeployWaitingOnly: false,
    };
  }
  if (UNVERIFIED_ALLOWED_NONE_PATTERN.test(normalized)) {
    return {
      ok: true,
      reason: 'OK',
      hasPreReleaseUnverified: false,
      hasPostDeployWaitingOnly: false,
    };
  }

  const clauses = splitOutsideParentheses(normalized)
    .map((c) => stripInlineFormatting(c))
    .filter(Boolean);
  if (clauses.length === 0) {
    return {
      ok: false,
      reason: 'UNVERIFIED_FIELD_MISSING',
      hasPreReleaseUnverified: true,
      hasPostDeployWaitingOnly: false,
    };
  }

  let hasPostDeployWaitingOnly = false;
  for (const clause of clauses) {
    if (UNVERIFIED_ALLOWED_NONE_PATTERN.test(clause)) {
      continue;
    }
    if (NON_POST_DEPLOY_REQUIRED_PATTERN.test(clause)) {
      return {
        ok: false,
        reason: 'REQUIRED_ITEMS_UNVERIFIED',
        hasPreReleaseUnverified: true,
        hasPostDeployWaitingOnly: false,
      };
    }
    if (!VIEWPOINT18_SUBJECT_PATTERN.test(clause)) {
      return {
        ok: false,
        reason: 'REQUIRED_ITEMS_UNVERIFIED',
        hasPreReleaseUnverified: true,
        hasPostDeployWaitingOnly: false,
      };
    }
    hasPostDeployWaitingOnly = true;
  }

  return {
    ok: true,
    reason: 'OK',
    hasPreReleaseUnverified: false,
    hasPostDeployWaitingOnly,
  };
}

/**
 * PR 本文の単一可視セクション `### 差分検証メモ` を厳格に解析する。
 * HTML コメントやコードブロック内の例示は除外し、同一リポジトリ以外の GitHub run / comment URL は
 * `externalEvidenceUrls` として分離して外部コメント片の誤認識を防ぐ。
 * @param {unknown} body
 * @param {string} repoFullName
 */
export function parseCanonicalPrMemo(body, repoFullName) {
  if (typeof body !== 'string' || body.trim().length === 0) {
    return { ok: false, reason: 'EMPTY_PR_BODY' };
  }
  const visibleBody = stripVisibleMarkdownIgnoredRegions(body);
  const headingMatches = [...visibleBody.matchAll(MEMO_HEADING_PATTERN)];
  if (headingMatches.length === 0) {
    return { ok: false, reason: 'MISSING_MEMO_SECTION' };
  }
  if (headingMatches.length > 1) {
    return { ok: false, reason: 'MULTIPLE_MEMO_SECTIONS' };
  }

  const startOffset =
    (headingMatches[0].index ?? 0) + headingMatches[0][0].length;
  const remaining = visibleBody.slice(startOffset).split(/\r?\n/);
  /** @type {string[]} */
  const sectionLines = [];
  for (const line of remaining) {
    if (NEXT_HEADING_PATTERN.test(line)) break;
    sectionLines.push(line);
  }

  /** @type {Map<string, string>} */
  const rows = new Map();
  for (const rawLine of sectionLines) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue;
    const cells = trimmed
      .slice(1, -1)
      .split('|')
      .map((c) => c.trim());
    if (cells.length < 2) continue;
    const [key, value] = cells;
    if (key === '項目' || /^-{2,}$/.test(key.replace(/\s+/g, ''))) continue;
    if (rows.has(key)) {
      return { ok: false, reason: 'DUPLICATE_MEMO_ROW' };
    }
    rows.set(key, value.replace(/^`([^`]+)`$/, '$1').trim());
  }

  const lastDeployedSha = rows.get('前回配信 SHA') ?? '';
  const baseSha = rows.get('base SHA') ?? '';
  const headSha = rows.get('head SHA') ?? '';
  const holdEventId = rows.get('保留解除基準') ?? '';
  const impactSummary = rows.get('影響範囲と選定理由') ?? '';
  const evidenceCell = rows.get('確認結果・証跡リンク') ?? '';
  const unverifiedCell = rows.get('未検証の必須項目と理由') ?? '';
  const decision = rows.get('公開前判定') ?? '';

  const expectedRepoLower = repoFullName.trim().toLowerCase();

  /** @type {Array<{ kind: 'comment', commentId: number, repo: string } | { kind: 'run', runId: number, repo: string }>} */
  const evidenceRefs = [];
  /** @type {string[]} */
  const externalEvidenceUrls = [];
  const seenCommentIds = new Set();
  const seenRunIds = new Set();
  const seenExternalUrls = new Set();

  for (const m of evidenceCell.matchAll(GITHUB_COMMENT_URL_PATTERN)) {
    const fullUrl = m[0];
    const refRepo = m[1];
    const commentId = Number(m[3]);
    if (refRepo.toLowerCase() !== expectedRepoLower) {
      if (!seenExternalUrls.has(fullUrl)) {
        seenExternalUrls.add(fullUrl);
        externalEvidenceUrls.push(fullUrl);
      }
      continue;
    }
    if (Number.isInteger(commentId) && !seenCommentIds.has(commentId)) {
      seenCommentIds.add(commentId);
      evidenceRefs.push({ kind: 'comment', commentId, repo: repoFullName });
    }
  }

  // 外部 URL を含むすべての完全 GitHub URL をマスクした後にのみ短縮参照 `#issuecomment-<id>` を抽出する。
  const maskedEvidenceCell = evidenceCell
    .replace(GITHUB_COMMENT_URL_PATTERN, ' ')
    .replace(GITHUB_RUN_URL_PATTERN, ' ');
  for (const m of maskedEvidenceCell.matchAll(SHORT_COMMENT_REF_PATTERN)) {
    const commentId = Number(m[1]);
    if (Number.isInteger(commentId) && !seenCommentIds.has(commentId)) {
      seenCommentIds.add(commentId);
      evidenceRefs.push({ kind: 'comment', commentId, repo: repoFullName });
    }
  }

  for (const m of evidenceCell.matchAll(GITHUB_RUN_URL_PATTERN)) {
    const fullUrl = m[0];
    const refRepo = m[1];
    const runId = Number(m[2]);
    if (refRepo.toLowerCase() !== expectedRepoLower) {
      if (!seenExternalUrls.has(fullUrl)) {
        seenExternalUrls.add(fullUrl);
        externalEvidenceUrls.push(fullUrl);
      }
      continue;
    }
    if (Number.isInteger(runId) && !seenRunIds.has(runId)) {
      seenRunIds.add(runId);
      evidenceRefs.push({ kind: 'run', runId, repo: repoFullName });
    }
  }

  return {
    ok: true,
    memo: {
      lastDeployedSha,
      baseSha,
      headSha,
      holdEventId,
      impactSummary,
      evidenceCell,
      unverifiedCell,
      decision,
      evidenceRefs,
      externalEvidenceUrls,
    },
  };
}

/**
 * PR 本文の正本メモ内容（影響範囲・証跡・外部 URL 不在・未検証分類）を検証する。
 * @param {ReturnType<typeof parseCanonicalPrMemo> & { ok: true }} parsed
 */
export function validateCanonicalMemoContent(parsed) {
  const { impactSummary, evidenceCell, unverifiedCell, externalEvidenceUrls } =
    parsed.memo;
  if (impactSummary.length === 0 || PLACEHOLDER_PATTERN.test(impactSummary)) {
    return { ok: false, reason: 'IMPACT_SUMMARY_MISSING' };
  }
  if (externalEvidenceUrls.length > 0) {
    return { ok: false, reason: 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE' };
  }
  if (
    evidenceCell.length === 0 ||
    PLACEHOLDER_PATTERN.test(evidenceCell) ||
    EVIDENCE_FAILURE_OR_INVALID_PATTERN.test(evidenceCell)
  ) {
    return { ok: false, reason: 'EVIDENCE_INVALID_OR_FAILED' };
  }
  const unverifiedCheck = classifyUnverifiedItems(unverifiedCell);
  if (!unverifiedCheck.ok) {
    return { ok: false, reason: unverifiedCheck.reason };
  }
  return { ok: true, reason: 'OK' };
}

/**
 * 参照証跡コメント本文の妥当性を構造的に検証する。
 * 標準見出し（`### 未検証の必須項目と理由`）や「なし」、および観点 18（X-14・公開時必須）のみの未検証行は許容しつつ、
 * 不合格・失効・TODO/WIP および公開前必須項目の未検証を確実に拒否する。
 * @param {string} commentBody
 * @returns {{ ok: boolean, reason: string }}
 */
export function verifyEvidenceCommentBody(commentBody) {
  const visible = stripVisibleMarkdownIgnoredRegions(commentBody);
  const lines = visible.split(/\r?\n/);
  let inUnverifiedSection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;

    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const title = headingMatch[1].trim();
      inUnverifiedSection = /未検証/.test(title);
      if (HARD_FAILURE_OR_INVALID_PATTERN.test(title)) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
      continue;
    }

    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim());
      if (
        cells.length === 0 ||
        cells.every((c) => /^:?-{2,}:?$/.test(c.replace(/\s+/g, '')))
      ) {
        continue;
      }
      const firstCell = stripInlineFormatting(cells[0]);
      if (
        firstCell === '項目' ||
        firstCell === '観点' ||
        firstCell === '項目 ID'
      ) {
        continue;
      }
      if (/^未検証/.test(firstCell) && cells.length >= 2) {
        const valCheck = classifyUnverifiedItems(cells.slice(1).join(' '));
        if (!valCheck.ok) {
          return {
            ok: false,
            reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
          };
        }
        continue;
      }

      const rowJoined = cells.join(' ');
      if (HARD_FAILURE_OR_INVALID_PATTERN.test(rowJoined)) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
      if (inUnverifiedSection || /未検証/.test(rowJoined)) {
        const allNone = cells.every((c) => {
          const cleanCell = stripInlineFormatting(c);
          return (
            cleanCell.length === 0 ||
            UNVERIFIED_ALLOWED_NONE_PATTERN.test(cleanCell)
          );
        });
        if (!allNone) {
          const rowCheck = classifyUnverifiedItems(rowJoined);
          if (!rowCheck.ok) {
            return {
              ok: false,
              reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
            };
          }
        }
      }
      continue;
    }

    if (inUnverifiedSection) {
      const secCheck = classifyUnverifiedItems(trimmed);
      if (!secCheck.ok) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
      continue;
    }

    if (HARD_FAILURE_OR_INVALID_PATTERN.test(trimmed)) {
      return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
    }
    if (/未検証/.test(trimmed)) {
      const lineCheck = classifyUnverifiedItems(trimmed);
      if (!lineCheck.ok) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
    }
  }

  return { ok: true, reason: 'OK' };
}
