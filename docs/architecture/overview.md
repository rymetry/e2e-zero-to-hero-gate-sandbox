# アーキテクチャ

## 原則

- 完全静的生成（SSG）を基本とし、ランタイム SSR・DB・外部 API 呼び出し・認証バックエンドは持ち込まない。
- 層にする I/O は、データの持ち主・ビルド時ファイル読込・テストのしにくさに関わるものだけにする。
  - ブラウザ永続状態（`localStorage`）の学習進捗は `src/lib/progress-store.ts` のみに閉じ込める（テーマ保存の例外は下表）。
  - Astro Content Collections（`astro:content` 仮想モジュール）へのアクセスは `src/lib/chapters.ts` に閉じ込め、純粋な計算ロジックは `src/lib/chapter-utils.ts` へ分離する。
  - 解答例（`solutions/<slug>/*`）のビルド時 raw 読込・存在検証は `src/lib/solutions.ts` に閉じ込める。
  - 基準リリース（`tracking/release.lock.json`）のビルド時読込と版の取り出しは `src/lib/release-lock.ts` に閉じ込める。
- I/O の手段（`localStorage` 直接アクセス、`getCollection`、`node:fs`）は層の外に渡さない。UI・ページからは入口のみを使う。
- 守り方は、`tsconfig.json`・`biome.json`・`mutator.config.ts` による境界分離と、テスト・レビューで担保する。
- interface と抽象化は、2 つ目の実装が必要になってから作る。
- 入れないもの（やらないこと）:
  - `@astrojs/cloudflare` による SSR ランタイム（Static Assets のみで完結させる）
  - このリポジトリの CI での実ブラウザ E2E 実行（`e2e run` は `testing-sandbox` の CI に任せる。`e2e` 系の `devDependencies` は、解答例・カリキュラム本文の型検査と同梱 docs の照合、手元で動かす検証スキル `verify-e2e-zero-to-hero` のブラウザ操作にだけ使う。[ADR 0001](../adr/0001-e2e-dev-dependencies-for-static-verification.md)）
  - v1 におけるブラウザ内メモ欄・Markdown エクスポート（`ChapterNotes`）

## 構成

Astro（完全 SSG）+ Tailwind CSS v4（`@tailwindcss/vite`）+ Pagefind による静的ハンズオンサイト。ビルド成果物 `./dist`（配信 SHA 照合用の `dist/build-info.json` を含む）を Cloudflare Workers Static Assets へ配信する（本番切り替え後は GitHub Actions の自動配信ワークフロー `.github/workflows/deploy-production.yml` および例外操作ワークフロー `.github/workflows/deploy-production-manual.yml` から隔離済み `.github/wrangler/` の `wrangler deploy` / `wrangler rollback` で配信し、`main` マージと本番配信を分離する）。URL は `trailingSlash: 'always'` + `build.format: 'directory'` + `html_handling: "auto-trailing-slash"` で末尾スラッシュ有りへ統一し、旧 `/setup`・`/setup/` は `public/_redirects` で `/chapters/setup/` へ 1 ホップ HTTP 301 リダイレクトする。プレビュー環境は `robots.txt.ts`・`<meta name="robots">`・`public/_headers` の 3 層で `noindex` 保護する。

