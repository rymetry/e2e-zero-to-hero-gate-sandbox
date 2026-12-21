#!/usr/bin/env bash
# hook の判定を確かめる自己検査。失敗があれば終了コード 1 を返す。
set -uo pipefail

hooks_dir="$(cd "$(dirname "$0")" && pwd)"
failures=0

expect() {
  local label="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    echo "ok   $label"
  else
    echo "FAIL $label: expected '$expected', got '$actual'"
    failures=$((failures + 1))
  fi
}

# パスに main を含む場所(domain)でも判定が変わらないことを、すべてのケースで確かめる。
sandbox="$(mktemp -d)"
trap 'rm -rf "$sandbox"' EXIT
repository="$sandbox/domain"
git init -q "$repository"

# 判定は現在のブランチにも依存するため、ブランチを決めたリポジトリを対象にする。
on_branch() {
  branch="$1"
  git -C "$repository" symbolic-ref HEAD "refs/heads/$branch"
}

# 終了コードと標準エラーを 1 行で返す。
result_of() {
  local reason
  reason="$("$@" 2>&1 >/dev/null)"
  echo "$? $reason"
}

# hook を起動した場所ではなく入力の cwd で判定することを確かめるため、リポジトリへ移動せずに動かす。
run_policy() {
  jq -cn --arg command "$1" --arg cwd "$repository" \
    '{cwd: $cwd, tool_name: "Bash", tool_input: {command: $command}}' |
    bash "$hooks_dir/pre-tool-use-policy.sh"
}

# こちらも入力の Cwd で判定することを確かめるため、リポジトリへ移動せずに動かす。
run_json_decision() {
  jq -cn --arg command "$1" --arg message "${2:-}" --arg cwd "$repository" \
    '{toolCall: {args: {CommandLine: $command, Cwd: $cwd}}, lastUserInput: $message}' |
    bash "$hooks_dir/pre-tool-use-json-decision.sh"
}

json_decision() {
  run_json_decision "$@" | jq -r .decision
}

allowed='0 '
blocked_reason='Blocked: force push to main is not allowed.'

# 同じコマンドは、どのエージェントの入力でも同じ判定になる。
expect_both() {
  local decision="$1" command="$2" expected="$allowed"
  [ "$decision" = allow ] || expected="2 $blocked_reason"
  expect "policy: $decision on $branch: $command" "$expected" "$(result_of run_policy "$command")"
  expect "json decision: $decision on $branch: $command" "$decision" "$(json_decision "$command")"
}

force_push='git push --force origin main'

on_branch feature
expect_both deny "$force_push"
expect_both deny 'git push --force-with-lease origin main'
expect_both deny 'git push --force --all origin'
expect_both deny 'git push -f --branches origin'
expect_both deny 'git push --mirror origin'
expect_both allow 'git push --all origin'
expect_both allow 'git push --branches origin'
expect_both deny 'git push -f origin main'
expect_both deny 'git push -uf origin main'
expect_both deny 'git push origin +main'
expect_both deny 'git push -f origin HEAD:main'
expect_both deny 'git push origin +feature:refs/heads/main'
expect_both deny 'git push -f origin feature:heads/main'
expect_both deny 'git fetch; git push -f origin main'
expect_both deny $'git push \\\n  -f origin main'
expect_both deny 'git -C app push -f origin "main" 2>&1 | tail -3'
expect_both deny 'git -c push.default=current push -f origin main'
expect_both deny '/usr/bin/git push -f origin main'
expect_both deny 'git push -f 2>&1 origin main'
expect_both deny 'echo "$(git push -f origin main)"'
expect_both deny 'echo `git push -f origin main`'
expect_both allow 'git push -f origin feature > main'
expect_both allow 'git push origin main'
expect_both allow 'git push -u origin main'
expect_both allow 'git push --follow-tags origin main'
expect_both allow 'git push -f'
expect_both allow 'git push -f origin'
expect_both allow 'git push -f origin HEAD'
expect_both allow 'git push -f origin feature'
expect_both allow 'git push -f origin main:feature'
expect_both allow 'git push -f main feature'
expect_both allow 'git push -f origin "$BRANCH"'
expect_both allow 'git push --force-with-lease origin "$(git branch --show-current)"'
expect_both allow 'echo main && git push -f origin feature'
expect_both allow 'git commit -m "git push -f origin main"'
expect_both allow $'gh pr create --body "$(cat <<\'EOF\'\n## 概要\nforce push を止める(github)\nEOF\n)"'

