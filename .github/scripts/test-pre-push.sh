#!/usr/bin/env bash
set -euo pipefail

# 利用者の CDPATH や除外設定で、検査の結果を変えない。
unset CDPATH
root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export XDG_CONFIG_HOME="$tmp/config"
# 呼び出し元の Git の環境変数を引き継ぐと、外部のリポジトリを変更することがある。
unset ${!GIT_@}
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
export GIT_AUTHOR_NAME=Tester GIT_AUTHOR_EMAIL=test@example.org
export GIT_COMMITTER_NAME=Tester GIT_COMMITTER_EMAIL=test@example.org
remote="$tmp/remote.git"
installer=.github/scripts/install-pre-push.sh
source_hook=.agents/hooks/pre-push
main=refs/heads/main

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

refs() {
  git -C "$1" for-each-ref --format='%(refname) %(objectname)'
}

reject() {
  local reason=$1 before control
  shift
  before=$(refs "$remote")
  control=$(mktemp -d "$tmp/control.XXXXXX")
  cp -R "$remote" "$control/copy.git"
  git -c core.hooksPath="$tmp/empty" -c "remote.origin.pushurl=$control/copy.git" push -q "$@"
  [[ "$(git -C "$control/copy.git" rev-parse -q --verify "$main")" != "$(git -C "$remote" rev-parse "$main")" ]] ||
    fail "control did not update main: $*"

  if git push -q "$@" >"$tmp/log" 2>&1; then
    fail "push succeeded: $*"
  fi
  grep -q "^pre-push: $reason" "$tmp/log" || { cat "$tmp/log" >&2; fail "wrong rejection: $*"; }
  [[ "$(refs "$remote")" == "$before" ]] || fail "remote changed: $*"
  echo "ok   reject $* ($reason)"
}

allow() {
  local ref=$1 expected=$2
  shift 2
  if [[ "$(git -C "$remote" rev-parse --verify -q "$ref")" == "$expected" ]]; then
    fail "unchanged fixture: $ref"
  fi
  git push -q "$@"
  [[ "$(git -C "$remote" rev-parse --verify "$ref")" == "$expected" ]] || fail "wrong target: $*"
  echo "ok   allow $*"
}

inactive() {
  local reason=$1
  shift
  if bash "$installer" "$@" >"$tmp/log" 2>&1; then
    fail "reported active: $reason"
  fi
  if grep -q 'pre-push: 有効' "$tmp/log"; then fail "reported active: $reason"; fi
  grep -q 'pre-push: 未導入' "$tmp/log" && grep -q "$reason" "$tmp/log" ||
    { cat "$tmp/log" >&2; fail "missing reason: $reason"; }
}

mkdir "$tmp/empty"
git init -q --bare -b feature "$remote"
git init -q -b feature "$tmp/existing"
cd "$tmp/existing"
git config remote.origin.url "$remote"
git commit -qm initial --allow-empty
base=$(git rev-parse HEAD)
git push -q origin "HEAD:$main"
multiline=$'merge refs/heads/main into\nfeature'
git commit -qm "$multiline" --allow-empty
old=$(git rev-parse HEAD)
mkdir -p .agents/hooks .github/scripts
cp "$root/$source_hook" "$source_hook"
cp "$root/$installer" "$installer"
git add .agents .github
git commit -qm 'publish release'
release=$(git rev-parse HEAD)

hook=$(git rev-parse --git-path hooks/pre-push)
inactive 'ありません' --check
[[ ! -e "$hook" ]] || fail 'check installed hook'
bash "$installer"
bash "$installer"
bash "$installer" --check
GIT_DIR=./.git bash "$installer" --check
[[ -x "$hook" && ! -L "$hook" ]] && cmp "$source_hook" "$hook" || fail 'installed copy'

allow refs/heads/feature "$release" origin feature
git config remote.origin.mirror true
reject mirror origin
GIT_CONFIG=/dev/null reject mirror origin
if "$hook" origin "$remote" </dev/null >"$tmp/log" 2>&1; then fail 'empty mirror input'; fi
grep -q '^pre-push: mirror' "$tmp/log" || fail 'empty mirror reason'
git config --unset remote.origin.mirror

reject main origin "HEAD:$main"
reject main origin --delete "$main"
# 新規の参照は後ろに並ぶため、main が先頭の場合と末尾の場合の両方を確認する。
reject main origin HEAD:refs/heads/another "HEAD:$main"
allow refs/heads/another "$base" origin "$base:refs/heads/another"
reject main origin HEAD:refs/heads/another "HEAD:$main"
if printf 'HEAD %s %s %s' "$release" "$main" "$base" | "$hook" origin "$remote" >"$tmp/log" 2>&1; then
  fail 'unterminated update line'
