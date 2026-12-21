# コントリビューションガイド

このプロジェクトへのコントリビューションを歓迎します。

## はじめに

1. このリポジトリを fork する
2. feature ブランチを作成する (`git checkout -b feature/my-feature`)
3. 変更をコミットする (`git commit -m "feat: 新機能の追加"`)
4. ブランチを push する (`git push origin feature/my-feature`)
5. Pull Request を作成する

## コーディングルール

命名、コメント、テストなどのルールは [AGENTS.md](./AGENTS.md) にまとめています。人にも AI エージェントにも同じルールを適用します。

## コミットメッセージ

[Conventional Commits](https://www.conventionalcommits.org/) に従います。

| Prefix | 用途 |
|--------|------|
| `feat:` | 新機能 |
| `fix:` | バグ修正 |
| `docs:` | ドキュメントのみの変更 |
| `refactor:` | リファクタリング |
| `test:` | テストの追加・修正 |
| `chore:` | ビルド・CI・依存関係の変更 |

## Pull Request

- PR はなるべく小さく保つ
- 変更内容と理由を明記する
- CI が通ることを確認する
- PR 作成前・レビュー・マージ前・公開後の確認手順と公開可否の基準は [docs/release-checklist.md](./docs/release-checklist.md)、公開ゲートと配信後リマインドの運用は [docs/release-gate-operations.md](./docs/release-gate-operations.md) を参照する
- PR ごとの差分検証や証跡の記録には [docs/curriculum-verification-matrix.md](./docs/curriculum-verification-matrix.md) のテンプレートを使い、新規記録は完全 40 桁 SHA を記入する
- PR 本文の `### 差分検証メモ` 直下に置く一つの表を公開判定・取消の正本とし、長大な証跡を PR コメントへ置く場合も本文からコメント ID（`#issuecomment-<id>`）で参照する（二重投稿は不要）。`gh pr create` など CLI から PR を作成するときは `.github/PULL_REQUEST_TEMPLATE.md` が自動展開されないため、ローカル hook の案内どおり本文に `### 差分検証メモ` を含めるか PR 作成直後に PR 本文へ追記する
- 公開前必須が全件合格したときだけ `公開前必須結果` を `合格` にします。不合格や未検証があれば結果欄に反映し、`公開前判定` は `公開保留` にします。理由や未検証項目の説明は人が確認します。自由文の追記だけでは公開判定は変わりません。
- `確認結果・証跡リンク` にはローカル検証の要約、同じ PR の許可オーナーの証跡コメント（`#issuecomment-<id>` または URL）、または同一リポジトリの `.github/workflows/ci.yml` で、`pull_request` または `workflow_dispatch` により最終 PR head と同じ SHA で起動し、成功した run の URL を使います。それ以外の run（`push` を含む）や別 PR のコメント、外部・隔離環境の URL はメモ外の `## 参考` に置きます。参照するコメントには `head SHA`（40 桁）と `公開前必須結果` を同じ表に記入します。
- 差分検証記録の案内（`pr-verification.yml`）、マージ連動の自動本番配信（`deploy-production.yml`）、承認付き例外操作（`deploy-production-manual.yml`）、保留状態通知（`release-hold-status.yml`）、および配信後確認リマインド（`post-deploy-reminder.yml`）は責務を分けて管理している

## Issue

バグ報告や機能リクエストは Issue テンプレートを利用してください。

## Code of Conduct

[CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) を遵守してください。
