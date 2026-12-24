# 公開制御・本番配信・配信後確認の運用手順（案 C 改）

この文書は、PR 段階の公開判定とマージ連動の自動本番配信（案 C 改）、固定の保留管理 Issue による公開保留制御、Dependabot 自動マージおよび共通スキル同期、配信後確認（観点 18）の運用と復旧手順を定めます。公開可否の判定基準（23 観点）は [docs/release-checklist.md](./release-checklist.md)、記録様式は [docs/curriculum-verification-matrix.md](./curriculum-verification-matrix.md) を正本とします。

## 1. 全体構成と責務の分離

単一ブランチ `main` 上で「マージ可否」と「本番配信可否」を独立して制御し、通常 PR は PR 上の公開判定とマージだけで追加承認なしに本番配信します。専用 GitHub App、秘密鍵、RSA 署名付き台帳、独自マージ許可コマンドは採用しません。

| 仕組み | ファイル | 責務 |
| --- | --- | --- |
| ローカル hook | `.agents/hooks/pre-tool-use-pr-reminder.sh` | Claude Code / Codex 共通で `gh pr create` / `gh pr new` 直前に記録忘れを軽量案内（ブロックなし） |
| PR Verification | `.github/workflows/pr-verification.yml` | 差分検証メモの不足・旧 SHA・未配信累積差分・影響範囲・貼り付けスニペット・自動配信見込みを案内 |
| CI | `.github/workflows/ci.yml` | `self-test.sh`・`test-pre-push.sh`・`pnpm check`・`pnpm test`・`pnpm build`・`sync-skills.sh --check` の機械検証（API `context: "check"`, `app_id: 15368`, UI 表示 `CI / check`） |
| 通常自動配信＋無人照合 | `.github/workflows/deploy-production.yml` | `push: [main]` と 30 分間隔の定期実行（ベストエフォート）で、公開条件を満たす通常 PR・Dependabot PR を 3 ジョブ分離で自動配信。あわせて読み取り専用の稼働 SHA 乖離・未確定検知を無人実行 |
| 承認付き例外操作 | `.github/workflows/deploy-production-manual.yml` | `production-manual` Environment（Required Reviewer あり）で `catch-up` / `early-deploy` / `rollback` / `seed-baseline` / `reconcile` を実行 |
| 保留状態通知 | `.github/workflows/release-hold-status.yml` | 固定の保留管理 Issue の Reopen / Close 時に停止確認状態（4 状態）や解除結果を即時コメント。保留中に実行中だったデプロイの完了（`workflow_run: completed`）と手動再確認（`workflow_dispatch`）でも停止完了を再判定 |
| 配信後確認（観点 18） | `.github/workflows/post-deploy-reminder.yml` | 実配信（`production-release` の `SUCCESS`、かつ `baseline`・`notifyPostDeploy: false` 除外）1 回につき 1 件の観点 18 リマインドを単一追跡 Issue へ収束 |
| Dependabot 自動マージ | `.github/workflows/dependabot-auto-merge.yml` | 公開保留中も通常 npm patch/minor（`0.x`・ルート開発用 `wrangler` 含む）と許可済み非 major Actions（案 2a）を自動承認・自動マージ |
| 共通スキル同期 | `.github/workflows/dependabot-skill-sync.yml` | `@mizchi/mutator` と `e2e`（`LICENSE`・`NOTICE` 含む）の同梱スキルを権限分離して `.agents/skills/` へ同期 |

ローカル hook は単一・連結コマンド、引用符・ヒアドキュメント・コメント、単純な条件やループ、波括弧、コマンド置換を調べます。`env`、`command`、`time`、`timeout`、`nohup`、`sudo -u`、`xargs` の一般的な前置きと、`bash` / `sh` の `-c` / `-lc` に渡す静的なコマンド文字列（入れ子 2 段まで）も対象です。入力は実行しません。
64 KiB を超える入力、複雑な制御構文、`eval`、シェル関数、エイリアス経由は対象外です。案内の有無にかかわらず、作成後は `pr-verification.yml` が PR 本文を確認します。

### 判定の責務と失敗時の扱い

GitHub や Cloudflare からの取得、書き込みと読み戻しは `scripts/` の各 CLI が担います。`scripts/lib/` は取得した値から判断します。複数の API が同じ瞬間の状態を返すとは限りません。

| 対象 | 判断に使う情報 | 確認できない場合 |
| --- | --- | --- |
| 公開・保留 | 案内と配信で同じ管理 Issue の状態、最新のクローズと履歴件数を照合します。保留中は初回と再保留を区別し、停止確認の前後や配信直前に同じ期間かを確かめます。 | 配信を止めます。履歴の取得失敗を初回保留と扱わず、停止完了も通知しません。 |
| 差分検証メモ | 表を一度解析し、判定用の値と自由記述の原文行番号を取り出します。案内の注意箇所と配信の判定に同じ解析結果を使います。 | 正本を特定できなければ自動配信を止めます。別の表や過去のコメントで補いません。 |
| 依存更新 | 新規予約の抑止、確認できた予約の解除、解除結果と実行状態の確認を分けます。 | 実行一覧を取得できなくても確認済みの予約は解除を試みます。部分取得で停止完了を確定しません。 |

公開保留の取得と期間判定は `scripts/lib/release-hold.mjs` に集約します。CI の `check` はこのファイルの変異テストも実行します。ローカルでは `pnpm mutate` でライブラリと配信・Dependabot 自動マージの CLI の差分を検査します。YAML の起動条件・権限とジョブ間の入力は `scripts/lib/workflow-contracts.test.ts` で検査します。

## 2. 公開状態（固定の保留管理 Issue）と停止確認

公開状態の正本は、Repository Variable `RELEASE_HOLD_ISSUE_NUMBER` で指定する本リポジトリの固定 Issue（ラベル `release-hold`、タイトルに `Closes # で参照禁止` を明記）です。変数には Issue 番号を10 進整数で指定します。