fi
grep -q '^pre-push: main' "$tmp/log" || fail 'unterminated update reason'
sha256=$(printf '%064d' 0)
if printf 'HEAD %s %s %s\n' "$sha256" "$main" "$sha256" | "$hook" origin "$remote" >"$tmp/log" 2>&1; then
  fail 'SHA-256 update line'
fi
grep -q '^pre-push: main' "$tmp/log" || fail 'SHA-256 update reason'
reject main origin "HEAD^{/publish release}:$main"
git config remote.origin.push "refs/heads/feature:$main"
reject main origin
git config --unset remote.origin.push
allow refs/heads/main-next "$release" origin 'HEAD^{/publish release}:refs/heads/main-next'
allow refs/tags/main "$release" origin 'HEAD^{/publish release}:refs/tags/main'
allow refs/heads/multiline "$old" origin "HEAD^{/$multiline}:refs/heads/multiline"
reject main origin "HEAD^{/$multiline}:$main"
git config remote.origin.mirror yes
reject mirror origin
git config remote.origin.mirror false
allow refs/heads/feature "$old" --force-with-lease=refs/heads/feature:"$release" origin "$old:refs/heads/feature"
allow refs/heads/feature "$release" origin feature
git config --unset remote.origin.mirror
git config remote.other.mirror true
allow refs/heads/topic "$release" origin HEAD:refs/heads/topic

git clone -q . "$tmp/clone"
git -C "$remote" update-ref "$main" "$release"
reject main --force origin "$base:$main"
git switch -qc legacy "$old"
[[ ! -e "$source_hook" ]] || fail 'legacy branch has hook source'
reject main --force origin "HEAD:$main"
git worktree add -q --detach "$tmp/linked" HEAD
cd "$tmp/linked"
[[ ! -e "$source_hook" ]] || fail 'linked worktree has hook source'
reject main --force origin "HEAD:$main"

cd "$tmp/clone"
git remote set-url origin "$remote"
inactive 'ありません' --check
bash "$installer"
bash "$installer" --check
hook=$(git rev-parse --git-path hooks/pre-push)
[[ -x "$hook" ]] && cmp "$source_hook" "$hook" || fail 'clone hook'
chmod -x "$hook"
inactive '実行' --check
inactive '実行'
[[ ! -x "$hook" ]] || fail 'changed existing permissions'

printf '%s\n' '#!/bin/sh' 'cat >"$record"' >"$tmp/recorder"
export record="$tmp/updates"
for scenario in existing custom; do
  if [[ "$scenario" == custom ]]; then
    git config core.hooksPath custom-hooks
    mkdir custom-hooks
    hook=custom-hooks/pre-push
    reason=core.hooksPath
    inactive "$reason"
    GIT_CONFIG=/dev/null inactive "$reason"
    grep -q '^指定先をこのリポジトリだけが使い、pre-push もない場合は、.*コピー' "$tmp/log" ||
      fail 'instructions for an empty dedicated hooks directory'
    grep -q '^既存の pre-push がある場合や、複数のリポジトリで共有する場合は、.*README の例.*手動で統合' "$tmp/log" ||
      fail 'instructions for an existing hook or a shared hooks directory'
    [[ ! -e "$hook" ]] || fail 'installed in custom hooks directory'
  else
    reason=既存
  fi
  cp "$tmp/recorder" "$hook"
  chmod +x "$hook"
  for option in '' --check; do
    inactive "$reason" ${option:+"$option"}
    grep -q '手動' "$tmp/log" && grep -q '同じ引数と標準入力' "$tmp/log" || fail "manual instructions: $scenario"
    cmp "$tmp/recorder" "$hook"
  done
  : >"$record"
  allow "refs/heads/$scenario" "$release" origin "HEAD:refs/heads/$scenario"
  grep -q " refs/heads/$scenario " "$record" || fail "existing hook did not read stdin: $scenario"
done
[[ "$(git config core.hooksPath)" == custom-hooks ]] || fail 'changed core.hooksPath'

