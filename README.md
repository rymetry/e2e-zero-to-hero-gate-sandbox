# e2e Zero to Hero

**e2e inc.** が提供するエージェント型 E2E テストフレームワーク `e2e` をゼロから実務レベルまで学べる日本語ハンズオンサイト（`rymetry/e2e-zero-to-hero`）。

- **対象バージョン**: `e2e@0.26.1` / `@e2e-dev/web@0.17.2` / `@e2e-dev/core@0.26.1`
- **練習用アプリ**: Testing Sandbox（公開 URL: `https://testing-sandbox.rymetry.workers.dev/` / リポジトリ: `https://github.com/rymetry/testing-sandbox`）に対して手元からすぐテストを実行可能。第 15 章の実習にはローカルの Testing Sandbox が必要です。
- **構成**: 環境セットアップ + Part 1（第 00〜16 章）+ 付録 A、エラーコード逆引き、リファレンス。Part 2（モバイル、第 17〜19 章）は準備中

## 技術スタック

- **Framework**: Astro（SSG）+ `@astrojs/mdx` + `astro-expressive-code` + `@astrojs/sitemap`
- **Styling**: Tailwind CSS v4（`@tailwindcss/vite`）
- **Search**: Pagefind（静的日本語全文検索）
- **Hosting**: Cloudflare Workers Static Assets（GitHub Actions `deploy-production.yml` による明示配信）
- **Quality**: TypeScript (`strict`、解答例は `tsconfig.solutions.json`), Biome, `astro check`, Vitest 5, `@mizchi/mutator`

## 開発コマンド

前提: Node.js 26（`.node-version` 参照）、`pnpm@10.8.0`

```bash
# 依存のインストール
pnpm install

# ローカル開発サーバー
pnpm dev

# プロダクションビルド + Pagefind 検索インデックス生成
pnpm build

# Cloudflare Workers ローカルプレビュー（workerd）
pnpm preview

# 型チェック（サイトと解答例）・Astro 検証・Biome リント
pnpm check

# 単体テスト（Vitest 5）
pnpm test

# 変異テスト（origin/main との差分）
pnpm mutate

# 上流 e2e-inc/e2e の新リリースと影響章・ページを確認（gh CLI 必須）
pnpm release:diff
```

## ディレクトリ構成

```text
src/
  content.config.ts       # Astro Content Collections（chapters スキーマ）
  content/chapters/       # 各章の MDX 本文（setup / 00〜16 / a1）
  lib/                    # 純粋ロジック・エラーコード逆引きデータ・I/O 境界アダプタ（chapters / errors / progress-store / solutions 等）
  layouts/                # BaseLayout / ChapterLayout
  components/             # Header / Footer / HeroStage / SolutionReveal / SearchModal 等
  pages/                  # /, /curriculum/, /chapters/[slug]/, /errors/, /reference/ 等
  styles/                 # Tailwind CSS v4 デザイントークン（Daylight Slate / Marine Ink）
  assets/                 # 最適化対象の画像アセット（スクリーンショット等）
solutions/                # 各章の解答例コード（src/ 外・ビルド時 raw 読込）
tracking/                 # 上流 e2e リリース追従（release.lock.json / docs-map.json / error-codes.json）
scripts/                  # release-diff.mjs（リリース差分レポート）・release-issue.mjs（追従 Issue の更新）と判定の lib/
public/                   # _headers / _redirects / favicon.svg / ogp.png 等の静的アセット
docs/                     # アーキテクチャ正本（overview.md）・公開前チェックリスト（release-checklist.md）・検証マトリクス（curriculum-verification-matrix.md）・設計プラン
```

## デプロイ（Cloudflare Workers Static Assets）

マージ可否と本番配信可否を分離するため、本番配信は GitHub Actions の自動配信ワークフロー（`.github/workflows/deploy-production.yml`）と承認付き例外操作ワークフロー（`.github/workflows/deploy-production-manual.yml`）から 3 ジョブ権限分離で実行します（移行前に Cloudflare Workers Builds の旧 `main` 自動配信を停止する必要があります。切り替え手順と復旧手順は [docs/release-gate-operations.md](./docs/release-gate-operations.md) を参照してください）。

