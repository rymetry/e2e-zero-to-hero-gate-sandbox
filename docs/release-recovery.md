# 停止した配信記録を復旧する

配信担当者は[保留管理 Issue を再オープン](release-gate-operations.md)し、復旧が完了するまで保留を維持します。履歴の削除、手作業でのステータス変更、Wrangler の直接実行は行いません。

## 対象を特定する

1. 通常配信と手動配信のジョブが終わるまで待ちます。GitHub の `production-release` から対象の Deployment ID、payload、全ステータスを確認します。取得エラーがあれば、アクセス権限やサービスの復旧を確認してから読み直します。
2. Cloudflare の本番 Worker で Deployments と Versions を確認します。要求 ID、配信割合、実配信時刻、Version ID、注釈を照合し、現在の Deployment ID と公開 `/build-info.json` の SHA を記録します。要求 ID の一致が 0 件でも、配信が開始されなかったとは判断できません。
3. [通常の照合手順](release-gate-operations.md)を使える場合は `recovery_kind=standard` で照合します。中断した基準登録を同じ入力で補完できる場合は `seed-baseline` を再実行します。

`RECOVERY_STATUS` には、監査記録やステータス履歴を確認できなかった GitHub Deployment ID が表示されます。該当 ID の最新状態と全履歴を照合します。履歴が欠けている間は復旧を進めません。

復旧対象とは別の不正な ID が表示された場合は、表示された記録と復旧対象をまとめて調べます。複数の記録が不正な場合、対象 ID を入れ替えても一件ずつ除外できません。公開保留を維持して各記録の調査結果を保留管理 Issue に残し、管理者が個々の配信結果を確認できる復旧手順を PR で追加します。

## 一件だけ復旧する

リポジトリの管理者が調査した根拠と対象を保留管理 Issue に記録します。配信担当者は `main` の [Deploy Production (Manual Operations)](../.github/workflows/deploy-production-manual.yml) を `mode=reconcile` で起動します。`production-manual` の承認者が根拠と入力を照合してから承認します。

- `target_deployment_id` は失敗を記録する **GitHub Deployment ID** です。重複の場合、残す側の ID と取り違えないようにします。
- `target_sha`、`cf_deployment_id`、`cf_version_id`、`cf_deployed_at` は **現在の稼働版** の完全 SHA、Cloudflare の Deployment ID、Version ID、実配信時刻です。単一の Version に 100% 配信されている必要があります。
- `reason` は調査結果と根拠を記した 1 行です。詳細を保留管理 Issue に残すときはコメント ID も添えます。監査用の固定欄を含む [Deployment Status の説明は 140 文字まで](https://docs.github.com/en/rest/deployments/statuses#create-a-deployment-status)です。

失敗記録の除外と未成立の基準登録には、未配信を確認する対象がありません。`confirm_not_deployed_on_cloudflare` が `true` の場合は `RECOVERY_CONFIRM` で停止します。対象と復旧方法を確認してから `false` で申請し直します。

| `recovery_kind` | 承認する条件 | `confirm_not_deployed_on_cloudflare` |
| --- | --- | --- |
| `exclude-failed` | 旧スキーマなどの不正な確定済み記録。履歴が `failure` または `error` だけで、先頭に `inactive` が 1 件あっても可。既存の正常な成功記録が稼働版と一致 | `false` |
| `missing-run`（通常配信・切り戻し） | 管理者が実行元の終了と削除を独立に確認。未配信が確認でき、要求時刻より前の配信が引き続き稼働中。要求 ID に対応する注釈とタグがない | `true` |
| `missing-run`（基準登録） | 実行元の終了と削除、基準登録の未成立を確認。対象のステータスは空で、他はすべて失敗確定済みの基準登録 | `false` |
| `duplicate`（未配信） | 同じ要求・実行元・ジョブ・要求時刻・対象版の未確定記録が 2 件。実行元が終了し、未配信を実環境でも確認 | `true` |
| `duplicate`（配信済み） | 同じ要求の 2 件が同一の実行元、ジョブ、要求時刻、対象版を指し、Cloudflare 上に一致が 1 件。既存の成功があればその記録が稼働版と一致 | `false` |

実行元を取得できない場合、`missing-run` と実行元 ID の残る古い失敗記録の除外には、実行元の HTTP 404、[実行一覧](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository)の全件照合、復旧 run の存在、実行元の不在がすべて必要です。ジョブ ID がある場合は[ジョブ](https://docs.github.com/en/rest/actions/workflow-jobs#get-a-job-for-a-workflow-run)の終了または消失も確認します。基準登録が未成立、または初回配信が中断して旧版の基準がまだ稼働中の場合は、公開 SHA が提供されていない理由と Workers Builds ID を確認し、`legacy_baseline_build_id` に指定します。登録済みの旧版は、記録したビルド ID・未提供の理由・配信 ID・版・時刻のすべてが現在と一致する場合に限ります。

通常は絞り込みなしで全ページを読みます。総件数が 40,000 件以上の場合はページ送りの上限を避けるため、1970 年初めから照合開始時点までを UTC の秒単位で分割します。各区間が `created` 検索の上限 1,000 件を下回るまで分割し、ID の重複や欠落、区間外の日時、総件数との矛盾を検査します。件数不一致時は先頭から最大 2 回取り直します。総件数の変化に伴うページ間の重複も取り直しの対象です。同じページ内の重複や異なる期間にまたがる重複では直ちに停止します。1 秒間に 1,000 件以上ある場合や、再取得を含めて一覧の取得が 800 回を超える場合は、履歴の一部で削除を判断せず停止を維持します。

## 復旧結果と停止を確認する

1. 対象の最新ステータスに `failure` と `v1 recovery=<種別> target=<対象 ID> run=<復旧 run ID> reason=<根拠>` が追記されたことを確認します。復旧 run の要約から、照合した稼働版と実行結果を保留管理 Issue に転記します。書き込み結果が不明な場合は履歴を読み直します。同じ種別と ID で再実行して記録を確認できれば `noop` になり、二重に追記しません。
2. 重複解消後も残した記録が未確定なら、`standard` で改めてその記録を照合します。配信済みなら成功を補完して観点 18 の通知を確認します。未配信の手動確定には残した側の ID を指定します。基準登録の未成立を解消した場合は、現在の稼働版で `seed-baseline` を実行します。
3. 復旧ジョブ終了後に [Release Hold Status](../.github/workflows/release-hold-status.yml) を再実行します。`STOP_CONFIRMED` を確認後、切り戻しが必要なら、保留を維持して [承認付き rollback](release-gate-operations.md) を実行します。

実行元が複数ある場合、配信 ID だけが一致する場合、成功を隠す履歴がある場合は停止を維持します。監査記録の追記後を含め履歴が 1 ページに収まらない場合や、照合中に状態が変わった場合も、記録を削除せず原因を調べます。対象を一意に確認できない場合は、管理者が GitHub と Cloudflare の記録を照合し、必要な復旧手順を PR で追加します。

復旧記録の読み取りでは、対象 ID、GitHub Actions の投稿者、復旧 run の URL、過去のステータスを確認します。同じリポジトリで `deployments: write` を持つ別のワークフローも同じ投稿者で書き込めます。配信ワークフローの変更と権限付与は `main` の保護とレビューで管理します。
