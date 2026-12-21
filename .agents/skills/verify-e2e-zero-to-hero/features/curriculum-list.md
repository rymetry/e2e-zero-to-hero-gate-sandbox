# カリキュラム一覧の絞り込み・再開・リセット

読者は、カリキュラム一覧で AI モデルの要否や未完了状態によって章を絞り込み、モデル不要の学習経路から直接章へ移動し、進捗の記録・再開・リセットを行える。

## Sub-features

- `curriculum-filter`: 「すべて」「モデル不要・任意」「AI モデル使用」「未完了」で章一覧を絞り込め、表示件数が更新される。
- `curriculum-no-model-path`: 「モデル不要の学習経路」から、モデル不要・任意・一部モデル使用の各章へ直接移動できる。
- `curriculum-resume-reset`: 完了を記録すると進捗と「続きから再開」が更新され、開き直しても保持され、確認付きでリセットできる。

## How to get to it (user POV)

- ヘッダーの「カリキュラム」から `/curriculum/` を開く。
- トップページの「カリキュラム一覧を見る →」または「モデル不要の学習経路」から `/curriculum/` を開く。
- 第 05 章末尾の「モデル不要の学習経路」から `/curriculum/#no-model-path` を開く。

## Driving it with site.mjs

Preconditions:

- `$site doctor` がすべて `OK`。
- どの章も完了になっていない。

- **絞り込みを切り替える。** `$site goto /curriculum/` `$site expect 'css=[data-filter-count]' '19 / 19'` `$site click 'role=radio[name="モデル不要・任意"]'` `$site expect 'css=[data-filter-count]' '12 / 19'` `$site expect 'role=region[name="カリキュラム一覧"] >> role=link[name="CI とレポーター"]'` `$site expect 'role=region[name="カリキュラム一覧"] >> role=link[name="マルチセッションと単体自動化（@e2e-dev/core）"]'` `$site capture curriculum-list/no-model-filter` モデル不要とモデル任意（第 12・16 章）の 12 章が表示され、第 06・07・08・11・13・14 章・付録 A は非表示になる。
- **AI モデル使用へ切り替える。** `$site click 'role=radio[name="AI モデル使用"]'` `$site expect 'css=[data-filter-count]' '9 / 19'` `$site expect 'role=region[name="カリキュラム一覧"] >> role=link[name="CI とレポーター"]'` `$site expect 'role=region[name="カリキュラム一覧"] >> role=link[name="マルチセッションと単体自動化（@e2e-dev/core）"]'` 第 12・16 章は両方の絞り込みに表示される。
- **モデル不要の学習経路から第 08 章へ移動する。** `$site click 'role=region[name="モデル不要の学習経路"] >> role=link[name="第 08 章"]'` `$site expect-url /chapters/08-debugging/` 絞り込みに載らない第 08 章へも案内から移動できる。
- **完了・未完了絞り込み・続きから再開・リセットを確かめる。** `$site goto /curriculum/` `$site click 'role=checkbox[name=/環境セットアップ/]'` `$site click 'role=checkbox[name=/第 01 章/]'` `$site expect 'css=[data-progress-count]' '2 / 19'` `$site expect 'css=[data-resume-link]' '第 02 章'` `$site click 'role=radio[name="未完了"]'` `$site expect 'css=[data-filter-count]' '17 / 19'` `$site goto /curriculum/` `$site expect 'css=[data-progress-count]' '2 / 19'` `$site capture curriculum-list/progress-saved` 開き直しても完了と再開先が残る。続けて `$site click 'role=button[name="進捗をリセット"]'` `$site click 'role=button[name="実行"]'` `$site expect 'css=[data-progress-count]' '0 / 19'` で元に戻る。
- **狭い画面の読みやすさを確かめる。** `$site resize 390 844` `$site goto /curriculum/` `$site click 'role=main >> role=link[name="モデル不要の学習経路"]'` `$site expect-url '/curriculum/#no-model-path'` `$site expect 'role=heading[name="モデル不要の学習経路"]'` `$site capture curriculum-list/mobile` `$site resize 1440 900` 狭い画面でも絞り込みと学習経路が崩れず読める。

## Gotchas

- 「モデル不要・任意」と「AI モデル使用」は排他ではない。第 12・16 章は `モデル任意` のため両方に表示される。
- 上段の進捗率と「続きから再開」は絞り込み状態によらず全章基準で計算される。
- 完了の記録はブラウザに残るため、手順の最後で必ずリセットして 0 件へ戻す。
