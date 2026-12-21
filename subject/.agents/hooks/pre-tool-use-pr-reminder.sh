#!/usr/bin/env bash
# gh pr create / new 実行前に差分検証メモの記入を案内する軽量 hook（非ブロック、常に exit 0）。
# 対象構文: 単一・連結コマンド、env/command/time/timeout/nohup/sudo/xargs、sh/bash -c/-lc (2 段まで)、引用符・基本的なリダイレクト・ヒアドキュメント・コメント、単純な if/then/while/do/else/! 前置と波括弧、$(...) のコマンド置換。
# 対象外: elif/case/eval/シェル関数・エイリアスなどの複雑な制御構文（GitHub Actions の pr-verification.yml で担保）。
set -uo pipefail

IFS= read -r -d '' input || true

# 64KB 超の入力は軽量案内 hook の処理対象外として即終了する（5 秒タイムアウト対策）。
[ "${#input}" -gt 65536 ] && exit 0

case "$input" in
  *gh*pr*create*|*gh*pr*new*) ;;
  *\\*|*\'*)
    # 引用符とエスケープで分断されたコマンド名も候補に含める。
    candidate="$(printf '%s' "$input" | tr -d "\\\\\"'" 2>/dev/null)" || exit 0
    case "$candidate" in
      *gh*pr*create*|*gh*pr*new*) ;;
      *) exit 0 ;;
    esac
    ;;
  *) exit 0 ;;
esac

jq -n 1 >/dev/null 2>&1 || exit 0

