# Agent Context

**e2e Zero to Hero**（`rymetry/e2e-zero-to-hero`）は、e2e inc. が提供するエージェント型 E2E テストフレームワーク `e2e`（`e2e@0.26.1` / `@e2e-dev/web@0.17.2` / `@e2e-dev/core@0.26.1` 基準）をゼロから実務レベルまで学べる日本語ハンズオンサイトです。Astro（完全 SSG）+ Tailwind CSS v4 + Pagefind で構築し、Cloudflare Workers Static Assets へ配信します。

## コマンド

- Dev: `pnpm dev`（`astro dev`）
- Build: `pnpm build`（`astro build && pagefind --site dist && node scripts/write-build-info.mjs && node scripts/check-dist-links.mjs`）
- Preview (Workers ローカル): `pnpm preview`（`wrangler dev`）
- Deploy (本番): GitHub Actions の `deploy-production.yml`（通常配信）または `deploy-production-manual.yml`（承認付き例外操作）。`pnpm cf:deploy` やローカルの `wrangler deploy` を本番 Worker に対して直接実行しない。
- Check (型・Astro・解答例・Biome): `pnpm check`（`astro check && tsc -p tsconfig.solutions.json && biome check .`）
- Test (Vitest 5): `pnpm test`（`vitest run`）
- Mutation: `pnpm mutate`（`mutator --since origin/main`）
- Release diff (上流 `e2e-inc/e2e` 差分確認): `pnpm release:diff`（ロック更新は `pnpm release:diff -- --update <tag>`）

## ルール

### 文章

- ドキュメント、コメント、コミットメッセージ、PR、返答は日本語で書く。識別子、ブランチ名、テスト名は英語にする。コマンドやツールが出したエラーメッセージとログを引用するときは、訳さず原文のまま示す。
- 冗長にしない。人が読みやすく、AI が判断に迷わない粒度にとどめる。
- 検証結果には確認できた根拠を添える。未確認の点は未確認と明記する。

### コーディング

- 既存の部品、標準機能、導入済みの依存を優先し、追加するコードは必要最小限にする。
- リポジトリ内に同じ使い方の前例がないライブラリや外部 API を使うときは、記憶で書かず、導入済みのバージョンの型定義、ドキュメント、実装で使い方を確かめる。
- 自分の変更で不要になったコード(置き換えた旧実装と互換レイヤーを含む)は、公開 API・保存済みデータの形式・外部連携の契約のようにリポジトリの外に依存がありうるものを除いて消し、残したものは理由を報告に書く。
- 仕様や依頼で扱いが決まっていない失敗を、空の catch、既定値への差し替え、フォールバックで握りつぶさず、呼び出し元へ伝える。
- コード内の名前は内容や役割で付け、自分たちの製品名・人名・チケット番号は入れない(連携先のサービスやライブラリの名前は、それが役割を表すなら使ってよい)。
- コメントには、コードから読み取れない理由だけを簡潔に書く。Issue 番号や変更の経緯は書かない(コミットと PR に書く)。
- テストコードを書く・直す・レビューする前に、[`writing-unit-tests` スキル](.agents/skills/writing-unit-tests/SKILL.md)を読む。

### 作業の進め方

- `main` へ直接 push しない。変更は PR 経由で反映する。コミットの書き方は [CONTRIBUTING.md](CONTRIBUTING.md) に従う。
- PR 作成前（`gh pr create` を含む）、レビュー、追加コミット、マージ前判定、配信後確認の各段階では、[`pr-verification` スキル](.agents/skills/pr-verification/SKILL.md) に従って影響範囲を確認し、差分検証記録を更新する。
- 実行・ビルド・型検査の対象になるものを変えたら、完了を報告する前にテスト・lint・型検査を実行し、結果を示す。
- 既存のテストの仕組みで再現できる不具合を直すときは、修正を入れる前に回帰テストを足し、修正前に失敗して修正後に通ることを実行して確かめる。
- テスト・lint・型検査を通すためだけに、実装でテストの入力値を特別扱いする、テストをスキップする、期待値やアサーションを弱める、lint や型検査を無効化する、バリデーションやセキュリティを緩める、といった変更をしない。通せなかったものと、変更前から通っていないものは、通っていないと報告する。