# 未設定と確認した直後に core.hooksPath が変わる場合を再現する。
shared="$tmp/shared/hooks"
export shared real_git=$(command -v git) real_mkdir=$(command -v mkdir) real_mktemp=$(command -v mktemp)
git clone -q "$tmp/clone" "$tmp/race"
cd "$tmp/race"
mkdir -p "$shared" "$tmp/bin"
cat >"$tmp/bin/git" <<'EOF'
#!/bin/sh
"$real_git" "$@"
status=$?
case "$*" in *core.hooksPath*) "$real_git" config core.hooksPath "$shared" ;; esac
exit "$status"
EOF
chmod +x "$tmp/bin/git"
PATH="$tmp/bin:$PATH" inactive '参照していません'
[[ "$(git config core.hooksPath)" == "$shared" ]] || fail 'core.hooksPath did not change during installation'
[[ -z "$(ls -A "$shared")" ]] || fail 'installed in shared hooks directory'

# hooks がないと確認した直後に、共有先へのリンクが作られる場合を再現する。
git clone -q --template= "$tmp/clone" "$tmp/link"
cd "$tmp/link"
cat >"$tmp/bin/mkdir" <<'EOF'
#!/bin/sh
[ -e hooks ] || ln -s "$shared" hooks
exec "$real_mkdir" "$@"
EOF
chmod +x "$tmp/bin/mkdir"
rm "$tmp/bin/git"
PATH="$tmp/bin:$PATH" inactive '作成できません'
[[ -L .git/hooks && -z "$(ls -A "$shared")" ]] || fail 'installed through hooks link'

# リンク先が同じ Git ディレクトリの中でも、書き込まない。
git clone -q --template= "$tmp/clone" "$tmp/adjacent"
cd "$tmp/adjacent"
mkdir .git/adjacent
cat >"$tmp/bin/mkdir" <<'EOF'
#!/bin/sh
[ -e hooks ] || ln -s adjacent hooks
exec "$real_mkdir" "$@"
EOF
PATH="$tmp/bin:$PATH" inactive '作成できません'
[[ -L .git/hooks && -z "$(ls -A .git/adjacent)" ]] || fail 'installed through adjacent hooks link'

# リンクを通って移動した直後に、リンクが通常のディレクトリに替わる場合を再現する。
rm .git/hooks
(
  cd() {
    builtin cd "$@" || return
    if [[ "$1" == ./hooks ]]; then rm "$OLDPWD/hooks" && "$real_mkdir" "$OLDPWD/hooks"; fi
  }
  export -f cd
  PATH="$tmp/bin:$PATH" inactive '作成できません'
)
[[ ! -L .git/hooks && -z "$(ls -A .git/adjacent)" ]] || fail 'installed in the previous link target'

# 書き込み先を確認したあとで hooks がリンクに替わったら、有効と表示しない。
rm "$tmp/bin/mkdir"
rmdir .git/adjacent
cat >"$tmp/bin/mktemp" <<'EOF'
#!/bin/sh
mv ../hooks ../adjacent && ln -s adjacent ../hooks
exec "$real_mktemp" "$@"
EOF
chmod +x "$tmp/bin/mktemp"
PATH="$tmp/bin:$PATH" inactive 'シンボリックリンク'
[[ -L .git/hooks ]] || fail 'hooks was not replaced during installation'

# 正本を持つリポジトリの中にある Git 管理外の写しから、外側のリポジトリに導入しない。
git clone -q "$tmp/clone" "$tmp/outer"
mkdir -p "$tmp/outer/copy/.agents/hooks" "$tmp/outer/copy/.github/scripts"
cd "$tmp/outer/copy"
cp "../$source_hook" "$source_hook"
cp "../$installer" "$installer"
inactive '.github/scripts/ にありません'
[[ ! -e ../.git/hooks/pre-push ]] || fail 'installed in the enclosing repository'
ln -f "../$installer" "$installer"
inactive '.github/scripts/ にありません'
[[ ! -e ../.git/hooks/pre-push ]] || fail 'installed by a hard link in the enclosing repository'
cd ..
for directory in tmp/scripts $'.github/scripts\n'; do
  mkdir -p "$directory"
  cp "$installer" "$directory/"
  installer="$directory/install-pre-push.sh" inactive '.github/scripts/ にありません'
  [[ ! -e .git/hooks/pre-push ]] || fail "installed by a copy in $directory"
done

ln -s .github/scripts ./-alias
bash -- -alias/install-pre-push.sh
[[ -x .git/hooks/pre-push ]] || fail 'not installed through an alias of .github/scripts'