- **公開可能（`HOLD_RELEASED`）**: 対象が本リポジトリの通常 Issue であり、`state === 'CLOSED'`、`stateReason === 'COMPLETED'`、作成者が許可オーナー（`vars.RELEASE_OWNERS || github.repository_owner`）、かつ GraphQL `timelineItems(itemTypes: [CLOSED_EVENT], last: 1)` の最新 `ClosedEvent` について `actor ∈ 許可オーナー` かつ `closer === null`（PR/コミットの `Closes #` 自動クローズを拒否）のすべてを満たす場合のみ。
- **フェイルクローズ**: 上記を 1 つでも欠く場合（`OPEN`・自動クローズ・非オーナー操作・API 取得失敗・変数未設定）は自動配信を停止します。`ClosedEvent.id` は同一性照合（`===`）のみに使い、時系列比較には使いません。
- 管理 Issue の再オープンを確認すると `HOLD_REQUESTED`（保留要求）を記録します。実行中の配信があり得るため、要求を受け付けただけでは停止完了とは扱いません。確認結果は次のとおりです。
  - `STOP_CONFIRMED`: 正しい管理 Issue が `OPEN` で、`deploy-production.yml` と `deploy-production-manual.yml` の両方に実行中 `deploy` ジョブが 0 件、かつ未確定の `production-release` Deployment が 0 件とライブ確認できた状態。
  - `STOP_PENDING_IN_FLIGHT`: 管理 Issue は `OPEN` だが、未確定 Deployment または実行中 `deploy` ジョブが残存している状態（停止完了とは扱わない）。ジョブを先に、配信記録を後に確認し、終了したジョブが残した未確定記録も調べます。保留管理 Issue が `OPEN` のまま進行中だった `Deploy Production` または `Deploy Production (Manual Operations)` が完了すると、`release-hold-status.yml` が `workflow_run: completed` で停止確認を自動再判定してコメントします。必要に応じて `release-hold-status.yml` の `workflow_dispatch` で手動再確認も実行できます（管理 Issue がクローズ済みのときは `workflow_run` で不要なコメントを出しません）。
  - `STOP_INDETERMINATE`: 管理 Issue や一覧の取得不能・不正、または非オーナーによるクローズ等で確認不能な状態（配信は止めつつ停止完了とは扱わない）。手動確認で管理番号が未設定・不正の場合や、対象の実行・ジョブ・配信記録の識別に必要な情報が欠ける場合も該当します。
  - `NOT_ON_HOLD`: 公開可能状態。

停止確認では実行中ジョブ、未確定の配信記録の順に確認し、最後に同じ保留期間が続いているかを再確認します。確認中に保留を解除して再び保留した場合は停止確認をやり直します。切り戻しも実行直前に保留期間が変わっていれば中止します。承認待ち・排他待ちのジョブが残っている場合もあるため、緊急停止や切り戻し前には不要な待機中の手動操作を取り消します。両配信ワークフローの配信ジョブ名は `deploy` に固定します。Actions API のジョブ名を使用する停止確認と自ジョブ除外のため、ジョブ名を変更するときは関連ロジックと契約テストも更新します。

配信と Dependabot 自動マージの停止確認では、Actions API が返した実行とジョブの ID・総件数を検査します。実行一覧の `total_count` が取得中に変わった場合や、取得件数と合わない場合は、途中までの結果を破棄し、先頭から最大 2 回取り直します。総件数の変化で前ページの末尾が再び現れた場合も同じ扱いです。同一ページ内や総件数が変わらない一覧の ID 重複は直ちに停止します。ジョブログでページ、期待件数、取得件数、試行回数を確認できます。

不一致が続く場合や、ID の欠落・重複、総件数の欠落、ジョブ一覧の不整合がある場合は停止を確定しません。公開保留を維持して停止確認を再実行します。ワークフローが成功しても、保留管理 Issue に `STOP_CONFIRMED` が出るまで切り戻しには進みません。

## 3. PR 段階の公開判定・取消モデル・実マージ差分照合

