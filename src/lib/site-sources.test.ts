import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  astroPageRoute,
  collectTransitiveAstroFiles,
  collectTransitiveAstroIds,
  extractInternalLinks,
  findNode22Issues,
  markdownHeadingIds,
  parseNode22FloorVersion,
} from './site-guards';

const ROOT_DIR = fileURLToPath(new URL('../../', import.meta.url));

const IGNORED_LOCAL_DIRS = new Set(['.vscode', '.idea']);
const IGNORED_LOCAL_FILE = /^(?:\.DS_Store|Thumbs\.db)$|\.(?:swp|swo)$|~$/;

function isIgnoredLocalPath(path: string): boolean {
  const parts = path.split('/');
  const fileName = parts.at(-1) ?? '';
  return (
    parts.slice(0, -1).some((part) => IGNORED_LOCAL_DIRS.has(part)) ||
    IGNORED_LOCAL_FILE.test(fileName)
  );
}

function filesUnder(dir: string): string[] {
  const base = join(ROOT_DIR, dir);
  return readdirSync(base, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      relative(base, join(entry.parentPath, entry.name)).split(sep).join('/'),
    )
    .filter((path) => !isIgnoredLocalPath(path));
}

function read(path: string): string {
  return readFileSync(join(ROOT_DIR, path), 'utf8');
}

// HTML では改行も空白として表示されるので、en ダッシュの前後の空白には改行も含める。
const FORBIDDEN_DASH = /\u2014|(?<=\s)\u2013(?=\s)/g;

function forbiddenDashLines(source: string): number[] {
  return [...source.matchAll(FORBIDDEN_DASH)].map(
    (match) => source.slice(0, match.index).split('\n').length,
  );
}

const BINARY_ASSET_EXTENSION =
  /\.(?:png|jpe?g|webp|avif|gif|ico|bmp|woff2?|ttf|otf)$/i;

function isSiteTextSource(path: string): boolean {
  return (
    !BINARY_ASSET_EXTENSION.test(path) &&
    !(path.startsWith('src/') && path.endsWith('.test.ts'))
  );
}

const SITE_SOURCES = [
  ...filesUnder('src').map((path) => `src/${path}`),
  ...filesUnder('solutions').map((path) => `solutions/${path}`),
].filter(isSiteTextSource);