on_branch main
expect_both deny 'git push -f'
expect_both deny 'git push --force origin'
expect_both deny 'git push -f origin HEAD'
expect_both deny 'git push -f origin @'
expect_both deny 'git push -f origin "$BRANCH"'
expect_both deny 'git push --force-with-lease origin "$(git branch --show-current)"'
expect_both deny 'git push -f origin 2>&1'
expect_both deny 'git push -f origin > push.log'
expect_both deny 'git push -f && echo done'
expect_both deny 'git push -f 2>&1 | tail -3'
# 値を取るオプションの値は、リモートに数えない。
for option in -o --push-option --repo; do
  expect_both deny "git push -f $option value origin"
done
expect_both allow 'git push'
expect_both allow 'git push origin HEAD'
expect_both allow 'git push -f origin feature'

# 同じ名前のタグがあると、短縮した参照名は heads/main になる。
# 署名や commit hook などの個人設定で準備が失敗しないようにし、タグができたことも確かめる。
git -C "$repository" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false \
  -c core.hooksPath=/dev/null commit -q --allow-empty -m initial
git -C "$repository" -c tag.gpgSign=false tag main
expect 'a tag named main exists' yes \
  "$(git -C "$repository" rev-parse -q --verify refs/tags/main >/dev/null && echo yes || echo no)"
expect_both deny 'git push --force'

# ブランチが分からないときは main とみなす。
git -C "$repository" checkout -q --detach
branch=detached
expect_both deny 'git push -f'
expect_both deny 'git push -f origin "$BRANCH"'
expect_both allow 'git push -f origin HEAD:refs/heads/feature'

expect 'policy joins a command given as an array' "2 $blocked_reason" \
  "$(jq -cn '{tool_input: {command: ["git", "push", "-f", "origin", "main"]}}' |
    result_of bash "$hooks_dir/pre-tool-use-policy.sh")"
expect 'policy allows an ordinary command given as an array' "$allowed" \
  "$(jq -cn '{tool_input: {command: ["ls", "-la"]}}' | result_of bash "$hooks_dir/pre-tool-use-policy.sh")"
expect 'policy blocks input that is not JSON' '2 Blocked: hook の入力を JSON として読めません。' \
  "$(printf 'not json' | result_of bash "$hooks_dir/pre-tool-use-policy.sh")"

expect 'json decision passes on the reason for a denial' \
  "$(jq -cn --arg reason "$blocked_reason" '{decision: "deny", reason: $reason}')" \
  "$(run_json_decision "$force_push")"
expect 'json decision allows an ordinary command' allow "$(json_decision 'npm test')"
expect 'json decision ignores the user message' allow "$(json_decision 'ls' "$force_push")"

# jq がない、または動かないときも、jq を入れるコマンドは通し、git push だけを止める。
jq_required_reason='Blocked: hook の実行に jq が必要です。jq を入れてから実行してください。'
jq_required_decision='{"decision":"deny","reason":"hook の実行に jq が必要です。jq を入れてから実行してください。"}'
broken_jq_dir="$sandbox/broken-jq"
mkdir "$broken_jq_dir"
printf '#!/bin/sh\nexit 126\n' > "$broken_jq_dir/jq"
chmod +x "$broken_jq_dir/jq"
for path in /nonexistent "$broken_jq_dir"; do
  expect "policy blocks git push without a working jq ($path)" "2 $jq_required_reason" \
    "$(printf '{"tool_input":{"command":"git push origin feature"}}' |
      result_of env PATH="$path" /bin/bash "$hooks_dir/pre-tool-use-policy.sh")"
  expect "policy allows installing jq without a working jq ($path)" "$allowed" \
    "$(printf '{"tool_input":{"command":"brew install jq"}}' |
      result_of env PATH="$path" /bin/bash "$hooks_dir/pre-tool-use-policy.sh")"
  expect "json decision denies git push without a working jq ($path)" "$jq_required_decision" \
    "$(printf '{"toolCall":{"args":{"CommandLine":"git push origin feature"}}}' |
      PATH="$path" /bin/bash "$hooks_dir/pre-tool-use-json-decision.sh")"
  expect "json decision allows installing jq without a working jq ($path)" '{"decision":"allow"}' \
    "$(printf '{"toolCall":{"args":{"CommandLine":"brew install jq"}}}' |
      PATH="$path" /bin/bash "$hooks_dir/pre-tool-use-json-decision.sh")"