- **正本と取消**: マージ前の PR 単位の公開判定と取消は、**PR 本文の単一セクション `### 差分検証メモ`** に集約します。長大な検証証跡を PR コメントへ置く場合も、PR 本文から `#issuecomment-<id>` で参照し、参照先が消えた場合は即座に配信を止めます（別の古い記録へ戻りません）。マージ後の停止と全体の緊急停止は保留管理 Issue の再オープンで行います。単独コメントの `公開保留` 投稿や旧形式のコメント記録では正式な取消は成立しません。マージ前は PR 本文の判定を `公開保留` に更新し、マージ後は保留管理 Issue を再オープンします。PR Verification が正式な停止手順を注意喚起します。記録不足の案内が出たときも、正本は PR 本文に追記し、長い証跡だけコメントから参照します。
- **公開前必須結果**: 本文の `公開前必須結果` 欄を `合格` / `不合格` / `未検証` のいずれかで記入します。公開前必須の検証がすべて合格してから `合格` とし、公開前判定を `公開可能` にします。公開前必須項目に不合格や未検証が残る場合は `公開保留` にします。公開時必須のみが残る場合は、その理由を未検証欄へ記録できます。
- **証跡の照合**　ローカル検証の要約、同じ PR の許可オーナーの証跡コメント（`#issuecomment-<id>` または URL）、または同一リポジトリの `.github/workflows/ci.yml` で、`pull_request` または `workflow_dispatch` により最終 PR head と同じ SHA で起動し、成功した run の URL を使います。それ以外の run（`push` を含む）や別 PR のコメント、外部・隔離環境の URL はメモ外の `## 参考` に置きます。参照コメントはマージ前に作成・編集し、本文と同じ `head SHA`（40 桁）と `公開前必須結果`（`合格`）を同じ表に各 1 行で記載します。表の先頭に「項目」「記入内容」（または「内容」）の見出し行と区切り行を残します。取り消し線だけの要約は無効です。証跡欄にはリンク先を別の行で定義する参照形式を使いません。引用・箇条書き内の定義も調べ、証跡欄の角括弧と同じラベルだけを対象にします。本文と参照コメントは編集件数と取得行数、最終編集日時と最新履歴が一致することも確認します。`公開前判定` も記載した場合は `公開可能` に限ります。マージ後の編集や、選定後の本文・参照コメントのハッシュ不一致で配信を止めます。run の PR 関連付けはマージ後に空になり得るため、必須 CI は head SHA の check-runs で別に確認します。
- **判定と案内**　未検証項目の理由や自由文は人が確認し、集計結果と矛盾する場合はマージ前に訂正します。語句による注意喚起だけでは公開判定を変更しません。案内では前回配信 SHA と base の組ごとに累積差分を比較し、同じコミットの PR 照会を実行内で共有します。HTTP 5xx のときだけ同一ページを再照会します（実行全体で追加 3 回まで）。再照会しても異なるコミットの照会が 3 件連続で失敗したら新規の照会を中断し、未照会の範囲を案内して異常終了します。判定後に別の配信が進んだ場合、記録した SHA から base までの範囲内であることを配信ゲートが確認します。確定できない間は案内で自動配信を断定しません。
- **記録の書式**　見出しの直下にテンプレートの表を一つ置き、9 項目を空行で分けずに記入します。PR 本文や証跡コメントで判定を訂正するときは、元の行を編集します。空行を挟まずに訂正行を追加すると、行頭の縦棒を省いても同じ表として表示されます。過去の記録は `## 参考` からリンクするか、コードブロックで引用します。節外のコマンド例や説明は表から除きます。別の正本や判定欄と競合する行、表を隠す未閉じの要素がある場合は、案内に示された行を確認します。各行の両端に `|` を付け、見出しと項目名は装飾せずに使います。各 SHA、保留解除基準、必須結果、公開前判定は一続きの値で記入します。値全体をバッククォートで囲めます。説明用の HTML コメントは値の前後に置き、途中には挿入しません。説明文で HTML タグを例示するときはバッククォートで囲みます。表をリスト内のコード例や HTML 要素の中に置かず、値は 2 列目に書きます。空白やタグだけの値は、別の列や別表から補えません。証跡は表示される 2 列目に置き、リンクの表示名は空にしません。画像の埋め込みや別の run を指す相対パスを使わず、対象 run の URL を直接記入します。本文中に縦棒を使うときは `\|` と書きます。同じ PR の証跡コメントと対象の Actions run だけを直接参照できます。相対リンク、PR・Issue 自体の URL や短縮参照（`#番号`、`GH-番号`）、外部リンクは `## 参考` に置きます。証跡欄で観点番号を書く場合は「観点 3」のように記入します。
- **表の補足と訂正**　判定にはひな形の行だけを使います。訂正するときは案内に出たコメントと行番号を確認し、元の行を直します。詳しい経緯や任意の文章は、表の後に空行を入れて記載します。PR 本文の表の後に折りたたみやコード例を置く場合も空行で分けます。
  - 証跡コメントの識別表では「検証時の head SHA」などの補足に同じ 40 桁の SHA を再掲できます。値は SHA だけにします。別の SHA、短縮表記（4 桁以上の 16 進数）、重複した項目、訂正行は配信を止めます。Actions の実行番号には `run 123456` のように `run` を付けます。
  - 証跡コメントの「公開前必須結果の要約」など、結果や判定を補足する行では「合格」「未検証」「公開可能」「公開保留」を含む表現を機械的に確認します。「全テスト合格、未検証なし」は受け付けます。「pnpm check 不合格、pnpm test 合格」や「公開可能ではありません」は拒否します。
  - 「失敗」「エラー」などの自由文は人が正式な結果と照合します。「pnpm check 失敗、pnpm test 合格」と書いても「失敗」だけでは矛盾を検出できません。必須検査が失敗したら、PR 本文と参照先の証跡の「公開前必須結果」を「不合格」にし、本文の「公開前判定」を「公開保留」に変更します。
  - 項目名が「説明」で終わる場合は「修正前に不合格でした。修正後は合格です。」のように、修正・変更・更新の前後を読点か句点で分けて、後の結果を「成功」「合格」「公開可能」のいずれかで明示できます。表内の補足だけで公開許可を与えることはできません。
- **保留解除後の明示的な判定限定**: `### 差分検証メモ` に `保留解除基準`（最新 `ClosedEvent.id`、`pr-verification.yml` のスニペットからコピー）を記入します。GraphQL `UserContentEdit.diff`（各リビジョンの全文スナップショット）から `(公開前判定 === '公開可能', 保留解除基準 === liveHoldEventId, base SHA, head SHA, 前回配信 SHA)` が最終本文まで途切れず成立し始めた最初の時刻を算出し、`holdReleasedAt < decisionEstablishedAt < pr.mergedAt`（境界同時刻は拒否）を必須とします。証跡リンクの表示名や理由・本文の誤字訂正だけでは成立時刻を進めません。過去の版に解析できない表や閉じ忘れたコードブロックがあると、その修正日を判定日にできません。履歴がそろっている場合は、正しい表で「公開保留」を一度保存し、解除後に再検証してから「公開可能」に更新します。本文の編集履歴を 100 件まで取得します。履歴が欠損・削除されている場合や 100 件を超えて全履歴を検証できない場合は `UNPROVABLE_EDIT_HISTORY` となります。マージ前は新しい PR を作って差分検証をやり直し、既にマージ済みの場合は必要な検証を実施してから承認付き `catch-up` を検討します。
- **実マージ差分照合（Squash / Merge commit 両対応）**: `targetSha === pr.merge_commit_sha`、記録した `base SHA === pr.base.sha === git rev-parse "${targetSha}^1"`、記録した `head SHA === pr.head.sha`、検証対象ツリーとマージ結果ツリーの一致（`targetSha^{tree} === pr.head.sha^{tree}`）、前回配信 SHA からの累積差分をすべて照合します。`push` と 30 分間隔の定期実行（ベストエフォート）は同一の選定ロジックを使い、未処理の適格な通常 PR も補完します。案内コメントは参考情報です。配信完了や保留状態の変更と同時に画面の表示が更新されるとは限らないため、マージ直前には現在の稼働 SHA、保留解除基準、CI と配信状態を確認します。

## 4. 配信環境分離・排他・切り戻し・一意復旧

Cloudflare の配信時刻はミリ秒より細かい桁も含めて比較します。現在版や最新の切り戻しが同時刻に複数ある場合は `AMBIGUOUS_CF_DEPLOYED_AT` で自動判定を止めます。保留を維持し、Cloudflare の配信 ID、対象版と GitHub の配信記録を照合します。