matched="$(jq -r '
  # 引用符・コメント・ヒアドキュメントを扱う軽量トークナイザ。配列コマンドはそのまま 1 コマンド分として扱う。
  def flush_word:
    if .has then
      if .redir == "hd_delim" then
        .hd_queue += [{ delim: .tok, strip: .hd_strip }]
        | .redir = "none" | .hd_strip = false
        | .tok = "" | .has = false
      elif .redir == "target" then
        .redir = "none" | .tok = "" | .has = false
      else
        .cur += [.tok] | .tok = "" | .has = false
      end
    else
      .
    end;

  # ファイル記述子とリダイレクト先はコマンドの引数に含めない。
  def start_redirect($kind):
    (if .redir == "none" and .has and (.tok | test("^[0-9]+$")) then
      .tok = "" | .has = false
    else
      flush_word
    end)
    | .redir = $kind;

  def flush_cmd:
    flush_word
    | (if .redir != "none" then .redir = "none" | .hd_strip = false else . end)
    | (if (.cur | length) > 0 then .cmds += [.cur] | .cur = [] else . end);

  def start_heredoc_if_queued:
    if (.hd_queue | length) > 0 then .in_hd = true | .hd_line = "" else . end;

  def command_frame:
    {
      cur: [], tok: "", has: false,
      q: "none", esc: false, comment: false, dollar: false,
      redir: "none", hd_strip: false,
      hd_queue: [], in_hd: false, hd_line: "", group_depth: 0
    };

  def begin_substitution:
    .tok += "()" | .has = true
    | .frames += [del(.cmds, .frames)]
    | {cmds, frames} + command_frame;

  def end_substitution:
    flush_cmd
    | .frames[-1] + {cmds, frames: .frames[:-1]};

  def consume_unquoted($ch):
    if $ch == "\\" then .esc = true
    elif $ch == "$" then .tok += $ch | .has = true | .dollar = true
    elif $ch == "\u0027" then .q = "single" | .has = true
    elif $ch == "\"" then .q = "double" | .has = true
    elif ($ch == "#" and (.has | not)) then
      (if .redir != "none" then .redir = "none" | .hd_strip = false else . end)
      | .comment = true
    elif $ch == "<" then
      start_redirect("lt1")
    elif $ch == ">" then
      start_redirect("gt1")
    elif ($ch == " " or $ch == "\t" or $ch == "\r") then
      flush_word
    elif $ch == "\n" then
      flush_cmd | start_heredoc_if_queued
    elif $ch == "(" then
      flush_cmd | .group_depth += 1
    elif $ch == ")" then
      if (.frames | length) > 0 and .group_depth == 0 then end_substitution
      else flush_cmd | .group_depth = ([.group_depth - 1, 0] | max)
      end
    elif $ch == "&" then flush_word | .redir = "amp"
    elif ($ch == ";" or $ch == "|" or $ch == "`") then
      flush_cmd
    else
      .tok += $ch | .has = true
    end;

  def tokenize_commands:
    if type == "array" then
      [[flatten[] | tostring]]
    elif type == "string" then
      reduce (split("")[]) as $ch (
        ({cmds: [], frames: []} + command_frame);
        .dollar as $after_dollar | .dollar = false
        | if .in_hd then
          if $ch == "\n" then
            (.hd_queue[0]) as $hd
            | (.hd_line | sub("\r$"; "") | if $hd.strip then sub("^\t+"; "") else . end) as $line
            | if $line == $hd.delim then
                .hd_queue = .hd_queue[1:]
                | .hd_line = ""
                | .in_hd = ((.hd_queue | length) > 0)
              else
                .hd_line = ""
              end
          else
            .hd_line += $ch
          end
        elif .comment then
          if $ch == "\n" then
            .comment = false | flush_cmd | start_heredoc_if_queued
          else
            .
          end
        elif .esc then
          if .q == "none" and $ch == "\n" then
            .esc = false
          else
            .tok += $ch | .has = true | .esc = false
          end
        elif .q == "single" then
          if $ch == "\u0027" then .q = "none"
          else .tok += $ch | .has = true
          end
        elif $after_dollar and $ch == "(" then
          begin_substitution
        elif .q == "double" then
          if $ch == "\"" then .q = "none"
          elif $ch == "\\" then .esc = true
          elif $ch == "$" then .tok += $ch | .has = true | .dollar = true
          else .tok += $ch | .has = true
          end
        elif .redir == "amp" then
          if $ch == ">" then .redir = "gt1"
          else flush_cmd | consume_unquoted($ch)
          end
        elif .redir == "lt1" then
          if $ch == "<" then .redir = "lt2"
          elif $ch == "&" or $ch == ">" then .redir = "target"
          else .redir = "target" | consume_unquoted($ch)
          end
        elif .redir == "gt1" then
          if $ch == ">" or $ch == "&" or $ch == "|" then .redir = "target"
          else .redir = "target" | consume_unquoted($ch)
          end
        elif .redir == "lt2" then
          if $ch == "<" then .redir = "target"
          elif $ch == "-" then .redir = "hd_delim" | .hd_strip = true
          else .redir = "hd_delim" | .hd_strip = false | consume_unquoted($ch)
          end
        else
          consume_unquoted($ch)
        end
      )
      | (if .in_hd then . else flush_cmd end)
      | .cmds
    else
      []
    end;

  def takes_create_value:
    . == "-t" or . == "--title" or
    . == "-b" or . == "--body" or
    . == "-F" or . == "--body-file" or
    . == "-B" or . == "--base" or
    . == "-H" or . == "--head" or
    . == "-l" or . == "--label" or
    . == "-a" or . == "--assignee" or
    . == "--attach" or
    . == "-r" or . == "--reviewer" or
    . == "-m" or . == "--milestone" or
    . == "-p" or . == "--project" or
    . == "--recover" or
    . == "-R" or . == "--repo" or
    . == "-T" or . == "--template";

  def is_help_flag:
    . == "-h" or . == "--help" or startswith("--help=");

  def command_head:
    if test("^[A-Za-z_][A-Za-z0-9_]*=|^(if|then|while|do|else|!|[{])$") then "start"
    else
      split("/") | last
      | if test("^(gh|env|command|time|timeout|nohup|sudo|xargs)$") then .
        elif . == "sh" or . == "bash" then "shell"
        else "reject" end
    end;

  def is_gh_pr_create($depth):
    reduce .[] as $w (
      "start";
      if . == "reject" or . == "done" then .
      elif . == "start" then $w | command_head
      elif . == "shell" then
        if $depth > 0 and ($w == "-c" or $w == "-lc") then "script" else "reject" end
      elif . == "script" then
        if ($w | tokenize_commands | any(is_gh_pr_create($depth - 1))) then "done" else "reject" end
      elif . == "timeout" then
        if ($w | test("^([0-9]+([.][0-9]*)?|[.][0-9]+)[smhd]?$")) then "start"
        elif ($w | test("^(-[ks]|--kill-after|--signal)$")) then "timeout_value"
        elif ($w | test("^(--|--foreground|--preserve-status|--signal=.+|--kill-after=.+)$")) then .
        else "reject" end
      elif endswith("_value") then rtrimstr("_value")
      elif . == "gh" then
        if $w == "pr" then "pr"
        elif ($w == "-R" or $w == "--repo" or $w == "--hostname") then "gh_opt_val"
        elif (($w | is_help_flag) or $w == "help") then "reject"
        elif ($w | startswith("-")) then "gh"
        else "reject"
        end
      elif . == "gh_opt_val" then "gh"
      elif . == "pr" then
        if $w == "create" or $w == "new" then "create_args"
        elif ($w == "-R" or $w == "--repo" or $w == "--hostname") then "pr_opt_val"
        elif (($w | is_help_flag) or $w == "help") then "reject"
        elif ($w | startswith("-")) then "pr"
        else "reject"
        end
      elif . == "pr_opt_val" then "pr"
      elif . == "create_opt_val" then "create_args"
      elif . == "create_args" then
        if $w == "--" then "done"
        elif ($w | is_help_flag) then "reject"
        elif ($w | takes_create_value) then "create_opt_val"
        else "create_args"
        end
      elif $w == "--" then "start"
      elif . == "command" and $w == "-p" then .
      elif . == "time" and $w == "-p" then .
      elif . == "env" and ($w | test("^(-[uC]|--unset|--chdir)$")) then "env_value"
      elif . == "env" and ($w | test("^(-|-i|-0|--null|--ignore-environment|--unset=.+|--chdir=.+|-[uC].+|[A-Za-z_][A-Za-z0-9_]*=.*)$")) then .
      elif . == "sudo" and ($w == "-u" or $w == "--user") then "sudo_value"
      elif . == "sudo" and ($w | test("^(-[nEH]+|-u.+|--user=.+)$")) then .
      elif . == "xargs" and ($w | test("^-[InPL]$")) then "xargs_value"
      elif . == "xargs" and ($w | test("^(-[0rt]+|-[InPL].+)$")) then .
      else $w | command_head
      end
    )
    | (. == "create_args" or . == "create_opt_val" or . == "done");

  (.tool_input.command // null) | tokenize_commands | any(is_gh_pr_create(2))
' <<<"$input" 2>/dev/null)" || exit 0

if [ "$matched" = true ]; then
  jq -cn --arg message 'PR 本文の「### 差分検証メモ」に検証結果と公開前判定を記入してください。長い証跡はコメントに置き、本文から #issuecomment-<id> で参照できます。記入済みなら追加投稿は不要です。' \
    '{systemMessage: $message, hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext: $message}}'
fi

exit 0
