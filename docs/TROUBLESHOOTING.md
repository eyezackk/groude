# Troubleshooting

Start with `groude doctor --e2e`. It checks almost everything below.

| Symptom | Cause / fix |
|---|---|
| `server not reachable at http://127.0.0.1:8787` | Run `groude up`. With the bg backend, see `groude logs`; with Rex/tmux, look at the `groude-server` pane. |
| `demo ports 8797/8798 busy` | Something else is listening. `groude demo --port 9797`. |
| Tool call returns "timed out" | The bot didn't call back within 60 s. Check `doctor` public checks (is `GET /health` reachable through your tunnel?) and that the bot follows [PROTOCOL.md](PROTOCOL.md). Late replies still land in the inbox/HUD. |
| Claude gets "Delivered… will reply shortly" instead of the answer | Your bot sent an ack with the same `request_id`. Send one final callback per id ([PROTOCOL.md](PROTOCOL.md)). |
| `doctor`: public `/health` got no response | Tunnel not running or pointed at another port: `tailscale funnel --bg 8787`, `tailscale funnel status`. |
| `tailscale funnel` hangs | Funnel isn't enabled on the tailnet. Open the URL it prints (or enable HTTPS certificates + the `funnel` node attribute in the admin console). |
| `brew install --cask tailscale` fails: "a terminal is required to read the password" | The pkg installer needs sudo. Run it in a normal terminal, not through an agent. The cask is now `tailscale-app`. |
| Tools don't show up in Claude Code | `groude register`, then restart Claude Code or run `/mcp`. `groude doctor` shows whether it's registered. |
| `401` from `groude list` | The running server uses a different config than your shell. Same `GROUDE_HOME`? `groude down && groude up`. |
| Python client: `CERTIFICATE_VERIFY_FAILED` | python.org Python on macOS has no CA bundle: `export SSL_CERT_FILE=/etc/ssl/cert.pem`. |
| HUD looks garbled | Pane too narrow (< 60 cols). Widen or zoom it. |
| Rex scratch pane disappears | Panes started as `rex run … zsh -i` closed by themselves in testing; groude uses `rex split` (plain shell) instead. If it's gone, the bot's terminal tools fail closed. `groude down && groude up --allow-terminal`. |
| Bot's self-reported numbers are off ("32 bots" while listing 34) | Bots miscount. Verify against the actual list. |