done
# パスや直前のユーザー発言にある git と push では止めない。
expect 'policy ignores git and push in the working directory without jq' "$allowed" \
  "$(printf '{"cwd":"/work/github/web-push","tool_input":{"command":"brew install jq"}}' |
    result_of env PATH=/nonexistent /bin/bash "$hooks_dir/pre-tool-use-policy.sh")"
expect 'json decision ignores the user message without jq' '{"decision":"allow"}' \
  "$(printf '{"toolCall":{"args":{"CommandLine":"brew install jq"}},"lastUserInput":"git push"}' |
    PATH=/nonexistent /bin/bash "$hooks_dir/pre-tool-use-json-decision.sh")"
expect 'json decision checks a command after the user message without jq' "$jq_required_decision" \
  "$(printf '{"lastUserInput":"ok","toolCall":{"args":{"CommandLine":"git push origin feature"}}}' |
    PATH=/nonexistent /bin/bash "$hooks_dir/pre-tool-use-json-decision.sh")"

json_decision_for_payload() {
  jq -cn "$1" | bash "$hooks_dir/pre-tool-use-json-decision.sh" | jq -r .decision
}

expect 'json decision denies a payload without a command' deny "$(json_decision_for_payload '{}')"
expect 'json decision denies a renamed command field' deny \
  "$(json_decision_for_payload '{toolCall: {args: {commandLine: "ls"}}}')"
expect 'json decision denies an empty command' deny \
  "$(json_decision_for_payload '{toolCall: {args: {CommandLine: ""}}}')"
expect 'json decision denies input that is not JSON' deny \
  "$(printf 'not json' | bash "$hooks_dir/pre-tool-use-json-decision.sh" | jq -r .decision)"

# 設定ファイルが指す hook が存在しないと、エージェントは何も知らせずに hook を無効にする。
repository_root="$(cd "$hooks_dir/../.." && pwd)"
for config in .claude/settings.json .codex/hooks.json .agents/hooks.json; do
  referenced_scripts="$(grep -o '\.[A-Za-z]*/hooks/[A-Za-z0-9_-]*\.sh' "$repository_root/$config" | sort -u)"
  expect "$config refers to a hook script" yes "$([ -n "$referenced_scripts" ] && echo yes || echo no)"
  for script in $referenced_scripts; do
    expect "$config: $script exists" yes "$([ -f "$repository_root/$script" ] && echo yes || echo no)"
  done
done

printf 'resolved\n' > "$repository/file.txt"
git -C "$repository" add file.txt
expect 'stop-verify passes without conflict markers' 0 \
  "$(cd "$repository" && bash "$hooks_dir/stop-verify.sh" >/dev/null 2>&1; echo $?)"
printf '<<<<<<<\nours\n=======\ntheirs\n>>>>>>>\n' > "$repository/file.txt"
git -C "$repository" add file.txt
expect 'stop-verify blocks conflict markers' 2 \
  "$(cd "$repository" && bash "$hooks_dir/stop-verify.sh" >/dev/null 2>&1; echo $?)"

run_pr_reminder_claude() {
  jq -cn --arg command "$1" --arg cwd "$repository" \
    '{cwd: $cwd, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {command: $command}}' |
    bash "$hooks_dir/pre-tool-use-pr-reminder.sh"
}

