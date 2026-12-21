#!/usr/bin/env bash
# Starts the MCP server and (optionally) the HUD in their own Rex panes. Run from inside a Rex pane.
# Usage: scripts/start-panes.sh [--hud]
set -euo pipefail
: "${REX_BLOCK:?run this inside a Rex pane}"
ENV_FILE="${GROKBOT_ENV:-$HOME/.config/grokbot-bridge.env}"
DIR="$(cd "$(dirname "$0")/.." && pwd)"
[ -d "$DIR/mcp/node_modules" ] || (cd "$DIR/mcp" && npm ci)
set -a; . "$ENV_FILE"; set +a
# Replies to live calls return as tool results; never type bot text into your panes.
env_args=(REX_PANE="$REX_BLOCK" REX_ASYNC_INJECT=0)
if [ -n "${GROKBOT_MCP_TOKEN:-}" ]; then
  SCR=$(rex split -b "$REX_BLOCK" --split=below --ratio 25 --label grokbot-scratch | tail -1)
  env_args+=(REX_GROKBOT_ALLOWED_PANE="$SCR")
  echo "scratch pane for the bot: $SCR"
fi
rex run --label grokbot-mcp --split=below --ratio 25 --focus=false --interactive -- \
  env "${env_args[@]}" node "$DIR/mcp/server.mjs"
[ "${1:-}" = "--hud" ] && rex run --label grokbot-hud -- node "$DIR/mcp/tui.mjs"
echo "Register in Claude Code:"
echo "  claude mcp add --scope user --transport http grokbot http://127.0.0.1:8787/mcp/claude --header \"Authorization: Bearer \$CLAUDE_MCP_TOKEN\""
