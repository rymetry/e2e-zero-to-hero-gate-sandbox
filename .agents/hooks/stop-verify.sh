#!/usr/bin/env bash
set -uo pipefail

# ラベルやパスをエージェントへの指示に混ぜない。
marker='^(<{7}|>{7}|[|]{7})([[:space:]]|$)|^={7}[[:space:]]*$'
message=''
for source in --no-cached --cached; do
  git --no-pager grep "$source" -q -E "$marker" -- ':(top)' ':(top,exclude)node_modules' 2>/dev/null
  status=$?
  case "$status" in
    0) message='コンフリクトマーカーが残っています。作業範囲外なら変更せず、未解決と報告してください。' ;;
    1) ;;
    *) message="コンフリクトマーカーの検査に失敗しました。git grep の終了コードは $status です。"
       break ;;
  esac
done
[ -n "$message" ] || exit 0

# 再実行時や再実行か判断できないときは、警告だけを返してループを防ぐ。
active=false
if [ ! -t 0 ]; then
  active="$(jq -sc '.[0].stop_hook_active // false' 2>/dev/null)" || active=unknown
fi
case "$active" in
  false) echo "$message" >&2; exit 2 ;;
  true) ;;
  *) message="$message jq で Stop の入力を確認できませんでした。" ;;
esac
printf '{"systemMessage":"%s"}\n' "$message"