# 呼び出し元の Git の環境変数が何を指していても、スクリプトのあるリポジトリだけを対象にする。
git clone -q "$tmp/clone" "$tmp/enclosing"
git clone -q "$tmp/clone" "$tmp/enclosing/inner"
cd "$tmp/enclosing/inner/.agents"
for variables in 'GIT_DIR=../.git GIT_WORK_TREE=..' 'GIT_DIR=../../.git GIT_WORK_TREE=..' GIT_COMMON_DIR=../../.git; do
  export $variables
  installer="../$installer" inactive 'ありません' --check
  bash "../$installer" >"$tmp/log" 2>&1
  grep -q '^注意: GIT_DIR' "$tmp/log" && grep -Fq "リポジトリ: $(cd .. && pwd -P)" "$tmp/log" || fail "missing notice: $variables"
  grep -Fq 'pre-push: 有効' "$tmp/log" || fail "missing active status: $variables"
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
  [[ -x ../.git/hooks/pre-push && ! -e ../../.git/hooks/pre-push ]] || fail "installed according to $variables"
  rm ../.git/hooks/pre-push
done
# 利用者の CDPATH があっても、cd が外側のリポジトリに移動しないこと。
cd ..
CDPATH=.. bash "$installer"
[[ -x .git/hooks/pre-push && ! -e ../.git/hooks/pre-push ]] || fail 'installed according to CDPATH'

# CRLF に変換した clone を更新すると、内容が同じ正本は CRLF のまま残る。動かない hook を導入しないこと。
git clone -q -c core.autocrlf=true "$tmp/clone" "$tmp/crlf"
cp "$root/.gitattributes" "$tmp/clone/"
echo '# updated' >>"$tmp/clone/$installer"
git -C "$tmp/clone" add .gitattributes "$installer"
git -C "$tmp/clone" commit -qm 'add attributes'
cd "$tmp/crlf"
git pull -q --ff-only
inactive CRLF --check
inactive CRLF
[[ ! -e .git/hooks/pre-push ]] || fail 'installed a hook with CRLF'

git config core.hooksPath custom-hooks
mkdir custom-hooks
install -m 755 "$tmp/recorder" custom-hooks/pre-push
for option in '' --check; do
  inactive CRLF ${option:+"$option"}
  grep -Fq '新しく clone' "$tmp/log" && grep -Fq '独自の pre-push' "$tmp/log" &&
    grep -Fq 'core.hooksPath' "$tmp/log" || fail 'missing hook migration instructions'
  if grep -Fq "$source_hook を手動で導入" "$tmp/log"; then fail 'recommended installing a hook with CRLF'; fi
  [[ -x custom-hooks/pre-push ]] && cmp "$tmp/recorder" custom-hooks/pre-push || fail 'changed custom hook'
  [[ ! -e .git/hooks/pre-push ]] || fail 'installed a hook with CRLF'
  [[ "$(git config core.hooksPath)" == custom-hooks ]] || fail 'changed core.hooksPath'
done

# 新しく clone し直せば、同じ設定でも導入できること。
git clone -q -c core.autocrlf=true "$tmp/clone" "$tmp/crlf-new"
cd "$tmp/crlf-new"
bash "$installer"
git remote set-url origin "$remote"
allow refs/heads/crlf "$release" origin "$release:refs/heads/crlf"
reject main --force origin "$base:$main"

# 末尾の改行だけが異なる clone が隣にあっても、対象の clone に導入する。
git clone -q "$tmp/clone" "$tmp/clone"$'\n'
cd "$tmp/clone"$'\n'
bash "$installer"
[[ -x .git/hooks/pre-push ]] || fail 'installed in another clone'

# 正本へのリンクは、正本のないブランチで保護が外れるため有効とみなさない。
ln -sf ../../.agents/hooks/pre-push .git/hooks/pre-push
inactive 'シンボリックリンク' --check
inactive 'シンボリックリンク'

# bare リポジトリの worktree でも、名前の末尾の改行を保つ。
git clone -q --bare "$tmp/clone" "$tmp/bare"
git clone -q --bare "$tmp/clone" "$tmp/bare"$'\n'
git -C "$tmp/bare"$'\n' worktree add -q --detach "$tmp/bare-worktree" HEAD
cd "$tmp/bare-worktree"
bash "$installer"
[[ -x "$tmp/bare"$'\n'/hooks/pre-push && ! -e "$tmp/bare/hooks/pre-push" ]] || fail 'installed in another bare repository'
echo 'pre-push の自己検査に成功しました'
