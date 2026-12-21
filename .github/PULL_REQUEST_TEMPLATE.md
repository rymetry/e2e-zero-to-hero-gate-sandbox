## 変更内容

<!-- 何を変更したか簡潔に説明 -->

## 変更理由

<!-- なぜこの変更が必要か -->

## 確認事項

確認手順と公開可否の基準は [docs/release-checklist.md](https://github.com/rymetry/e2e-zero-to-hero/blob/main/docs/release-checklist.md)、記録様式は [docs/curriculum-verification-matrix.md](https://github.com/rymetry/e2e-zero-to-hero/blob/main/docs/curriculum-verification-matrix.md)、公開制御と本番配信の運用は [docs/release-gate-operations.md](https://github.com/rymetry/e2e-zero-to-hero/blob/main/docs/release-gate-operations.md) を参照します。マージ前の PR 単位の公開判定と取消は下の `### 差分検証メモ` を唯一の正本とします。見出しの直下にテンプレートの表を一つ置き、9 項目を空行で分けずに記入します。過去の記録は `## 参考` からリンクするか、コードブロックで引用します。別の表に同じ項目名があると重複扱いになります。公開前必須がすべて合格した場合だけ `公開前必須結果` を `合格` にします。

`確認結果・証跡リンク` にはローカル検証の要約、同じ PR の許可オーナーの証跡コメント（`#issuecomment-<id>` または URL）、または同一リポジトリの `.github/workflows/ci.yml` で、`pull_request` または `workflow_dispatch` により最終 PR head と同じ SHA で起動し、成功した run の URL を使います。それ以外の run（`push` を含む）や別 PR のコメント、PR・Issue 自体の URL、相対リンク、外部・隔離環境の URL はメモ外の `## 参考` に置きます。参照コメントでは、本文と同じ `head SHA` と `公開前必須結果` を一つの表に記入します。公開前判定も書く場合は本文とそろえます。公開前必須が全件合格したときだけ `公開前必須結果` を `合格` にします。不合格や未検証があれば結果欄に反映し、`公開前判定` は `公開保留` にします。理由や未検証項目の説明は人が確認します。自由文の追記だけでは公開判定は変わりません。

- [ ] `pnpm check`・`pnpm test`・`pnpm build` の成功を確認した
- [ ] `src/lib/` または `scripts/lib/` を変更した場合は `pnpm mutate` を確認した
- [ ] 変更に応じたローカル動作確認を実施した
- [ ] 破壊的変更がある場合は明記した

### 差分検証メモ

<!-- SHA・保留解除基準・必須結果・公開前判定は一続きの値で記入し、注記は値の前後に置きます。 -->

| 項目 | 内容 |
| --- | --- |
| 前回配信 SHA | <!-- 40 桁完全 SHA（pr-verification ガイドコメントのスニペットからコピー） --> |
| base SHA | <!-- 40 桁完全 SHA（マージ結果の第一親と一致すること） --> |
| head SHA | <!-- 40 桁完全 SHA（最終 PR head と一致すること） --> |
| 保留解除基準 | <!-- 最新の有効な ClosedEvent.id（pr-verification ガイドコメントからコピー。公開保留中は「公開保留中」） --> |
| 影響範囲と選定理由 | <!-- 変更箇所、影響する章・機能・経路と選定理由 --> |
| 公開前必須結果 | 未検証 <!-- 合格 / 不合格 / 未検証。公開時必須の観点 18 は集約対象外 --> |
| 確認結果・証跡リンク | <!-- ローカル検証のテキスト要約、または対象 PR・head SHA に対応する成功 Actions run URL・証跡コメント ID（#issuecomment-<id>） --> |
| 未検証の必須項目と理由 | <!-- なし、または「観点 18（X-14・公開時必須）はデプロイ後に確認」など --> |
| 公開前判定 | <!-- 公開可能 / 公開保留 のいずれかのみ。取消時は「公開保留」に変更し、理由は上の「未検証の必須項目と理由」欄へ記入 --> |

## 関連 Issue

<!-- Refs #123 / Closes #123 など（保留管理 Issue 番号を Closes # に書かないこと） -->