| 役割 | 採用 | 備考 |
| --- | --- | --- |
| Runtime | Node.js 26 (`pnpm@10.8.0`) | `.node-version` に `26`、ESM（`"type": "module"`） |
| Hosting | Cloudflare Workers Static Assets | GitHub Actions（`deploy-production.yml` の 3 ジョブ権限分離によるマージ連動の自動 `wrangler deploy` と、`deploy-production-manual.yml` の承認付き例外操作・`wrangler rollback`。配信用 CLI は `.github/wrangler/` へ隔離固定、本番切り替え前は Workers Builds 連携）、旧 `/setup/` は `public/_redirects` で 301 転送 |
| Framework | Astro（SSG）+ Tailwind CSS v4 + `@astrojs/mdx` | `astro-expressive-code` を `mdx()` より前に配置し `data-theme` と連動 |
| Search | Pagefind | `astro build && pagefind --site dist`、動的 `/* @vite-ignore */` import、`SolutionReveal` は `data-pagefind-ignore` |
| Data | Astro Content Collections (`src/content/chapters/*.mdx`) + `solutions/<slug>/*` + `localStorage` | 解答コードは `src/` 外に隔離し `tsconfig`/`biome`/`mutator` から除外 |
| Lint / Format | Biome + `astro check` + `tsc` | Biome は `.ts/.mts/.js/.mjs/.json/.jsonc/.css`（Tailwind v4 directives 対応）、`.astro` は `astro check` に責務分離。解答例は `tsc -p tsconfig.solutions.json` で型検査 |
| Test | Vitest 5 + `@mizchi/mutator` | 純粋ロジック層（`src/lib/**/*.ts`、`chapters.ts` 除外）と運用・検証スクリプトの純粋ロジック（`scripts/lib/**/*.mjs`）を対象に単体・変異テスト。主要 3 パッケージについて `devDependencies` と主要文書（README・AGENTS・環境セットアップ・第 01 章・第 16 章・付録 A）の版がロックと一致すること、同梱の `docs/reference/errors.mdx` とエラー逆引きの照合、公式ドキュメントのリンク・見出しアンカー・`tracking/docs-map.json` の参照先と同梱 docs の照合、`src/`・`solutions/` の em ダッシュ・スペース付き en ダッシュ・`engines.node` 基準の未限定 Node.js 22 系表記の禁止、`src/lib/site-guards.ts` によるサイト内部リンクと同一ページアンカーの実在、章の `solutionFiles` と `solutions/<slug>/` の一致、章 MDX の `title=` 付き TS コード例と `.astro` 内 `<Code lang="ts">` のインメモリ `strict` 型検査、章 MDX・`.astro`・`solutions/` の e2e イディオム AST 検査、および章内 `ファイル:行` 参照の整合を実施。さらに `pnpm build` 末尾の `scripts/check-dist-links.mjs` で生成済み `dist/**/*.html` の全内部リンク・末尾スラッシュ・アンカーを実物検証 |

### 層と入口

