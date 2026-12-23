// 公開判定・配信履歴の共通ドメイン定義（deploy-gate / pr-verification / post-deploy-reminder の単一正本）。
// 外部 I/O を持たず、PR 案内・本番配信ゲート・配信後リマインドで同一の解釈を保証する。

export const DEPLOY_RECORD_ENVIRONMENT = 'sandbox-step4-3224b27';
export const DEPLOY_RECORD_SCHEMA = 'deploy-record-v2';

const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const ISO_UTC_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const MEMO_HEADING_PATTERN =
  /^ {0,3}###[ \t]+差分検証メモ(?:[ \t]+#+)?[ \t]*\r?$/;
const MEMO_TITLES = new Set(['差分検証メモ']);
const MEMO_HEADER = /^ {0,3}\|[ \t]*項目[ \t]*\|[ \t]*内容[ \t]*\|[ \t]*$/;
const EVIDENCE_HEADER =
  /^ {0,3}\|[ \t]*項目[ \t]*\|[ \t]*記入内容[ \t]*\|[ \t]*$/;
const TABLE_DIVIDER = /^ {0,3}\|(?:[ \t]*:?-+:?[ \t]*\|){2}[ \t]*$/;

const EMPTY_VALUE_PATTERN = /^[\s+|:：\-=_~*`\u2014\u2013・/／、。.,]*$/;
const NONE_VALUE_PATTERN =
  /^(?:なし|特になし|該当なし|未検証なし|未検証項目なし|未記入|（未記入）|\(未記入\)|none|n\/a)$/i;
export const TEMPLATE_PLACEHOLDER_PATTERN =
  /^(?:<[^<>\n]*\p{Script=Han}[^<>\n]*>|TBD|未記入|（未記入）|\(未記入\)|<!--.*-->)$|<EV-xxxx>/u;
const BR_TAG_PATTERN = /<br\s*\/?>/gi;
const HTML_TAG = /<(\/?)([a-z][\w-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
const HTML_VOID_ELEMENT =
  /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
const HTML_TAG_AT = new RegExp(HTML_TAG.source, 'iy');
const INVISIBLE_ENTITY =
  /&(?:[a-z]*space|nbsp|ensp|emsp(?:13|14)?|thinsp|hairsp|numsp|puncsp|tab|newline|shy|zwn?j|lrm|rlm|nobreak|af|it|ic|applyfunction|invisibletimes|invisiblecomma);/gi;

const COMMENT_FIELDS = new Set(['head SHA', '公開前必須結果', '公開前判定']);
const NOTE_FIELDS = new Set([
  '影響範囲と選定理由',
  '確認結果・証跡リンク',
  '未検証の必須項目と理由',
]);
const MEMO_FIELDS = new Set([
  ...COMMENT_FIELDS,
  ...NOTE_FIELDS,
  '前回配信 SHA',
  'base SHA',
  '保留解除基準',
]);

const GITHUB_REPO_URL_PATTERN =
  /^(?:(?:https?:)?\/\/(?:www\.)?|www\.)github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(.*)$/i;
const COMMENT_PATH_PATTERN =
  /^(?:issues|pull)\/([1-9]\d*)\/?(?:\?[^#]*)?#issuecomment-([1-9]\d*)$/i;
const RUN_PATH_PATTERN =
  /^actions\/runs\/([1-9]\d*)(?:\/(?:jobs?|attempts)\/[1-9]\d*)?\/?(?:[?#].*)?$/i;
const SHORT_COMMENT_REF_PATTERN = /#issuecomment-([1-9]\d*\b)?/g;
const ANY_HTTP_URL_PATTERN =
  /(?:https?:\/\/|(?<![A-Za-z0-9_.:/-])(?:\/\/|www\.))(?:[^\s<>()"'`,[\]\u0080-\uffff]|\([^\s<>()"'[\]\u0080-\uffff]*\))+/gi;

const BACKTICK_FENCE_OPEN_PATTERN = /^ {0,3}(`{3,})[^`]*$/;
const TILDE_FENCE_OPEN_PATTERN = /^ {0,3}(~{3,}).*$/;
const BACKTICK_FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,})[ \t]*$/;
const TILDE_FENCE_CLOSE_PATTERN = /^ {0,3}(~{3,})[ \t]*$/;
const ATX_HEADING_PATTERN = /^ {0,3}#{1,6}(?:\s|$)/;
const HTML_COMMENT_LINE_START_PATTERN = /^ {0,3}<!--/;
const TABLE_ROW_LINE_PATTERN = /^ {0,3}\|/;
// 字下げコードと GFM のブロック要素。行頭のインライン要素は表を終わらせない。
const TABLE_BLOCK_START =
  /^(?: {4}| {0,3}\t| {0,3}<(?:pre|script|style|textarea)(?=[ \t>]|$)| {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t>]|\/>|$))/i;
const BLOCKQUOTE_LINE_PATTERN = /^ {0,3}>/;
const QUOTE_MARKER = /^ {0,3}>[ \t]?/;
const LIST_ITEM_LINE_PATTERN = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const THEMATIC_BREAK_LINE_PATTERN =
  /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const THREE_DIGIT_STATUS_PATTERN = /^\d{3}$/;
const TRAILING_GH_HTTP_STATUS_PATTERN = /\(HTTP\s+(\d{3})\)\s*$/i;

/**
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseStrictIsoMs(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = ISO_UTC_PATTERN.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  if (match[7] !== undefined) {
    const offH = Number(match[8]);
    const offM = Number(match[9]);
    if (offH > 23 || offM > 59) return null;
  }

  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    return null;
  }

  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * @param {unknown} left
 * @param {unknown} right
 * @returns {number | null}
 */
export function compareStrictIso(left, right) {
  const a = parseStrictIsoMs(left);
  const b = parseStrictIsoMs(right);
  if (a === null || b === null) return null;
  if (a !== b) return a < b ? -1 : 1;
  /** @param {string} value */
  const fraction = (value) => /\.(\d+)/.exec(value.trim())?.[1].slice(3) ?? '';
  const af = fraction(/** @type {string} */ (left));
  const bf = fraction(/** @type {string} */ (right));
  const length = Math.max(af.length, bf.length);
  const ap = af.padEnd(length, '0');
  const bp = bf.padEnd(length, '0');
  return ap < bp ? -1 : ap > bp ? 1 : 0;
}

/** @param {string} raw */
function decodeNumericReferences(raw) {
  return raw.replace(
    /&#(?:x([\da-f]{1,6})|(\d{1,7}));/gi,
    (match, hex, decimal) => {
      const point = hex ? Number.parseInt(hex, 16) : Number(decimal);
      return point <= 0x10ffff ? String.fromCodePoint(point) : match;
    },
  );
}

