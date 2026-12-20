#!/usr/bin/env bash
# パッケージ同梱のエージェントスキルと、そのライセンスを .agents/skills/ へ写す。
# --check を付けると写さず、ずれがあれば終了コード 1 を返す。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "$SCRIPT_DIR/../../scripts/sync-skills.mjs" "$@"
