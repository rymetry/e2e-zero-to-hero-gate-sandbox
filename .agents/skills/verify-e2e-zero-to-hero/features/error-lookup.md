# エラーコード逆引き

読者は、`e2e` のエラーコードやメッセージの一部、または分類から項目を絞り込み、原因と対処法を読んで、関連する章へ移動できる。

## Sub-features

- `errors-list`: 開くと、すべての項目と件数が表示される。
- `errors-query`: コード名、症状、原因、対処法のどれかに含まれる語で絞り込める。大文字と小文字は区別しない。
- `errors-category`: 分類で絞り込め、キーワードと組み合わせられる。
- `errors-empty`: 一致しないときは、戻し方の案内が表示される。
- `errors-chapter-link`: 関連章のリンクから、その章を開ける。

## How to get to it (user POV)

- ヘッダーの「エラーコード逆引き」を選ぶ(幅 820px 未満では「メニューを開く」から選ぶ)。
- フッターの「エラーコード逆引き」を選ぶ。
- 章ページ右側の補助リンク(幅 1280px 以上)から選ぶ。
- 404 ページのリンクから選ぶ。
- サイト内検索の結果から開く([サイト内検索](./site-search.md)で確かめる)。

## Driving it with site.mjs

Preconditions:

- `$site doctor` がすべて `OK`。

- **ヘッダーから開く。** `$site goto /` `$site click 'role=navigation[name="メインナビゲーション"] >> role=link[name="エラーコード逆引き"]'` `$site expect-url /errors/` `$site expect 'role=heading[level=1]' 'エラーコード逆引き'` `$site expect 'css=[data-error-count]' '件表示'` 一覧と件数が表示される。
- **フッターから開く。** `$site goto /` `$site click 'role=contentinfo >> role=link[name="エラーコード逆引き"]'` `$site expect-url /errors/` 同じページが開く。
- **章の補助リンクから開く。** `$site goto /chapters/02-locators/` `$site click 'role=complementary[name="目次と補助リンク"] >> role=link[name="エラーコード逆引き"]'` `$site expect-url /errors/` 同じページが開く。
- **404 ページから開く。** `$site goto /not-found/ 404` `$site click 'role=main >> role=link[name="エラーコード逆引き"]'` `$site expect-url /errors/` 同じページが開く。
- **コード名で絞り込む。** 小文字で一部だけ入力する。`$site fill 'role=searchbox[name="キーワード検索"]' 'locator_amb'` `$site expect-count 'css=tr[data-error-code]' 1` `$site expect 'css=tr[data-error-code=LOCATOR_AMBIGUOUS]' '第 02 章'` `$site expect 'css=[data-error-count]' '1 / '` `$site capture error-lookup/query` 該当する行だけが残り、件数も変わる。
- **説明文で絞り込む。** `$site fill 'role=searchbox[name="キーワード検索"]' '複数一致'` `$site expect 'css=tr[data-error-code=LOCATOR_AMBIGUOUS]' '複数一致'` `$site expect-count 'css=tr[data-error-code=APP_UNREACHABLE]' 0` 症状の文でも見つかる。
- **分類で絞り込む。** `$site fill 'role=searchbox[name="キーワード検索"]' ''` `$site click 'role=radio[name="初期構築"]'` `$site expect 'role=radio[checked=true]' '初期構築'` `$site expect 'css=tr[data-error-code=APP_UNREACHABLE]' '初期構築'` `$site expect-count 'css=tr[data-error-code=LOCATOR_AMBIGUOUS]' 0` `$site capture error-lookup/category` 選んだ分類の行だけが残る。
- **該当なし。** 分類を残したまま、別の分類のコードを入力する。`$site fill 'role=searchbox[name="キーワード検索"]' 'LOCATOR_AMBIGUOUS'` `$site expect-count 'css=tr[data-error-code]' 0` `$site expect 'css=[data-error-empty]' 'カテゴリを「すべて」に戻してください'` `$site expect 'css=[data-error-count]' '0 / '` `$site capture error-lookup/empty` 両方の条件が効き、戻し方が表示される。
- **分類を戻す。** `$site click 'role=radio[name="すべて"]'` `$site expect-count 'css=tr[data-error-code]' 1` `$site expect-count 'css=[data-error-empty]' 0` キーワードに一致する行が戻り、案内が消える。
- **関連章を開く。** `$site click 'css=tr[data-error-code=LOCATOR_AMBIGUOUS] >> role=link'` `$site expect-url /chapters/02-locators/` `$site expect 'css=#main-content' 'LOCATOR_AMBIGUOUS'` `$site capture error-lookup/chapter` そのコードを扱う章が開く。
- **狭い画面で開く。** `$site resize 390 844` `$site goto /` `$site click 'role=button[name="メニューを開く"]'` `$site click 'role=navigation[name="モバイルナビゲーション"] >> role=link[name="エラーコード逆引き"]'` `$site expect-url /errors/` `$site capture error-lookup/mobile` `$site resize 1440 900` メニューから開ける。

## Gotchas

- 絞り込む前の件数は「N 件表示」、絞り込んだ後は「一致した数 / 全体 件表示」と書式が変わる。
- 全体の件数は、上流のリリースに追従して増減する。固定の数を合格条件にしない。
- ページを開き直すと、キーワードも分類も最初の状態に戻る。
- 載せているのは代表的なコードだけなので、公式にあるコードが見つからなくても不具合とは限らない。
