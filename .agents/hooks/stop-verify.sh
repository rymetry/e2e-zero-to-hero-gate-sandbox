#!/usr/bin/env bash
set -uo pipefail

# ラベルやパスをエージェントへの指示に混ぜない。
marker='^(<{7}|>{7}|[|]{7})([[:space:]]|$)|^={7}[[:space:]]*$'
message=''
active=false
folder=''
if [ ! -t 0 ]; then
  if input="$(jq -rs '.[0] | "\(.cwd // "")\t\(.stop_hook_active // false)"' 2>/dev/null)"; then
    # Windows の jq.exe は改行を CRLF で出力する。
    input="${input%$'\r'}"
    folder="${input%$'\t'*}" active="${input##*$'\t'}"
  else
    active=unknown
  fi
fi

# ワークツリーのセッションでも、hook は元のリポジトリで起動されることがある。
if [ -n "$folder" ]; then
  # 元のリポジトリを指す変数が残ると、移動しても元のリポジトリを検査する。
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY
  cd "$folder" 2>/dev/null ||
    message='コンフリクトマーカーの検査に失敗しました。セッションの作業フォルダーを開けません。'
fi
# 残ると :(top) を文字どおりのパスとして扱い、何も検査しない。
unset GIT_LITERAL_PATHSPECS
for source in --no-cached --cached; do
  [ -z "$message" ] || break
  git --no-pager grep "$source" -q -E "$marker" -- ':(top)' ':(top,exclude)node_modules' 2>/dev/null
  status=$?
  case "$status" in
    0) message='コンフリクトマーカーが残っています。作業範囲外なら変更せず、未解決と報告してください。' ;;
    1) ;;
    *) message="コンフリクトマーカーの検査に失敗しました。git grep の終了コードは $status です。" ;;
  esac
done
# 入力を読めないと、検査する場所も再実行かどうかも分からない。
[ "$active" != unknown ] || message="${message:+$message }jq で Stop の入力を確認できませんでした。"
[ -n "$message" ] || exit 0

# 再実行時や再実行か判断できないときは、警告だけを返してループを防ぐ。
if [ "$active" = false ]; then
  echo "$message" >&2
  exit 2
fi
printf '{"systemMessage":"%s"}\n' "$message"
