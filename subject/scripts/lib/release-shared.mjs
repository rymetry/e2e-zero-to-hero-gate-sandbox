// 公開判定・配信履歴の共通ドメイン定義（deploy-gate / pr-verification / post-deploy-reminder の単一正本）。
// 外部 I/O を持たず、PR 案内・本番配信ゲート・配信後リマインドで同一の解釈を保証する。

export const DEPLOY_RECORD_ENVIRONMENT = 'production-release';
export const DEPLOY_RECORD_SCHEMA = 'deploy-record-v2';

const SHA40_PATTERN = /^[0-9a-f]{40}$/;
const ISO_UTC_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const MEMO_HEADING_PATTERN = /^###\s+差分検証メモ\s*$/gm;
const NEXT_HEADING_PATTERN = /^#{1,3}\s+/;

const UNVERIFIED_ALLOWED_NONE_PATTERN =
  /^(?:なし|特になし|該当なし|未検証なし|未検証項目なし|none|n\/a|-)$/i;
const NONE_OR_EMPTY_VALUE_PATTERN =
  /^(?:なし|特になし|該当なし|未検証なし|未検証項目なし|未記入|（未記入）|\(未記入\)|none|n\/a|-+|[\s|:：\-=_~*`\u2014\u2013・/／、。.,]+)$/i;
const UNVERIFIED_NONE_PREFIX_PATTERN =
  /^(?:なし|特になし|該当なし|未検証なし|未検証項目なし|none|n\/a)\s*[（(]/i;
const VIEWPOINT18_SUBJECT_PATTERN = /(?:観点\s*18(?!\d)|\bX-14\b|公開時必須)/i;
const NON_POST_DEPLOY_REQUIRED_PATTERN =
  /(?:\bX-(?:0[1-9]|1[0-3])\b|観点\s*(?:0?[1-9]|1[0-7]|19|2[0-3])(?!\d)|変異テスト|pnpm\s+(?:check|test|build|mutate)|型検査|リンク検査|画面確認|キーボード|アクセシビリティ|スキル同期|ローカル動作|公式仕様|初回全件|不合格|失敗|失効|期限切れ|確認中)/i;
const UPPERCASE_PENDING_TOKEN_PATTERN = /\b(?:TODO|WIP|TBD)\b/;
const PRE_RELEASE_SATISFIED_PREAMBLE_PATTERN =
  /^公開前必須(?:項目)?(?:は|が)?(?:すべて|全て|全件)?(?:充足|完了|合格|確認済み?|済み?)(?:しており|して|し|済み)?$/;
const VIEWPOINT18_ALLOWED_TOKEN_PATTERN =
  /公開前必須(?:項目)?(?:は|が)(?:すべて|全て|全件)?(?:充足|合格|確認済み|完了|済み|未検証なし|なし)(?:しており|し)?|公開環境|配信版確認|配信版|公開版|本番(?:環境|配信)?|公開\s*URL|観点\s*18(?!\d)|\bX-14\b|公開時必須(?:項目)?|デプロイ後|配信後|公開後|リリース後|確認待ち|確認予定|確認対象|確認済み|検証待ち|検証予定|検証対象|検証済み|実施予定|実施待ち|未検証|未確認|未実施|確認|検証|実施|予定|待ち|のみ|だけ|および|及び|は|が|の|に|を|で|へ|と|し(?:て)?|する|します|です|である|[\s・/／:：()（）、。,，;；\-ー〜「」『』]/gi;
const UNCONDITIONAL_HARD_FAILURE_PATTERN = /(?:不合格|期限切れ|確認中)/;
const JAPANESE_CURRICULUM_FAILURE_PHRASE_PATTERN = /よくある失敗/g;
const CLAUSE_SPLIT_PATTERN = /[\r\n,、;；()（）[\]【】「」『』/|｜]+/;
const NEGATED_OR_RANGE_ZERO_TAIL_PATTERN =
  /^\s*(?:ではな|じゃな|でな|以上|超|超え|以外)/;
const CLAUSE_METRIC_TOKEN_PATTERN =
  /(失敗|失効|未確認)\s*(?:は|が|も)?\s*(?:(?:なし|ない|ありません|ゼロ)(?!\s*(?:ではな|じゃな|でな|以上|超|超え|以外))|して(?:いない|いません|おらず)|せず|しない)|([0-9０-９]+(?:\.[0-9０-９]+)?)\s*件の\s*(失敗|失効|未確認|成功|合格|通過|確認済み?|スキップ)|(?:(失敗|失効|未確認|成功|合格|通過|確認済み?|スキップ)\s*(?:(?:は|が|も)\s*(?:[:：=]\s*)?|[:：=]\s*)|(?<![A-Za-z0-9_-])(FAIL(?:ED|URES?)?|PASS(?:ED)?|OK|SUCCEEDED|SKIPPED)\s*[:：=]\s*)([0-9０-９]+(?:\.[0-9０-９]+)?)(?:\s*件)?(?!\s*件)|(失敗|失効|未確認|成功|合格|通過|確認済み?|スキップ)|(?<![A-Za-z0-9_-])(FAIL(?:ED|URES?)?|PASS(?:ED)?|OK|SUCCEEDED|SKIPPED)(?![A-Za-z0-9_-])|(?<![A-Za-z0-9０-９_.:/-])([0-9０-９]+(?:\.[0-9０-９]+)?)(?:\s*件)?(?![A-Za-z0-9０-９_.:/-]|\s*件)/gi;
const INTRO_LEAD_IN_ONLY_PATTERN =
  /^(?:(?:(?:検証|確認|テスト|実行|検査|照合)?(?:結果|詳細|ログ|証跡|出力|内容)(?:は|を)?\s*)?(?:(?:以下|下記|次)の(?:通り|とおり)(?:です)?|(?:以下|下記)(?:参照|です|(?:に|へ)?(?:記載|貼付|貼り付け|添付|掲載|示|まとめ)(?:します|しました)?|(?:に|へ)貼ります))|(?:以下|下記|次)[、,\s]+(?:検証|確認|テスト|実行|検査|照合)?(?:結果|詳細|ログ|証跡|出力|内容)(?:です)?)[。:：]?$/;
const POST_DEPLOY_IN_PROGRESS_NOTE_PATTERN =
  /(?:配信後|デプロイ後|公開後)の確認中(?:は配信済み・未検証)?/g;
const ALLOWED_HTML_TAG_PATTERN =
  /<\/?(?:details|summary|br|code|pre|kbd|sub|sup|b|i|em|strong|a|span|div|p|ul|ol|li|table|thead|tbody|tr|td|th|hr|img|del|ins|mark)(?:\s[^<>\n]*)?\/?>/gi;
const DETAILS_SUMMARY_WRAPPER_PATTERN =
  /<\/?details(?:\s[^<>\n]*)?>|<summary(?:\s[^<>\n]*)?>[^<>\n]*<\/summary>|<\/?summary(?:\s[^<>\n]*)?>/gi;
const PLACEHOLDER_PATTERN =
  /(?:<!--|<40桁|(?:^|[\s（(「『【])例:|(?:^|[\s（(「『【|`*_~、。,.])未記入(?:$|[\s）)」』】|`*_~、。,.])|\bTBD\b)/;
const BACKTICK_TEMPLATE_PLACEHOLDER_PATTERN =
  /^<(?!https?:\/\/)(?:[^<>\n]*[\u0080-\uffff][^<>\n]*|EV-[xX0-9?-]*[xX?][^<>\n]*|(?:base|head|new|old)\s+SHA|id)>$/i;
export const TEMPLATE_PLACEHOLDER_PATTERN = /<(?!https?:\/\/)[^<>\n]{1,120}>/;
const BR_TAG_PATTERN = /<br\s*\/?>/gi;

const GITHUB_COMMENT_URL_PATTERN =
  /(?:https?:\/\/|(?<![A-Za-z0-9_.:/-])\/\/)(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:issues|pull)\/(\d+)\/?(?:\?(?:[^#\s()\u0080-\uffff]|\([^#\s()\u0080-\uffff]*\))*)?#issuecomment-(\d+)\b/gi;
const SHORT_COMMENT_REF_PATTERN = /(?<![A-Za-z0-9_/-])#issuecomment-(\d+)\b/g;
const GITHUB_RUN_URL_PATTERN =
  /(?:https?:\/\/|(?<![A-Za-z0-9_.:/-])\/\/)(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)\b/gi;
const ANY_HTTP_URL_PATTERN =
  /(?:https?:\/\/|(?<![A-Za-z0-9_.:/-])\/\/)(?:[^\s<>()"'[\]\u0080-\uffff]|\([^\s<>()"'[\]\u0080-\uffff]*\))+/gi;

const BACKTICK_FENCE_OPEN_PATTERN = /^ {0,3}(`{3,})[^`]*$/;
const TILDE_FENCE_OPEN_PATTERN = /^ {0,3}(~{3,}).*$/;
const BACKTICK_FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,})[ \t]*$/;
const TILDE_FENCE_CLOSE_PATTERN = /^ {0,3}(~{3,})[ \t]*$/;
const ATX_HEADING_PATTERN = /^ {0,3}#{1,6}(?:\s|$)/;
const HTML_COMMENT_LINE_START_PATTERN = /^ {0,3}<!--/;
const TABLE_ROW_LINE_PATTERN = /^ {0,3}\|/;
const BLOCKQUOTE_LINE_PATTERN = /^ {0,3}>/;
const LIST_ITEM_LINE_PATTERN = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const THEMATIC_BREAK_LINE_PATTERN =
  /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const TABLE_SEPARATOR_CELL_PATTERN = /^:?-{2,}:?$/;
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
  const plain = stripMarkdownInlineFormatting(value);
  return plain.length === 0 || NONE_OR_EMPTY_VALUE_PATTERN.test(plain);
}

/**
 * テンプレートプレースホルダ（`<EV-xxxx>`・日本語プレースホルダ等）以外のインラインコードスパンを除去する。
 * @param {string} text
 * @returns {string}
 */
function stripNonPlaceholderInlineCodeSpans(text) {
  return text.replace(/`([^`\n]+)`/g, (fullMatch, inner) => {
    const trimmed = inner.trim();
    if (BACKTICK_TEMPLATE_PLACEHOLDER_PATTERN.test(trimmed)) {
      return fullMatch;
    }
    return ' ';
  });
}

/**
 * テンプレート未記入プレースホルダ（`<!--`, `例:`, `未記入`, `（未記入）`, `(未記入)`, `TBD`, `<...>` 等）を含むか判定する。
 * インラインコードスパン（テンプレートプレースホルダを除く）、標準 HTML タグ、`<https://...>` 自動リンクは除外する。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlaceholderText(value) {
  if (typeof value !== 'string') return false;
  if (PLACEHOLDER_PATTERN.test(value)) return true;
  const withoutAllowedHtml = value.replace(ALLOWED_HTML_TAG_PATTERN, '\n');
  if (PLACEHOLDER_PATTERN.test(withoutAllowedHtml)) return true;
  const withoutInlineCode = stripNonPlaceholderInlineCodeSpans(value).replace(
    ALLOWED_HTML_TAG_PATTERN,
    '\n',
  );
  return TEMPLATE_PLACEHOLDER_PATTERN.test(withoutInlineCode);
}

/**
 * 全角数字を半角数字へ正規化し、ゼロ件かどうかを判定する。
 * @param {string} rawNum
 * @returns {boolean}
 */
function isZeroNumericToken(rawNum) {
  const ascii = rawNum.replace(/[０-９]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  );
  return Number(ascii) === 0;
}

/**
 * 失敗・失効・未確認ラベルのいずれに該当するか判定する。
 * @param {string} label
 * @param {boolean} includeUnconfirmed
 * @returns {boolean}
 */
function isTrackedFailureLabel(label, includeUnconfirmed) {
  if (label === '失敗' || label === '失効') return true;
  if (label === '未確認') return includeUnconfirmed;
  return /^FAIL(?:ED|URES?)?$/i.test(label);
}

/**
 * 空白のみで隣接する bare な数値・ラベル列（`1 failed 0 passed` / `pass 10 fail 0` 等）を
 * 同じ数値を複数ラベルへ流用せずに一意解釈し、未解消の失敗ラベルがあるか判定する。
 * 前置列（`[num, label, ...]`）でも後置列（`[label, num, ...]`）でもない曖昧な列に
 * 対象の失敗ラベルが含まれる場合は安全側に倒して true を返す。
 * @param {Array<
 *   | { kind: 'label', isFailure: boolean }
 *   | { kind: 'num', isZeroSafe: boolean }
 * >} run
 * @returns {boolean}
 */
function hasFailureInAdjacentMetricRun(run) {
  if (!run.some((t) => t.kind === 'label' && t.isFailure)) {
    return false;
  }
  if (run.length % 2 !== 0) {
    return true;
  }
  const isPureCountFirst = run.every(
    (t, idx) => t.kind === (idx % 2 === 0 ? 'num' : 'label'),
  );
  if (isPureCountFirst) {
    for (let i = 0; i < run.length; i += 2) {
      const numTok = run[i];
      const labelTok = run[i + 1];
      if (
        labelTok.kind === 'label' &&
        labelTok.isFailure &&
        numTok.kind === 'num' &&
        !numTok.isZeroSafe
      ) {
        return true;
      }
    }
    return false;
  }
  const isPureLabelFirst = run.every(
    (t, idx) => t.kind === (idx % 2 === 0 ? 'label' : 'num'),
  );
  if (isPureLabelFirst) {
    for (let i = 0; i < run.length; i += 2) {
      const labelTok = run[i];
      const numTok = run[i + 1];
      if (
        labelTok.kind === 'label' &&
        labelTok.isFailure &&
        numTok.kind === 'num' &&
        !numTok.isZeroSafe
      ) {
        return true;
      }
    }
    return false;
  }
  return true;
}

/**
 * 文字列内の句ごとに数値とラベルの組を左から右へ消費して解釈し、
 * 明示的ゼロ件・否定を伴わない失敗・失効（および任意で未確認）が 1 つでもあるか判定する。
 * @param {string} text
 * @param {boolean} includeUnconfirmed
 * @returns {boolean}
 */
function hasUnresolvedMetricFailure(text, includeUnconfirmed) {
  const cleaned = text.replace(JAPANESE_CURRICULUM_FAILURE_PHRASE_PATTERN, ' ');
  for (const clause of cleaned.split(CLAUSE_SPLIT_PATTERN)) {
    if (clause.trim().length === 0) continue;
    /** @type {Array<{ kind: 'label', isFailure: boolean } | { kind: 'num', isZeroSafe: boolean }>} */
    let currentRun = [];
    let lastEnd = -1;

    const flushRun = () => {
      if (currentRun.length === 0) return false;
      const failed = hasFailureInAdjacentMetricRun(currentRun);
      currentRun = [];
      lastEnd = -1;
      return failed;
    };

    CLAUSE_METRIC_TOKEN_PATTERN.lastIndex = 0;
    for (const match of clause.matchAll(CLAUSE_METRIC_TOKEN_PATTERN)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      const [
        ,
        negatedJpLabel,
        countOfNum,
        countOfLabel,
        explicitJpLabel,
        explicitEnLabel,
        explicitNum,
        bareJpLabel,
        bareEnLabel,
        bareNum,
      ] = match;

      if (negatedJpLabel) {
        if (flushRun()) return true;
        continue;
      }

      if (countOfNum && countOfLabel) {
        if (flushRun()) return true;
        if (isTrackedFailureLabel(countOfLabel, includeUnconfirmed)) {
          const tail = clause.slice(end);
          if (
            !isZeroNumericToken(countOfNum) ||
            NEGATED_OR_RANGE_ZERO_TAIL_PATTERN.test(tail) ||
            /^\s*(?:(?:は|が|も)\s*)?[:：=]\s*[0-9０-９]/.test(tail)
          ) {
            return true;
          }
        }
        continue;
      }

      if ((explicitJpLabel || explicitEnLabel) && explicitNum) {
        if (flushRun()) return true;
        const label = explicitJpLabel || explicitEnLabel;
        if (isTrackedFailureLabel(label, includeUnconfirmed)) {
          const tail = clause.slice(end);
          if (
            !isZeroNumericToken(explicitNum) ||
            NEGATED_OR_RANGE_ZERO_TAIL_PATTERN.test(tail)
          ) {
            return true;
          }
        }
        continue;
      }

      if (lastEnd !== -1 && !/^\s*$/.test(clause.slice(lastEnd, start))) {
        if (flushRun()) return true;
      }

      if (bareJpLabel || bareEnLabel) {
        const label = bareJpLabel || bareEnLabel;
        currentRun.push({
          kind: 'label',
          isFailure: isTrackedFailureLabel(label, includeUnconfirmed),
        });
        lastEnd = end;
        continue;
      }

      if (bareNum) {
        const tail = clause.slice(end);
        const isZeroSafe =
          isZeroNumericToken(bareNum) &&
          !NEGATED_OR_RANGE_ZERO_TAIL_PATTERN.test(tail);
        currentRun.push({ kind: 'num', isZeroSafe });
        lastEnd = end;
      }
    }

    if (flushRun()) return true;
  }
  return false;
}

/**
 * 文字列内の対象語（`未確認`）について、ゼロ件または明示的否定を伴わない出現があるか判定する。
 * @param {string} text
 * @returns {boolean}
 */
function hasUnnegatedUnconfirmedToken(text) {
  if (!/未確認/.test(text)) return false;
  return (
    hasUnresolvedMetricFailure(text, true) &&
    !hasUnresolvedMetricFailure(text, false)
  );
}

function hasCommandFailure(text) {
  return /未実行|未実施|実施予定|\b[1-9][\d,]*\s+errors?\b|(?:リンク切れ|エラー)\s*[1-9][\d,]*\s*件|(?:終了コード|\bexit(?:\s+code)?)\s*[:=]?\s*[1-9]\d*\b/i.test(
    text.normalize('NFKC'),
  );
}

function isEmptyReport(text) {
  return /^(?:未検証(?:項目)?\s*[:：]\s*なし|失敗したテストはありません)。?$/.test(
    text.trim(),
  );
}

/**
 * 証跡コメント本文向けのハード不合格・失効・失敗（明示的ゼロ件・否定・章節名を除く）・未完了シグナルを判定する。
 * @param {unknown} text
 * @returns {boolean}
 */
function hasHardFailureOrInvalid(text) {
  if (typeof text !== 'string' || isEmptyReport(text)) return false;
  if (
    UNCONDITIONAL_HARD_FAILURE_PATTERN.test(text) ||
    UPPERCASE_PENDING_TOKEN_PATTERN.test(text)
  ) {
    return true;
  }
  return hasUnresolvedMetricFailure(text, false);
}

/**
 * PR 正本メモの `確認結果・証跡リンク` 欄および証跡ログにおける不合格・未検証・未確認・失効・失敗シグナルを判定する。
 * `失敗 0 件`・`失敗は0件`・`失敗なし`・`0 failed`・`failed=0`・`失効なし`・`失効がない`・`よくある失敗`・`未確認 0 件` 等の
 * 明示的ゼロ件・否定・章節名は許容する。
 * @param {unknown} text
 * @returns {boolean}
 */
export function hasEvidenceFailureSignal(text) {
  if (typeof text !== 'string' || isEmptyReport(text)) return false;
  if (
    UNCONDITIONAL_HARD_FAILURE_PATTERN.test(text) ||
    UPPERCASE_PENDING_TOKEN_PATTERN.test(text) ||
    /未検証/.test(text) ||
    hasCommandFailure(text)
  ) {
    return true;
  }
  return hasUnresolvedMetricFailure(text, true);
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
 * `production-release` Deployment から Cloudflare 実配信時刻（`cfDeployedAt`）と識別子だけを抽出する。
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
  const rawDesc =
    typeof latestDescription === 'string'
      ? latestDescription
      : latestDescription == null
        ? ''
        : String(latestDescription);
  const hasNonEmptyDesc = rawDesc.trim().length > 0;
  const parsedDesc = parseStructuredKeyValues(rawDesc);

  if (hasNonEmptyDesc && !parsedDesc.ok) {
    return {
      cfDeployedAt: null,
      cfDeployedMs: null,
      cfVersionId: null,
      cfDeploymentId: null,
      liveProbeStatus: null,
    };
  }

  const descHasAt = parsedDesc.ok && Object.hasOwn(parsedDesc.fields, 'at');
  let cfDeployedAt = null;
  if (descHasAt) {
    const rawAt = parsedDesc.fields.at;
    cfDeployedAt = parseStrictIsoMs(rawAt) !== null ? rawAt.trim() : null;
  } else if (
    !hasNonEmptyDesc &&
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
    (!hasNonEmptyDesc && deployMode === 'baseline'
      ? cleanMetaToken(payload?.cfVersionId)
      : null);
  const cfDeploymentId =
    (parsedDesc.ok ? cleanMetaToken(parsedDesc.fields.dep) : null) ??
    (!hasNonEmptyDesc && deployMode === 'baseline'
      ? cleanMetaToken(payload?.cfDeploymentId)
      : null);

  /** @type {'match' | 'mismatch' | 'unknown' | null} */
  let liveProbeStatus = null;
  if (parsedDesc.ok && typeof parsedDesc.fields.probe === 'string') {
    const normalizedProbe = parsedDesc.fields.probe.trim();
    if (
      normalizedProbe === 'match' ||
      normalizedProbe === 'mismatch' ||
      normalizedProbe === 'unknown'
    ) {
      liveProbeStatus = normalizedProbe;
    }
  }

  return {
    cfDeployedAt,
    cfDeployedMs,
    cfVersionId,
    cfDeploymentId,
    liveProbeStatus,
  };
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
      if (
        /^[ \t]*$/.test(nextLine) ||
        BACKTICK_FENCE_OPEN_PATTERN.test(nextLine) ||
        TILDE_FENCE_OPEN_PATTERN.test(nextLine) ||
        ATX_HEADING_PATTERN.test(nextLine) ||
        HTML_COMMENT_LINE_START_PATTERN.test(nextLine) ||
        TABLE_ROW_LINE_PATTERN.test(nextLine) ||
        BLOCKQUOTE_LINE_PATTERN.test(nextLine) ||
        LIST_ITEM_LINE_PATTERN.test(nextLine) ||
        THEMATIC_BREAK_LINE_PATTERN.test(nextLine)
      ) {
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

/**
 * Markdown 本文を単一パスで走査し、HTML コメント（<!-- ... -->、未閉鎖含む）を除いた本文を返す。
 * `stripFences` が `true` の場合はコードフェンス（``` / ~~~）も除き、`false` の場合はコードフェンスを保持する。
 * HTML コメント内のフェンスを誤開始せず、CommonMark のバッククォート info 文字列規則と
 * インラインコードスパン（`<!--` など）を尊重する。
 * @param {string} markdown
 * @param {boolean} stripFences
 * @returns {string}
 */
function stripMarkdownIgnoredRegions(markdown, stripFences) {
  const text = markdown.replace(/\r\n/g, '\n');
  const len = text.length;
  /** @type {string[]} */
  const out = [];
  /** @type {'normal' | 'fence' | 'comment'} */
  let state = 'normal';
  let fenceChar = '';
  let fenceLen = 0;
  let i = 0;

  while (i < len) {
    if (state === 'fence') {
      const nl = text.indexOf('\n', i);
      const lineEnd = nl === -1 ? len : nl;
      const line = text.slice(i, lineEnd);
      const closeMatch =
        fenceChar === '`'
          ? BACKTICK_FENCE_CLOSE_PATTERN.exec(line)
          : TILDE_FENCE_CLOSE_PATTERN.exec(line);
      if (closeMatch && closeMatch[1].length >= fenceLen) {
        state = 'normal';
        fenceChar = '';
        fenceLen = 0;
      }
      if (!stripFences) out.push(line);
      if (nl !== -1) out.push('\n');
      i = nl === -1 ? len : nl + 1;
      continue;
    }

    if (state === 'comment') {
      const closeIdx = text.indexOf('-->', i);
      if (closeIdx === -1) {
        break;
      }
      state = 'normal';
      i = closeIdx + 3;
      continue;
    }

    if (i === 0 || text[i - 1] === '\n') {
      const nl = text.indexOf('\n', i);
      const lineEnd = nl === -1 ? len : nl;
      const line = text.slice(i, lineEnd);
      const fenceOpen =
        BACKTICK_FENCE_OPEN_PATTERN.exec(line) ??
        TILDE_FENCE_OPEN_PATTERN.exec(line);
      if (fenceOpen) {
        state = 'fence';
        fenceChar = fenceOpen[1][0];
        fenceLen = fenceOpen[1].length;
        if (!stripFences) out.push(line);
        if (nl !== -1) out.push('\n');
        i = nl === -1 ? len : nl + 1;
        continue;
      }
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
      state = 'comment';
      i += 4;
      continue;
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

  return out.join('');
}

/**
 * Markdown 本文からコードフェンス（``` / ~~~）と HTML コメント（<!-- ... -->、未閉鎖含む）を
 * 単一パスで除いた可視本文を返す。
 * @param {string} markdown
 * @returns {string}
 */
export function stripVisibleMarkdownIgnoredRegions(markdown) {
  return stripMarkdownIgnoredRegions(markdown, true);
}

/**
 * Markdown 本文からコードフェンスとインラインコードスパン外の HTML コメント（<!-- ... -->、未閉鎖含む）だけを
 * 除き、コードフェンス本体はそのまま保持する。
 * @param {string} markdown
 * @returns {string}
 */
function stripHtmlCommentsPreservingFences(markdown) {
  return stripMarkdownIgnoredRegions(markdown, false);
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
 * `なし（...）` のように先頭が「なし」系トークンかつ末尾まで単一の対応括弧で閉じている場合、
 * 括弧内の文字列を返す。該当しない場合は `null`。
 * @param {string} text
 * @returns {string | null}
 */
function extractNoneParentheticalNote(text) {
  const match = UNVERIFIED_NONE_PREFIX_PATTERN.exec(text);
  if (!match) return null;
  const openIndex = match[0].length - 1;
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '（') {
      depth += 1;
    } else if (ch === ')' || ch === '）') {
      depth -= 1;
      if (depth === 0) {
        if (i !== text.length - 1) return null;
        return text.slice(openIndex + 1, i).trim();
      }
    }
  }
  return null;
}

/**
 * 節が観点 18（X-14・公開時必須）のデプロイ後確認待ちのみを表しているかを肯定ホワイトリストで判定する。
 * 他の未検証項目（実機 E2E・手動テスト・画面確認等）が同一節に混在する場合は必ず `false` を返す。
 * @param {string} clause
 * @returns {boolean}
 */
function isStrictViewpoint18OnlyClause(clause) {
  if (clause.length === 0) return false;
  if (
    NON_POST_DEPLOY_REQUIRED_PATTERN.test(clause) ||
    UPPERCASE_PENDING_TOKEN_PATTERN.test(clause)
  ) {
    return false;
  }
  if (!VIEWPOINT18_SUBJECT_PATTERN.test(clause)) return false;
  const remainder = clause.replace(VIEWPOINT18_ALLOWED_TOKEN_PATTERN, '');
  return remainder.length === 0;
}

/**
 * `未検証の必須項目と理由` 欄（または証跡コメント内の未検証項目行）を分類する。
 * 観点 18（X-14・公開時必須）のデプロイ後確認待ちのみが残る場合に限り自動配信を許可し、
 * 公開前必須項目（X-01〜X-13・観点 1〜17・変異テスト・実機 E2E 等）が 1 件でも混在していれば拒否する。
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
  const normalized = stripInlineFormatting(
    rawCell.replace(BR_TAG_PATTERN, '\n'),
  );
  if (normalized.length === 0 || isPlaceholderText(normalized)) {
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
  let hasPreReleaseSatisfiedPreamble = false;
  for (const clause of clauses) {
    if (UNVERIFIED_ALLOWED_NONE_PATTERN.test(clause)) {
      continue;
    }
    if (PRE_RELEASE_SATISFIED_PREAMBLE_PATTERN.test(clause)) {
      hasPreReleaseSatisfiedPreamble = true;
      continue;
    }
    const noneNote = extractNoneParentheticalNote(clause);
    if (noneNote !== null) {
      if (!isStrictViewpoint18OnlyClause(noneNote)) {
        return {
          ok: false,
          reason: 'REQUIRED_ITEMS_UNVERIFIED',
          hasPreReleaseUnverified: true,
          hasPostDeployWaitingOnly: false,
        };
      }
      hasPostDeployWaitingOnly = true;
      continue;
    }
    if (!isStrictViewpoint18OnlyClause(clause)) {
      return {
        ok: false,
        reason: 'REQUIRED_ITEMS_UNVERIFIED',
        hasPreReleaseUnverified: true,
        hasPostDeployWaitingOnly: false,
      };
    }
    hasPostDeployWaitingOnly = true;
  }

  if (hasPreReleaseSatisfiedPreamble && !hasPostDeployWaitingOnly) {
    return {
      ok: false,
      reason: 'REQUIRED_ITEMS_UNVERIFIED',
      hasPreReleaseUnverified: true,
      hasPostDeployWaitingOnly: false,
    };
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
 * @returns {
 *   | {
 *       ok: false,
 *       reason:
 *         | 'EMPTY_PR_BODY'
 *         | 'MISSING_MEMO_SECTION'
 *         | 'MULTIPLE_MEMO_SECTIONS'
 *         | 'DUPLICATE_MEMO_ROW',
 *     }
 *   | {
 *       ok: true,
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
 *       },
 *     }
 * }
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
    if (!trimmed.includes('|')) continue;
    const cells = splitMarkdownTableCells(trimmed);
    const field = normalizeMemoKey(cells[0] ?? '');
    if (
      /^(?:前回配信 SHA|base SHA|head SHA|保留解除基準|影響範囲と選定理由|公開前必須結果|確認結果・証跡リンク|未検証の必須項目と理由|公開前判定)$/.test(
        field,
      ) &&
      (cells[0] !== field || !isClosedTableRowLine(trimmed))
    ) {
      return { ok: false, reason: 'DUPLICATE_MEMO_ROW' };
    }
    if (!isClosedTableRowLine(trimmed)) continue;
    if (cells.length < 2) continue;
    if (
      cells.every((c) =>
        TABLE_SEPARATOR_CELL_PATTERN.test(c.replace(/\s+/g, '')),
      )
    ) {
      continue;
    }
    const key = cells[0];
    if (key === '項目') continue;
    if (rows.has(key)) {
      return { ok: false, reason: 'DUPLICATE_MEMO_ROW' };
    }
    const value = cells.slice(1).join(' | ').trim();
    rows.set(key, value);
  }

  /** @param {string} raw */
  const unwrapCodeToken = (raw) => raw.replace(/^`([^`]+)`$/, '$1').trim();

  const lastDeployedSha = unwrapCodeToken(rows.get('前回配信 SHA') ?? '');
  const baseSha = unwrapCodeToken(rows.get('base SHA') ?? '');
  const headSha = unwrapCodeToken(rows.get('head SHA') ?? '');
  const holdEventId = unwrapCodeToken(rows.get('保留解除基準') ?? '');
  const impactSummary = rows.get('影響範囲と選定理由') ?? '';
  const evidenceCell = rows.get('確認結果・証跡リンク') ?? '';
  const unverifiedCell = rows.get('未検証の必須項目と理由') ?? '';
  const decision = unwrapCodeToken(rows.get('公開前判定') ?? '');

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

  // 外部 URL・非 GitHub URL を含むすべての HTTP(S) URL をマスクした後にのみ短縮参照 `#issuecomment-<id>` を抽出する。
  const maskedEvidenceCell = evidenceCell.replace(ANY_HTTP_URL_PATTERN, ' ');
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
      requiredResult: unwrapCodeToken(rows.get('公開前必須結果') ?? ''),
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
  if (isNoneOrEmptyValue(impactSummary) || isPlaceholderText(impactSummary)) {
    return { ok: false, reason: 'IMPACT_SUMMARY_MISSING' };
  }
  if (externalEvidenceUrls.length > 0) {
    return { ok: false, reason: 'EXTERNAL_EVIDENCE_URL_NOT_VERIFIABLE' };
  }
  if (
    isNoneOrEmptyValue(evidenceCell) ||
    isPlaceholderText(evidenceCell) ||
    hasEvidenceFailureSignal(evidenceCell)
  ) {
    return { ok: false, reason: 'EVIDENCE_INVALID_OR_FAILED' };
  }
  const unverifiedCheck = classifyUnverifiedItems(unverifiedCell);
  if (!unverifiedCheck.ok) {
    return { ok: false, reason: unverifiedCheck.reason };
  }
  if (parsed.memo.requiredResult !== '合格') {
    return { ok: false, reason: 'REQUIRED_RESULT_NOT_PASSED' };
  }
  return { ok: true, reason: 'OK' };
}

function normalizeMemoKey(key) {
  return key
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/[\p{Cf}*_~\x60]/gu, '')
    .trim();
}

export function matchesEvidenceComment(comment, target) {
  if (
    !isSha40(target.headSha) ||
    !Number.isSafeInteger(target.prNumber) ||
    typeof comment.issue_url !== 'string' ||
    !comment.issue_url.endsWith(`/issues/${target.prNumber}`)
  )
    return false;
  const rows = new Map();
  for (const line of stripVisibleMarkdownIgnoredRegions(
    comment.body ?? '',
  ).split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw.includes('|')) continue;
    const cells = splitMarkdownTableCells(raw);
    const key = normalizeMemoKey(cells[0] ?? '');
    if (key !== 'head SHA' && key !== '公開前必須結果' && key !== '公開前判定')
      continue;
    if (
      rows.has(key) ||
      cells[0] !== key ||
      !isClosedTableRowLine(raw) ||
      cells.length !== 2
    )
      return false;
    rows.set(key, cells[1].replace(/^\x60([^\x60]+)\x60$/, '$1'));
  }
  return (
    rows.get('head SHA') === target.headSha &&
    rows.get('公開前必須結果') === '合格' &&
    (!rows.has('公開前判定') || rows.get('公開前判定') === '公開可能')
  );
}

export function matchesEvidenceRun(run, target) {
  return (
    Number.isSafeInteger(target.prNumber) &&
    isSha40(target.headSha) &&
    run.head_sha === target.headSha &&
    Array.isArray(run.pull_requests) &&
    run.pull_requests.some((pr) => pr?.number === target.prNumber)
  );
}

export function evaluateMemoForRelease(parsed, expected) {
  if (!parsed.ok) return parsed;
  const { memo } = parsed;
  if (memo.decision.startsWith('公開保留'))
    return { ok: false, reason: 'PR_DECISION_HOLD' };
  if (memo.decision !== '公開可能')
    return { ok: false, reason: 'PR_DECISION_NOT_RELEASABLE' };
  if (memo.holdEventId !== expected.holdEventId)
    return { ok: false, reason: 'HOLD_EVENT_ID_MISMATCH' };
  if (memo.baseSha !== expected.baseSha)
    return { ok: false, reason: 'RECORDED_BASE_SHA_MISMATCH' };
  if (memo.headSha !== expected.headSha)
    return { ok: false, reason: 'RECORDED_HEAD_SHA_MISMATCH' };
  if (!isSha40(memo.lastDeployedSha))
    return { ok: false, reason: 'RECORDED_LAST_DEPLOYED_SHA_INVALID' };
  return validateCanonicalMemoContent(parsed);
}

/**
 * @param {string} trimmed
 * @returns {boolean}
 */
function isClosedTableRowLine(trimmed) {
  return (
    trimmed.startsWith('|') &&
    trimmed.endsWith('|') &&
    !isEscapedAt(trimmed, trimmed.length - 1)
  );
}

/**
 * @param {readonly string[]} cells
 * @returns {boolean}
 */
function isTableSeparatorCells(cells) {
  return (
    cells.length > 0 &&
    cells.every((c) => TABLE_SEPARATOR_CELL_PATTERN.test(c.replace(/\s+/g, '')))
  );
}

/**
 * 証跡コメント内の未検証項目テーブル行を列単位（対象・区分・理由・影響）で検証する。
 * 全セルが「なし」系、または観点 18（X-14・公開時必須）のみのデプロイ後確認待ち行である場合のみ許可する。
 * @param {readonly string[]} cells
 * @param {readonly string[] | null} activeTableHeaders
 * @returns {boolean}
 */
function isAllowedUnverifiedTableRow(cells, activeTableHeaders) {
  const allNone = cells.every((c) => {
    const cleanCell = stripInlineFormatting(c);
    return (
      cleanCell.length === 0 || UNVERIFIED_ALLOWED_NONE_PATTERN.test(cleanCell)
    );
  });
  if (allNone) return true;

  const headerCategoryIdx = activeTableHeaders
    ? activeTableHeaders.findIndex((h) => /区分/.test(h))
    : -1;
  const useStructuredColumns =
    headerCategoryIdx >= 0 ||
    (activeTableHeaders === null && cells.length >= 3);

  if (!useStructuredColumns) {
    if (cells.some((c) => hasHardFailureOrInvalid(c))) return false;
    return classifyUnverifiedItems(cells.join(' ')).ok;
  }

  const subjectIdx = activeTableHeaders
    ? Math.max(
        0,
        activeTableHeaders.findIndex((h) => /対象|観点|項目/.test(h)),
      )
    : 0;
  const categoryIdx = headerCategoryIdx >= 0 ? headerCategoryIdx : 1;
  const reasonIdx = activeTableHeaders
    ? activeTableHeaders.findIndex((h) => /理由/.test(h))
    : 2;
  const impactIdx = activeTableHeaders
    ? activeTableHeaders.findIndex((h) => /影響|可否|判定/.test(h))
    : cells.length >= 4
      ? 3
      : -1;

  const subjectCell = stripInlineFormatting(cells[subjectIdx] ?? '');
  const categoryCell = stripInlineFormatting(cells[categoryIdx] ?? '');
  const reasonCell =
    reasonIdx >= 0 ? stripInlineFormatting(cells[reasonIdx] ?? '') : '';
  const impactCell =
    impactIdx >= 0 ? stripInlineFormatting(cells[impactIdx] ?? '') : '';

  if (categoryCell !== '公開時必須') return false;
  if (subjectCell.length === 0) return false;
  if (!isStrictViewpoint18OnlyClause(`${subjectCell} ${categoryCell}`)) {
    return false;
  }

  if (reasonIdx >= 0) {
    if (reasonCell.length === 0 || hasHardFailureOrInvalid(reasonCell)) {
      return false;
    }
    const reasonOk =
      classifyUnverifiedItems(reasonCell).ok ||
      isStrictViewpoint18OnlyClause(
        `${subjectCell} ${categoryCell}（${reasonCell}）`,
      );
    if (!reasonOk) return false;
  }

  if (impactIdx >= 0 && impactCell.length > 0) {
    if (/公開保留/.test(impactCell)) return false;
    const impactWithoutPostDeployNote = impactCell.replace(
      POST_DEPLOY_IN_PROGRESS_NOTE_PATTERN,
      '',
    );
    if (
      hasHardFailureOrInvalid(impactWithoutPostDeployNote) ||
      /未検証/.test(impactWithoutPostDeployNote) ||
      hasUnnegatedUnconfirmedToken(impactWithoutPostDeployNote)
    ) {
      return false;
    }
  }

  const checkedIndices = new Set(
    [subjectIdx, categoryIdx, reasonIdx, impactIdx].filter((idx) => idx >= 0),
  );
  for (let idx = 0; idx < cells.length; idx += 1) {
    if (checkedIndices.has(idx)) continue;
    const extraCell = stripInlineFormatting(cells[idx]);
    if (
      extraCell.length > 0 &&
      (hasHardFailureOrInvalid(extraCell) ||
        /公開保留|未検証/.test(extraCell) ||
        hasUnnegatedUnconfirmedToken(extraCell))
    ) {
      return false;
    }
  }

  return true;
}

function evidenceResultCells(cells, headers) {
  const label = stripInlineFormatting(cells[0]);
  if (
    headers?.[0] === '項目 ID' &&
    headers[1] === '確認項目' &&
    /^X-\d+$/.test(label)
  ) {
    const result = headers.findIndex((h) => h === '初期判定' || h === '判定');
    if (result >= 0) {
      const decision = stripInlineFormatting(cells[result] ?? '');
      if (cells.length !== headers.length) return null;
      const pendingPostDeploy =
        label === 'X-14' &&
        cells[headers.indexOf('区分')] === '公開時必須' &&
        decision === '未検証';
      if (!pendingPostDeploy && !['合格', '対象外'].includes(decision))
        return null;
      return cells.filter(
        (_, index) =>
          index !== result &&
          !['確認項目', '確認時の要点'].includes(headers[index]),
      );
    }
  }
  if (label === '公開前判定と配信後確認' && cells.length === 2) {
    return [cells[1].replaceAll('配信済み・未検証', '')];
  }
  return cells;
}

/**
 * 参照証跡コメント本文の妥当性を構造的に検証する。
 * 可視本文が空（HTML コメント、空コードフェンス、見出し・空表・空 `<details>`・前置き文のみ等）の場合は
 * `EVIDENCE_COMMENT_EMPTY` を返す。
 * コードフェンス内のログ行も失敗・不合格・失効・未検証・未確認シグナルを検査し、
 * フェンス外ではテーブルのヘッダ行＋区切り行を動的に識別して公式マトリクスの記入済み表を許容しつつ、
 * 未記入テンプレート・未確認・不合格・失敗・失効・公開前必須の未検証を拒否する。
 * @param {string} commentBody
 * @returns {{ ok: boolean, reason: 'OK' | 'EVIDENCE_COMMENT_EMPTY' | 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' }}
 */
export function verifyEvidenceCommentBody(commentBody) {
  if (typeof commentBody !== 'string') {
    return { ok: false, reason: 'EVIDENCE_COMMENT_EMPTY' };
  }
  const visible = stripHtmlCommentsPreservingFences(commentBody);
  const lines = visible.split(/\r?\n/);
  let hasVisibleContent = false;
  let inUnverifiedSection = false;
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  /** @type {string[] | null} */
  let activeTableHeaders = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (inFence) {
      const closeMatch =
        fenceChar === '`'
          ? BACKTICK_FENCE_CLOSE_PATTERN.exec(rawLine)
          : TILDE_FENCE_CLOSE_PATTERN.exec(rawLine);
      if (closeMatch && closeMatch[1].length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
      if (
        hasEvidenceFailureSignal(trimmed) ||
        BACKTICK_TEMPLATE_PLACEHOLDER_PATTERN.test(trimmed)
      ) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
      if (!isNoneOrEmptyValue(trimmed)) {
        hasVisibleContent = true;
      }
      continue;
    }

    const fenceOpen =
      BACKTICK_FENCE_OPEN_PATTERN.exec(rawLine) ??
      TILDE_FENCE_OPEN_PATTERN.exec(rawLine);
    if (fenceOpen) {
      const markerIndex = rawLine.indexOf(fenceOpen[1]);
      const infoString = rawLine
        .slice(markerIndex + fenceOpen[1].length)
        .trim();
      if (infoString.length > 0 && hasEvidenceFailureSignal(infoString)) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
      activeTableHeaders = null;
      inFence = true;
      fenceChar = fenceOpen[1][0];
      fenceLen = fenceOpen[1].length;
      continue;
    }

    if (trimmed.length === 0) {
      activeTableHeaders = null;
      continue;
    }

    const headingMatch = /^#{1,6}(?:\s+(.*))?$/.exec(trimmed);
    if (headingMatch) {
      activeTableHeaders = null;
      const title = (headingMatch[1] ?? '').trim();
      inUnverifiedSection = /未検証/.test(title);
      if (
        title.length > 0 &&
        (isPlaceholderText(title) ||
          hasHardFailureOrInvalid(title) ||
          hasUnnegatedUnconfirmedToken(title))
      ) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
      continue;
    }

    if (isClosedTableRowLine(trimmed)) {
      const cells = splitMarkdownTableCells(trimmed);
      if (cells.length === 0 || isTableSeparatorCells(cells)) {
        continue;
      }

      if (i + 1 < lines.length) {
        const nextTrimmed = lines[i + 1].trim();
        if (
          isClosedTableRowLine(nextTrimmed) &&
          isTableSeparatorCells(splitMarkdownTableCells(nextTrimmed))
        ) {
          if (
            cells.some(
              (c) => isPlaceholderText(c) || hasHardFailureOrInvalid(c),
            )
          ) {
            return {
              ok: false,
              reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
            };
          }
          activeTableHeaders = cells.map((c) => stripInlineFormatting(c));
          i += 1;
          continue;
        }
      }

      if (cells.some((c) => isPlaceholderText(c))) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }

      const firstCell = stripInlineFormatting(cells[0]);
      if (
        !['head SHA', '公開前必須結果', '公開前判定'].includes(firstCell) &&
        cells.some((c) => c.trim().length > 0)
      ) {
        hasVisibleContent = true;
      }
      const hasCategoryHeader =
        activeTableHeaders?.some((h) => /区分/.test(h)) ?? false;
      if (
        !hasCategoryHeader &&
        /^未検証/.test(firstCell) &&
        cells.length >= 2
      ) {
        const valCheck = classifyUnverifiedItems(cells.slice(1).join(' '));
        if (!valCheck.ok) {
          return {
            ok: false,
            reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
          };
        }
        continue;
      }

      const tableHasUnverifiedHeader =
        activeTableHeaders?.some((h) => /未検証/.test(h)) ?? false;
      if (inUnverifiedSection || tableHasUnverifiedHeader) {
        if (!isAllowedUnverifiedTableRow(cells, activeTableHeaders)) {
          return {
            ok: false,
            reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
          };
        }
        continue;
      }

      const results = evidenceResultCells(cells, activeTableHeaders);
      if (
        !results ||
        results.some((c) => hasHardFailureOrInvalid(c) || hasCommandFailure(c))
      ) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
      if (
        results.some((c) => /未検証/.test(c) || hasUnnegatedUnconfirmedToken(c))
      ) {
        if (!isAllowedUnverifiedTableRow(cells, activeTableHeaders)) {
          return {
            ok: false,
            reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED',
          };
        }
      }
      continue;
    }

    activeTableHeaders = null;

    if (THEMATIC_BREAK_LINE_PATTERN.test(trimmed)) {
      continue;
    }

    if (isEmptyReport(trimmed)) {
      hasVisibleContent = true;
      continue;
    }
    if (
      isPlaceholderText(trimmed) ||
      hasHardFailureOrInvalid(trimmed) ||
      (!inUnverifiedSection && hasCommandFailure(trimmed))
    ) {
      return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
    }

    const contentWithoutDetailsWrapper = trimmed
      .replace(DETAILS_SUMMARY_WRAPPER_PATTERN, '')
      .trim();
    if (contentWithoutDetailsWrapper.length === 0) {
      if (hasUnnegatedUnconfirmedToken(trimmed)) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
      continue;
    }

    const plainProse = stripMarkdownInlineFormatting(
      contentWithoutDetailsWrapper.replace(/^\s*[-*•]\s+/, ''),
    );
    if (
      !isNoneOrEmptyValue(contentWithoutDetailsWrapper) &&
      !INTRO_LEAD_IN_ONLY_PATTERN.test(plainProse)
    ) {
      hasVisibleContent = true;
    }

    if (inUnverifiedSection) {
      const secCheck = classifyUnverifiedItems(contentWithoutDetailsWrapper);
      if (!secCheck.ok) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
      continue;
    }

    if (
      /未検証/.test(contentWithoutDetailsWrapper) ||
      hasUnnegatedUnconfirmedToken(trimmed)
    ) {
      const lineCheck = classifyUnverifiedItems(contentWithoutDetailsWrapper);
      if (!lineCheck.ok) {
        return { ok: false, reason: 'EVIDENCE_COMMENT_FAILED_OR_INVALIDATED' };
      }
    }
  }

  if (!hasVisibleContent) {
    return { ok: false, reason: 'EVIDENCE_COMMENT_EMPTY' };
  }

  return { ok: true, reason: 'OK' };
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