- **Environment と配信記録の分離**: 秘密情報を保持する `production`（通常自動配信・承認者なし・`main` 限定）と `production-manual`（例外操作・Required Reviewer `rymetry`・`prevent_self_review: false`・`main` 限定）はともに `deployment: false` とし、明示的な配信記録は別環境名 `production-release`（`payload.schema === "deploy-record-v2"`）へ記録します。
- **Worker 単位の共有排他**: `deploy-production.yml` と `deploy-production-manual.yml` の `deploy` ジョブは同一の `concurrency: { group: production-deploy, queue: max, cancel-in-progress: false }` を共有します。実行順に依存せず `isAncestor(targetSha, liveLastDeployedSha)` で古い候補を `ALREADY_SUPERSEDED` として除外します。
- **稼働版順序と一意復旧**: 稼働版（`lastDeployedSha`）の順序は Cloudflare の実配信時刻（`cfDeployedAt`）のみを使い、GitHub 登録時刻で代用しません。配信は 2 段階（Phase 1: `queued` `v1 phase=pre-fence` → Dekker フェンス → Phase 2: `in_progress` `v1 phase=cf-dispatch-started` → 隔離済み `tools/wrangler/` の `wrangler deploy`）で記録します。
  - **配信履歴の取得**　Cloudflare の一覧に総件数・総ページ数がなく、取得件数がページの上限に達した場合は、次のページも確認します。通常配信の対象バージョンに一覧でタグが表示されない場合は、バージョン ID を指定して詳細を取得します。末尾まで取得できたと確認できなければ、成功・未配信のどちらにも確定せず、停止を維持します。
  - **配信開始前の中断**　実行元 run が `completed` で、Cloudflare の一致が 0 件の場合、`reconcile` は GitHub の最新状態（GraphQL）とステータス履歴（REST）を照合します。どちらも記録なしか `queued`（`phase=pre-fence`）のみの場合に限り、未配信として監査記録を残します。片方でも配信開始を示す場合は停止を維持します。
  - **配信開始後の中断（`phase=cf-dispatch-started` 到達後）**: Cloudflare REST API で要求 ID の完全一致（重複キー・前方一致不可）・対象版と 100% 配信割合一致・要求時刻（`claimedAt`）以降・1 件のみ一致を満たす場合だけ再配信せず実配信時刻で記録と観点 18 の不足分を補完します。`build-info.json` と時刻だけで任意の Deployment を選ばず、一致 0 件や複数一致・API エラー時は停止を維持して Cloudflare 手動確認手順を表示します。人間が Cloudflare 実環境で未配信を確認して手動解消する場合（`confirm_not_deployed_on_cloudflare=true`）は、`reason` に加えて単一の解消対象を示す `target_deployment_id` の指定を必須とし、複数件の一括解消は行いません。また、複数一致（`CONFLICT_MULTIPLE_MATCHES`）を `confirm_not_deployed_on_cloudflare=true` で上書き解消することは禁止します。Cloudflare 側の重複状態を先に解消し、実稼働版を確認してください。
- **保留中の例外配信**　`early-deploy` は候補選定時に保留管理 Issue 番号と直近のクローズ ID（履歴 0 件は初回）を固定し、配信ジョブ開始時と `queued` 記録後に照合します。履歴を確認できない場合や解除後に再び保留した場合は停止します。再実行でも最初の実行要求以降のクローズを検知したら、新規に申請して承認を受け直します。
- **手動配信の対象**　`early-deploy` と `catch-up` は、選定時と配信直前に対象 SHA が稼働版を含むことを確認します。`MANUAL_TARGET_NOT_FORWARD` の場合は現行版を含む統合後の SHA で再申請します。旧版に戻す場合は切り戻しを使います。
- **復旧する記録の特定**　履歴が不正な間は、新しい配信と切り戻しを止めます。まず通常の `reconcile` で一意に照合できる記録を補完します。過去の失敗記録の破損、実行元の削除、同じ要求の二重登録が残った場合は[承認付きの個別復旧](./release-recovery.md)に進みます。対象を絞れない場合や実配信に疑いがある場合は保留を維持します。復旧後に停止確認をやり直し、`STOP_CONFIRMED` を確認してから切り戻します。
- **切り戻し（`rollback`）**: 事前に保留管理 Issue を Reopen し、`deploy-production-manual.yml` の `rollback` を実行します。共有排他取得後に同じ run の別ジョブを除外せず自分の `(runId, jobId)` だけを除外して `STOP_CONFIRMED` を再確認し、`wrangler rollback <version_id>` で既知版へ復帰します。待機中の `early-deploy` は候補選定時の稼働 SHA と配信記録 ID が現在の両方に一致する場合に限り配信します。全ジョブ再実行時も元の実行要求後の稼働版変更を検出します。`STALE_MANUAL_DEPLOYMENT` の場合は新しい `workflow_dispatch` で要求し直し、再承認します。切り戻し後の旧候補は「保留解除境界」と「切り戻し境界（`lastRollback.rollbackFromSha` / `cfDeployedAt`）」の両方で再配信を遮断します。切り戻し先の `build-info.json` と今回の切り戻し要求 ID（`rb-...`）は別々に追跡します。注釈には要求 ID・操作種別・切り戻し先 SHA を入れ、切り戻し元 SHA は GitHub の配信記録に残します。
- **切り戻し後の照合**　Cloudflare の配信を確認した後、公開 URL の `/build-info.json` をすぐに読みます。SHA が一致しなければ 3 秒おきに最大 2 回読み直します。各回の取得は 5 秒で打ち切り、切り戻し自体は繰り返しません。観測順はジョブログと Step Summary で確認できます。
  - 配信記録の `probe=match` は最終観測での一致、`probe=mismatch` は別の SHA、`probe=unknown` は有効な SHA を取得できなかったことを示します。説明欄の文字数制限で省略されたときはジョブログも確認します。
  - `success_live_unverified` は切り戻しが成立し、公開 SHA の一致は未確認という意味です。公開保留を維持し、観点 18 の通知と公開 URL、Cloudflare の稼働版を照合してください。反映の遅れと断定せず、不一致が続く場合は次の手順に進みます。

