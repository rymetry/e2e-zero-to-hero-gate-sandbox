import { diffTrees, isPublicPage, targetsFor } from './docs-tree.mjs';
import { packagesOf } from './releases.mjs';

/**
 * @typedef {import('./releases.mjs').Release} Release
 * @typedef {import('./releases.mjs').ReleaseLock} ReleaseLock
 * @typedef {import('./docs-tree.mjs').DocsFiles} DocsFiles
 * @typedef {import('./docs-tree.mjs').DocsDiff} DocsDiff
 * @typedef {import('./docs-tree.mjs').DocsMap} DocsMap
 * @typedef {{ tags: string[], title: string, markdown: string }} Report
 * @typedef {{ from: string, to: string, diff: DocsDiff }} DocsStep
 * @typedef {{ release: Release, step: DocsStep | undefined, notesOmitted: boolean, tableOmitted: boolean }} Section
 * @typedef {{ title: string, items: string[], from: string, to: string, collapsed: boolean }} PageWarning
 */

export const NO_NEW_RELEASES = 'NO_NEW_RELEASES';
const COMPARE_URL = 'https://github.com/e2e-inc/e2e/compare';
const NOTES_OMITTED =
  '（文字数の上限を超えるため省略。全文は上のリンクを参照）';
// GitHub の比較画面と Compare API は 300 ファイルで打ち切るため、全件は比較リンクではなくタグを git で比べて出す。
/**
 * @param {string} from
 * @param {string} to
 */
const fullList = (from, to) =>
  `全件は README の手順で \`${from}\` と \`${to}\` を比べて確認`;
/** @type {[keyof DocsDiff, string][]} */
const CHANGE_LABELS = [
  ['deleted', '削除'],
  ['added', '追加'],
  ['modified', '変更'],
];

/**
 * @param {{ lock: ReleaseLock, releases: Release[], docsTrees: { tag: string, files: DocsFiles }[], docsMap: DocsMap, maxChars?: number }} input
 * @returns {Report}
 */
export function buildReport({
  lock,
  releases,
  docsTrees,
  docsMap,
  maxChars = Number.POSITIVE_INFINITY,
}) {
  if (releases.length === 0) {
    return { tags: [], title: '', markdown: NO_NEW_RELEASES };
  }
  const steps = docsTrees.slice(1).map((after, index) => ({
    from: docsTrees[index].tag,
    to: after.tag,
    diff: diffTrees(docsTrees[index].files, after.files),
  }));
  /** @type {Section[]} */
  const sections = releases.map((release) => ({
    release,
    step: steps.find((step) => step.to === release.tag),
    notesOmitted: false,
    tableOmitted: false,
  }));
  const warnings = pageWarnings(docsTrees, docsMap);
  const render = () =>
    [
      [renderPremise(lock), ...warnings.map(renderWarning)].join('\n\n'),
      ...sections.map((section) => renderSection(section, docsMap)),
    ].join('\n\n---\n\n');
  const oldestFirst = sections.toSorted((a, b) =>
    a.release.publishedAt.localeCompare(b.release.publishedAt),
  );
  const omissions = [
    ...oldestFirst.map((section) => [section, 'notesOmitted']),
    ...oldestFirst.map((section) => [section, 'tableOmitted']),
    ...warnings.map((warning) => [warning, 'collapsed']),
  ];
  for (const [part, flag] of omissions) {
    const length = render().length;
    if (length <= maxChars) break;
    part[flag] = true;
    if (render().length >= length) part[flag] = false;
  }
  const newestByPackage = new Map(
    releases.map((release) => [release.package, release.tag]),
  );
  return {
    tags: releases.map((release) => release.tag),
    title: `e2e リリース追従: ${[...newestByPackage.values()].join(' / ')}`,
    markdown: render(),
  };
}

/**
 * @param {string} path
 * @param {DocsMap} docsMap
 */
function targetsLabel(path, docsMap) {
  return targetsFor(path, docsMap).join(', ') || '（対応表に無し）';
}

/** @param {ReleaseLock} lock */
function renderPremise(lock) {
  return [
    '# 新しいリリース',
    '',
    `前提: ${packagesOf(lock)
      .map((name) => `\`${lock[name]}\``)
      .join(', ')}`,
  ].join('\n');
}

/**
 * @param {{ tag: string, files: DocsFiles }[]} docsTrees
 * @param {DocsMap} docsMap
 * @returns {PageWarning[]}
 */
function pageWarnings(docsTrees, docsMap) {
  if (docsTrees.length === 0) return [];
  const first = docsTrees[0];
  const last = docsTrees[docsTrees.length - 1];
  const net = diffTrees(first.files, last.files);
  const range = `（\`${first.tag}\` → \`${last.tag}\`）`;
  const deleted = net.deleted.filter(isPublicPage);
  const unregistered = net.added.filter(
    (path) => isPublicPage(path) && targetsFor(path, docsMap).length === 0,
  );
  return [
    {
      title: `削除されたページ${range}`,
      items: deleted.map(
        (path) => `\`${path}\`: ${targetsLabel(path, docsMap)}`,
      ),
    },
    {
      title: `対応表（tracking/docs-map.json）にない新規ページ${range}`,
      items: unregistered.map((path) => `\`${path}\``),
    },
  ]
    .filter(({ items }) => items.length > 0)
    .map((warning) => ({
      ...warning,
      from: first.tag,
      to: last.tag,
      collapsed: false,
    }));
}

/** @param {PageWarning} warning */
function renderWarning({ title, items, from, to, collapsed }) {
  return [
    '> [!WARNING]',
    `> ${title}`,
    '>',
    ...(collapsed
      ? [
          `> ${items.length} 件（文字数の上限を超えるため一覧を省略。${fullList(from, to)}）`,
          `> ${COMPARE_URL}/${from}...${to}`,
        ]
      : items.map((item) => `> - ${item}`)),
  ].join('\n');
}

/**
 * @param {Section} section
 * @param {DocsMap} docsMap
 */
function renderSection({ release, step, notesOmitted, tableOmitted }, docsMap) {
  const lines = [
    `## ${release.tag}（${release.publishedAt.slice(0, 10)}）`,
    '',
    release.url,
    '',
    '### リリースノート',
    '',
    notesOmitted ? NOTES_OMITTED : release.notes.trim() || '（本文なし）',
  ];
  if (step) {
    lines.push(
      '',
      `### docs の差分（\`${step.from}\` → \`${step.to}\`）`,
      '',
      `${COMPARE_URL}/${step.from}...${step.to}`,
      '',
      ...(tableOmitted
        ? [
            `（文字数の上限を超えるため表を省略。${fullList(step.from, step.to)}）`,
          ]
        : renderTable(step.diff, docsMap)),
    );
  }
  return lines.join('\n');
}

/**
 * @param {DocsDiff} diff
 * @param {DocsMap} docsMap
 */
function renderTable(diff, docsMap) {
  const rows = CHANGE_LABELS.flatMap(([change, label]) =>
    diff[change].map(
      (path) => `| ${label} | \`${path}\` | ${targetsLabel(path, docsMap)} |`,
    ),
  );
  if (rows.length === 0) return ['英語原本の docs に変更はありません。'];
  return [
    '| 変更 | ファイル | 影響する章・ページ |',
    '| --- | --- | --- |',
    ...rows,
  ];
}