- **Build command**: `pnpm build`（`dist/build-info.json` へ対象 SHA を出力し、`scripts/check-dist-links.mjs` で全リンクを検査）
- **Deploy command**: ワークフロー内で隔離した `.github/wrangler/` の `wrangler deploy` を実行します（既知バージョンへの切り戻しは `rollback` モード）。ローカルからの `pnpm cf:deploy` や直接の `wrangler deploy` は本番配信記録を経由しないため実行しません。
- **必須変数**: `SITE_URL`（本番 URL を明示設定。`WORKERS_CI` は未設定に保つ）、`RELEASE_HOLD_ISSUE_NUMBER`（公開保留管理 Issue の 10 進整数番号）。`RELEASE_OWNERS` は任意で許可オーナーの GitHub ログイン名をカンマ区切りで指定します。未設定時はリポジトリの所有者です。
- **API トークン**: この Worker（`e2e-zero-to-hero`）1 件の Editor 権限に絞った `CLOUDFLARE_API_TOKEN` を `production`（通常自動配信・`main` 限定・承認者なし）および `production-manual`（例外操作・`main` 限定・Required Reviewer あり）の Environment Secret へ隔離します。同じ Environment に対象アカウントの `CLOUDFLARE_ACCOUNT_ID` を登録し、どちらもビルドジョブには渡しません。
- **プレビューブランチのビルド**: 無効（Workers Builds のプレビュー機能を使う場合は、`dependabot/*` を除外できることを確認したうえで、`WORKERS_CI` / `WORKERS_CI_BRANCH` と `public/_headers` の 3 層 `noindex` 保護を維持します）

## リリース追従

週次ワークフロー（`.github/workflows/release-watch.yml`）または手元の `pnpm release:diff` で `e2e-inc/e2e` の新リリースと影響する章・ページを確認できます。

- `tracking/release.lock.json` の各パッケージについて、GitHub Releases の全ページからロックより新しい安定版を版順に並べます。ドラフト、プレリリース、`0.27.0-beta.1` のような版は対象外です。
- `e2e` の連続するタグの間で Git Trees API の blob SHA を比べ、英語原本（`docs/*.mdx`、`docs/docs.json`、`docs/{ci,examples,frameworks,guides,integrations,migrate,reference,snippets}/**`）の追加・変更・削除を表にします。翻訳のディレクトリは対象外です。
- 削除されたページと、`tracking/docs-map.json` に登録のない新規ページ（`docs/snippets/` 以外の `.mdx`）は、レポートの先頭に警告として出します。
- `--json` を付けると `{"tags":[...],"title":"...","markdown":"..."}` を出します。`tags` が空なら新しいリリースはありません。ファイルに保存するときは `pnpm --silent release:diff -- --json > report.json` のように `--silent` を付けます（付けないと pnpm のスクリプト表示が先頭に混ざり、JSON として読めません）。`--max-chars` を超える分は、リリースノート、続いて docs の表を古い順に省略し、それでも超えるときは先頭の警告の一覧を件数と比較リンクにまとめます。省略しても短くならない部分はそのまま残します。省略した箇所には、全件の確認に使う 2 つのタグを書いた案内を残します。GitHub の比較画面は 300 ファイルで打ち切られるため、比較リンクは差分の確認用で、全件の確認には使えません。

省略された表や一覧の全件は、案内にある 2 つのタグの間で英語原本を git で比べて確認します。このリポジトリの外で次を実行し、`<開始タグ>` と `<終了タグ>` を案内のタグに置き換えます。ロックを進めた後でも使えます。

```bash
git init e2e-upstream && cd e2e-upstream
git remote add origin https://github.com/e2e-inc/e2e.git
git fetch --depth 1 --no-tags origin 'refs/tags/<開始タグ>:refs/tags/<開始タグ>' 'refs/tags/<終了タグ>:refs/tags/<終了タグ>'
git diff --no-renames --name-status '<開始タグ>' '<終了タグ>' -- ':(glob)docs/*.mdx' docs/docs.json docs/ci docs/examples docs/frameworks docs/guides docs/integrations docs/migrate docs/reference docs/snippets
```