- **稼働 SHA の食い違い**　`/build-info.json` と最新の GitHub 配信記録が異なる場合、公開 SHA を再取得してから実行中ジョブと配信記録を読み戻します。照合中に最新の稼働記録が切り替わった場合は次回に再照合します。配信ジョブの実行中や、公開版が未確定の配信対象と一致するときは完了・復旧後に再照合します。未確定の履歴が残っていても、どの対象にも一致しない公開版は調査が必要です。差が確定すると無人照合ジョブが `LIVE_SHA_DRIFT` で失敗します。保留管理 Issue を再オープンします。実行中の配信ジョブの完了を待ち、未確定配信が残った場合は承認付き `reconcile` で解消してから `STOP_CONFIRMED` を確認します。Cloudflare Dashboard の Deployment ID・Version ID・実配信時刻・公開 SHA と GitHub の記録を照合します。未確定の Deployment がない場合、`reconcile` は既存の成功記録を修復しません。既知の記録済み版へ戻すと決めた場合は `rollback` を承認付きで実行し、公開 SHA と配信記録の一致を確認します。復旧中も保留を維持し、直接の `wrangler deploy` / `rollback` や `pnpm cf:deploy` は使用しません。
- **観点 18 の履歴**　`post-deploy-reminder.yml` は作成者と本文先頭の識別行に加え、生成時のタイトルか識別行直後の見出しを確認し、閉じた Issue の履歴も調べます。引用・コードフェンス・HTML 要素内の識別行は投稿先の特定にも既通知の判定にも使いません。空行や行末の空白、ラベルの変更は履歴に影響しません。先頭にメモを追記した場合は自動生成されたタイトルと識別行直後の見出しも照合します。未通知の配信があり、候補外の Issue にも通知履歴が見つかった場合は新規作成を止めます。停止時は既存 Issue の先頭に `<!-- post-deploy-check:deployments -->` を一つだけ復元し、自動生成時のタイトルか直後の見出しも戻して再実行します。通知コメントの識別情報は保持します。公開 SHA と対象配信 SHA の不一致警告が出た場合、後続配信の有無も調べ、対象版の観点 18 を別々に記録します。

配信が見送られたときは、ジョブログの `[deploy]` と Step Summary を確認します。`outcome=skipped` は候補選定時の見送り、`superseded` は配信済みの版への取り込み、`aborted` は配信前の再確認による中止を示します。`reason` で理由を確認し、候補ごとに理由が異なる場合は `candidate_reason` も調べます。

### 定期補完の実行が見当たらないとき

1. 対象リポジトリで次のコマンドを実行し、観測日時（UTC）、既定ブランチの SHA と cron、ワークフローの状態、定期実行の ID を記録します。

   ```bash
   gh api 'repos/{owner}/{repo}' --jq .default_branch
   gh api 'repos/{owner}/{repo}/actions/workflows/deploy-production.yml' --jq '[.id,.state,.path]'
   sha=$(gh api 'repos/{owner}/{repo}/commits/HEAD' --jq .sha)
   echo "$sha"
   gh api -H 'Accept: application/vnd.github.raw+json' "repos/{owner}/{repo}/contents/.github/workflows/deploy-production.yml?ref=$sha" | grep -n 'cron:'
   gh run list --all --workflow deploy-production.yml --event schedule --limit 10 --json databaseId,createdAt,headSha,status,conclusion
   gh run list --all --event schedule --limit 10 --json workflowName,databaseId,createdAt,headSha
   ```