run_pr_reminder_codex() {
  jq -cn --arg command "$1" --arg cwd "$repository" \
    '{cwd: $cwd, tool_name: "Bash", tool_input: {command: $command}}' |
    bash "$hooks_dir/pre-tool-use-pr-reminder.sh"
}

reminder_message='PR 本文の「### 差分検証メモ」に検証結果と公開前判定を記入してください。長い証跡はコメントに置き、本文から #issuecomment-<id> で参照できます。記入済みなら追加投稿は不要です。'
reminder_expected="$(jq -cn --arg message "$reminder_message" '{systemMessage: $message, hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext: $message}}')"

expect 'pr-reminder (Claude Code) emits guidance for gh pr create without blocking' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh pr create --title test --body hello')"; echo "$? $out")"
expect 'pr-reminder (Codex) emits guidance for gh pr create without blocking' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_codex 'gh pr create --title test --body hello')"; echo "$? $out")"
expect 'pr-reminder emits guidance for array gh pr create' "0 $reminder_expected" \
  "$(out="$(jq -cn '{tool_input: {command: ["gh", "pr", "create", "--title", "test"]}}' | bash "$hooks_dir/pre-tool-use-pr-reminder.sh")"; echo "$? $out")"
expect 'pr-reminder emits guidance in chained command' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'git push -u origin feat && /opt/homebrew/bin/gh pr create --fill')"; echo "$? $out")"
expect 'pr-reminder emits guidance when option value is literally -h' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh pr create -t -h --body ""')"; echo "$? $out")"
expect 'pr-reminder emits guidance with -R before create' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh pr -R owner/repo create --fill')"; echo "$? $out")"
expect 'pr-reminder emits guidance with global -R before pr' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh -R owner/repo pr create --fill')"; echo "$? $out")"
expect 'pr-reminder emits guidance with global --repo before pr' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh --repo owner/repo pr create --fill')"; echo "$? $out")"
expect 'pr-reminder emits guidance with global --hostname before pr' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh --hostname github.com pr create --fill')"; echo "$? $out")"
expect 'pr-reminder emits guidance for array with global -R before pr' "0 $reminder_expected" \
  "$(out="$(jq -cn '{tool_input: {command: ["gh", "-R", "owner/repo", "pr", "create", "--fill"]}}' | bash "$hooks_dir/pre-tool-use-pr-reminder.sh")"; echo "$? $out")"
expect 'pr-reminder emits guidance via env wrapper' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'env FOO=1 gh pr create --fill')"; echo "$? $out")"
expect 'pr-reminder emits guidance via env wrapper with options' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_codex 'env -i -u OLD -C /tmp --ignore-environment --unset BAR --chdir /work FOO=1 gh pr create --fill')"; echo "$? $out")"
expect 'pr-reminder emits guidance via command wrapper' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'command gh pr create --fill')"; echo "$? $out")"
for wrapper in 'time' 'time -p' 'timeout 30' 'timeout .5s' 'timeout 1.' 'timeout -k 5s 10m' 'nohup' 'sudo -u user' \
  'xargs' 'xargs -n 1' 'env FOO=1 /usr/bin/timeout 30 nohup'; do
  expect "pr-reminder sees creation after $wrapper" "0 $reminder_expected" \
    "$(out="$(run_pr_reminder_codex "$wrapper gh pr create --fill")"; echo "$? $out")"
  expect "pr-reminder skips help after $wrapper" '0 ' \
    "$(out="$(run_pr_reminder_claude "$wrapper gh pr create --help")"; echo "$? $out")"
  expect "pr-reminder ignores echo after $wrapper" '0 ' \
    "$(out="$(run_pr_reminder_codex "$wrapper echo gh pr create")"; echo "$? $out")"
done
for command in "bash -c 'gh pr create --fill'" "/bin/sh -lc 'cd repo && gh pr new'" \
  'while gh pr create; do break; done' '{ gh pr create --fill; }' "xargs -I{} sh -c 'gh pr create -t {}'"; do
  expect "pr-reminder sees creation in $command" "0 $reminder_expected" \
    "$(out="$(run_pr_reminder_codex "$command")"; echo "$? $out")"
