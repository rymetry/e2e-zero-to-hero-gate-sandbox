@AGENTS.md

## Claude Code 固有

- スキルは `.claude/skills/<名前>` から `.agents/skills/<名前>` へのシンボリックリンクで読み込む。スキルを足したらリンクも足す。
- Claude Code の `PreToolUse` は `gh pr create` の直前に差分検証メモの記入を案内し（`pre-tool-use-pr-reminder.sh`）、`Stop` は終了時の検査を行う（`stop-verify.sh`）。設定は `.claude/settings.json`、スクリプトは `.agents/hooks/` に置く。
- `main` への直接 push は Git の `pre-push` で止める。clone ごとの導入手順は [README.md](README.md#main-への直接-push-を防ぐ) を参照する。
