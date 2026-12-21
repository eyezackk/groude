# claude-grokbot-bridge

Let Claude Code talk to your cloud-hosted "Grok Bot" agents and read what they say,
from inside terminal panes ([Rex](https://superlogical.com/rex)). Includes an MCP server, a small
Python client, and a live terminal dashboard.

> **Honest framing:** this is plumbing, not magic. A webhook goes out, a callback comes back.
> Its value is bringing *scheduled, web-connected* agents (e.g. daily X scouts) into an interactive
> coding session. Treat everything the bots say as untrusted input. Read `docs/SECURITY.md` first.

## How it works

```mermaid
flowchart LR
  C[Claude Code] -- MCP tool call --> S[server.mjs on localhost:8787]
  S -- POST webhook + request_id + reply_url --> G[Grok Bot routine in the cloud]
  G -- POST /reply with bearer token --> F[Public HTTPS tunnel, e.g. Tailscale Funnel]
  F --> S
  S -- result of the original tool call --> C
  S -. inbox log .-> J[(~/.rex-grokbot-inbox.jsonl)]
  T[tui.mjs HUD] -- GET /status --> S
```

Pieces:

| Path | What it is |
|---|---|
| `mcp/server.mjs` | MCP server. `/mcp/claude` gives Claude Code `grokbot_list_bots`, `grokbot_read_chat`, `grokbot_ask_bot`, `grokbot_chat`, `grokbot_status`. `/reply` receives callbacks. Optional `/mcp/grokbot` lets the bot touch **one** scratch pane. |
| `mcp/tui.mjs` | Dashboard showing each bot as idle / thinking / replied / error. Flicker-free redraw. |
| `bridge/grokbot_bridge.py` | No-dependency Python client + simple relay, if you don't want MCP. |
| `scripts/` | `gen-env.sh` (random tokens), `start-panes.sh` (server, scratch pane, HUD in Rex panes). |
| `docs/` | Security model and troubleshooting, learned the hard way. |

## Quick start

Requirements: Node 18.18+, Python 3.9+, the `rex` CLI, a Grok Bot routine with a webhook,
and a way to expose a local port over HTTPS (Tailscale Funnel shown).

```bash
git clone <this repo> && cd claude-grokbot-bridge
scripts/gen-env.sh                      # creates ~/.config/grokbot-bridge.env with random tokens
$EDITOR ~/.config/grokbot-bridge.env    # add webhook URL/key and your public URL
(cd mcp && npm ci)
tailscale funnel --bg 8787              # or any tunnel to 127.0.0.1:8787
scripts/start-panes.sh --hud            # run inside a Rex pane
claude mcp add --scope user --transport http grokbot \
  http://127.0.0.1:8787/mcp/claude --header "Authorization: Bearer $CLAUDE_MCP_TOKEN"
```

Restart Claude Code, then try: "list my Grok Bots".

Optional: customise the HUD's bot list by creating `mcp/bots.json`
(`[{ "name", "group", "icon", "color", "role" }]`). It is gitignored.

## Python client only

```bash
set -a; . ~/.config/grokbot-bridge.env; set +a
python3 bridge/grokbot_bridge.py list-bots
python3 bridge/grokbot_bridge.py ask --bot "My Scout" --message "..."
```

## Verify your setup (do this, it takes a minute)

```bash
H=https://<your-public-host>
curl -s -o /dev/null -w "%{http_code}\n" $H/status                               # expect 401
curl -s -o /dev/null -w "%{http_code}\n" -X POST -d '{}' $H/mcp/claude           # expect 401
curl -s -o /dev/null -w "%{http_code}\n" -X POST -d '{"action":"x"}' $H/action   # expect 403
```

## Status

Code in `mcp/` was partly written by an AI agent and edited several times; **review it before you
run it with real tokens**. `mcp/tui.mjs` was only skimmed. There is no test suite in this repo yet.
