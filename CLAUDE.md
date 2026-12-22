@AGENTS.md

## Claude Code 固有

- スキルは `.claude/skills/<名前>` から `.agents/skills/<名前>` へのシンボリックリンクで読み込む。スキルを足したらリンクも足す。
- Claude Code の hook は終了時の検査（`stop-verify.sh`）だけで、配線は `.claude/settings.json`。スクリプト本体は `.agents/hooks/`。
- `main` への直接 push は Git の `pre-push` で止める。clone ごとの導入手順は [README.md](README.md#main-への直接-push-を防ぐ) を参照する。
