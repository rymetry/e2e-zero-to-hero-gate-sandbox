# サイト内検索

読者は、どのページからでも検索を開き、章、リファレンス、エラーコード逆引きをキーワードで探して移動できる。解答例はネタバレになるため、検索の対象に含まれない。

## Sub-features

- `search-open`: ボタンとショートカットで開き、入力欄にフォーカスが移る。
- `search-close`: Esc、閉じるボタン、ショートカット、背景の選択で閉じる。
- `search-match`: 入力に一致するページが、件数と抜粋付きで表示される。
- `search-open-result`: クリックとキーボードのどちらでも結果のページへ移動できる。
- `search-empty`: 一致しないときは、その旨が表示される。
- `search-clear`: 入力を消すと、最初の案内に戻る。
- `search-no-spoiler`: 解答例にだけある語句では、解答例を含むページが見つからない。

## How to get to it (user POV)

- ヘッダーの「検索」ボタンを選ぶ(幅が狭いと虫眼鏡だけになる)。
- Mac では ⌘K、それ以外では Ctrl+K を押す。

## Driving it with site.mjs

Preconditions:

- `$site doctor` がすべて `OK`。検索インデックスの配信もここで確かめている。

- **ボタンで開く。** `$site goto /` `$site click 'role=button[name="サイト内検索を開く"]'` `$site expect 'role=dialog[name="サイト内検索"]' 'キーワードを入力して'` `$site expect 'css=#search-input:focus'` 案内が表示され、入力欄にフォーカスがある。
- **Esc で閉じる。** `$site press Escape` `$site expect-count 'role=dialog' 0` `$site expect 'css=[data-search-open]:focus'` 閉じて、開いたボタンへフォーカスが戻る。
- **ショートカットで開閉する。** `$site press Control+k` `$site expect 'role=dialog[name="サイト内検索"]'` `$site press Control+k` `$site expect-count 'role=dialog' 0` `$site press Meta+k` `$site expect 'role=dialog[name="サイト内検索"]'` Ctrl+K で開閉でき、⌘K でも開く。
- **閉じるボタンで閉じる。** `$site click 'role=button[name="検索を閉じる"]'` `$site expect-count 'role=dialog' 0` ダイアログが消える。
- **背景を選んで閉じる。** 検索語を入れる前に、ダイアログの外側を選ぶ。`$site press Control+k` `$site expect 'role=dialog[name="サイト内検索"]'` `$site click 'css=.search-backdrop'` `$site expect-count 'role=dialog' 0` ダイアログが消える。
- **一致を表示する。** `$site click 'role=button[name="サイト内検索を開く"]'` `$site fill 'role=combobox[name="サイト内検索"]' 'REPLAY_STALE'` `$site expect 'css=#search-status' '件ヒット'` `$site expect 'role=option[name=/リプレイキャッシュ/]' 'REPLAY_STALE'` `$site capture site-search/results` 件数と、検索語を含む抜粋が表示される。
- **キーボードで移動する。** `$site expect-count 'role=option[selected=true]' 0` `$site press ArrowDown` `$site expect 'css=#search-result-option-0[aria-selected=true]'` `$site press Enter` `$site expect-count 'role=dialog' 0` `$site expect 'css=#main-content' 'REPLAY_STALE'` 選んだ結果のページが開き、検索語が本文にある。
- **クリックで移動する。** `$site goto /` `$site click 'role=button[name="サイト内検索を開く"]'` `$site fill 'role=combobox[name="サイト内検索"]' 'REPLAY_STALE'` `$site click 'role=option[name=/リプレイキャッシュ/]'` `$site expect-url /chapters/07-replay-cache/` `$site capture site-search/opened-result` 選んだ章が開く。
- **該当なし。** `$site press Control+k` `$site fill 'role=combobox[name="サイト内検索"]' '龘'` `$site expect 'css=#search-status' '「龘」に一致するページが見つかりませんでした。'` `$site expect-count 'role=option' 0` `$site capture site-search/empty` 検索語を含む案内が表示される。
- **入力を消す。** `$site fill 'role=combobox[name="サイト内検索"]' ''` `$site expect 'css=#search-status' 'キーワードを入力して'` 最初の案内に戻る。
- **解答例が出ない。** 第 16 章の解答例にだけある名前を確かめてから、その名前で探す。`$site goto /chapters/16-core-and-multi-session/` `$site click 'text="解答例を見る"'` `$site expect 'role=tabpanel' 'mismatchHost'` `$site press Control+k` `$site fill 'role=combobox[name="サイト内検索"]' 'mismatchHost'` `$site expect 'css=#search-status' '件ヒット'` `$site expect-count 'role=option[name=/mismatchHost/i]' 0` `$site capture site-search/no-spoiler` 近い語のページは出ても、`mismatchHost` を含む抜粋は出ない。
- **狭い画面で開く。** `$site resize 390 844` `$site goto /chapters/02-locators/` `$site click 'role=button[name="サイト内検索を開く"]'` `$site fill 'role=combobox[name="サイト内検索"]' 'APP_UNREACHABLE'` `$site expect 'css=#search-status' '件ヒット'` `$site capture site-search/mobile` `$site resize 1440 900` 幅 390px でも結果を読める。

## Gotchas

- 検索は入力が止まってから始まる。結果は `expect 'css=#search-status' '件ヒット'` で待つ。
- 表示は上位 10 件まで。件数と並び順は本文の更新で変わるので、固定の数や先頭の結果を合格条件にしない。
- 一致する語がないと、つづりの近い語の結果が出る。`qqqzzz` のような英字の並びでも 0 件にはならないので、該当なしはサイトにない漢字で確かめる。
- 「解答例が出ない」の手順は、`mismatchHost` が本文にも書かれると成り立たない。そのときは、解答例にだけある別の名前に替える。
- 背景は、結果が表示されているとダイアログに隠れて選べないことがある。
- マウスポインタの下に来た結果は、動かさなくても選択状態になる。キーボード操作を確かめるときは、ヘッダーのボタンで検索を開き、ポインタを結果から離しておく。
- 開いているページ自身も結果に出る。移動を確かめるときは、別のページから検索する。
- 検索インデックスは `pnpm build` でだけ作られる。`pnpm dev` では確かめられない。