done
for command in "bash -c 'gh pr create --help'" "sh -lc 'echo gh pr create'" "bash -c echo 'gh pr create'" \
  "echo bash -c 'gh pr create'" 'while gh pr create -h; do break; done' '{ gh pr create --help; }' \
  'timeout gh pr create' 'sudo -u gh pr create' 'xargs -I gh pr create' 'xargs --help gh pr create'; do
  expect "pr-reminder ignores $command" '0 ' \
    "$(out="$(run_pr_reminder_claude "$command")"; echo "$? $out")"
done
expect 'pr-reminder recognizes the gh pr new alias' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh pr new --fill')"; echo "$? $out")"
expect 'pr-reminder recognizes a command substitution in a quoted assignment' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'url="$(gh pr create --fill)"')"; echo "$? $out")"
expect 'pr-reminder recognizes a command in an if condition' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'if gh pr create; then true; fi')"; echo "$? $out")"
expect 'pr-reminder recognizes a PR creation using a heredoc as the body' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude $'gh pr create --body "$(cat <<\x27EOF\x27\nx "-h" y\nEOF\n)"')"; echo "$? $out")"
expect 'pr-reminder ignores literal backticks in a quoted commit heredoc' '0 ' \
  "$(out="$(run_pr_reminder_codex $'git commit -m "$(cat <<\x27EOF\x27\nx "`gh pr create`" y\nEOF\n)"')"; echo "$? $out")"
expect 'pr-reminder skips gh pr new --help' '0 ' \
  "$(out="$(run_pr_reminder_claude 'gh pr new --help')"; echo "$? $out")"
expect 'pr-reminder ignores an escaped command substitution in double quotes' '0 ' \
  "$(out="$(run_pr_reminder_codex 'echo "\$(gh pr create --fill)"')"; echo "$? $out")"
expect 'pr-reminder keeps parsing options after a substituted body' '0 ' \
  "$(out="$(run_pr_reminder_codex 'gh pr create --body "$(cat body.md)" --help')"; echo "$? $out")"
expect 'pr-reminder skips command -v gh pr create' '0 ' \
  "$(out="$(run_pr_reminder_claude 'command -v gh pr create')"; echo "$? $out")"
expect 'pr-reminder emits guidance after then keyword' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'if true; then gh pr create --fill; fi')"; echo "$? $out")"
expect 'pr-reminder skips gh pr create --help after then keyword' '0 ' \
  "$(out="$(run_pr_reminder_claude 'if true; then gh pr create --help; fi')"; echo "$? $out")"
expect 'pr-reminder emits guidance after do keyword' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_codex 'for x in 1; do gh pr create --fill; done')"; echo "$? $out")"
expect 'pr-reminder emits guidance after else keyword' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'if false; then echo x; else gh pr create --fill; fi')"; echo "$? $out")"
expect 'pr-reminder emits guidance after negation prefix (!)' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_codex '! gh pr create --fill')"; echo "$? $out")"
expect 'pr-reminder ignores quoted gh pr create after then keyword' '0 ' \
  "$(out="$(run_pr_reminder_claude 'if true; then echo "gh pr create --fill"; fi')"; echo "$? $out")"
expect 'pr-reminder emits guidance when -h is inside trailing shell comment' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh pr create --fill # note -h')"; echo "$? $out")"
expect 'pr-reminder emits guidance when --help is inside trailing shell comment' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_codex 'gh pr create --fill # see --help')"; echo "$? $out")"
expect 'pr-reminder ignores gh pr create inside shell comment line' '0 ' \
  "$(out="$(run_pr_reminder_claude '# gh pr create --fill')"; echo "$? $out")"
expect 'pr-reminder ignores gh pr create inside quoted heredoc body' '0 ' \
  "$(out="$(run_pr_reminder_claude $'cat <<\x27EOF\x27 > note.md\ngh pr create --fill\nEOF')"; echo "$? $out")"
