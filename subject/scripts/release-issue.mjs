#!/usr/bin/env node
// release-diff.mjs --json の出力から、週次のリリース追従 Issue を作る・更新する・通知する。
//
//   node scripts/release-issue.mjs release-diff.json             計画した操作を実行する
//   node scripts/release-issue.mjs release-diff.json --dry-run   計画だけを表示する
//
// 対象リポジトリは gh の既定（GH_REPO か、カレントディレクトリの remote）。

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { findCandidates, planIssueSync } from './lib/issue-sync.mjs';
import { collectPages } from './lib/pages.mjs';

const LABEL = 'docs-sync';

function gh(args, input) {
  return JSON.parse(
    execFileSync('gh', args, {
      encoding: 'utf8',
      input,
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
}

function send(method, path, payload) {
  return gh(
    ['api', '--method', method, path, '--input', '-'],
    JSON.stringify(payload),
  );
}

function summarize(text) {
  return [`  1 行目: ${text.split('\n', 1)[0]}`, `  本文: ${text.length} 文字`];
}

function describe(action) {
  const target = action.kind === 'create' ? '新規' : `#${action.issue}`;
  return [
    `${action.kind} ${target}${action.title ? `: ${action.title}` : ''}`,
    ...summarize(action.body),
    ...(action.kind === 'create'
      ? ['comment 作成した Issue', ...summarize(action.notification)]
      : []),
  ].join('\n');
}

function main(args) {
  const reportPath = args.find((arg) => !arg.startsWith('--'));
  if (!reportPath) {
    throw new Error('release-diff.mjs --json の出力ファイルを渡してください');
  }
  const dryRun = args.includes('--dry-run');
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const issues = collectPages((page) =>
    gh([
      'api',
      `repos/{owner}/{repo}/issues?state=open&labels=${LABEL}&per_page=100&page=${page}`,
    ]),
  );
  const candidates = findCandidates(issues);
  console.log(
    `open で ${LABEL} の Issue: ${issues.map((issue) => `#${issue.number}`).join(', ') || 'なし'}。管理マーカー付き: ${candidates.map((issue) => `#${issue.number}`).join(', ') || 'なし'}`,
  );
  const comments =
    candidates.length === 1
      ? collectPages((page) =>
          gh([
            'api',
            `repos/{owner}/{repo}/issues/${candidates[0].number}/comments?per_page=100&page=${page}`,
          ]),
        )
      : [];
  const actions = planIssueSync({ candidates, comments, report });

  if (actions.length === 0) console.log('Issue の更新はありません');
  for (const action of actions) {
    if (action.kind === 'fail') throw new Error(action.message);
    console.log(describe(action));
    if (dryRun) continue;
    if (action.kind === 'create') {
      const created = send('POST', 'repos/{owner}/{repo}/issues', {
        title: action.title,
        body: action.body,
        labels: [LABEL],
      });
      console.log(`  ${created.html_url}`);
      send('POST', `repos/{owner}/{repo}/issues/${created.number}/comments`, {
        body: action.notification,
      });
    } else if (action.kind === 'edit') {
      send('PATCH', `repos/{owner}/{repo}/issues/${action.issue}`, {
        title: action.title,
        body: action.body,
      });
    } else {
      send('POST', `repos/{owner}/{repo}/issues/${action.issue}/comments`, {
        body: action.body,
      });
    }
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
