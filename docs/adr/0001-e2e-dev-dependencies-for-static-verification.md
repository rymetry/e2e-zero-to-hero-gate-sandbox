# 解答例の型検査と同梱ドキュメント照合のために e2e 系パッケージを devDependencies へ導入する

`e2e`・`@e2e-dev/web`・`@e2e-dev/core` を本リポジトリの `devDependencies` に固定バージョンで導入し、`solutions/` の TypeScript 型検査と `node_modules/e2e/docs/` を使った公式エラーコード・ドキュメントリンクの整合テストを CI で毎回実行する。一方で、ブラウザを起動する実働 E2E テスト（`e2e run`）は本リポジトリの CI では実行せず、`rymetry/testing-sandbox` 側の CI に委譲する。これにより、静的サイトビルドの軽さと AI モデルキー不要の高速な CI を保ちながら、上流リリースによる型・エラーコード・リンクの破壊を機械的に検知できる。

## Considered Options

- **サイトリポジトリに `e2e` 依存を一切入れない（2026-11-27 初期判断・不採用）**: ビルド環境の軽量化を狙って採用していたが、`e2e` 系パッケージには `postinstall` やブラウザ自動ダウンロードが無く軽量であることを確認した。依存を入れないと `solutions/` の型破壊を検知できず、エラーコード一覧の手動転記やリンク切れ確認が手作業になるため退けた。
- **一時ディレクトリに `e2e` を都度インストールして `solutions/` を自動実行するハーネス（不採用）**: `solutions/` は各章末の演習断片であり、章本文で作る `e2e.config.ts`・`setup` テスト・AI モデルに依存するファイルを含むため、教材とは別にダミー設定群を二重管理する必要が生じる。実ブラウザでの E2E 実行検証は `testing-sandbox` 側 CI が既に担っているため退けた。
- **`solutions/package.json` としてサブプロジェクトに分離する（不採用）**: ロックファイル・CI・Dependabot 設定が二重管理になる割に、ルートの `devDependencies` 導入と比べて実質的な利点がないため退けた。

## Consequences

- Astro 本体の `tsconfig.json` では引き続き `solutions/**` を除外し、分離した `tsconfig.solutions.json` で `solutions/` のみを型検査する。
- Dependabot がカリキュラム未追従のまま `e2e` 系パッケージだけを自動マージしないよう、`.github/dependabot.yml` で `e2e` 系をグループ化し、`.github/workflows/dependabot-auto-merge.yml` の自動承認・自動マージ対象から除外する。あわせて `package.json` の版と `tracking/release.lock.json` の一致を Vitest で強制し、カリキュラム側の追従が完了するまで PR マージをブロックする。