| 層 | ディレクトリ | 入口 | 守るもの | 例外(理由) |
| --- | --- | --- | --- | --- |
| コンテンツ取得 | `src/lib/` | `src/lib/chapters.ts` | `astro:content` (`getCollection`) の呼び出しを 1 箇所に閉じ込め、ソート・フィルタ等の純粋ロジック（`src/lib/chapter-utils.ts`）を Vitest / mutator で直接テスト可能に保つ | `src/content.config.ts`（Astro がスキーマ定義の配置をルート固定で要求するため） |
| ブラウザ進捗永続化 | `src/lib/` | `src/lib/progress-store.ts` | `localStorage` の読み書き・キー名・スキーマ検証・フォールバックを 1 箇所に閉じ込める | `src/layouts/BaseLayout.astro` のテーマ FOUC 防止 `<script is:inline>`（初回描画前に同期実行する必要があるため）、および `src/components/ThemeToggle.astro` のテーマ保存（`e2e-zero-to-hero:theme` への書き込み） |
| 解答例 raw 読込 | `src/lib/` | `src/lib/solutions.ts` | `solutions/<slug>/*` のビルド時ファイル読込・パストラバーサル防止・存在検証を 1 箇所に閉じ込める | なし |
| 基準リリース読込 | `src/lib/` | `src/lib/release-lock.ts` | `tracking/release.lock.json` のビルド時読込と、主要 3 パッケージのタグの検証・版の取り出しを 1 箇所に閉じ込め、トップとフッターへ版を渡す（ロックの書き込みはリリース追従 CLI が担う） | なし |
| リリース追従 CLI | `scripts/` | `scripts/release-diff.mjs`、`scripts/release-issue.mjs` | `gh` による上流 `e2e-inc/e2e` の読み出し、`tracking/release.lock.json` の読み書き、追従 Issue の作成・更新・通知を入口に閉じ込め、リリースの選別・docs ツリーの比較・レポートの整形・Issue 操作の計画は `scripts/lib/*.mjs` の純粋関数として Vitest / mutator で直接テスト可能に保つ（ビルド成果物とは独立した運用スクリプト） | なし |
| PR 検証・公開制御・配信・依存自動化 CLI | `scripts/` | `scripts/pr-verification-check.mjs`、`scripts/deploy-production.mjs`、`scripts/post-deploy-remind.mjs`、`scripts/actions-list.mjs`、`scripts/deployment-history.mjs`、`scripts/dependabot-fetch.mjs`、`scripts/dependabot-auto-merge.mjs`、`scripts/sync-skills.mjs`、`scripts/prepare-skill-sync.mjs`、`scripts/apply-skill-sync.mjs`、`scripts/yaml-safe.mjs` | Git・GitHub GraphQL/REST API・Cloudflare API/Wrangler・YAML 読込・ファイルシステムへの入出力を入口に閉じ込め、PR 差分検証案内（`scripts/lib/pr-verification.mjs`）、管理 Issue の履歴と操作別の保留判定（`scripts/lib/release-hold.mjs`）、PR 公開判定・実マージ差分照合・Dekker フェンス・一意復旧判定（`scripts/lib/deploy-gate.mjs`）、配信後観点 18 追跡（`scripts/lib/post-deploy-reminder.mjs`）、Dependabot 自動マージ適格性（`scripts/lib/dependabot-policy.mjs`）、共通スキル同期マニフェスト・バンドル検証（`scripts/lib/skill-sync-manifest.mjs`・`scripts/lib/skill-sync-guard.mjs`）を純粋関数として分離する | なし |
| ビルド成果物生成・検証 CLI | `scripts/` | `scripts/write-build-info.mjs`、`scripts/check-dist-links.mjs` | `dist/build-info.json` 書き出しと `dist/` のファイル読込を入口に閉じ込め、生成済み HTML の内部リンク・末尾スラッシュ・アンカー照合は `scripts/lib/dist-links.mjs` の純粋関数として Vitest / mutator でテスト可能に保つ | なし |

守り方:
- `tsconfig.json` / `biome.json` / `mutator.config.ts` で `solutions/**` を除外し（解答例の型検査は `tsconfig.solutions.json` だけが担う）、`mutator.config.ts` で `src/lib/chapters.ts`（`astro:content` 依存）を除外する。
- `biome check .` と `astro check` を CI の必須チェック `check` で毎回実行する。
- 静的 lint で捕まえにくい「例外以外のコンポーネント側からの `localStorage` 直呼び出し」や「`src/lib/chapter-utils.ts` への `astro:*` import 混入」は、Vitest 実行失敗および PR レビューで確認する。
- `scripts/lib/*.mjs` は `gh`・`node:fs`・`process` を使わず、上流の読み出しは入口から関数で受け取る。GitHub への書き込みは計画（操作の一覧）として返し、入口が順に実行する。起票した Issue への通知のように番号が実行時に決まる書き込みは、起票の操作に含め、入口が作成で返った番号へ続けて投稿する。`vitest.config.ts` と `mutator.config.ts` の対象に含め、I/O の混入は PR レビューで確認する。

## 後で決めること

- **ブラウザ内メモ欄・Markdown エクスポート（旧案 `ChapterNotes`）**: ハンズオン読者は手元エディタ／端末で作業するため v1 では見送り。学習者から明確な要望が出た段階で、保存容量・XSS エスケープ・エクスポート仕様と合わせて再検討する。
- **Content-Security-Policy (CSP) ヘッダー**: Pagefind の WASM（`'wasm-unsafe-eval'` / `worker-src 'self' blob:`）、テーマ FOUC 防止インラインスクリプト、Google Fonts（`fonts.googleapis.com` / `fonts.gstatic.com`）との整合テストが必要なため v1 は `X-Content-Type-Options` / `Referrer-Policy` / `X-Frame-Options` / `Permissions-Policy` に留め、本番運用後に Report-Only から段階導入を検討する。
- **独自ドメインへの移行**: 将来サブドメインへ移行する際は、GitHub Actions の `SITE_URL` 変数更新、`wrangler.jsonc` への `routes`（`custom_domain: true`）追加、`workers_dev: false`（またはリダイレクト）で対応する。
- **Part 2（モバイル Expo 第 17〜19 章）の公開**: v1 では `/curriculum/` 末尾に準備中として予告のみ表示し、`@e2e-dev/mobile` の追従と執筆準備が整った段階で追加する。

