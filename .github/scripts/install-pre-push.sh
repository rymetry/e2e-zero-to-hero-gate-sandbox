#!/usr/bin/env bash
set -euo pipefail

# git config だけが参照する変数。残すと Git が実際に使う core.hooksPath を見落とす。
unset GIT_CONFIG
# スクリプトを置いたリポジトリだけを対象にする。残すと別のリポジトリや、相対パスなら cd 後の別の場所を指す。
if [[ -n "${GIT_DIR+x}${GIT_WORK_TREE+x}${GIT_COMMON_DIR+x}" ]]; then
  echo '注意: GIT_DIR、GIT_WORK_TREE、GIT_COMMON_DIR を外して確認します。設定が残るシェルでは、Git が別のリポジトリの hook を使うことがあります。unset してから、git rev-parse --git-path hooks/pre-push で参照先を確認してください。' >&2
fi
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
# 相対パスへの cd が別の場所に移動するのを防ぐ。
unset CDPATH

source_hook=.agents/hooks/pre-push
integrate='既存の hook と正本の両方に、同じ引数と標準入力の全行を渡すよう手動で統合してください。'

unavailable() {
  echo "pre-push: 未導入。$1" >&2
  echo "${2:-原因を解消し、bash .github/scripts/install-pre-push.sh を実行してください。}" >&2
  exit 1
}

case "$#:${1-}" in
  0:|1:--check) ;;
  *) echo '使い方: bash .github/scripts/install-pre-push.sh [--check]' >&2; exit 2 ;;
esac

# $(...) は末尾の改行を除くため、改行で終わる名前を x で保つ。
root=$(git rev-parse --show-toplevel && printf x) || unavailable 'リポジトリのルートを確認できません。'
root=${root%$'\nx'}
# Git 管理外の写しから実行すると、写しを含む外側のリポジトリのルートが返る。
# ハードリンクの写しはファイルどうしの比較では区別できないため、置かれたディレクトリを比べる。
script_dir=$(dirname -- "$0" && printf x)
[[ "${script_dir%$'\nx'}" -ef "$root/.github/scripts" ]] ||
  unavailable 'このスクリプトは、対象のリポジトリの .github/scripts/ にありません。' \
    '対象のリポジトリのルートで、bash .github/scripts/install-pre-push.sh を実行してください。'
cd "$root" || unavailable 'リポジトリのルートに移動できません。'
[[ -f "$source_hook" && ! -L "$source_hook" ]] || unavailable "正本 $source_hook が通常ファイルではありません。"
if grep -q $'\r' "$source_hook"; then
  unavailable "正本 $source_hook の改行が CRLF のため、実行できません。" \
    '新しく clone してください。未コミットの変更や未 push のブランチを移し終えるまで、元の clone は残してください。
導入前に、元の clone に独自の pre-push やローカルの core.hooksPath がないか確認してください。どちらも自動では引き継がれません。
新しい clone にある LF の正本を導入してください。独自の設定や処理があれば、README の「既存の hook と競合したとき」に従って引き継いでください。
テスト用のリモートで main への更新が拒否され、独自の拒否条件も引き続き機能することを確認してください。'
elif [[ $? != 1 ]]; then
  unavailable "正本 $source_hook の改行を確認できません。"
fi

if git config --get core.hooksPath >/dev/null; then
  unavailable 'core.hooksPath が設定されています。' \
    "既存の設定を保ち、README の「既存の hook と競合したとき」に従って手動で導入してください。
指定先をこのリポジトリだけが使い、pre-push もない場合は、$source_hook を pre-push としてコピーし、実行権限を付けてください。
既存の pre-push がある場合や、複数のリポジトリで共有する場合は、上書きしたり直接置いたりせず、README の例に沿って、$integrate"
elif [[ $? != 1 ]]; then
  unavailable 'core.hooksPath の設定を確認できません。'
fi

# 確認後に core.hooksPath が変わっても、共有の hooks ディレクトリには書き込まない。
common=$(git rev-parse --git-common-dir && printf x) || unavailable 'Git の hooks ディレクトリを確認できません。'
common=${common%$'\nx'}
hooks=$common/hooks
target=$hooks/pre-push
reject_links() {
  [[ ! -L "$hooks" && ! -L "$target" ]] || unavailable 'hooks または pre-push がシンボリックリンクです。リンク先を確認し、README の手順で手動で統合してください。'
}
reject_links

if [[ ! -e "$target" ]]; then
  [[ $# == 0 ]] || unavailable "$target がありません。"
  (
    # 現在地が hooks そのものと確認してから書く。以後に hooks が替わっても、書き込み先は確認したディレクトリのまま。
    cd "$common" && mkdir -p hooks && cd ./hooks && [[ .. -ef "$OLDPWD" && . -ef ../hooks && ! -L ../hooks ]] || exit 1
    tmp=$(mktemp -d ./.install.XXXXXX) || exit 1
    trap 'rm -rf "$tmp"' EXIT
    # 並行して別の hook が作られても上書きしない。
    install -m 755 "$root/$source_hook" "$tmp/pre-push" && ln "$tmp/pre-push" ./
  ) || unavailable "$target を作成できません。"
fi

if [[ ! -f "$target" ]] || ! cmp -s "$source_hook" "$target"; then
  unavailable "既存の $target が正本と異なります。" \
    "以前の正本のコピーなら、差分を確認して退避し、再実行してください。別の hook なら、README の例に沿って、$integrate"
fi
[[ -x "$target" ]] || unavailable "$target に実行権限がありません。" "内容を確認し、手動で chmod +x \"$target\" を実行してください。"
[[ "$(git rev-parse --git-path hooks)" -ef "$hooks" ]] || unavailable "Git が $hooks を参照していません。core.hooksPath を確認してください。"
# 導入中に hooks がリンクに替わったら、有効とみなさない。
reject_links
echo "pre-push: 有効 ($target) リポジトリ: $root"
