# 章を読む

読者は、トップ、カリキュラム一覧、ほかの章から目的の章を開き、目次で読みたい節へ移動できる。章末では解答例を開き、章を完了として記録できる。

## Sub-features

- `chapter-open`: 各入口から章が開き、章の見出しと本文が表示される。
- `chapter-nav`: 章一覧と前後の章のリンクで、ほかの章へ移動できる。
- `chapter-toc`: 目次のリンクで、同じページの節へ移動できる。
- `chapter-solution`: 解答例は閉じた状態で表示され、開くとファイルを切り替えて読める。
- `chapter-complete`: 完了の記録が、ページを開き直しても残り、カリキュラム一覧にも反映される。

## How to get to it (user POV)

- トップの「環境セットアップから始める」を選ぶ。
- トップの「4 つのステージで進むカリキュラム」でステージ名を選ぶ。
- カリキュラム一覧で章のタイトルを選ぶ。
- 章ページの左の章一覧(幅 1024px 以上)、または「章一覧を開く」(幅 1024px 未満)から選ぶ。
- 章末の「前の章」「次の章」を選ぶ。
- 旧 URL の `/setup/` を開く。
- サイト内検索の結果から開く([サイト内検索](./site-search.md)で確かめる)。
- エラーコード逆引きの「関連章」から開く([エラーコード逆引き](./error-lookup.md)で確かめる)。

## Driving it with site.mjs

Preconditions:

- `$site doctor` がすべて `OK`。
- どの章も完了になっていない。

- **トップから開く。** 最初のボタンを選ぶ。`$site goto /` `$site click 'role=link[name=/環境セットアップから始める/]'` `$site expect-url /chapters/setup/` `$site expect 'role=heading[level=1]' '環境セットアップ'` 環境セットアップの章が開く。
- **ステージから開く。** `$site goto /` `$site click 'role=main >> role=link[name="AI Agent とデバッグ"]'` `$site expect-url /chapters/06-agent-steps/` ステージの最初の章が開く。
- **旧 URL から開く。** `$site goto /setup/` `$site expect-url /chapters/setup/` 新しい URL へ転送される。
- **カリキュラムから開く。** 章のタイトルを選ぶ。`$site goto /curriculum/` `$site click 'role=region[name="カリキュラム一覧"] >> role=link[name="ロケータ"]'` `$site expect-url /chapters/02-locators/` `$site expect 'role=heading[level=1]' 'ロケータ'` `$site expect 'role=heading[name="この章で分かること"]'` `$site capture chapter-reading/opened` 章の見出しと本文が表示される。
- **章一覧で移動する。** 左の章一覧で次の章を選ぶ。`$site click 'role=navigation[name="カリキュラム一覧"] >> role=link[name="03 expect"]'` `$site expect-url /chapters/03-expect/` `$site expect 'css=.chapter-sidebar [aria-current=page]' 'expect'` 開いた章が章一覧で現在地になる。
- **前後の章へ移動する。** `$site click 'role=navigation[name="前後の章"] >> role=link[name=/次の章/]'` `$site expect-url /chapters/04-test-structure/` `$site click 'role=navigation[name="前後の章"] >> role=link[name=/前の章/]'` `$site expect-url /chapters/03-expect/` 次の章へ進み、元の章へ戻る。
- **目次で移動する。** 右の目次で「まとめ」を選ぶ。`$site click 'role=complementary[name="目次と補助リンク"] >> role=link[name="まとめ"]'` `$site expect-url '/chapters/03-expect/#まとめ'` `$site capture chapter-reading/toc` スクリーンショットに「まとめ」の節が写る。
- **解答例を開く。** 複数のファイルがある章で開く。`$site goto /chapters/05-app-and-browser/` `$site expect-count 'role=tabpanel' 0` `$site click 'text="解答例を見る"'` `$site expect 'role=tab[selected=true]' 'mock-me.e2e.ts'` `$site expect 'role=tabpanel' 'mock-me.e2e.ts'` 閉じていた解答例が開き、最初のファイルが見える。
- **解答例のファイルを切り替える。** `$site click 'role=tab[name="add-request.e2e.ts"]'` `$site expect 'role=tab[selected=true]' 'add-request.e2e.ts'` `$site expect 'role=tabpanel' 'add-request.e2e.ts'` `$site capture chapter-reading/solution` 選んだファイルだけが見える。
- **完了にする。** 章末のスイッチを入れ、開き直す。`$site click 'role=switch[name=/この章を完了にする/]'` `$site expect 'css=[data-sidebar-progress]' '1 / '` `$site goto /chapters/05-app-and-browser/` `$site expect 'role=switch[checked=true]'` `$site capture chapter-reading/completed` 開き直しても完了のままになる。
- **カリキュラム一覧で確かめ、元に戻す。** `$site goto /curriculum/` `$site expect 'css=[data-progress-count]' '1 / '` `$site expect 'role=checkbox[checked=true][name=/第 05 章/]'` `$site capture chapter-reading/completed-curriculum` `$site click 'role=checkbox[name=/第 05 章/]'` `$site expect 'css=[data-progress-count]' '0 / '` 同じ章だけが完了になっていて、外すと 0 に戻る。
- **狭い画面の章一覧で移動する。** `$site resize 390 844` `$site goto /chapters/05-app-and-browser/` `$site click 'text="章一覧を開く"'` `$site capture chapter-reading/mobile-drawer` `$site click 'role=navigation[name="章ナビゲーション（モバイル）"] >> role=link[name="06 agent ステップ"]'` `$site expect-url /chapters/06-agent-steps/` `$site resize 1440 900` 左の章一覧が出ない幅でも移動できる。
- **存在しない章。** `$site goto /chapters/not-found/ 404` `$site expect 'role=heading[level=1]' 'ページが見つかりません'` ステータス 404 と案内が返る。

## Gotchas

- 章の見出しは番号とタイトルの間が全角空白になる。`expect` の文字列は番号とタイトルを分けて指定する。
- 章一覧は広い画面用と狭い画面用の 2 つがページに含まれる。`role=navigation[name=…]` で絞らないと、どちらを操作したか分からない。
- 解答例のファイルが 1 つの章(第 02 章など)にはタブがない。切り替えは第 05 章のように複数ある章で確かめる。
- 完了の記録はブラウザに残る。元に戻さずに続けると、次の手順の件数がずれる。
- 環境セットアップと第 12 章には解答例がない。表示されなくても不具合ではない。