2. 実行があれば候補選定と `readonly-reconcile` の結果、配信ジョブ、配信記録と通知を照合します。実行が0件の場合は、配信判定による停止とは区別します。既定ブランチの定義・変更履歴、Actions の有効状態、cron を変更したアカウント、同時期の他の定期実行と [GitHub Status](https://www.githubstatus.com/) を確認します。
3. [GitHub の定期実行](https://docs.github.com/en/actions/how-tos/troubleshoot-workflows)は遅延や欠落があり得ます。30分は起動予定の間隔です。未実行が続く場合は日時・対象 SHA・比較結果を添えて管理者へ連絡します。未配信を解消する場合は対象と公開状態を確認し、承認付きの例外操作を使います。push の再実行や手動操作の成功は、定期実行の検収には含めません。

## 5. Dependabot 自動マージ・スキル同期・緊急停止

PR の案内にある「Dependabot 自動マージ設定」は、案内更新時のリポジトリ全体の設定です。公開保留中も、ワークフローの無効化や停止変数を検知すれば「停止中」、状態を取得できなければ「確認不能」と表示します。変数の読み取り権限がない場合は起動時の値を使い、ワークフローの状態を API で確認します。「有効」でも、手動確認の対象や必須 CI の状況により予約されないことがあります。設定を変更したら案内を再実行し、各 PR の予約状況も確認します。

- **自動マージ対象**: 公開保留中・公開可能時とも、通常 npm patch/minor（`0.x` minor・ルート開発用 `wrangler` 含む、cooldown なし）と許可済み非 major Actions（案 2a: 7 日 cooldown・許可 Action・40 桁 SHA 固定・GitHub Tags API 実コミット照合・バージョン更新のみの差分）を自動承認・自動マージします。`pnpm-lock.yaml` は標準 `YAML.safe_load` で直接解決版と peer 依存を区別します。同期コミットを含む手動対象は追加コミットを保持したまま確認します。`strict: true` で自動対象の Dependabot PR が `main` の更新を取り込む必要がある場合は、PR コメントの `@dependabot rebase` を使用します。GitHub の `Update branch` ボタンは人間名義のコミットを追加することがあり、`UNVERIFIED_OR_FOREIGN_COMMIT` で自動マージ・自動配信の対象外となります。停止状態を取得できない場合は予約解除を試み、解除に成功しても異常終了します。Actions の失敗原因と予約の読み戻し結果を確認します。
- **自動マージ後の配信時期**　[`GITHUB_TOKEN` による操作では後続の `push` ワークフローが起動しません](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)。依存更新のマージ後に配信の実行がなければ、定期実行または次の通常の `push` で未配信の変更を再判定します。30 分は起動予定の間隔で、配信までの上限ではありません。[定期実行の確認手順](#定期補完の実行が見当たらないとき)で履歴を確認します。
- **連続した依存更新**　候補の選定時と配信直前に、各更新の第一親をたどって稼働版に戻れることを確認します。稼働版が第二親側にしかないときは、その変更を落とすおそれがあるため停止します（`DEPENDABOT_RANGE_DISCONTINUITY`）。待機中に先の変更が通常配信された場合は、稼働版が候補選定時の基準から進んだことと、残りの変更がその直後から続くことを再確認します。配信候補や保留解除基準が変わったときは中止し、次の定期実行で改めて評価します。
- **手動確認対象**: `major`、`e2e`、`@e2e-dev/*`、`@mizchi/mutator`、隔離した配信用 `tools/wrangler/`（バージョン固定、7 日 cooldown）、およびこれらを 1 件でも含むグループ更新。`e2e` と `@mizchi/mutator` は同期差分がない場合も手動確認を維持します。
- **共通スキル同期**: 単一マニフェスト（`scripts/lib/skill-sync-manifest.json`）で `@mizchi/mutator` と `e2e` を `.agents/skills/` へ同期し、`.claude/skills/` は相対シンボリックリンクで管理します。同梱元に `.git`、`.gitattributes` などの Git 制御用ファイルや、同期対象外のパスが混入している場合は自動同期を止め、内容を手動確認します。ローカルでも `bash .github/scripts/sync-skills.sh` / `--check` を利用できます。
  - ステージした差分の取得に失敗した場合はコミットせずに停止します。同期コミットを push した後は、配信判定と同じく新しい head SHA と必須チェック名で絞り、GitHub Actions（App ID 15368）のうち ID が最大のチェックを確認します。別の SHA・名前や、発行元を識別できない行が混じると、古い成功を採用せず確認不能（`unknown`）とします。取得漏れや件数不一致で処理が失敗しても同期コミットは残ります。
  - 必須チェックが見つからないとき（`missing`）は、まず新しい head の承認待ちや待機中の実行を確認します。該当する実行がない場合だけ PR ブランチを指定して CI を手動実行します。同期前の実行を再試行しても新しい head の確認にはなりません。
- **独立緊急停止**: Repository Variable `DEPENDABOT_AUTO_MERGE_PAUSED=true` とワークフロー無効化により Dependabot 自動マージのみを停止できます（通常 CI とスキル同期は継続）。`emergency-stop` モードと手動確認はいずれも次の順序で停止完了（`STOP_CONFIRMED`）を判定します。
  1. **新規実行の抑止とライブ確認**: Repository Variable `DEPENDABOT_AUTO_MERGE_PAUSED=true` を設定したうえで、必ず `gh workflow disable dependabot-auto-merge.yml` を実行し、`GET /actions/workflows/dependabot-auto-merge.yml` で状態が `disabled_manually` または `disabled_inactivity` であることをライブ確認します（`GITHUB_TOKEN` は `/actions/variables` の参照が HTTP 403 になるため、ワークフローが `active` のままでは `STOP_CONFIRMED` にしません）。
  2. **スイープ前の実行中・待機中 run の 0 件確認**: `dependabot-auto-merge.yml` に `in_progress`・`queued`・`pending`・`waiting`・`requested` の 5 ステータスの run が 0 件であることを Actions API で確認します。
  3. **既存の自動マージ予約の全件解除**: すべての open な Dependabot PR の自動マージ予約を解除します。ワークフロー無効化後にローカルから `GH_REPO=rymetry/e2e-zero-to-hero DEPENDABOT_MODE=emergency-stop node scripts/dependabot-auto-merge.mjs` を実行すると、手順 1 から 4 を一括検証します（ワークフロー無効化前に `workflow_dispatch` の `mode: emergency-stop` を実行した場合は、既存予約のベストエフォート解除のみ行い `STOP_PENDING` で終了するため、ワークフロー無効化後にローカルで再実行して `STOP_CONFIRMED` を確定します）。個別に解除する場合は各 PR へ `gh pr merge --disable-auto` を実行します。
  4. **最終読み戻し確認**: 必ず「実行中・待機中 run（5 ステータス）が 0 件 -> open な Dependabot PR の自動マージ予約が 0 件 -> `dependabot-auto-merge.yml` が引き続き無効」の順で読み戻し、すべて成立した場合のみ停止完了（`STOP_CONFIRMED`）とします。
  変数を取得できて停止値でない場合や未設定の場合は `STOP_PENDING` です。変数 API が HTTP 403 と `Resource not accessible by integration` を返し、読み取り権限の制約を確認できた場合に限り、ワークフローの無効化と実行・予約の確認で停止を判定します。レート制限や原因不明の HTTP 403 を含む取得エラー、未知のワークフロー状態では、可能な予約を解除したうえで `STOP_INDETERMINATE` とし、原因を記録して異常終了します。

  一覧の取得に失敗しても可能な予約解除と後続の照合を続けます。解除対象の一覧は失敗時に 1 回だけ再取得します。途中のページで再度失敗したときも、読み取れた予約の解除を試みます。取得不能は 0 件と扱わず、`STOP_INDETERMINATE` で異常終了します。取得失敗の箇所を確認し、手順 1 から再実行します。
- **緊急停止からの再開**　停止理由が解消し、停止中の予約が 0 件であることを確認します。初回移行では第 6 節の手順 8 まで再開を待ちます。
  1. Repository Variable `DEPENDABOT_AUTO_MERGE_PAUSED` を `false` に戻し、保存値を確認します。前後の空白と大文字・小文字を無視し、未設定・空・`false` の場合だけ再開できます。`0`・`no`・`off` も停止扱いです。
  2. `gh workflow enable dependabot-auto-merge.yml` を実行し、Actions で状態が `active` に戻ったことを確認します。
  3. 開いている Dependabot PR ごとに番号を指定し、例えば PR #123 なら `gh workflow run dependabot-auto-merge.yml --ref main -f mode=evaluate -f pr_number=123` で再評価し、各 run の対象判定と予約・マージ結果を確認します。対象外やスキル同期後の手動確認対象に予約がないことも確認します。公開保留の設定は変更しません。
- **60 日無更新時の注意**: 公開リポジトリでは 60 日間コミットがないと GitHub が `schedule` ワークフロー（`deploy-production.yml`・`post-deploy-reminder.yml`・`pr-verification.yml`・`release-watch.yml`）を自動停止します。長期無更新後は Actions 画面または `gh workflow enable` で再有効化してください。

## 6. 本番移行手順（別途承認後に実施）

公開制御の変更自身が旧 Workers Builds 経路で誤配信される事故を防ぐため、基準登録前に保護設定を確定します。

### マージ前の隔離環境検証

本番とは別の検証リポジトリを使います。使い捨て Worker への実配信は承認を得てから行います。検証用ブランチでの読み取り検証には配信用の認証情報を渡しません。

1. 隔離先だけで `wrangler.jsonc` の `name` と `scripts/lib/deploy-gate.mjs` の `EXPECTED_WORKER_NAME` を同じ専用名にします。`scripts/lib/deploy-gate.test.ts` の配信先を固定する `const worker` にも検証予定の名前を明記します。設定から期待値を生成すると、誤った配信先を検出できません。`pnpm exec vitest run scripts` で設定の一致と本番名の拒否を確認します。
2. 本番を操作できない検証専用の認証情報を使い、対象アカウント、`SITE_URL`、経路、管理 Issue、Environment の対象ブランチと承認者を確認します。以前の検証用 Deployment を今回の稼働版に流用しません。分離が確認できなければ中止します。
3. 本体の検査対象コミットを固定し、隔離用の差し替え一覧と試験ごとの SHA・run URL を記録します。ワークフローと処理は固定した版と照合し、変更を加えたら影響する場面を再実行します。次の 5 本は実際のイベントで確認します。

- `deploy-production.yml` の通常配信、公開保留と解除、配信直前の再保留・証跡取消、古い base の拒否と最新候補の選定、連続マージ・定期補完の排他、未配信変更が依存更新に混入しないこと
- `deploy-production-manual.yml` の環境分離、基準登録と再試行、`early-deploy` と `catch-up` の承認、同じ run の別ジョブを含む停止確認、切り戻し、配信開始前後の中断、記録破損と実行元を取得できない場合の復旧
- `post-deploy-reminder.yml` の配信後通知と再実行時の重複防止
- `dependabot-auto-merge.yml` の対象判定、保留中の自動マージ、緊急停止と予約解除・再開、`strict: true` での base・第一親と head・マージ結果の tree 照合
- `dependabot-skill-sync.yml` の権限分離、実 PR への同期、同期後の最新 head での必須 CI、手動確認の維持

隔離先の Actions ポリシーで `issues`・`workflow_run` の対象を確認し、`pr-verification.yml` の起動と案内の更新をイベント別に記録します。配信記録は [`GITHUB_TOKEN` で書き込む](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow)ため、`deployment_status` は起動条件に含めません。配信ワークフローの完了時に再評価し、通知が来ない場合に定期照合で補えるかを確認します。

`wrangler deploy --tag --message` と `wrangler rollback --message` の注釈が Cloudflare 実配信 API に保存され、要求 ID、対象 Version ID、実配信時刻が復旧条件に従って照合できることを確認します。モック・モデル検証、ローカル検証、`--dry-run`、実際の隔離リポジトリのワークフロー実行は各区分で区別して記録します。導入前の独立レビュー時点では、上記の実ワークフロー 5 本の実行と、Cloudflare 実配信における注釈の保持は未検証です。各実行結果を得るまでは未検証とします。

隔離環境での検証が完了し、別途承認されたうえで、次の本番移行に進みます。移行手順 2 と 3 の完了が確認できるまで PR を Draft のままにし、旧経路停止と新経路の保留状態を読み戻して記録します。

### 本番への切り替え

1. 実リポジトリの旧 `Dependabot Auto-Merge`（`432335022`）停止状態を維持する。
2. **旧配信経路の停止と稼働版確定**: Cloudflare Workers Builds の `main` 自動本番デプロイを停止し、進行中の処理が 0 件であることと、現在の実稼働 SHA・Cloudflare Version ID・Deployment ID・実配信時刻（`created_on`）を確認・記録する。旧版に `/build-info.json` がない場合は Workers Builds の成功したビルドを調べ、その commit SHA と現在の Version ID・Deployment ID の対応を確認し、ビルド ID と確認理由も記録する。
3. **マージ前のフェイルクローズ準備と `pull_request_target` ポリシー確認**: オーナーが固定の保留管理 Issue を **Open（公開保留中）** で作成し、Repository Variable `RELEASE_HOLD_ISSUE_NUMBER` と `SITE_URL` を設定する。`production`（`main` 限定・承認者なし）と `production-manual`（`main` 限定・Required Reviewer `rymetry`・`prevent_self_review: false`）Environment を作成し、この Worker 専用に権限を絞った `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` を登録する。あわせて、リポジトリの Actions ポリシーで `pull_request_target` の許可対象を後述の 3 ファイルだけに限定し、リポジトリ全体での無制限許可は行わない。
4. **PR の `main` マージ**: 旧経路停止済み・新経路は「管理 Issue Open」かつ「`lastDeployedSha === null`」の二重フェイルクローズ状態でマージし、本番稼働版が変わらないことを確認する。
5. **ブランチ保護・マージ設定の適用と読み戻し（基準登録より先に実施）**:
   - 現行設定を退避する:
     ```bash
     gh api repos/rymetry/e2e-zero-to-hero/branches/main/protection > /tmp/main-protection-backup.json
     ```
   - Rebase merge を無効化し、`strict: true`・`enforce_admins: true`・必須チェック API `context: "check"`（`app_id: 15368`, UI 表示 `CI / check`）のみを適用する:
     ```bash
     gh repo edit rymetry/e2e-zero-to-hero --enable-rebase-merge=false
     gh api -X PUT repos/rymetry/e2e-zero-to-hero/branches/main/protection --input - <<'JSON'
     {
       "required_status_checks": {
         "strict": true,
         "checks": [{ "context": "check", "app_id": 15368 }]
       },
       "enforce_admins": true,
       "required_pull_request_reviews": {
         "required_approving_review_count": 0
       },
       "restrictions": null,
       "allow_force_pushes": false,
       "allow_deletions": false
     }
     JSON
     ```
   - 適用後に読み戻して一致を確認する:
     ```bash
     gh api repos/rymetry/e2e-zero-to-hero --jq '{allow_rebase_merge}'
     gh api repos/rymetry/e2e-zero-to-hero/branches/main/protection --jq '{required_status_checks, enforce_admins: .enforce_admins.enabled, required_approving_review_count: .required_pull_request_reviews.required_approving_review_count, allow_force_pushes: .allow_force_pushes.enabled, allow_deletions: .allow_deletions.enabled}'
     ```
6. **基準登録**。`production-manual` の承認後、`seed-baseline` で手順 2 の稼働 SHA、最新かつ一意な 100% 配信の Deployment ID、Version ID、実配信時刻を再照合して `production-release` に登録します。基準登録では配信も観点 18 の通知も行いません。
   - 公開 `/build-info.json` の SHA を照合します。旧版で HTTP 404 または HTTP 200 かつルートと同じ HTML の場合だけ、承認者が Workers Builds のビルド ID、コミット SHA、稼働版の対応を確認し、`legacy_baseline_build_id` と `reason`（根拠と理由）を指定します。SHA 不一致、不正 JSON、通信失敗では登録できません。照合方法と実行元 run ID を記録します。
   - ステータス記録前に中断し、未確定の基準登録が 1 件なら、同じ入力で再実行します。実稼働版も一致した場合に限り、同じ Deployment に成功ステータスを補完します。
   - 補完できない場合、承認付き `reconcile` に `target_deployment_id`（GitHub Deployment ID）と `reason`（登録未成立を確認した根拠）を指定します。基準登録では `confirm_not_deployed_on_cloudflare` を `false` にします。通常復旧・実行元消失時の復旧ともに `true` は `RECOVERY_CONFIRM` で停止します。実行元の終了、ステータス履歴が空であること、現在の 100% 配信と公開版を確認できたときだけ失敗確定し、監査記録を残します。
   - 実行元 run の終了を確認できなければ保留を維持し、run ID・Deployment ID と取得エラーを記録します。参照権限と障害の有無を確認し、取得が回復したら再照合します。削除を確認できた場合は[実行元が消失した記録の復旧](./release-recovery.md)に従います。HTTP 404 だけで削除とは判定しません。
   - 履歴が空か過去のすべてが上記手順で失敗確定した基準登録なら、現在の稼働版を再照合して新規登録できます。失敗履歴は削除せず稼働版の選定から除外します。成功済み・基準以外・未確定・履歴不明の場合は上書きしません。
7. **本番通常運用前の確認**: マージ前の隔離環境検証結果と導入後の配信記録・現在の実稼働版を照合する。本番への実配信や切り戻しの実機確認が必要な場合は別途承認を得て、対応ワークフローから実行する。
8. **分離確認・`pull_request_target` 実動作確認・Dependabot 自動マージ再有効化**: 公開保留（Issue Open）のままテスト変更または依存更新をマージし、本番稼働版が不変かつ通知ゼロであることを確認する。あわせて、実 PR の open・update（`pr-verification.yml`）と Dependabot PR のスキル同期（`dependabot-skill-sync.yml`）が実際に起動して動作することを確認してから、新 `dependabot-auto-merge.yml` を有効化する。

### `pull_request_target` の許可ポリシーと境界確認

`pull_request_target` を使用するワークフローは、次の 3 ファイルだけに限定して許可します。リポジトリ全体で `pull_request_target` を包括許可しません。

- `.github/workflows/pr-verification.yml`
- `.github/workflows/dependabot-auto-merge.yml`
- `.github/workflows/dependabot-skill-sync.yml`

[Actions ポリシー](https://docs.github.com/en/rest/actions/policies) の `allowed_events` に、対象の 3 ファイルで使うイベントをすべて列挙します。適用前に `gh api repos/rymetry/e2e-zero-to-hero/actions/policies --paginate` で既存 ID を確認します。以下は新規作成の例です。対象のポリシーがある場合は重複作成せず、ID 指定で内容を照合し、必要な場合だけ `-X PUT` で `actions/policies/<id>` を更新します。

```bash
policy_id=$(gh api -X POST repos/rymetry/e2e-zero-to-hero/actions/policies --jq '.id' --input - <<'JSON'
{
  "name": "Allow pull_request_target for audited PR and Dependabot workflows",
  "enforcement": "active",
  "conditions": {
    "workflow_path": {
      "include": [
        ".github/workflows/pr-verification.yml",
        ".github/workflows/dependabot-auto-merge.yml",
        ".github/workflows/dependabot-skill-sync.yml"
      ],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": {
        "allowed_events": [
          "pull_request_target",
          "issue_comment",
          "issues",
          "workflow_run",
          "push",
          "schedule",
          "workflow_dispatch"
        ]
      }
    }
  ]
}
JSON
) && gh api "repos/rymetry/e2e-zero-to-hero/actions/policies/$policy_id" --jq '{id, enforcement, conditions, rules}'
```

ID 指定の読み戻しで `active`、対象の 3 ファイルと除外なし、7 イベントの一致を確認します。許可ポリシーの確認では、次の 3 点を分離して点検します。

1. **イベント許可と `GITHUB_TOKEN` 権限の分離**: `pull_request_target` の許可対象ファイル設定と、リポジトリ既定の `GITHUB_TOKEN` 権限を混同しません。リポジトリ既定の `GITHUB_TOKEN` は読み取り最小限に保ち、各ワークフローのトップレベル `permissions: {}` とジョブ単位の最小 `permissions:` でのみ必要な書き込み権限を付与します。
2. **書き込みジョブでの PR 側コード非実行**: 書き込み権限を持つジョブでは信頼済みのデフォルトブランチ（`main`）のスクリプトだけを実行し、PR 側コードのビルド、テスト、またはパッケージのライフサイクルスクリプトを一切実行しないことを確認します（`dependabot-skill-sync.yml` も読み取り専用の `prepare-skill-sync` と書き込み専用の `apply-skill-sync` に分離し、後者では PR コードを実行しません）。
3. **実イベントの疎通確認**: 移行後、実 PR の作成・更新・コメント編集に加え、保留管理 Issue の開閉、CI 完了、配信状態変更による再判定（`pr-verification.yml`）と Dependabot PR の更新・スキル同期（`dependabot-skill-sync.yml`・`dependabot-auto-merge.yml`）が許可ポリシー下で想定どおり起動・動作することを確認します。

## 7. ブランチ保護の緊急復旧手順

管理者の常時除外は設けません。障害対応等でやむを得ず `main` ブランチ保護を一時変更する場合は、必ず以下を実施します。

1. 変更前に現行保護設定を退避し、変更理由・対象時刻・復旧予定を Issue 等へ記録する（`gh api repos/rymetry/e2e-zero-to-hero/branches/main/protection > /tmp/main-protection-backup.json`）。
2. 最小限の変更のみを実施する。
3. 対応完了後、ただちに手順 6-5 の `PUT .../branches/main/protection` で元の設定（`strict: true`, `enforce_admins: true`, `checks: [{ "context": "check", "app_id": 15368 }]`）へ復元し、`gh api` による読み戻し結果を確認・記録する。