expect 'pr-reminder ignores gh pr create inside tab-stripped heredoc body' '0 ' \
  "$(out="$(run_pr_reminder_codex $'cat <<-EOF > note.md\n\tgh pr create --fill\nEOF')"; echo "$? $out")"
expect 'pr-reminder emits guidance for gh pr create after closing heredoc' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude $'cat <<-EOF > note.md\n\thello\n\tEOF\ngh pr create --fill')"; echo "$? $out")"
expect 'pr-reminder emits guidance after here-string (<<< is not a heredoc)' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude $'cat <<< "hello"\ngh pr create --fill')"; echo "$? $out")"
for operator in '&>' '&>>'; do
  expect "pr-reminder skips help after $operator redirection" '0 ' \
    "$(out="$(run_pr_reminder_claude "gh pr create ${operator}/dev/null --help")"; echo "$? $out")"
  expect "pr-reminder sees pr after $operator redirection" "0 $reminder_expected" \
    "$(out="$(run_pr_reminder_codex "gh ${operator}/dev/null pr create --fill")"; echo "$? $out")"
done
expect 'pr-reminder keeps a background separator between commands' '0 ' \
  "$(out="$(run_pr_reminder_codex 'gh & pr create --fill')"; echo "$? $out")"
expect 'pr-reminder recognizes quoted fragments of a command name' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_codex 'g"h" p"r" cre"ate" --fill')"; echo "$? $out")"
expect 'pr-reminder recognizes single-quoted fragments of a command name' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude "g'h' pr create --fill")"; echo "$? $out")"
expect 'pr-reminder skips help when the command name contains quoted fragments' '0 ' \
  "$(out="$(run_pr_reminder_claude 'g"h" pr create --help')"; echo "$? $out")"
expect 'pr-reminder recognizes an escaped character of a command name' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_codex 'g\h pr create --fill')"; echo "$? $out")"
expect 'pr-reminder ignores quoted fragments of a command name in a literal argument' '0 ' \
  "$(out="$(run_pr_reminder_codex $'echo \'g"h" pr create --fill\'')"; echo "$? $out")"
expect 'pr-reminder emits guidance with a file descriptor redirection before pr' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_codex 'gh 2>&1 pr create --fill')"; echo "$? $out")"
expect 'pr-reminder skips help after a file descriptor redirection' '0 ' \
  "$(out="$(run_pr_reminder_claude 'gh pr create 2>&1 --help')"; echo "$? $out")"
expect 'pr-reminder emits guidance with a file redirection before pr' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_codex 'gh >log pr create --fill')"; echo "$? $out")"
expect 'pr-reminder emits guidance with an input redirection before pr' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh <input pr create --fill')"; echo "$? $out")"
expect 'pr-reminder ignores a help flag spelling used as a redirection target' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh pr create >--help')"; echo "$? $out")"
expect 'pr-reminder emits guidance after a pipeline and skips the redirection operand' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_codex 'echo x 1>&2 | gh pr create --fill')"; echo "$? $out")"
expect 'pr-reminder skips gh pr create --help (Claude Code)' '0 ' \
  "$(out="$(run_pr_reminder_claude 'gh pr create --help')"; echo "$? $out")"
expect 'pr-reminder skips gh pr create --help=true' '0 ' \
  "$(out="$(run_pr_reminder_claude 'gh pr create --help=true')"; echo "$? $out")"
expect 'pr-reminder skips gh --help=true pr create' '0 ' \
  "$(out="$(run_pr_reminder_codex 'gh --help=true pr create')"; echo "$? $out")"
expect 'pr-reminder skips gh pr --help=true create' '0 ' \
  "$(out="$(run_pr_reminder_codex 'gh pr --help=true create')"; echo "$? $out")"
expect 'pr-reminder emits guidance when --help=true is passed as --body value' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh pr create --body "--help=true"')"; echo "$? $out")"
expect 'pr-reminder skips gh pr create -h (Codex)' '0 ' \
  "$(out="$(run_pr_reminder_codex 'gh pr create -h')"; echo "$? $out")"
