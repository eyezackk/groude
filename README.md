<p align="center"><img src="docs/icon.png" alt="groude" width="128" height="128" /></p>

# groude

**Claude Code ⇄ Grok Bot, from your terminal.** · [Website](https://eyezackk.github.io/groude/) Ask your cloud "Grok Bot" agents questions, read
their chats and watch them think, from Claude Code or the `groude` CLI, with a live terminal HUD.

![groude HUD: bots thinking and replying live](docs/media/hud.gif)

> This is plumbing, not magic: a webhook goes out, a callback comes back. Its value is bringing
> **scheduled, web-connected agents** (daily scouts, desk bots…) into an interactive coding session.
> Treat everything a bot says as untrusted input. See [docs/SECURITY.md](docs/SECURITY.md).

## Try it in 10 seconds (no account, no tunnel)

```bash
git clone https://github.com/eyezackk/groude.git && cd groude
npm ci
node bin/groude.mjs demo --autoplay      # live HUD against a local mock bot; press q to quit
```

`groude demo` runs in a throwaway temp config on ports 8797/8798 and cleans up after itself.
`groude demo --cli` does a one-shot round trip instead.

## Install

```bash
./install.sh            # checks Node, installs deps, links the `groude` command, runs the tests
```

Or by hand: `npm ci && npm link` (if `npm link` needs root on your system, use `alias groude="node $PWD/bin/groude.mjs"` instead). Requires **Node 18.18+**. Optional: [Rex](https://superlogical.com/rex)
or tmux for panes, `tailscale` for a public URL, the `claude` CLI to use the tools from Claude Code.

## Quick start

![groude quick start: init, up, doctor, list, ask, status, down](docs/media/quickstart.gif)

```bash
groude init --mock        # or --live for your real Grok Bot (asks for webhook URL/key + public URL)
groude up --hud           # starts the bridge + HUD in panes
groude doctor --e2e       # checks config, server, public lockdown and a full round trip
groude register           # adds the MCP server to Claude Code (user scope)
```

Then in Claude Code: *"list my Grok Bots"*, *"ask the AI & Agents bot what's new"*.

## Commands

| Command | What it does |
|---|---|
| `groude init --mock\|--live` | Writes `~/.config/groude/env` (chmod 600). Tokens are generated; secrets are never printed. |
| `groude up [--hud] [--backend rex\|tmux\|bg]` | Starts the bridge. Auto-detects **Rex** (split pane), **tmux** (split pane) or falls back to background processes with logs. Won't start a second copy. |
| `groude down` | Stops exactly what `groude up` started (panes or pids). |
| `groude doctor [--e2e]` | Verifies Node, deps, config, permissions, distinct tokens, server health, **public endpoint lockdown** (401/403 checks through your tunnel) and Claude Code registration. |
| `groude register [--force]` / `unregister` | Adds/removes the `/mcp/claude` endpoint in Claude Code. |
| `groude list` · `read "<bot>"` · `ask "<bot>" <msg>` · `chat <msg>` | Same tools Claude Code gets, from your shell. |
| `groude status` · `hud` · `logs` | Live state, the HUD, and server logs (bg backend). |
| `groude demo [--autoplay] [--cli]` | Self-contained demo against the mock bot. |

Run several setups side by side with `GROUDE_HOME=~/.config/groude-work groude …`.

### Tools exposed to Claude Code (`/mcp/claude`)

`grokbot_list_bots` · `grokbot_read_chat` · `grokbot_ask_bot` · `grokbot_chat` · `grokbot_status`.
Calls wait for the bot's callback (default 60 s, `GROKBOT_TIMEOUT_MS`) and return the answer as the tool result.

## How it works

```mermaid
flowchart LR
  C["Claude Code or groude CLI"] -->|"MCP tool call"| S["groude server (port 8787)"]
  S -->|"POST webhook: request_id, reply_url, reply_bearer"| G["Grok Bot routine (cloud)"]
  G -->|"POST /reply + Bearer token"| F["Public HTTPS tunnel, e.g. Tailscale Funnel"]
  F --> S
  S -->|"tool result"| C
  S -.->|"append"| J[("inbox.jsonl")]
  H["HUD"] -->|"GET /status"| S
```

Your bot's side of the contract is in [docs/PROTOCOL.md](docs/PROTOCOL.md). In mock mode the
mock bot (`src/mock-bot.mjs`) plays that role locally, so everything works without a tunnel.

## Going live

1. `groude init --live`: paste your bot's webhook URL and key; accept the detected Tailscale host or give any public HTTPS URL.
2. Expose the port: `tailscale funnel --bg 8787` (enable Funnel in the Tailscale admin console first).
3. Make your bot routine follow [docs/PROTOCOL.md](docs/PROTOCOL.md).
4. `groude up --hud && groude doctor --e2e && groude register`.

## Custom bot list for the HUD

Put `bots.json` in `~/.config/groude/` (array of `{ "name", "group", "icon", "color", "role" }`).
Groups become HUD filters automatically. Without it, an example list is used.

## Repo layout

| Path | |
|---|---|
| `bin/groude.mjs` | The CLI |
| `src/server.mjs` | Bridge server (MCP endpoints, callback, status) |
| `src/tui.mjs` | HUD (flicker-free, groups → filters) |
| `src/mock-bot.mjs` | Local stand-in for a Grok Bot routine |
| `bridge/grokbot_bridge.py` | Optional dependency-free Python client |
| `test/` | `npm test`: round trip, security properties, CLI |
| `docs/tapes/` | VHS scripts for the GIFs (`npm run gifs`) |

## Status and caveats

- Tested on macOS with Node 22, using Rex, tmux and background backends. Linux should work but is untested; Windows is untested.
- CI (Ubuntu + macOS, Node 18/20/22) is ready in `docs/ci.yml.example`. Move it to `.github/workflows/ci.yml` to enable it (pushing workflow files needs a token with the `workflow` scope).
- `--allow-terminal` (bot → one scratch pane) is **Rex-only** and off by default. Read [docs/SECURITY.md](docs/SECURITY.md) before enabling it.
- Parts of `src/` were first drafted by an AI agent and then reviewed and hardened. Review it yourself before you give it real tokens.
- Unofficial; not affiliated with xAI, Anthropic, Cursor, Tailscale or Superlogical.

## License

[MIT](LICENSE)
