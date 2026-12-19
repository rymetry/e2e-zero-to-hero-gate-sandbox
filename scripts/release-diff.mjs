#!/usr/bin/env node
// e2e-inc/e2e の新しいリリースを、教材が前提にしている版（tracking/release.lock.json）と比べる。
//
//   pnpm release:diff                                    lock 以降のリリースを Markdown で出す（無ければ NO_NEW_RELEASES）
//   pnpm --silent release:diff -- --json > report.json   {"tags":[...],"title":"...","markdown":"..."} を保存する（tags が空なら新しいリリースは無い）
//   pnpm release:diff -- --max-chars 60000               上限を超える分のリリースノート、続いて docs の表を古い順に省略し、まだ超えれば警告の一覧を件数にまとめる
//   pnpm release:diff -- --update e2e@0.26.0             lock のそのパッケージを進める
//
// 出力をファイルに保存するときは --silent を付ける。付けないと pnpm のスクリプト表示が先頭に混ざり、JSON として読めない。
// 省略した表と一覧の全件は、案内に出る 2 つのタグを README の手順で比べて確認する。ロックを進める前に限り、--max-chars を付けずに実行しても出る。
//
// gh CLI（認証済み）が必要。

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { readDocsTree } from './lib/docs-tree.mjs';
import { collectPages } from './lib/pages.mjs';
import {
  docsTagChain,
  selectNewReleases,
  updateLock,
} from './lib/releases.mjs';
import { buildReport } from './lib/report.mjs';

const REPO = 'e2e-inc/e2e';
const LOCK_PATH = new URL('../tracking/release.lock.json', import.meta.url);
const MAP_PATH = new URL('../tracking/docs-map.json', import.meta.url);

function gh(path) {
  return JSON.parse(
    execFileSync('gh', ['api', path], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
}

function main(args) {
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  const optionValue = (name) => args[args.indexOf(name) + 1];

  if (args.includes('--update')) {
    const tag = optionValue('--update');
    writeFileSync(
      LOCK_PATH,
      `${JSON.stringify(updateLock(lock, tag), null, 2)}\n`,
    );
    console.log(`${tag} に更新しました`);
    return;
  }

  const maxChars = args.includes('--max-chars')
    ? Number(optionValue('--max-chars'))
    : Number.POSITIVE_INFINITY;
  if (!(maxChars > 0))
    throw new Error('--max-chars には正の数を渡してください');

  const releases = selectNewReleases(
    lock,
    collectPages((page) =>
      gh(`repos/${REPO}/releases?per_page=100&page=${page}`),
    ),
  );
  const getTree = (ref, recursive) =>
    gh(`repos/${REPO}/git/trees/${ref}${recursive ? '?recursive=1' : ''}`);
  const docsTrees = docsTagChain(lock, releases).map((tag) => ({
    tag,
    files: readDocsTree(tag, getTree),
  }));
  const report = buildReport({
    lock,
    releases,
    docsTrees,
    docsMap: JSON.parse(readFileSync(MAP_PATH, 'utf8')),
    maxChars,
  });
  console.log(
    args.includes('--json') ? JSON.stringify(report) : report.markdown,
  );
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
