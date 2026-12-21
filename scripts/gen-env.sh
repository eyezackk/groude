#!/usr/bin/env bash
# Writes ~/.config/grokbot-bridge.env with fresh random tokens. Prints nothing secret.
set -euo pipefail
f="${1:-$HOME/.config/grokbot-bridge.env}"
[ -e "$f" ] && { echo "$f exists; not overwriting" >&2; exit 1; }
mkdir -p "$(dirname "$f")"; umask 077
sed -e "s|^REX_MCP_TOKEN=\"\"|REX_MCP_TOKEN=\"$(openssl rand -hex 24)\"|" \
    -e "s|^CLAUDE_MCP_TOKEN=\"\"|CLAUDE_MCP_TOKEN=\"$(openssl rand -hex 24)\"|" \
    "$(dirname "$0")/../.env.example" > "$f"
chmod 600 "$f"; echo "Wrote $f. Fill in GROKBOT_WEBHOOK_URL, GROKBOT_WEBHOOK_KEY and REX_PUBLIC_URL."