expect 'pr-reminder skips gh pr create with flags before --help' '0 ' \
  "$(out="$(run_pr_reminder_claude 'gh pr create --draft --help')"; echo "$? $out")"
expect 'pr-reminder skips gh pr create with flags before -h' '0 ' \
  "$(out="$(run_pr_reminder_claude 'gh pr create --draft -h')"; echo "$? $out")"
expect 'pr-reminder skips gh help pr create' '0 ' \
  "$(out="$(run_pr_reminder_codex 'gh help pr create')"; echo "$? $out")"
expect 'pr-reminder stays silent on ordinary command' '0 ' \
  "$(out="$(run_pr_reminder_claude 'pnpm test')"; echo "$? $out")"
expect 'pr-reminder ignores gh pr create inside echo or commit message' '0 ' \
  "$(out="$(run_pr_reminder_codex 'git commit -m "gh pr create note" && echo gh pr create')"; echo "$? $out")"
expect 'pr-reminder ignores gh pr create inside parenthesized echo string (double quotes)' '0 ' \
  "$(out="$(run_pr_reminder_codex 'echo "(gh pr create --title example)"')"; echo "$? $out")"
expect 'pr-reminder ignores gh pr create inside parenthesized echo string (single quotes)' '0 ' \
  "$(out="$(run_pr_reminder_codex "echo '(gh pr create --title example)'")"; echo "$? $out")"
expect 'pr-reminder emits guidance when -h appears inside quoted option value' "0 $reminder_expected" \
  "$(out="$(run_pr_reminder_claude 'gh pr create --title "fix -h parsing" --body "mention -h inside body"')"; echo "$? $out")"
expect 'pr-reminder ignores gh pr view' '0 ' \
  "$(out="$(run_pr_reminder_claude 'gh pr view 77')"; echo "$? $out")"
expect 'pr-reminder never blocks on invalid JSON' '0 ' \
  "$(out="$(printf 'not json gh pr create' | bash "$hooks_dir/pre-tool-use-pr-reminder.sh")"; echo "$? $out")"
expect 'pr-reminder never blocks when jq is unavailable' '0 ' \
  "$(out="$(printf '{"tool_input":{"command":"gh pr create"}}' | env PATH=/nonexistent /bin/bash "$hooks_dir/pre-tool-use-pr-reminder.sh")"; echo "$? $out")"

quoted_payload="$(jq -cn '{tool_input: {command: ("echo " + ("\"" * 31500))}}')"
quoted_start_ms="$(jq -n '(now * 1000 | floor)')"
quoted_out="$(printf '%s' "$quoted_payload" | bash "$hooks_dir/pre-tool-use-pr-reminder.sh")"
quoted_rc=$?
quoted_end_ms="$(jq -n '(now * 1000 | floor)')"
quoted_elapsed_ms=$((quoted_end_ms - quoted_start_ms))
expect 'pr-reminder skips large unrelated input with quoted text silently without blocking' '0 ' "$quoted_rc $quoted_out"
expect 'pr-reminder skips large unrelated input with quoted text within 1000ms' yes \
  "$([ "$quoted_elapsed_ms" -lt 1000 ] && echo yes || echo "no (${quoted_elapsed_ms}ms)")"

large_payload="$(jq -cn '{tool_input: {command: ("gh pr create --body " + ("a" * 66000))}}')"
large_start_ms="$(jq -n '(now * 1000 | floor)')"
large_out="$(printf '%s' "$large_payload" | bash "$hooks_dir/pre-tool-use-pr-reminder.sh")"
large_rc=$?
large_end_ms="$(jq -n '(now * 1000 | floor)')"
large_elapsed_ms=$((large_end_ms - large_start_ms))
expect 'pr-reminder skips oversized (>64KB) payload silently without blocking' '0 ' "$large_rc $large_out"
expect 'pr-reminder skips oversized (>64KB) payload within 1000ms' yes \
  "$([ "$large_elapsed_ms" -lt 1000 ] && echo yes || echo "no (${large_elapsed_ms}ms)")"

[ "$failures" -eq 0 ]