/** @param {string} value */
function visibleCellText(value) {
  // コード内の記号は外側の取り消し線を閉じない。装飾を取り除いた後で文字に戻す。
  const text = value
    .replace(/`+[^`]*`+/g, (code) =>
      code.replaceAll('~', '&#126;').replaceAll('<', '&#60;'),
    )
    .replace(
      /<(del|s|strike)\b[^>]*>.*?<\/\1\s*>|(?<!~)(~~?)(?![~\s]).*?(?<![~\s])\2(?!~)/gi,
      '',
    )
    .replace(HTML_TAG, '');
  return stripMarkdownInlineFormatting(
    decodeNumericReferences(text)
      .replace(INVISIBLE_ENTITY, '')
      .replace(/\p{Default_Ignorable_Code_Point}/gu, ''),
  );
}

/**
 * Markdown インライン装飾（`**...**`・`__...__`・`` `...` ``・`_..._`・`~~...~~`）を反復除去する。
 * @param {string} text
 * @returns {string}
 */
function stripMarkdownInlineFormatting(text) {
  let current = text.replace(BR_TAG_PATTERN, '\n').trim();
  for (let pass = 0; pass < 4; pass += 1) {
    const next = current
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, '$1')
      .trim();
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * 値が空・空白のみ・「なし / 特になし / 未記入 / none / n/a」・ダッシュや区切り記号のみかを判定する。
 * Markdown インライン装飾（`**...**`・`` `...` ``・`_..._`・`~~...~~`）を除いて評価する。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isNoneOrEmptyValue(value) {
  if (typeof value !== 'string') return true;
  const plain = visibleCellText(value);
  return EMPTY_VALUE_PATTERN.test(plain) || NONE_VALUE_PATTERN.test(plain);
}

/**
 * 技術記述の山括弧や例文を未記入扱いしないよう、テンプレート値だけを照合する。
 * @param {unknown} value
 */
export function isPlaceholderText(value) {
  if (typeof value !== 'string') return false;
  const text = stripMarkdownInlineFormatting(value);
  return (
    TEMPLATE_PLACEHOLDER_PATTERN.test(text) ||
    (/^例[:：]/.test(text) && isNoneOrEmptyValue(text.slice(2)))
  );
}

/**
 * GraphQL ページネーションの `pageInfo` を厳密検証し、次カーソル（正常終了なら `null`）を返す。
 * `pageInfo` 欠落・`hasNextPage` 非真偽値・`hasNextPage: true` での `endCursor` 欠落や重複は
 * 静かに打ち切らず例外を送出する。
 * @param {unknown} pageInfo
 * @param {Set<string>} seenCursors
 * @param {string} contextLabel
 * @returns {string | null}
 */
export function resolveNextGraphqlCursor(pageInfo, seenCursors, contextLabel) {
  if (!pageInfo || typeof pageInfo !== 'object') {
    throw new Error(`${contextLabel} の GraphQL pageInfo が欠落しています`);
  }
  const info = /** @type {{ hasNextPage?: unknown, endCursor?: unknown }} */ (
    pageInfo
  );
  if (typeof info.hasNextPage !== 'boolean') {
    throw new Error(
      `${contextLabel} の GraphQL pageInfo.hasNextPage が不正です`,
    );
  }
  if (info.hasNextPage === false) {
    return null;
  }
  if (
    typeof info.endCursor !== 'string' ||
    info.endCursor.trim().length === 0
  ) {
    throw new Error(
      `${contextLabel} の GraphQL 継続ページ用 endCursor が欠落しています`,
    );
  }
  const nextCursor = info.endCursor;
  if (seenCursors.has(nextCursor)) {
    throw new Error(
      `${contextLabel} の GraphQL endCursor が重複しました (${nextCursor})`,
    );
  }
  seenCursors.add(nextCursor);
  return nextCursor;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSha40(value) {
  return typeof value === 'string' && SHA40_PATTERN.test(value);
}

/**
 * 指定のアクターが許可オーナー一覧に大文字・小文字を区別せず（前後空白除去後）一致するか判定する。
 * @param {unknown} actor
 * @param {unknown} owners
 * @returns {boolean}
 */
export function isTrustedOwner(actor, owners) {
  if (typeof actor !== 'string' || !Array.isArray(owners)) return false;
  const normalizedActor = actor.trim().toLowerCase();
  if (normalizedActor.length === 0) return false;
  for (const owner of owners) {
    if (typeof owner !== 'string') continue;
    const normalizedOwner = owner.trim().toLowerCase();
    if (normalizedOwner.length > 0 && normalizedOwner === normalizedActor) {
      return true;
    }
  }
  return false;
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
 * 固定の保留管理 Issue（vars.RELEASE_HOLD_ISSUE_NUMBER）から公開状態を判定する。
 * ClosedEvent.id は同一性照合（===）のみに使用し、大小比較には使わない。
 * @param {{
 *   fetchError?: boolean,
 *   isPullRequest?: boolean,
 *   repo?: string | null,
 *   number?: number | null,
 *   author?: string | null,
 *   state?: string | null,
 *   stateReason?: string | null,
 *   latestClosedEvent?: {
 *     id?: string | null,
 *     createdAt?: string | null,
 *     actor?: string | null,
 *     closer?: unknown,
 *   } | null,
 * } | null | undefined} holdIssue
 * @param {{
 *   expectedRepo: string,
 *   expectedIssueNumber: number,
 *   owners: readonly string[],
 * }} options
 * @returns {{
 *   kind: 'INVALID_OR_UNAVAILABLE' | 'OPEN' | 'RELEASED' | 'CLOSED_UNTRUSTED',
 *   blocksDeploy: boolean,
 *   reason:
 *     | 'HOLD_ISSUE_UNAVAILABLE'
 *     | 'HOLD_ISSUE_INVALID'
 *     | 'HOLD_OPEN'
 *     | 'HOLD_RELEASED'
 *     | 'HOLD_CLOSED_UNTRUSTED',
 *   holdEventId: string | null,
 *   holdReleasedAt: string | null,
 *   holdReleasedMs: number | null,
 * }}
 */
export function evaluateHoldIssue(
  holdIssue,
  { expectedRepo, expectedIssueNumber, owners },
) {
  if (!holdIssue || holdIssue.fetchError === true) {
    return {
      kind: 'INVALID_OR_UNAVAILABLE',
      blocksDeploy: true,
      reason: 'HOLD_ISSUE_UNAVAILABLE',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    };
  }

  const normalizedExpectedRepo =
    typeof expectedRepo === 'string' ? expectedRepo.trim().toLowerCase() : '';
  const normalizedIssueRepo =
    typeof holdIssue.repo === 'string'
      ? holdIssue.repo.trim().toLowerCase()
      : '';

  if (
    normalizedExpectedRepo.length === 0 ||
    !Number.isInteger(expectedIssueNumber) ||
    expectedIssueNumber <= 0 ||
    holdIssue.isPullRequest === true ||
    normalizedIssueRepo !== normalizedExpectedRepo ||
    holdIssue.number !== expectedIssueNumber ||
    !isTrustedOwner(holdIssue.author, owners)
  ) {
    return {
      kind: 'INVALID_OR_UNAVAILABLE',
      blocksDeploy: true,
      reason: 'HOLD_ISSUE_INVALID',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    };
  }

  const normalizedState = String(holdIssue.state ?? '')
    .trim()
    .toUpperCase();
  if (normalizedState === 'OPEN') {
    return {
      kind: 'OPEN',
      blocksDeploy: true,
      reason: 'HOLD_OPEN',
      holdEventId: null,
      holdReleasedAt: null,
      holdReleasedMs: null,
    };
  }

  const ev = holdIssue.latestClosedEvent;
  const releasedMs = parseStrictIsoMs(ev?.createdAt);
  if (
    normalizedState === 'CLOSED' &&
    String(holdIssue.stateReason ?? '')
      .trim()
      .toUpperCase() === 'COMPLETED' &&
    ev &&
    typeof ev.id === 'string' &&
    ev.id.trim().length > 0 &&
    isTrustedOwner(ev.actor, owners) &&
    ev.closer === null &&
    releasedMs !== null &&
    typeof ev.createdAt === 'string'
  ) {
    return {
      kind: 'RELEASED',
      blocksDeploy: false,
      reason: 'HOLD_RELEASED',
      holdEventId: ev.id.trim(),
      holdReleasedAt: ev.createdAt.trim(),
      holdReleasedMs: releasedMs,
    };
  }

  return {
    kind: 'CLOSED_UNTRUSTED',
    blocksDeploy: true,
    reason: 'HOLD_CLOSED_UNTRUSTED',
    holdEventId: null,
    holdReleasedAt: null,
    holdReleasedMs: null,
  };
}

/**
 * `sandbox-step4-3224b27` Deployment から Cloudflare 実配信時刻（`cfDeployedAt`）と識別子だけを抽出する。
 * GitHub 側の登録時刻（`createdAt` / `latestStatusCreatedAt`）へは一切代替しない。
 * `baseline` の `payload.cfDeployedAt` フォールバックは `latestDescription` が空または欠損のときだけ許可し、
 * 非空の `latestDescription` が不正な場合はフェイルクローズ（全項目 `null`）とする。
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
 *   liveProbeStatus: 'match' | 'mismatch' | 'unknown' | null,
 * }}
 */
export function extractRealCfDeploymentMeta({
  deployMode,
  latestDescription,
  payload,
}) {
  // 記録元はまとめて選び、不完全なステータスを基準登録の値で補わない。
  const description = String(latestDescription ?? '').trim();
  const parsed = parseStructuredKeyValues(description);
  const fields = parsed.ok ? parsed.fields : null;
  const baseline = !description && deployMode === 'baseline' ? payload : null;
  const at =
    fields && Object.hasOwn(fields, 'at') ? fields.at : baseline?.cfDeployedAt;
  const cfDeployedMs = parseStrictIsoMs(at);
  const probe = fields?.probe;
  return {
    cfDeployedAt: cfDeployedMs === null ? null : at.trim(),
    cfDeployedMs,
    cfVersionId: cleanMetaToken(fields?.ver ?? baseline?.cfVersionId),
    cfDeploymentId: cleanMetaToken(fields?.dep ?? baseline?.cfDeploymentId),
    liveProbeStatus:
      probe === 'match' || probe === 'mismatch' || probe === 'unknown'
        ? probe
        : null,
  };
}

/** @param {string} line */
function startsNewBlock(line) {
  return (
    /^[ \t]*$/.test(line) ||
    BACKTICK_FENCE_OPEN_PATTERN.test(line) ||
    TILDE_FENCE_OPEN_PATTERN.test(line) ||
    /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line) ||
    HTML_COMMENT_LINE_START_PATTERN.test(line) ||
    BLOCKQUOTE_LINE_PATTERN.test(line) ||
    LIST_ITEM_LINE_PATTERN.test(line) ||
    THEMATIC_BREAK_LINE_PATTERN.test(line)
  );
}

/**
 * 現在位置から同一ブロック内でちょうど `tickCount` 個連続するバッククォート列の開始位置を探す。
 * 空行・テーブル行・引用・リスト・水平線・コードフェンス開始行・ATX 見出し行・行頭 HTML コメントを越えては探索しない。
 * @param {string} text
 * @param {number} fromIndex
 * @param {number} tickCount
 * @returns {number}
 */
function findClosingBacktickRun(text, fromIndex, tickCount) {
  const len = text.length;
  const prevNl = fromIndex > 0 ? text.lastIndexOf('\n', fromIndex - 1) : -1;
  let currentLineStart = prevNl === -1 ? 0 : prevNl + 1;
  let j = fromIndex;
  while (j < len) {
    if (text[j] === '\n') {
      const currentLine = text.slice(currentLineStart, j);
      if (TABLE_ROW_LINE_PATTERN.test(currentLine)) {
        return -1;
      }
      const nextLineStart = j + 1;
      if (nextLineStart >= len) return -1;
      const nextNl = text.indexOf('\n', nextLineStart);
      const nextLineEnd = nextNl === -1 ? len : nextNl;
      const nextLine = text.slice(nextLineStart, nextLineEnd);
      if (startsNewBlock(nextLine) || TABLE_ROW_LINE_PATTERN.test(nextLine)) {
        return -1;
      }
      currentLineStart = nextLineStart;
      j += 1;
      continue;
    }
    if (text[j] === '`') {
      let runEnd = j;
      while (runEnd < len && text[runEnd] === '`') {
        runEnd += 1;
      }
      if (runEnd - j === tickCount) {
        return j;
      }
      j = runEnd;
      continue;
    }
    j += 1;
  }
  return -1;
}