### 安全

- Secrets やローカル環境固有の状態をコミットしない。`.env` などの実ファイルは読まず、設定名は `.env.example` で確認する。
- コンフリクトマーカーを残したまま作業を終えない。

### このサイト固有のルール

- 構成の正本は [docs/architecture/overview.md](docs/architecture/overview.md)。最初の土台を作る前、新しい種類の I/O(DB・外部 API・LLM など)を足す前、構造を変える前に読む。overview.md の層と入口に反しないと実装できないときは、勝手に変えずに相談する。
- 公開前・カリキュラムの大幅改定時・日常 PR の差分検証は、[docs/release-checklist.md](docs/release-checklist.md) を正本として確認し、記録様式は [docs/curriculum-verification-matrix.md](docs/curriculum-verification-matrix.md)、公開制御・本番配信・配信後リマインド・ブランチ保護の運用と復旧手順は [docs/release-gate-operations.md](docs/release-gate-operations.md) を使う。
- サイトの動作は `verify-e2e-zero-to-hero` スキルで確かめる。このスキルはローカルビルド限定の検証であり、公開環境の確認である [docs/release-checklist.md](docs/release-checklist.md) 第 12 節・観点 18 とは別に扱う。スキルの手順が古くなっていたら、あわせて直す。
- サイトの変更でアクセシビリティを損なわない。
- サイトに掲載する文章（章の本文・解説ページ・UI の説明文）は、読者の隣で落ち着いて教えるような、自然で読みやすい「です・ます」調を基本とする。事実や理由を簡潔に伝え、命令口調や過度な敬語を避ける。
  - 本文、導入・補足説明、文として読ませる箇条書き（「まとめ」や手順の要件など）、文で説明するエラー逆引き（`src/lib/errors.ts`）、UI の説明文やメッセージは「です・ます」調で書く。
  - 見出し、表のタイトル・列見出し、早見表や「よくある失敗」など一覧性を重視する表のセル、短い項目を並べる箇条書き（「この章で分かること」「参考ドキュメント」のラベルなど）、ボタン・タブなどの短い UI ラベル、コードブロック内のコメントは、名詞句・体言止め・常体などの簡潔な表現でよい。同じ表の同じ列や同じリスト内では、文体と句点（`。`）の有無をそろえる。
  - 同じ語尾が続いて単調になるときは、文のつなぎ方や言い回しを整えて読みやすくする。語尾を変えるためだけに「〜ましょう」「〜してください」へ置き換えて、主語・並列感・注意の強弱を崩さない。
  - 大げさな表現（「革命的な」「魔法のような」「劇的に」「非常に重要」「不可欠」など）、翻訳調・定型句（「いかがでしたでしょうか」「〜の世界へようこそ」「さあ、始めましょう！」「結論から言うと」、締めの「最後に」など）、絵文字は使わない。箇条書きを機械的にすべて「太字: 説明」にそろえない。
  - 文体を整えるときは、事実・意味の強弱・API や設定の表記・コード例・リンク・frontmatter・見出し構成を変えない。
  - 見出しやラベルは中身を端的に表す表現にし、章の実態とずれる言い回しや「新・最新・刷新された」など時期に依存する修飾を避ける。
- サイト生成 HTML・`<title>`・UI コピーには em ダッシュ（`—`）およびスペース付き en ダッシュ（` – `）を使わない。MDX の見出しは Setext 形式（`=======`）を禁止し ATX 見出し（`##`, `###`）のみを使う。
- 章 MDX の TypeScript コードブロックでは、ファイルとして保存・実行する完結したコード例だけにファイル名の `title=`（`.ts` / `.mts`）を付け、先頭のファイル名コメントは消す（`title=` 付きコード例は `pnpm test` で `strict` 型検査される）。部分抜粋には `title=` を付けず、ファイル名を示すときは `// e2e.config.ts（抜粋）` のように注記を添える（無題の TS フェンス先頭 4 行に単独のファイル名コメントがあると検査に失敗する）。

## 構成

- スキルの正本は `.agents/skills/`、hook の正本は `.agents/hooks/` に置く。
- サイト構成の詳細は [docs/architecture/overview.md](docs/architecture/overview.md) と [README.md](README.md) を参照する。