## 判断の記録

- 2026-11-27(rymetry): Astro SSG + Tailwind CSS v4 + Pagefind + Cloudflare Workers Static Assets でサイト専用リポジトリ `rymetry/e2e-learn` を構築し、模範解答は `solutions/` へ隔離、純粋ロジックは `src/lib/` で I/O アダプタ（`chapters.ts` / `progress-store.ts` / `solutions.ts`）と分離する構成を採用した。理由: SSR 不要の高速配信、PR プレビューの自動化、`e2e` 依存なしの型安全なビルド、Vitest 5 / mutator との安定したテスト両立のため。退けた案: 既存ドキュメントリポジトリ同居型（ビルド・依存分離が複雑）、`@astrojs/cloudflare` SSR（不要なランタイム負荷）、`ChapterNotes` の v1 同梱（過剰機能）。元: `docs/plans/2026-11-27-e2e-learn-site.md`（`e2e` 依存を入れない点は 2026-12-09 の判断で置き換え）
- 2026-11-30(rymetry): サイト名「e2e Zero to Hero」に合わせ、リポジトリ名・Worker 名・公開 URL（`e2e-zero-to-hero.rymetry.workers.dev`）・package 名を `e2e-learn` から `e2e-zero-to-hero` へ変更した。Cloudflare 側は新しい Worker を作らず、既存の Worker を改名して Workers Builds の Git 連携を保つ（testing-sandbox と同じ手順）。ブラウザの保存キーは `e2e-zero-to-hero:*` へ変え、旧キー（`e2e-learn:progress:v1`、`e2e-learn:theme`）は読み取りだけ残して既存の読者の進捗とテーマを引き継ぐ。旧 URL へのリダイレクトは期待できない。
- 2026-11-30(rymetry): Cloudflare Workers Builds のプレビューブランチのビルドを無効にした。理由: プレビュービルドはデプロイ用 API トークンがある環境で依存のインストールスクリプトとビルドを実行するが、2026-11-30 時点の Workers Builds の設定画面に `dependabot/*` ブランチだけを除外する設定が見当たらなかったため（testing-sandbox と同じ判断）。再開条件: `dependabot/*` を除外できることを確認したうえで、`pnpm build` と `pnpm exec wrangler preview` で有効化する。
- 2026-12-10(rymetry): リリース差分の検出を Compare API（300 ファイル上限）から Git Trees API の blob SHA 比較へ移し、英語原本を `docs/*.mdx`・`docs/docs.json`・`docs/{ci,examples,frameworks,guides,integrations,migrate,reference,snippets}/**` のホワイトリストで追跡する。判定と整形は `scripts/lib/` の純粋関数に分け、`gh` の呼び出しは入口のスクリプトに残す。理由: 大きなリリースや翻訳ディレクトリの追加で差分を取りこぼさず、固定データで検証できるようにするため。退けた案: 翻訳ディレクトリの除外リスト（言語が増えるたびに漏れる）。
- 2026-12-10(rymetry): 週次のリリース追従 Issue の状態は GitHub だけに置く。本文 1 行目には固定の管理マーカー（`<!-- release-watch:report -->`）だけを置き、通知したタグは通知コメント 1 行目のマーカーにだけ書く。起票時には、レポートのすべてのタグを知らせる通知コメントも投稿する。再実行のたびに実際の本文とコメントを読み、未反映の更新と、どの通知コメントにもないタグの通知だけを補う。更新先は open・`docs-sync` ラベル付き・本文 1 行目がマーカーと一致の 3 条件で Issue から選び（Pull Request は除く）、2 件以上なら新しいリリースの有無にかかわらず編集せずに失敗させる。通知済みのタグは、Issue の作成者が書いた通知コメントだけから読む。理由: 本文更新と通知の片方だけが成功した実行を再実行で収束させ、ラベルだけが付いた手動・親 Issue（#13）を書き換えず、公開リポジトリで第三者が通知マーカー付きのコメントを書いて通知を止められないようにし、本文の長さをタグの数によらず `--max-chars` で決めるため。退けた案: タイトル検索（改名で見失い、検索インデックスが遅れる）、リポジトリ内の状態ファイル（Actions からのコミットが要り、GitHub 側と食い違いうる）、本文マーカーへのタグの JSON（タグの数に比例して伸び、150 タグで 6,354 文字になり、`--max-chars 60000` のレポートと合わせて本文の上限 65536 文字を超える）。
- 2026-12-09(rymetry): `e2e`・`@e2e-dev/web`・`@e2e-dev/core` を `tracking/release.lock.json` と同じ版で `devDependencies` に完全一致で固定し、静的検証に使う（[ADR 0001](../adr/0001-e2e-dev-dependencies-for-static-verification.md)）。検証の範囲は、解答例（`solutions/`）の型検査、同梱 docs（`node_modules/e2e/docs/`）との照合（エラーコード表、公式ドキュメントのリンクと見出しアンカー、`tracking/docs-map.json` の参照先）、依存とロックの版の一致とする。実ブラウザでの E2E 実行は `testing-sandbox` の CI に任せる。理由: 上流のリリースで解答例の型、エラーコード、リンクが壊れたことを、AI モデルのキーなしで CI が毎回検出できるようにするため。e2e 系のパッケージには `postinstall` もブラウザの自動ダウンロードもなく、ビルド環境は軽いまま保てる。退けた案: 依存を入れない（解答例の型の破壊を検出できず、エラーコードとリンクの確認が手作業になる）、一時ディレクトリで解答例を実行するハーネス（章で作る設定やモデルに依存するファイルを教材と二重に管理することになる）、`solutions/package.json` への分離（ロックファイル、CI、Dependabot の設定が二重になる）。
- 2026-12-10(rymetry): トップとフッターに出す主要 3 パッケージの版を `tracking/release.lock.json` から取り、読込の入口を `src/lib/release-lock.ts` に置いた（`solutions.ts` と同じ形の層）。ロックは `node:fs` ではなく JSON の import で読み、タグが `<パッケージ名>@<major>.<minor>.<patch>` でなければビルドを失敗させる。章の frontmatter・スキーマ・`ChapterMeta` の `e2eVersion`・`webVersion` はどこからも読まれていなかったので廃止した。理由: リリースを進めるたびに表示の版を手で直す箇所をなくすため。JSON の import は作業ディレクトリに依存せず、Vite がロックを依存として追跡する。
- 2026-12-16(rymetry): 章 MDX（`src/content/chapters/*.mdx`）のファイル名 `title=` 付き TypeScript コード例（`ts` / `typescript` / `mts`）を、既存の Vitest 内で `tsconfig.solutions.json` のオプションを再利用した単一のインメモリ `ts.Program` により `strict` 型検査する。抽出（`astro-expressive-code` の `MetaOptions` による `title=` 解釈と、未閉じコメント・未閉じフェンス・引用やリスト直後のフェンス・フェンス内ネスト・`title=` なし TS フェンス先頭 4 行内の単独ファイル名コメント（`// path.ts` 等）の検出を含む）・仮想配置・`setup` 章への `./e2e.config` フォールバック判定・診断整形は純粋関数として `src/lib/chapter-ts-snippets.ts` に分離し、`node:fs` と TypeScript Compiler API の呼び出しは統合テスト `src/lib/chapter-ts-snippets-typecheck.test.ts` に閉じ込める。各コード例の仮想コード末尾には `export {};` を補って `import`/`export` のないコード例もファイル単位でモジュール隔離し、未導入の `@ai-sdk/google`・`@e2e-dev/github` は基準リリース（`e2e`・`@e2e-dev/web`・`@e2e-dev/core`）の公開型を参照する最小限の仮想 `.ts` 宣言（`__shims__.ts`）で補い、他章から自章にない `./e2e.config` を参照したときだけ `resolveModuleNameLiterals` で `setup` 章の `e2e.config.ts` へフォールバックする。理由: 追加の依存・`tsconfig`・一時ファイル・CI ジョブを増やさず、上流の型変更や本文の誤記を `pnpm test` で確実に検出するため。仮想型宣言を `.d.ts` ではなく `.ts` にすることで `skipLibCheck: true` 下でも上流の型名変更を検出でき、純粋ロジックとコンパイラ I/O を分けることで `mutator` の実行を高速に保てる。退けた案: 一時ディレクトリへの書き出しと `tsc` 外部起動（ディスク I/O と一時ファイル管理が増える）、章別の `ts.Program` 起動（`node_modules` 型定義の再読込で実行が遅くなる）、専用の `tsconfig` や CI ジョブの追加（設定が二重化する）、`@ai-sdk/google`・`@e2e-dev/github` の `devDependencies` 追加（本文の少数箇所のためだけに依存が増え ADR 0001 に反する）、`.d.ts` 仮想型宣言（`skipLibCheck: true` で上流の型名変更を見逃す）。
- 2026-12-19(rymetry): PR 段階で品質検証と公開判定を完結させ、公開条件を満たしたマージを本番配信トリガーとする案 C 改へ構成を統一した。PR 差分検証案内（`pr-verification.yml`）、3 ジョブ権限分離の自動本番配信＋無人読み取り照合（`deploy-production.yml`、`production` Environment 承認なし、`deployment: false`）、承認付き例外操作（`deploy-production-manual.yml`、`production-manual` Environment Required Reviewer あり、`deployment: false`）、保留状態通知（`release-hold-status.yml`）、実配信基準の観点 18 単一ワークフロー通知（`post-deploy-reminder.yml`）、Dependabot 自動マージ（`dependabot-auto-merge.yml`、案 2a）と共通スキル同期（`dependabot-skill-sync.yml`、`@mizchi/mutator` と `e2e` の単一マニフェスト）を `scripts/` 入口と `scripts/lib/` 純粋関数の境界に合わせて整備した。公開保留の正本は固定の保留管理 Issue（`RELEASE_HOLD_ISSUE_NUMBER`、GraphQL `ClosedEvent.closer === null` 検証）、配信履歴の正本は `production-release` GitHub Deployments（Cloudflare 実配信時刻順序・2 段階状態記録・一意照合復旧）とし、PR 単位の公開判定と取消は削除不能な PR 本文 `### 差分検証メモ`（最新 `ClosedEvent.id` 拘束・`UserContentEdit.diff` スナップショット比較・参照証跡ライブ再確認）へ集約した。配信用 Wrangler は `.github/wrangler/` へ隔離固定して手動確認（7 日 cooldown）とし、ルートの開発用 Wrangler と通常 npm patch/minor（`0.x` 含む）は公開保留中も自動マージを継続する。理由: 独自マージ承認・専用 GitHub App・秘密鍵・RSA 署名台帳の複雑性を排し、日常のマージ体験を維持したまま、安全なマージ/配信分離と障害復旧を GitHub と Cloudflare の標準機能だけで両立するため。退けた案: Workers Builds 内条件分岐（案 A: ビルド環境に GitHub 認証が要りスキップ時も成功扱い）、`production` ブランチ分離（案 B: 2 ブランチ保護と切り戻し整合の恒久負担）、専用 GitHub App＋RSA 署名台帳＋マージ後手動承認（単独運用に対し操作と秘密鍵管理が過剰）、単独コメント取消への非同期 Check Run 依存（監査未完了と取消なしを区別できない）、`0.x` minor の一律手動化、独自 YAML パーサ。詳細手順と本番移行・復旧手順は [docs/release-gate-operations.md](../release-gate-operations.md) にまとめた。