const FRONTMATTER_BLOCK = /^---\r?\n((?:[\s\S]*?\r?\n)??)---(?=\r?\n|$)/;
const SOURCE_PATH_LINE =
  /^[ \t]*(?:-[ \t]+)?sourcePath:[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^"'#\s][^\r\n]*?))(?:[ \t]+#[^\r\n]*|[ \t]*)\r?$/gm;

function sourcePathsOf(chapterSource: string): string[] {
  const frontmatter = chapterSource.match(FRONTMATTER_BLOCK)?.[1] ?? '';
  return [...frontmatter.matchAll(SOURCE_PATH_LINE)].map(
    (match) => match[1] ?? match[2] ?? match[3] ?? '',
  );
}

describe('isIgnoredLocalPath', () => {
  it('excludes OS and editor temporary files matching .gitignore', () => {
    const ignored = [
      '.DS_Store',
      'nested/.DS_Store',
      'Thumbs.db',
      'nested/Thumbs.db',
      'notes.mdx.swp',
      '.notes.mdx.swo',
      'chapter.mdx~',
      '.vscode/settings.json',
      '01-setup/.vscode/extensions.json',
      '.idea/workspace.xml',
      '01-setup/.idea/misc.xml',
    ];
    expect(ignored.filter((path) => !isIgnoredLocalPath(path))).toEqual([]);
  });

  it('keeps legitimate dot-prefixed and similarly named files', () => {
    const kept = [
      '.github/workflows/e2e.yml',
      '.env.example',
      '09-authentication/.env.example',
      '.vscode-custom/settings.json',
      'not.DS_Store',
      'my-Thumbs.db',
      'notes.swp.ts',
      'backup~copy.ts',
    ];
    expect(kept.filter(isIgnoredLocalPath)).toEqual([]);
  });
});

describe('isSiteTextSource', () => {
  it('excludes raster images, binary assets, and src test files', () => {
    const excluded = [
      'src/assets/chapters/11/home.png',
      'src/assets/shot.PNG',
      'src/assets/photo.jpg',
      'src/assets/photo.JPEG',
      'src/assets/banner.webp',
      'src/assets/banner.avif',
      'src/assets/anim.gif',
      'src/assets/favicon.ico',
      'src/assets/legacy.bmp',
      'src/assets/font.woff',
      'src/assets/font.WOFF2',
      'src/assets/font.ttf',
      'src/assets/font.otf',
      'solutions/11-page-objects-and-visual/screen.png',
      'solutions/11-page-objects-and-visual/screen.WEBP',
      'src/lib/errors.test.ts',
    ];
    expect(excluded.filter(isSiteTextSource)).toEqual([]);
  });

  it('keeps SVG XML, text sources, and test-named files under solutions/', () => {
    const kept = [
      'src/assets/diagram.svg',
      'solutions/11-page-objects-and-visual/icon.SVG',
      'src/pages/index.astro',
      'src/lib/errors.ts',
      'src/content/chapters/01-setup-and-first-run.mdx',
      'src/assets/png-helper.png.ts',
      'solutions/01-setup-and-first-run/todos.e2e.ts',
      'solutions/01-setup-and-first-run/sample.test.ts',
    ];
    expect(kept.filter((path) => !isSiteTextSource(path))).toEqual([]);
  });
});

describe('sourcePathsOf', () => {
  it('extracts quoted, unquoted, list-item, and commented sourcePath entries only from frontmatter', () => {
    const chapter = [
      '---',
      'title: "Sample"',
      'solutionFiles:',
      '  - filename: "double.ts"',
      '    sourcePath: "01/double.ts"',
      '  - filename: "single.ts"',
      "    sourcePath: '02/single.ts'",
      '  - filename: "plain.ts"',
      '    sourcePath: 03/plain.ts',
      '  - sourcePath: "04/list-item.ts"',
      '    filename: "list-item.ts"',
      '  - sourcePath: "05/quoted-comment.ts" # trailing note',
      "  - sourcePath: '06/single-comment.ts' # trailing note",
      '  - sourcePath: 07/plain-comment.ts # trailing note',
      '  - sourcePath: "08/hash#in-quote.ts" # comment after hash',
      '  - sourcePath: 09/hash#in-plain.ts # comment after hash',
      '  - sourcePath: "99/bad-trailing.ts" extra',
      '  # sourcePath: "99/commented-out.ts"',
      '---',
      '',
      'Body text:',
      'sourcePath: "99/body-ignored.ts"',
    ].join('\n');

    expect(sourcePathsOf(chapter)).toEqual([
      '01/double.ts',
      '02/single.ts',
      '03/plain.ts',
      '04/list-item.ts',
      '05/quoted-comment.ts',
      '06/single-comment.ts',
      '07/plain-comment.ts',
      '08/hash#in-quote.ts',
      '09/hash#in-plain.ts',
    ]);
  });

  it('handles CRLF line endings and a closing delimiter at EOF', () => {
    const chapter = [
      '---',
      'solutionFiles:',
      '  - sourcePath: "01/crlf-quoted.ts" # note',
      '  - sourcePath: 02/crlf-plain.ts   ',
      '---',
    ].join('\r\n');

    expect(sourcePathsOf(chapter)).toEqual([
      '01/crlf-quoted.ts',
      '02/crlf-plain.ts',
    ]);
  });

  it('does not end frontmatter on lines starting with --- followed by more text', () => {
    const chapter = [
      '---',
      'summary: |',
      '---foo',
      '----',
      'solutionFiles:',
      '  - sourcePath: "01/after-dashes.ts"',
      '---',
      'sourcePath: "99/body.ts"',
    ].join('\n');

    expect(sourcePathsOf(chapter)).toEqual(['01/after-dashes.ts']);
  });

  it('returns empty for empty, missing, or unclosed frontmatter even with body rules', () => {
    const emptyLf = ['---', '---', 'sourcePath: "01/in-body.ts"', '---'].join(
      '\n',
    );
    const emptyCrlf = [
      '---',
      '---',
      'sourcePath: "02/in-body-crlf.ts"',
      '---',
    ].join('\r\n');
    const missing = [
      '# Heading',
      '---',
      'sourcePath: "03/no-frontmatter.ts"',
      '---',
    ].join('\n');
    const unclosed = ['---', 'sourcePath: "04/unclosed.ts"'].join('\n');

    expect(sourcePathsOf(emptyLf)).toEqual([]);
    expect(sourcePathsOf(emptyCrlf)).toEqual([]);
    expect(sourcePathsOf(missing)).toEqual([]);
    expect(sourcePathsOf(unclosed)).toEqual([]);
  });
});

describe('forbiddenDashLines', () => {
  it('reports the line of each em dash and each en dash with whitespace on both sides', () => {
    expect(
      forbiddenDashLines(
        'a\nb \u2014 c\nd\u2014e\nf \u2013 g\nh\n\u2013 i\nj \u2013\nk',
      ),
    ).toEqual([2, 3, 4, 6, 7]);
  });

  it('allows en dashes without whitespace on both sides and spaced hyphens', () => {
    expect(forbiddenDashLines('1\u20133\n2\u2013 4\n5 \u20136\na - b')).toEqual(
      [],
    );
  });
});

describe('site sources', () => {
  it('contain no em dash or spaced en dash in chapters, code blocks, UI copy, or solutions', () => {
    expect(
      SITE_SOURCES.filter((path) => path.startsWith('src/content/chapters/'))
        .length,
    ).toBeGreaterThan(0);
    expect(
      SITE_SOURCES.filter((path) => path.endsWith('.astro')).length,
    ).toBeGreaterThan(0);
    expect(
      SITE_SOURCES.filter((path) => path.startsWith('src/lib/')).length,
    ).toBeGreaterThan(0);
    expect(
      SITE_SOURCES.filter((path) => path.startsWith('solutions/')).length,
    ).toBeGreaterThan(0);

    expect(
      SITE_SOURCES.flatMap((path) =>
        forbiddenDashLines(read(path)).map((line) => `${path}:${line}`),
      ),
    ).toEqual([]);
  });

  it('qualifies every Node.js 22.x floor version mention and keeps it aligned with e2e engines.node', () => {
    const e2ePkg = JSON.parse(read('node_modules/e2e/package.json')) as {
      readonly engines?: { readonly node?: string };
    };
    const floorVersion = parseNode22FloorVersion(e2ePkg.engines?.node ?? '');
    if (!floorVersion) {
      throw new Error(
        'node_modules/e2e/package.json engines.node must specify a 22.x floor version',
      );
    }

    const hits = SITE_SOURCES.flatMap((path) =>
      findNode22Issues(read(path), floorVersion).map(
        (issue) => `${path}:${issue.line} (${issue.kind}: ${issue.version})`,
      ),
    );
    expect(hits).toEqual([]);
  });

  it('resolves every internal site link and same-page hash anchor in chapters and Astro files', () => {
    const chapterFiles = filesUnder('src/content/chapters').filter((file) =>
      file.endsWith('.mdx'),
    );
    const astroFiles = filesUnder('src').filter((file) =>
      file.endsWith('.astro'),
    );
    const astroSources = new Map(
      astroFiles.map((file) => [`src/${file}`, read(`src/${file}`)]),
    );
    const astroPageFiles = filesUnder('src/pages').filter((file) =>
      file.endsWith('.astro'),
    );
    const publicFiles = filesUnder('public').filter(
      (file) => !file.startsWith('_'),
    );

    const routeAnchors = new Map<string, Set<string>>();
    const pageIdsByEntry = new Map<string, Set<string>>();
    const importingPagesByFile = new Map<string, Set<string>>();

    for (const file of astroPageFiles) {
      const entry = `src/pages/${file}`;
      const ids = collectTransitiveAstroIds(entry, astroSources);
      pageIdsByEntry.set(entry, ids);
      for (const used of collectTransitiveAstroFiles(entry, astroSources)) {
        const users = importingPagesByFile.get(used) ?? new Set<string>();
        users.add(entry);
        importingPagesByFile.set(used, users);
      }

      const route = astroPageRoute(file);
      if (route) {
        routeAnchors.set(route, ids);
      }
    }

    const chapterLayoutIds =
      pageIdsByEntry.get('src/pages/chapters/[slug].astro') ?? new Set();
    for (const file of chapterFiles) {
      const slug = file.replace(/\.mdx$/, '');
      const ids = new Set([
        ...chapterLayoutIds,
        ...markdownHeadingIds(read(`src/content/chapters/${file}`)),
      ]);
      routeAnchors.set(`/chapters/${slug}/`, ids);
    }
    for (const file of publicFiles) {
      routeAnchors.set(`/${file}`, new Set());
    }

    const broken: string[] = [];
    let checkedLinks = 0;
    let checkedSamePageAnchors = 0;

    for (const file of chapterFiles) {
      const slug = file.replace(/\.mdx$/, '');
      const rel = `src/content/chapters/${file}`;
      const ownAnchors = routeAnchors.get(`/chapters/${slug}/`) ?? new Set();
      for (const link of extractInternalLinks('mdx', read(rel))) {
        checkedLinks += 1;
        if (link.invalidHash) {
          broken.push(`${rel}:${link.line} -> malformed hash #${link.hash}`);
          continue;
        }
        if (link.path === '') {
          checkedSamePageAnchors += 1;
          if (!ownAnchors.has(link.hash)) {
            broken.push(
              `${rel}:${link.line} -> missing local anchor #${link.hash}`,
            );
          }
          continue;
        }
        const anchors = routeAnchors.get(link.path);
        if (!anchors) {
          broken.push(`${rel}:${link.line} -> unknown route ${link.path}`);
        } else if (link.hash !== '' && !anchors.has(link.hash)) {
          broken.push(
            `${rel}:${link.line} -> missing anchor #${link.hash} on ${link.path}`,
          );
        }
      }
    }

    for (const file of astroFiles) {
      const rel = `src/${file}`;
      const importingPages = importingPagesByFile.get(rel);
      for (const link of extractInternalLinks('astro', read(rel))) {
        checkedLinks += 1;
        if (link.invalidHash) {
          broken.push(`${rel}:${link.line} -> malformed hash #${link.hash}`);
          continue;
        }
        if (link.path === '') {
          checkedSamePageAnchors += 1;
          const pageEntries =
            importingPages && importingPages.size > 0
              ? [...importingPages]
              : [rel];
          for (const entry of pageEntries) {
            const ids =
              pageIdsByEntry.get(entry) ??
              collectTransitiveAstroIds(entry, astroSources);
            if (!ids.has(link.hash)) {
              broken.push(
                `${rel}:${link.line} -> missing local anchor #${link.hash} on ${entry}`,
              );
            }
          }
          continue;
        }
        const anchors = routeAnchors.get(link.path);
        if (!anchors) {
          broken.push(`${rel}:${link.line} -> unknown route ${link.path}`);
        } else if (link.hash !== '' && !anchors.has(link.hash)) {
          broken.push(
            `${rel}:${link.line} -> missing anchor #${link.hash} on ${link.path}`,
          );
        }
      }
    }

    expect(checkedLinks).toBeGreaterThan(100);
    expect(checkedSamePageAnchors).toBeGreaterThan(0);
    expect(broken).toEqual([]);
  });
});

describe('solutionFiles in chapter frontmatter', () => {
  it('lists exactly the files under solutions/<slug>/ for each chapter', () => {
    const listed = Object.fromEntries(
      filesUnder('src/content/chapters')
        .filter((file) => file.endsWith('.mdx'))
        .map((file) => [
          file.replace(/\.mdx$/, ''),
          sourcePathsOf(read(`src/content/chapters/${file}`)).sort(),
        ])
        .filter(([, paths]) => paths.length > 0),
    );
    const present: Record<string, string[]> = {};
    for (const path of filesUnder('solutions').sort()) {
      const slug = path.split('/')[0];
      present[slug] = [...(present[slug] ?? []), path];
    }
    expect(Object.keys(present).length).toBeGreaterThan(0);

    expect(listed).toEqual(present);
  });
});