// HTML コンテナや属性の中の見出し・判定行は通常の Markdown 表とは限らない。
/** @param {string} line */
function isReleaseRecordLine(line) {
  return (
    MEMO_HEADING_PATTERN.test(line) ||
    (TABLE_ROW_LINE_PATTERN.test(line) &&
      COMMENT_FIELDS.has(splitMarkdownTableCells(line)[0]))
  );
}

/**
 * HTML コメントとコードフェンス内の例示は公開判定に使わない。
 * インラインコード内の HTML コメント記法はそのまま残す。
 * @param {string} markdown
 * @param {Set<number>} [topLevelOffsets]
 */
function scanVisibleMarkdown(markdown, topLevelOffsets) {
  const text = markdown.replace(/\r\n?/g, '\n');
  const len = text.length;
  /** @type {string[]} */
  const out = [];
  /** @type {'normal' | 'fence' | 'comment'} */
  let state = 'normal';
  let fenceChar = '';
  let fenceLen = 0;
  let listIndent = '';
  let fenceIndent = '';
  let quotedFence = false;
  let indentedExample = false;
  /** @type {{key:string,start:number}[]} */
  const containers = [];
  let openedAt = 0;
  let htmlUntilBlank = -1;
  let nestedAt = -1;
  let i = 0;

  while (i < len) {
    if (state === 'fence') {
      const nl = text.indexOf('\n', i);
      const lineEnd = nl === -1 ? len : nl;
      const raw = text.slice(i, lineEnd);
      // リストや引用を出た行までコード例に取り込むと、後続の取消を見落とす。
      const content = raw.slice(fenceIndent.length);
      const quote = quotedFence ? QUOTE_MARKER.exec(content)?.[0] : '';
      if ((raw.trim() && !raw.startsWith(fenceIndent)) || quote === undefined) {
        state = 'normal';
        continue;
      }
      const line = content.slice(quote.length);
      const closeMatch =
        fenceChar === '`'
          ? BACKTICK_FENCE_CLOSE_PATTERN.exec(line)
          : TILDE_FENCE_CLOSE_PATTERN.exec(line);
      if (closeMatch && closeMatch[1].length >= fenceLen) {
        state = 'normal';
        fenceChar = '';
        fenceLen = 0;
      }
      if (nl !== -1) out.push('\n');
      i = nl === -1 ? len : nl + 1;
      continue;
    }

    if (state === 'comment') {
      const closeIdx = text.indexOf('-->', i);
      const prefix = text.slice(
        text.lastIndexOf('\n', openedAt - 1) + 1,
        openedAt,
      );
      const comment = text.slice(i, closeIdx < 0 ? len : closeIdx);
      // 表のセル内で閉じないコメントは次の行を隠せない。
      if (
        TABLE_ROW_LINE_PATTERN.test(prefix) &&
        (closeIdx < 0 || comment.includes('\n'))
      ) {
        out.push('<!--');
        state = 'normal';
        continue;
      }
      if (closeIdx < 0) break;
      if (
        prefix.trim() &&
        comment.includes('\n') &&
        comment.split('\n').some(isReleaseRecordLine)
      )
        nestedAt = openedAt;
      out.push(comment.replace(/[^\n]/g, ''));
      state = 'normal';
      i = closeIdx + 3;
      continue;
    }

    if (i === 0 || text[i - 1] === '\n') {
      const nl = text.indexOf('\n', i);
      const lineEnd = nl === -1 ? len : nl;
      const line = text.slice(i, lineEnd);
      const marker = LIST_ITEM_LINE_PATTERN.exec(line)?.[0];
      if (marker) listIndent = ' '.repeat(marker.length);
      else if (line.trim() && !line.startsWith(listIndent)) listIndent = '';
      // 空行から始まる字下げ例だけを除き、表直後の取消行は残す。
      indentedExample =
        !listIndent &&
        /^(?: {4}| {0,3}\t)/.test(line) &&
        (indentedExample || text[i - 2] === '\n');
      if (indentedExample) {
        if (nl !== -1) out.push('\n');
        i = nl === -1 ? len : nl + 1;
        continue;
      }
      const quote = QUOTE_MARKER.exec(line.slice(listIndent.length))?.[0] ?? '';
      const content = line.slice(listIndent.length + quote.length);
      const fenceOpen =
        BACKTICK_FENCE_OPEN_PATTERN.exec(content) ??
        TILDE_FENCE_OPEN_PATTERN.exec(content);
      if (fenceOpen) {
        openedAt = i;
        state = 'fence';
        fenceIndent = listIndent;
        quotedFence = Boolean(quote);
        fenceChar = fenceOpen[1][0];
        fenceLen = fenceOpen[1].length;
        if (nl !== -1) out.push('\n');
        i = nl === -1 ? len : nl + 1;
        continue;
      }

      // GFM の生 HTML は開始行の種類によって、終端文字列または空行まで続く。
      const rawBlock = /^ {0,3}(<\?|<!\[CDATA\[|<![a-z])/i.exec(line);
      if (rawBlock) {
        const end =
          rawBlock[1] === '<?'
            ? '?>'
            : rawBlock[1] === '<![CDATA['
              ? ']]>'
              : '>';
        const close = text.indexOf(end, i + rawBlock[0].length);
        const blockEnd = close < 0 ? len : close + end.length;
        const block = text.slice(i, blockEnd);
        if (block.split('\n').some(isReleaseRecordLine)) nestedAt = i;
        out.push(block);
        i = blockEnd;
        continue;
      }
      if (!line.trim()) htmlUntilBlank = -1;
      if (/^ {0,3}<\/?[a-z][\w-]*(?=[\s/>])/i.test(line)) htmlUntilBlank = i;
      const htmlStart = containers[0]?.start ?? htmlUntilBlank;
      if (htmlStart >= 0 && isReleaseRecordLine(line)) nestedAt = htmlStart;
      if (!listIndent && !quote && htmlStart < 0) topLevelOffsets?.add(i);
    }

    if (
      text[i] === '\\' &&
      i + 1 < len &&
      (text[i + 1] === '\\' || text[i + 1] === '`' || text[i + 1] === '<')
    ) {
      out.push(text[i], text[i + 1]);
      i += 2;
      continue;
    }

    if (text.startsWith('<!--', i)) {
      if (text.startsWith('<!-->', i)) {
        i += 5;
        continue;
      }
      if (text.startsWith('<!--->', i)) {
        i += 6;
        continue;
      }
      openedAt = i;
      state = 'comment';
      i += 4;
      continue;
    }

    if (text[i] === '<') {
      HTML_TAG_AT.lastIndex = i;
      const tag = HTML_TAG_AT.exec(text);
      if (tag) {
        if (tag[0].split('\n').some(isReleaseRecordLine)) nestedAt = i;
        const key = tag[2].toLowerCase();
        // 折りたたみ、取消、引用、コードなどは空行の後も表示に影響する。
        if (tag[1]) {
          if (containers.at(-1)?.key === key) containers.pop();
        } else if (
          // HTML の非空要素は /> でも閉じない。通知識別行には最上位の行だけを使う。
          (topLevelOffsets &&
            htmlUntilBlank >= 0 &&
            !HTML_VOID_ELEMENT.test(key)) ||
          /^(?:details|summary|del|s|strike|blockquote|pre|code|script|style|textarea|table)$/.test(
            key,
          )
        ) {
          containers.push({ key, start: i });
        }
        out.push(tag[0]);
        i = HTML_TAG_AT.lastIndex;
        continue;
      }
    }

    if (text[i] === '`') {
      let runEnd = i;
      while (runEnd < len && text[runEnd] === '`') {
        runEnd += 1;
      }
      const tickCount = runEnd - i;
      const closeIdx = findClosingBacktickRun(text, runEnd, tickCount);
      if (closeIdx !== -1) {
        out.push(text.slice(i, closeIdx + tickCount));
        i = closeIdx + tickCount;
      } else {
        out.push(text.slice(i, runEnd));
        i = runEnd;
      }
      continue;
    }

    out.push(text[i]);
    i += 1;
  }

  const offset = state === 'normal' ? nestedAt : openedAt;
  const diagnostic =
    offset < 0
      ? null
      : memoProblem(
          text.slice(0, offset).split('\n').length - 1,
          state === 'normal'
            ? 'から始まる HTML 要素やコメントの外に表と見出しを置いてください'
            : `の${state === 'fence' ? 'コードフェンス' : 'HTML コメント'}を閉じてください`,
        );
  return { visible: out.join(''), diagnostic, source: text };
}

/**
 * 通知の識別行自体が HTML コメントなので、除去前の行頭が例示の外にあるかを使う。
 * @param {string[]} lines
 */
export function topLevelMarkdownLines(lines) {
  const offsets = new Set();
  scanVisibleMarkdown(lines.join('\n'), offsets);
  let start = 0;
  return lines.map((line) => {
    const topLevel = offsets.has(start);
    start += line.length + 1;
    return topLevel ? line : '';
  });
}

/** @param {string} markdown */
export function stripVisibleMarkdownIgnoredRegions(markdown) {
  return scanVisibleMarkdown(markdown).visible;
}

/**
 * 文字列 `str` の位置 `index` の文字が直前の連続バックスラッシュによりエスケープされているか返す。
 * @param {string} str
 * @param {number} index
 * @returns {boolean}
 */
function isEscapedAt(str, index) {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && str[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * GFM テーブル行を非エスケープの `|` でセル分割し、セル内の `\|` を `|` に戻す。
 * 直前の連続 `\` が奇数個なら `|` はエスケープ扱い、偶数個ならセル区切り扱いとする。
 * @param {string} row
 * @returns {string[]}
 */
function splitMarkdownTableCells(row) {
  const trimmed = row.trim();
  const hasLeadingPipe = trimmed.startsWith('|');
  const hasTrailingPipe =
    trimmed.length > 1 &&
    trimmed.endsWith('|') &&
    !isEscapedAt(trimmed, trimmed.length - 1);
  const inner = trimmed.slice(
    hasLeadingPipe ? 1 : 0,
    hasTrailingPipe ? trimmed.length - 1 : trimmed.length,
  );

  /** @type {string[]} */
  const cells = [];
  let current = '';
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === '|') {
      if (isEscapedAt(inner, i)) {
        current = `${current.slice(0, -1)}|`;
      } else {
        cells.push(current.trim());
        current = '';
      }
      continue;
    }
    current += inner[i];
  }
  cells.push(current.trim());
  return cells;
}

/**
 * 装飾を解釈して許可を作ることはしない。表の項目名・見出しに予約語の文字が
 * 順番に現れるときは、別の記録と紛らわしいため拒否する。
 * @param {string} raw
 * @param {string} reserved
 */
function containsLabel(raw, reserved) {
  const text = decodeNumericReferences(raw);
  let from = 0;
  for (const char of reserved) {
    if (char === ' ') continue;
    const index = text.indexOf(char, from);
    if (index < 0) return false;
    from = index + 1;
  }
  return true;
}

/**
 * 読み取れない過去の版では装飾された判定も新規記入の根拠にはできない。
 * @param {string} body
 */
export function mayContainReleaseDecision(body) {
  return body
    .split(/\r\n?|\n/)
    .some(
      (line) =>
        containsLabel(line, '公開可能') ||
        (line.includes('|') && containsLabel(line, '公開前判定')),
    );
}

/**
 * @typedef {{label: string, value: string, line: number}} ReviewRow
 * @typedef {'DUPLICATE_MEMO_ROW'|'INVALID_MEMO_TABLE'|'INVALID_MEMO_HEADING'|'MULTIPLE_MEMO_SECTIONS'} MemoFormatError
 */

/**
 * @param {number} index
 * @param {string} message
 * @param {MemoFormatError} [reason]
 */
function memoProblem(index, message, reason = 'INVALID_MEMO_TABLE') {
  return /** @type {const} */ ({
    ok: false,
    reason,
    diagnostic: `${index + 1} 行目${message}`,
  });
}

// 補足では公開を許可しない。結果語を含む場合だけ、正本と矛盾しない書式かを調べる。
function isAffirmativeNote(label, value) {
  if (label.endsWith('説明')) {
    const change = /^(修正|変更|更新)前[^、。]+[、。]\1後(?:に|は)(.+)$/.exec(
      value,
    );
    if (change)
      return /^(?:(?:合格|公開可能)(?:です|でした)?|成功(?:しました)?)。?$/.test(
        change[2],
      );
  }
  const summary = value
    .replace(/、未検証なし。?$/, '')
    .replace(/[（(]\d[\d,]*件[）)]/g, '')
    .replace(/。$/, '');
  if (/不合格|未合格|未検証|公開保留/.test(summary)) return false;
  const items = summary.split(/[、。]/);
  return items.every((item, index) => {
    const verdict = /(?:合格|公開可能)(?:です|でした)?$/.exec(item);
    if (!verdict)
      return index < items.length - 1 && !/合格|公開可能/.test(item);
    let prefix = item.slice(0, verdict.index);
    if (label.endsWith('確認方法'))
      prefix = prefix.replace(/合格した(?:場合|とき)に?$/, '');
    return !/合格|公開可能/.test(prefix);
  });
}

/**
 * 表の外では説明文の部分一致を重複としない。装飾や不可視文字だけを挟んだ項目名は区別できない。
 * @param {string} label
 * @param {Set<string>} fields
 * @param {string} [tableValue]
 * @param {string} [headSha]
 */
function competingLabel(label, fields, tableValue, headSha) {
  const plain = decodeNumericReferences(label)
    .replace(HTML_TAG, '')
    .replace(INVISIBLE_ENTITY, '')
    .replace(/[\s\p{Default_Ignorable_Code_Point}*_~`]/gu, '');
  return [...fields].find((field) => {
    const name = field.replaceAll(' ', '');
    if (plain === name || (plain.includes('[') && containsLabel(plain, field)))
      return true;
    if (tableValue === undefined || !plain.includes(name)) return false;
    const parts = plain.split(/[\p{P}\p{S}]+/u);
    const namesField = parts.some((part) => part.endsWith(name));
    if (plain.endsWith('訂正') || (namesField && plain.includes('訂正')))
      return true;
    const visible = visibleCellText(tableValue).replace(/[*_`~]/gu, '');
    if (field === 'head SHA') {
      if (
        headSha &&
        readToken(tableValue) === headSha &&
        /\p{L}/u.test(plain.replace(name, ''))
      )
        return false;
      const candidate = visible.replace(/\brun\s*#?\s*\d{1,20}\b/gi, '');
      if (namesField || /\b[a-f0-9]{4,}\b/i.test(candidate)) return true;
    }
    if (parts.includes(name)) return true;
    if (!COMMENT_FIELDS.has(field)) return false;
    const value = visible.replace(/\s/gu, '');
    if (/[a-f0-9]{40}/i.test(value)) return true;
    if (!/合格|未検証|公開(?:保留|可能)/.test(value)) return false;
    return (
      namesField || plain.includes('訂正') || !isAffirmativeNote(plain, value)
    );
  });
}

/**
 * @param {string[]} lines
 * @param {string[]} source
 * @param {number} [memoStart]
 */
function readReleaseRows(lines, source, memoStart) {
  /** @type {Map<string, ReviewRow>} */
  const rows = new Map();
  /** @type {ReviewRow[]} */
  const notes = [];
  let hiddenReference = false;
  const isMemo = memoStart !== undefined;
  const fields = isMemo ? MEMO_FIELDS : COMMENT_FIELDS;
  let headSha;
  // 証跡コメントでは head SHA がある表を起点にする。別表から結果を補わない。
  let start =
    memoStart ??
    lines.findIndex(
      (line) =>
        TABLE_ROW_LINE_PATTERN.test(line) &&
        splitMarkdownTableCells(line)[0] === 'head SHA',
    );
  if (!isMemo) {
    if (start < 0)
      return /** @type {const} */ ({ ok: false, reason: 'INVALID_MEMO_TABLE' });
    headSha = readToken(splitMarkdownTableCells(lines[start])[1]);
    while (
      start > 0 &&
      TABLE_ROW_LINE_PATTERN.test(lines[start - 1]) &&
      !TABLE_DIVIDER.test(lines[start - 1])
    )
      start--;
    const header = source[start - 2] ?? '';
    if (
      !TABLE_DIVIDER.test(source[start - 1] ?? '') ||
      !(MEMO_HEADER.test(header) || EVIDENCE_HEADER.test(header))
    )
      return memoProblem(
        start,
        'の上に列見出し（項目・内容または記入内容）と区切り行が必要です',
      );
  }
  let end = start;
  while (
    end < lines.length &&
    TABLE_ROW_LINE_PATTERN.test(lines[end]) &&
    !TABLE_DIVIDER.test(lines[end])
  )
    end++;

  // GFM では行頭の縦棒を省いても表が続く。競合は表示範囲全体で調べ、判定値はひな形の行だけから取る。
  let conflictEnd = end;
  while (conflictEnd < lines.length && !startsNewBlock(source[conflictEnd]))
    conflictEnd++;
  let tableEnd = end;
  while (tableEnd < conflictEnd && !TABLE_BLOCK_START.test(source[tableEnd]))
    tableEnd++;

  const text = lines.join('\n');
  // HTML 表では次のセルや行の前の終了タグが省略されることがある。
  for (const cell of text.matchAll(
    /<t[hd]\b[^>]*>([\s\S]*?)(?=<\/?t[hdr]\b|$)/gi,
  )) {
    if (competingLabel(cell[1], fields))
      return memoProblem(
        text.slice(0, cell.index).split('\n').length - 1,
        'の HTML 表に同じ項目があります。過去の記録はコードブロックで引用してください',
        'DUPLICATE_MEMO_ROW',
      );
  }

  for (const [index, line] of lines.entries()) {
    const raw = line.trim();
    const inRecord = start <= index && index < end;
    const inTable = start <= index && index < tableEnd;
    if (
      !inRecord &&
      isMemo &&
      (raw.includes('公開保留') ||
        (raw.includes('|') && [...fields].some((field) => raw.includes(field))))
    )
      notes.push({ label: '表の外', value: raw, line: index + 1 });
    if (!line.includes('|')) continue;
    const [label, ...cells] = splitMarkdownTableCells(raw);
    // GFM は HTML コメントより先に列を分ける。機械判定値はコメントの両側から合成しない。
    const original =
      source[index] === line ? null : splitMarkdownTableCells(source[index]);
    const intact =
      !original ||
      (original.length === cells.length + 1 &&
        original[0] === label &&
        (NOTE_FIELDS.has(label) ||
          original[1]?.replace(/<!--.*?-->/g, ' ').trim() === cells[0]));
    if (!fields.has(label)) {
      if (
        original &&
        raw.startsWith('|') &&
        original.length !== cells.length + 1 &&
        original.some((cell) =>
          [...fields].some((field) => containsLabel(cell, field)),
        )
      )
        return memoProblem(
          index,
          'のコメントが列を分けています。縦棒をエスケープしてください',
        );
      const nearTable = start <= index && index < conflictEnd;
      let conflict = competingLabel(
        label,
        fields,
        nearTable ? (cells[0] ?? '') : undefined,
        cells.length === 1 && intact ? headSha : undefined,
      );
      if (BLOCKQUOTE_LINE_PATTERN.test(raw) || LIST_ITEM_LINE_PATTERN.test(raw))
        conflict ??= competingLabel(
          cells[0] ?? '',
          fields,
          nearTable ? (cells[1] ?? '') : undefined,
        );
      if (conflict)
        return memoProblem(
          index,
          `の項目名が「${conflict}」と競合しています。訂正するときは元の行を編集してください`,
          'DUPLICATE_MEMO_ROW',
        );
      if (isMemo && inTable)
        return memoProblem(
          index,
          'の余分な行を表の外に移し、ひな形の 9 項目だけを残してください',
          'DUPLICATE_MEMO_ROW',
        );
      continue;
    }
    // 表から離れた「head SHA | 説明」は列の区切りだけでは記録にならない。
    if (
      label.endsWith(' SHA') &&
      !raw.startsWith('|') &&
      !raw.endsWith('|') &&
      cells.length === 1 &&
      !lines[index - 1]?.trim() &&
      !lines[index + 1]?.trim() &&
      !/[a-f0-9]{40}/i.test(cells[0])
    )
      continue;
    if (
      !TABLE_ROW_LINE_PATTERN.test(line) ||
      !raw.endsWith('|') ||
      isEscapedAt(raw, raw.length - 1) ||
      !cells.length
    )
      return memoProblem(
        index,
        'の行頭と行末を縦棒で囲み、項目と内容を分けてください',
        'DUPLICATE_MEMO_ROW',
      );
    if (!inRecord && (isMemo || label !== '公開前判定')) {
      if (index >= end && !lines[end]?.trim() && !rows.has(label))
        return memoProblem(
          end,
          'の空行を取り除き、同じ表に続けて記入してください',
          'DUPLICATE_MEMO_ROW',
        );
      return memoProblem(
        index,
        `の「${label}」は正本の表の外にあります。ひな形の表に一度だけ記入してください`,
        'DUPLICATE_MEMO_ROW',
      );
    }
    if (rows.has(label))
      return memoProblem(
        index,
        `の「${label}」が重複しています。表に一度だけ記入してください`,
        'DUPLICATE_MEMO_ROW',
      );
    if (!intact || (original && !TABLE_ROW_LINE_PATTERN.test(source[index])))
      return memoProblem(
        index,
        'の項目名・値・列がコメントで分断されています。注記は値の前後に置き、縦棒をエスケープしてください',
      );
    // 2 列の表で表示される値だけで記入の有無を判定し、後続列の参照も検査する。
    const first = cells[0];
    const missing =
      cells.length > 1 &&
      (isNoneOrEmptyValue(first) || isPlaceholderText(first));
    const value = missing ? first : cells.join(' | ').trim();
    if (label === '確認結果・証跡リンク' && !missing) {
      hiddenReference = cells
        .slice(1)
        .some(
          (cell) =>
            cell.match(ANY_HTTP_URL_PATTERN) || cell.includes('#issuecomment-'),
        );
    }
    const row = { label, value, line: index + 1 };
    rows.set(label, row);
    if (NOTE_FIELDS.has(label)) notes.push(row);
  }
  return /** @type {const} */ ({ ok: true, rows, notes, hiddenReference });
}

/** @param {string | undefined} value */
function readToken(value) {
  return (value ?? '').replace(/^\x60([^\x60]+)\x60$/, '$1').trim();
}

/**
 * @param {string[]} lines
 * @param {string[]} source
 * @returns {{ok:false, reason:'MISSING_MEMO_SECTION'}|ReturnType<typeof memoProblem>|{ok:true,start:number}}
 */
function findMemoSection(lines, source) {
  let start = -1;
  let ambiguous = -1;
  for (const [index, line] of lines.entries()) {
    if (MEMO_HEADING_PATTERN.test(line)) {
      if (start >= 0)
        return memoProblem(
          index,
          'の見出しが重複しています。差分検証メモを一つにまとめてください',
          'MULTIPLE_MEMO_SECTIONS',
        );
      if (!MEMO_HEADING_PATTERN.test(source[index]))
        return memoProblem(index, 'の見出しからコメントを取り除いてください');
      start = index + 1;
    } else if (
      (ATX_HEADING_PATTERN.test(line) ||
        /^\s*<h[1-6]\b/i.test(line) ||
        /^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[index + 1] ?? '')) &&
      containsLabel(line, '差分検証メモ')
    ) {
      const title = line
        .replace(ATX_HEADING_PATTERN, '')
        .replace(/\s+#+\s*$/, '');
      let next = index + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (
        competingLabel(title, MEMO_TITLES) ||
        (TABLE_ROW_LINE_PATTERN.test(lines[next] ?? '') &&
          isReleaseRecordLine(lines[next]))
      )
        ambiguous = index;
    }
  }
  if (ambiguous >= 0)
    return memoProblem(
      ambiguous,
      'の見出しを確認してください。「### 差分検証メモ」を装飾せず一つだけ置いてください',
      'INVALID_MEMO_HEADING',
    );
  if (start < 0) return { ok: false, reason: 'MISSING_MEMO_SECTION' };
  while (start < lines.length && !lines[start].trim()) start++;
  if (!MEMO_HEADER.test(source[start] ?? ''))
    return memoProblem(
      start,
      source[start] && !source[start].includes('|')
        ? 'の説明を表の後に移し、見出し直下に表を置いてください'
        : 'に列見出し「項目」「内容」をひな形どおりに記入してください',
    );
  if (!TABLE_DIVIDER.test(source[start + 1] ?? ''))
    return memoProblem(start + 1, 'に 2 列の区切り行を記入してください');
  return { ok: true, start: start + 2 };
}

/** @param {string} label */
function referenceLabel(label) {
  return label
    .replace(/\n[\t >]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase()
    .toLowerCase();
}

/**
 * PR 本文の単一可視セクション `### 差分検証メモ` を厳格に解析する。
 * HTML コメントやコードブロック内の例示は除外し、同一リポジトリ以外の URL は
 * `externalEvidenceUrls` として分離して外部コメント片の誤認識を防ぐ。
 * @param {unknown} body
 * @param {string} repoFullName
 * @param {number} [prNumber]
 * @returns {
 *   | {
 *       ok: false,
 *       reason:
 *         | 'EMPTY_PR_BODY'
 *         | 'MISSING_MEMO_SECTION'
 *         | 'INVALID_MEMO_HEADING'
 *         | 'INVALID_MEMO_TABLE'
 *         | 'MULTIPLE_MEMO_SECTIONS'
 *         | 'DUPLICATE_MEMO_ROW',
 *       diagnostic?: string,
 *     }
 *   | {
 *       ok: true,
 *       notes: ReviewRow[],
 *       memo: {
 *         lastDeployedSha: string,
 *         baseSha: string,
 *         headSha: string,
 *         holdEventId: string,
 *         impactSummary: string,
 *         requiredResult: string,
 *         evidenceCell: string,
 *         unverifiedCell: string,
 *         decision: string,
 *         evidenceRefs: Array<
 *           | { kind: 'comment', commentId: number, repo: string }
 *           | { kind: 'run', runId: number, repo: string }
 *         >,
 *         externalEvidenceUrls: string[],
 *         invalidEvidenceReference: boolean,
 *       },
 *     }
 * }
 */
export function parseCanonicalPrMemo(body, repoFullName, prNumber) {
  if (typeof body !== 'string' || body.trim().length === 0) {
    return { ok: false, reason: 'EMPTY_PR_BODY' };
  }
  const { visible, diagnostic, source } = scanVisibleMarkdown(body);
  const lines = visible.split('\n');
  const original = source.split('\n');
  const section = diagnostic ?? findMemoSection(lines, original);
  const record = section.ok
    ? readReleaseRows(lines, original, section.start)
    : section;
  if (!record.ok)
    return 'diagnostic' in record
      ? { ...record, diagnostic: `PR 本文 ${record.diagnostic}` }
      : record;
  const { rows, notes } = record;
  const lastDeployedSha = readToken(rows.get('前回配信 SHA')?.value);
  const baseSha = readToken(rows.get('base SHA')?.value);
  const headSha = readToken(rows.get('head SHA')?.value);
  const holdEventId = readToken(rows.get('保留解除基準')?.value);
  const impactSummary = rows.get('影響範囲と選定理由')?.value ?? '';
  const evidenceCell = rows.get('確認結果・証跡リンク')?.value ?? '';
  const unverifiedCell = rows.get('未検証の必須項目と理由')?.value ?? '';
  const decision = readToken(rows.get('公開前判定')?.value);

  return {
    ok: true,
    notes,
    memo: {
      lastDeployedSha,
      baseSha,
      headSha,
      holdEventId,
      impactSummary,
      requiredResult: readToken(rows.get('公開前必須結果')?.value),
      evidenceCell,
      unverifiedCell,
      decision,
      ...parseEvidenceReferences(
        evidenceCell,
        visible,
        repoFullName,
        prNumber,
        record.hiddenReference,
      ),
    },
  };
}

/**
 * @param {string} evidenceCell
 * @param {string} visible
 * @param {string} repoFullName
 * @param {number} [prNumber]
 * @param {boolean} [hiddenReference]
 */
function parseEvidenceReferences(
  evidenceCell,
  visible,
  repoFullName,
  prNumber,
  hiddenReference,
) {
  const repo = repoFullName.trim().toLowerCase();
  const externalUrls = new Set();
  const commentIds = new Set();
  const runIds = new Set();
  // 引用・リスト内も含め、証跡欄のラベルと対応する参照定義だけを検出する。
  const definitions = new Set();
  for (const [, label] of visible.matchAll(
    /^[\t >*+\d.)-]*\[((?:\\.|[^[\]\\])+)\]:/gm,
  )) {
    definitions.add(referenceLabel(label));
  }
  let invalidEvidenceReference = hiddenReference === true;
  /** @param {string} url */
  function recordUrl(url) {
    const github = GITHUB_REPO_URL_PATTERN.exec(url);
    if (!github || github[1].toLowerCase() !== repo) {
      externalUrls.add(url);
    } else {
      const comment = COMMENT_PATH_PATTERN.exec(github[2]);
      const run = RUN_PATH_PATTERN.exec(github[2]);
      if (comment && prNumber !== undefined && Number(comment[1]) !== prNumber)
        invalidEvidenceReference = true;
      const id = Number(comment?.[2] ?? run?.[1]);
      if (!Number.isSafeInteger(id)) invalidEvidenceReference = true;
      else if (comment) commentIds.add(id);
      else runIds.add(id);
    }
  }

  // 明示リンクは宛先全体を照合する。裸の URL に続く句読点と装飾だけを除く。
  const summaries = evidenceCell
    .replace(
      /(!?)\[([^[\]]*)\]\(\s*(?:<((?:https?:)?\/\/[^<>\s]+)>|((?:https?:)?\/\/[^\s()<>]+))\s*\)/gi,
      (_, image, label, angled, plain) => {
        if (image || isNoneOrEmptyValue(label)) invalidEvidenceReference = true;
        recordUrl(angled ?? plain);
        // リンクの表示名は隣の角括弧を解釈するときの本文に含める。宛先としては再解釈しない。
        return ` ${label.replace(/[^\p{L}\p{N}]/gu, '')} `;
      },
    )
    .replace(HTML_TAG, (tag, _close, name) => {
      if (name.toLowerCase() !== 'a') return tag;
      for (const [, href] of tag.matchAll(/\shref\s*=\s*["']?([^"'\s>]*)/gi)) {
        if (!/^(?:https?:)?\/\//i.test(href)) invalidEvidenceReference = true;
        else recordUrl(href);
      }
      return ' ';
    })
    .replace(ANY_HTTP_URL_PATTERN, (url) => {
      recordUrl(url.replace(/[*.~!;:]+$/, ''));
      return '\n';
    })
    .replace(SHORT_COMMENT_REF_PATTERN, (_, digits) => {
      const id = Number(digits);
      if (!Number.isSafeInteger(id)) invalidEvidenceReference = true;
      else commentIds.add(id);
      return '\n';
    })
    .split('\n');
  invalidEvidenceReference ||= summaries.some((summary) => {
    const hasText = /[\p{L}\p{N}]/u.test(
      summary.replace(HTML_TAG, '').replace(/\[[^[\]]*\]/g, ''),
    );
    const outsideCode = summary.replace(
      /(?<![\\`])(`+)(?!`)[^`]+\1(?!`)/g,
      (part) => ' '.repeat(part.length),
    );
    if (/(?:(?<!&)#|\bGH-)\d+\b/i.test(outsideCode)) return true;
    const plain = outsideCode.replace(/\[[^[\]]*\](?![[(])/g, (raw, offset) => {
      const label = summary.slice(offset + 1, offset + raw.length - 1);
      return (hasText || /\s/.test(label) || /^x$/i.test(label)) &&
        !definitions.has(referenceLabel(label))
        ? ''
        : raw;
    });
    return plain.includes('[') || /\w+:\/\//.test(plain);
  });

  /** @type {Array<{ kind: 'comment', commentId: number, repo: string } | { kind: 'run', runId: number, repo: string }>} */
  const evidenceRefs = [];
  for (const commentId of commentIds) {
    evidenceRefs.push({ kind: 'comment', commentId, repo: repoFullName });
  }
  for (const runId of runIds) {
    evidenceRefs.push({ kind: 'run', runId, repo: repoFullName });
  }

  return {
    evidenceRefs,
    externalEvidenceUrls: [...externalUrls],
    invalidEvidenceReference,
  };
}

/**
 * 自由記述は記入の有無だけを検査し、合否は公開前必須結果で判定する。
 * @param {ReturnType<typeof parseCanonicalPrMemo> & { ok: true }} parsed
 */
export function validateCanonicalMemoContent({ memo }) {
  if (
    isNoneOrEmptyValue(memo.impactSummary) ||
    isPlaceholderText(memo.impactSummary)
  ) {
    return { ok: false, reason: 'IMPACT_SUMMARY_MISSING' };
  }
  if (memo.externalEvidenceUrls.length > 0) {
    return { ok: false, reason: 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE' };
  }
  if (memo.invalidEvidenceReference) {
    return { ok: false, reason: 'EVIDENCE_REFERENCE_INVALID' };
  }
  if (
    isNoneOrEmptyValue(memo.evidenceCell) ||
    isPlaceholderText(memo.evidenceCell)
  ) {
    return { ok: false, reason: 'EVIDENCE_MISSING' };
  }
  if (
    EMPTY_VALUE_PATTERN.test(visibleCellText(memo.unverifiedCell)) ||
    isPlaceholderText(memo.unverifiedCell)
  ) {
    return { ok: false, reason: 'UNVERIFIED_FIELD_MISSING' };
  }
  if (memo.requiredResult !== '合格') {
    return { ok: false, reason: 'REQUIRED_RESULT_NOT_PASSED' };
  }
  return { ok: true, reason: 'OK' };
}

/**
 * @param {unknown} body
 * @param {string} [expectedHeadSha]
 */
export function inspectEvidenceCommentBody(body, expectedHeadSha) {
  const { visible, diagnostic, source } = scanVisibleMarkdown(
    typeof body === 'string' ? body : '',
  );
  if (!visible.trim()) return { ok: false, reason: 'EVIDENCE_COMMENT_EMPTY' };

  const invalid = {
    ok: false,
    reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
  };
  const record =
    diagnostic ?? readReleaseRows(visible.split('\n'), source.split('\n'));
  if (!record.ok)
    return 'diagnostic' in record
      ? { ...invalid, diagnostic: record.diagnostic }
      : invalid;
  const head = record.rows.get('head SHA');
  const result = record.rows.get('公開前必須結果');
  const decision = record.rows.get('公開前判定');
  if (!head || !result) return invalid;
  const headSha = readToken(head.value);
  if (
    !isSha40(headSha) ||
    (expectedHeadSha !== undefined && headSha !== expectedHeadSha)
  )
    return {
      ...invalid,
      diagnostic: `${head.line} 行目に対象の head SHA を 40 桁で記入してください`,
    };
  if (readToken(result.value) !== '合格')
    return {
      ...invalid,
      diagnostic: `${result.line} 行目の「公開前必須結果」が「合格」ではありません`,
    };
  if (decision && readToken(decision.value) !== '公開可能')
    return {
      ...invalid,
      diagnostic: `${decision.line} 行目の「公開前判定」が「公開可能」ではありません`,
    };
  return { ok: true, reason: 'OK' };
}

/**
 * @param {unknown} body
 * @param {string} [expectedHeadSha]
 */
export function verifyEvidenceCommentBody(body, expectedHeadSha) {
  const { ok, reason } = inspectEvidenceCommentBody(body, expectedHeadSha);
  return { ok, reason };
}

/**
 * @param {{ body: unknown, issue_url?: string }} comment
 * @param {{ headSha: string, prNumber: number }} target
 */
export function verifyEvidenceComment(comment, target) {
  const result = inspectEvidenceCommentBody(comment.body, target.headSha);
  if (!result.ok) return result;
  if (
    !isSha40(target.headSha) ||
    !Number.isSafeInteger(target.prNumber) ||
    typeof comment.issue_url !== 'string' ||
    !comment.issue_url.endsWith(`/issues/${target.prNumber}`)
  ) {
    return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
  }
  return result;
}

const EVIDENCE_WORKFLOWS = new Map([
  ['.github/workflows/ci.yml', new Set(['pull_request', 'workflow_dispatch'])],
]);

/**
 * @param {{ repository?: {full_name?: string}, head_sha?: string, path: string, event: string }} run
 * @param {string} repo
 * @param {string} headSha
 */
// mutator-critical
export function matchesEvidenceRun(run, repo, headSha) {
  return (
    run.repository?.full_name?.toLowerCase() === repo.toLowerCase() &&
    isSha40(headSha) &&
    run.head_sha === headSha &&
    EVIDENCE_WORKFLOWS.get(run.path)?.has(run.event) === true
  );
}

/**
 * @param {ReturnType<typeof parseCanonicalPrMemo>} parsed
 * @param {{ baseSha: string, headSha: string, holdEventId: string }} expected
 */
export function evaluateMemoForRelease(parsed, expected) {
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  const { memo } = parsed;
  if (memo.decision.startsWith('公開保留'))
    return { ok: false, reason: 'PR_DECISION_HOLD' };
  if (memo.decision !== '公開可能')
    return { ok: false, reason: 'PR_DECISION_NOT_RELEASABLE' };
  if (!memo.holdEventId || memo.holdEventId !== expected.holdEventId)
    return { ok: false, reason: 'HOLD_EVENT_ID_MISMATCH' };
  if (!isSha40(memo.baseSha) || memo.baseSha !== expected.baseSha)
    return { ok: false, reason: 'RECORDED_BASE_SHA_MISMATCH' };
  if (!isSha40(memo.headSha) || memo.headSha !== expected.headSha)
    return { ok: false, reason: 'RECORDED_HEAD_SHA_MISMATCH' };
  if (!isSha40(memo.lastDeployedSha))
    return { ok: false, reason: 'RECORDED_LAST_DEPLOYED_SHA_INVALID' };
  return validateCanonicalMemoContent(parsed);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function toUtf8Text(value) {
  return Buffer.isBuffer(value)
    ? value.toString('utf8')
    : typeof value === 'string'
      ? value
      : '';
}

/**
 * @param {string} candidate
 * @returns {number | null}
 */
function extractJsonStatusFromCandidate(candidate) {
  const trimmed = candidate.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    if (
      typeof parsed.status === 'number' &&
      Number.isInteger(parsed.status) &&
      parsed.status >= 100 &&
      parsed.status <= 999
    ) {
      return parsed.status;
    }
    if (
      typeof parsed.status === 'string' &&
      THREE_DIGIT_STATUS_PATTERN.test(parsed.status.trim())
    ) {
      return Number(parsed.status.trim());
    }
  } catch {
    // JSON オブジェクトでない行・出力は無視して後続の判定へ進む。
  }
  return null;
}

/**
 * @param {string} text
 * @returns {number | null}
 */
function extractJsonStatusFromText(text) {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const whole = extractJsonStatusFromCandidate(trimmed);
  if (whole !== null) return whole;
  for (const line of text.split(/\r?\n/)) {
    const lineStatus = extractJsonStatusFromCandidate(line);
    if (lineStatus !== null) return lineStatus;
  }
  return null;
}

/**
 * @param {string} text
 * @returns {number | null}
 */
function extractTrailingHttpStatusFromText(text) {
  if (text.length === 0) return null;
  for (const line of text.split(/\r?\n/)) {
    const match = TRAILING_GH_HTTP_STATUS_PATTERN.exec(line);
    if (match) {
      return Number(match[1]);
    }
  }
  return null;
}

/**
 * `gh` CLI の失敗エラーから明示的な HTTP ステータスコードを抽出する。
 * JSON の `status`（`stdout` → `stderr`）を最優先し、次に各行末尾の `(HTTP <3桁>)`（`stderr` → `message`）を検査する。
 * @param {unknown} error
 * @returns {number | null}
 */
export function extractGhHttpStatus(error) {
  const err =
    /** @type {{ stdout?: unknown, stderr?: unknown, message?: unknown } | null} */ (
      error && typeof error === 'object' ? error : null
    );
  const stdoutText = toUtf8Text(err?.stdout);
  const stderrText = toUtf8Text(err?.stderr);
  const messageText = toUtf8Text(err?.message);

  const stdoutJsonStatus = extractJsonStatusFromText(stdoutText);
  if (stdoutJsonStatus !== null) return stdoutJsonStatus;

  const stderrJsonStatus = extractJsonStatusFromText(stderrText);
  if (stderrJsonStatus !== null) return stderrJsonStatus;

  const stderrHttpStatus = extractTrailingHttpStatusFromText(stderrText);
  if (stderrHttpStatus !== null) return stderrHttpStatus;

  const messageHttpStatus = extractTrailingHttpStatusFromText(messageText);
  if (messageHttpStatus !== null) return messageHttpStatus;

  return null;
}

/**
 * `gh` CLI の失敗エラーが指定の HTTP ステータスコードかを判定する。
 * 明示的なステータスコードが抽出できた場合は部分文字列フォールバックを行わず完全一致のみで判定する。
 * @param {unknown} error
 * @param {number} statusCode
 * @returns {boolean}
 */
export function isGhHttpStatus(error, statusCode) {
  if (!Number.isInteger(statusCode)) return false;

  const explicit = extractGhHttpStatus(error);
  if (explicit !== null) {
    return explicit === statusCode;
  }

  const err =
    /** @type {{ stdout?: unknown, stderr?: unknown, message?: unknown } | null} */ (
      error && typeof error === 'object' ? error : null
    );
  const combined = `${toUtf8Text(err?.stderr)}\n${toUtf8Text(err?.stdout)}\n${toUtf8Text(err?.message)}`;
  if (new RegExp(`\\bHTTP\\s+${statusCode}\\b`, 'i').test(combined)) {
    return true;
  }
  if (statusCode === 404 && /\b404\s+Not\s+Found\b/i.test(combined)) {
    return true;
  }
  if (
    statusCode === 403 &&
    (/\b403\s+Forbidden\b/i.test(combined) ||
      /Resource not accessible by integration/i.test(combined))
  ) {
    return true;
  }
  return false;
}

// 公開コメントには gh のコマンドラインや応答本文を載せない。
/** @param {unknown} error */
export function apiFailure(error) {
  const status = extractGhHttpStatus(error);
  if (status) return `HTTP ${status}`;
  if (error instanceof SyntaxError) return 'JSON の解析失敗';
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z_]+$/.test(error.code)
  )
    return error.code;
  return 'API 応答を確認できません';
}
