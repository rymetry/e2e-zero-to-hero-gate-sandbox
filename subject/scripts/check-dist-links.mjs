import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDistLinks } from './lib/dist-links.mjs';

const DIST_DIR = fileURLToPath(new URL('../dist', import.meta.url));
const CONTROL_FILES = new Set(['_redirects', '_headers']);

const htmlByRelPath = new Map();
const assetRelPaths = new Set();

for (const entry of readdirSync(DIST_DIR, {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile()) continue;
  const fullPath = join(entry.parentPath, entry.name);
  const relPath = relative(DIST_DIR, fullPath).split(sep).join('/');
  if (CONTROL_FILES.has(relPath)) continue;
  if (relPath.endsWith('.html')) {
    htmlByRelPath.set(relPath, readFileSync(fullPath, 'utf8'));
  } else {
    assetRelPaths.add(relPath);
  }
}

const report = checkDistLinks(htmlByRelPath, assetRelPaths);
if (report.pages === 0 || report.internalLinks === 0) {
  console.error(
    `dist-links: expected built pages and internal links in ${DIST_DIR}, found ${report.pages} pages and ${report.internalLinks} internal links`,
  );
  process.exit(1);
}

if (report.issues.length > 0) {
  for (const issue of report.issues) {
    console.error(
      `dist-links [${issue.kind}] ${issue.sourceFile}: ${issue.href} (${issue.detail})`,
    );
  }
  process.exit(1);
}

console.log(
  `dist-links: checked ${report.pages} pages, ${report.internalLinks} internal links, ${report.samePageAnchors} same-page anchors (0 broken)`,
);