行頭の `D`・`A`・`M` は、表の削除・追加・変更に当たります。警告の一覧に当たるのは、`docs/snippets/` 以外の `.mdx` のうち、`D` の行と、`tracking/docs-map.json` にない `A` の行です。ロックを進める前なら、`--max-chars` を付けずに `pnpm release:diff` を実行しても、すべての行を影響する章・ページ付きで確認できます。

週次ワークフローは、open で `docs-sync` ラベルが付き、本文 1 行目が管理マーカー `<!-- release-watch:report -->` と一致する Issue を更新先にします。Pull Request は、ラベルとマーカーがあっても対象外です。どのタグを通知したかは、本文ではなく通知コメント 1 行目のマーカーだけに記録します。

- 該当する Issue がなく新しいリリースがあれば、マーカー付きで起票し、続けてレポートのすべてのタグを知らせる通知コメントを投稿します。
- 1 件あれば、タイトルと本文を最新のレポートに合わせ、まだ通知コメントにないタグだけをコメントで知らせます。起票の直後の通知を含め、途中で失敗しても、次の実行で GitHub に残った本文とコメントを読み、足りない操作だけを補います。通知済みとみなすのは、Issue の作成者（Actions では `github-actions[bot]`）が書いた通知コメントだけです。
- 2 件以上あれば、新しいリリースがなくても、何も編集せずに失敗します。1 件だけ残して再実行してください。
- マーカーのない Issue は、`docs-sync` ラベルが付いていても編集しません。

手元では、`pnpm --silent release:diff -- --json --max-chars 60000 > report.json` で週次ワークフローと同じ上限のレポートを保存し、`node scripts/release-issue.mjs report.json --dry-run` に渡すと、実行せずに計画だけを確認できます。通知済みとみなすのは Issue の作成者が書いた通知コメントだけで、手元から書き込むと次の Actions の実行が同じ通知をもう一度投稿するため、`release-issue.mjs` は手元では `--dry-run` 付きでだけ実行します。

対応が完了したらロックファイルを更新します。`e2e`・`@e2e-dev/web`・`@e2e-dev/core` のロックを進めたら、`devDependencies` の同じパッケージも `pnpm add -D --save-exact e2e@<版>` のように同じ版へ完全一致で揃え、`pnpm check` で解答例（`solutions/`）が新しい版の型で通ることを確かめます。この README、`AGENTS.md`、環境セットアップ・第 01 章・第 16 章・付録 A に書いた版も揃えます。トップとフッターの版は、ビルド時にロックから取ります。ロックの `e2e` を進めたら、`tracking/error-codes.json` も、導入した `e2e` に同梱の `node_modules/e2e/docs/reference/errors.mdx` の表から作り直し、新しいコードを逆引きに足すか `notInReverseLookup` に入れるかを決めます（ロック、`devDependencies`、文書の版、同梱の表のどれかがずれていると `pnpm test` が失敗します）。上流で消えたページや見出しアンカーを章・サイトのリンクや `tracking/docs-map.json` が指していても `pnpm test` が失敗するので、リンクと `tracking/docs-map.json` を同梱 docs の現行のページ・節に直します。また、`pnpm test` は章 MDX 内のファイル名 `title=` 付き TypeScript コード例も静的に型検査します。上流の型名変更などで仮想型宣言（`__shims__.ts`）のエラーが出た場合は、`src/lib/chapter-ts-snippets-typecheck.test.ts` の `VIRTUAL_MODULE_SHIMS` も更新します。章のコード例が未導入のパッケージを参照して `TS2307` が出た場合も、依存を増やさず `VIRTUAL_MODULE_SHIMS` に最小限の宣言を追加します。

```bash
pnpm release:diff -- --update e2e@<版>
```

## ライセンス

[MIT License](./LICENSE)
