const ERROR_CODE = /`([A-Z][A-Z0-9_]*)`/g;

export function errorCodesInTables(mdx: string): string[] {
  const codes = new Set<string>();
  let table: 'code' | 'other' | undefined;
  for (const line of mdx.split('\n')) {
    const row = line.trim();
    if (!row.startsWith('|')) {
      table = undefined;
      continue;
    }
    const firstCell = row.split('|')[1].trim();
    if (table === undefined) {
      table = firstCell === 'Code' ? 'code' : 'other';
      continue;
    }
    if (table === 'other') continue;
    for (const match of firstCell.matchAll(ERROR_CODE)) codes.add(match[1]);
  }
  return [...codes];
}

/** 同梱 docs のパス（`docs/reference/cli.mdx` のように `docs/` から始まる）と本文。snippets も含む。 */
export type BundledDocs = ReadonlyMap<string, string>;

// URL に使える ASCII 文字の連なりとして末尾まで取る。クエリや拡張子の手前で切ると、別のページやアンカーを検査してしまう。
const OFFICIAL_DOCS_URL = /https:\/\/e2e\.com\/docs[\w\-.~/?#@!$&*+,;=%:'()]*/g;
// コンポーネントの id は DOM に出るとは限らない（VideoCard は動画 ID に使う）ので、HTML 要素の id だけを数える。
const HTML_ELEMENT_ID = /<[a-z][^>]*?\sid="([^"]+)"/g;
const REFERENCE_SECTION = '## 参考ドキュメント';
// URL の直前の記号と、その URL を終える記号。囲みのない Markdown のリンク先は、対にならない `)` で終わる（CommonMark の規則）。
const CLOSING_DELIMITERS = new Map([
  ["'", "'"],
  ['"', '"'],
  ['<', '>'],
]);

export function officialDocsUrls(source: string): string[] {
  const urls = [...source.matchAll(OFFICIAL_DOCS_URL)].map(
    ({ 0: url, index }) => {
      const closing = CLOSING_DELIMITERS.get(source[index - 1]);
      return closing === undefined
        ? beforeUnmatchedClosingParen(url)
        : url.split(closing)[0];
    },
  );
  return [...new Set(urls)];
}

export function referenceDocsUrls(chapterMdx: string): string[] {
  const lines = chapterMdx.split('\n').map((line) => line.trimEnd());
  const start = lines.indexOf(REFERENCE_SECTION);
  if (start === -1) return [];
  const section = lines.slice(start + 1);
  const end = section.findIndex((line) => line.startsWith('## '));
  return officialDocsUrls(
    section.slice(0, end === -1 ? section.length : end).join('\n'),
  );
}

export function docsFileOf(url: string, docs: BundledDocs): string | undefined {
  const page = new URL(url).pathname.slice(1);
  return [`${page}.mdx`, `${page}/index.mdx`].find((path) => docs.has(path));
}

export function anchorsOf(mdx: string): string[] {
  const lines = linesOutsideCodeBlocks(mdx);
  const anchors: string[] = [];
  const counts = new Map<string, number>();
  for (const line of lines) {
    // 公式サイト（Mintlify）は h5 以下の見出しにアンカーを付けない。
    const heading = line.match(/^#{1,4}\s(.*)/)?.[1];
    if (heading === undefined) continue;
    const slug = slugOf(heading);
    const count = (counts.get(slug) ?? 0) + 1;
    counts.set(slug, count);
    anchors.push(count === 1 ? slug : `${slug}-${count}`);
  }
  for (const [, id] of lines.join('\n').matchAll(HTML_ELEMENT_ID)) {
    anchors.push(id);
  }
  return anchors;
}

export function unresolvedDocsUrls(
  urls: readonly string[],
  docs: BundledDocs,
): string[] {
  return urls.filter((url) => {
    const file = docsFileOf(url, docs);
    if (file === undefined) return true;
    const anchor = new URL(url).hash.slice(1);
    return anchor !== '' && !pageAnchors(file, docs).includes(anchor);
  });
}

/** 同梱 docs のファイル（`docs/` から始まるパス）が相対パスで import するファイルを、`docs/` から始まるパスで返す。 */
export function importedFiles(file: string, source: string): string[] {
  const imports = linesOutsideCodeBlocks(source)
    .join('\n')
    .matchAll(/^import [^'"\n]+ from (['"])(\.\.?\/[^'"\n]+)\1/gm);
  return [...imports].map(([, , specifier]) =>
    new URL(specifier, `file:///${file}`).pathname.slice(1),
  );
}

function pageAnchors(file: string, docs: BundledDocs): string[] {
  const mdx = docs.get(file) ?? '';
  return [
    mdx,
    ...importedFiles(file, mdx).map((path) => docs.get(path) ?? ''),
  ].flatMap(anchorsOf);
}

function slugOf(heading: string): string {
  return heading
    .toLowerCase()
    .replaceAll("'", '')
    .replace(/[^\p{L}\p{N}_]+/gu, '-')
    .replace(/^-|-$/g, '');
}

// コード例の `# コメント` や `import` を、見出しやページの import と取り違えないため。
function linesOutsideCodeBlocks(mdx: string): string[] {
  const lines: string[] = [];
  // 閉じる囲みは、開いた囲み以上の長さが要る（CommonMark の規則）。
  let fence: string | undefined;
  for (const line of mdx.split('\n')) {
    const marker = line.trim().match(/^`{3,}/)?.[0];
    if (fence === undefined) {
      if (marker === undefined) lines.push(line);
      else fence = marker;
    } else if (marker !== undefined && marker.length >= fence.length) {
      fence = undefined;
    }
  }
  return lines;
}

function beforeUnmatchedClosingParen(url: string): string {
  let depth = 0;
  for (const [index, char] of [...url].entries()) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth < 0) return url.slice(0, index);
  }
  return url;
}
