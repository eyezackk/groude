# Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `CERTIFICATE_VERIFY_FAILED` from the Python client | python.org Python on macOS has no CA bundle. `export SSL_CERT_FILE=/etc/ssl/cert.pem` (or run its "Install Certificates" command). |
| `brew install --cask tailscale` fails: "a terminal is required to read the password" | The pkg installer needs sudo. Run it in a real terminal, not through an agent. The cask is now `tailscale-app`. |
| `tailscale funnel` hangs | Funnel isn't enabled on the tailnet. Open the URL it prints (or enable HTTPS certs + the funnel attribute in the admin console). Then it proceeds. |
| Replies reach the inbox but not your pane: `block target "claude" not found` | The bot echoes back a pane *label* that doesn't exist, and the relay used it. Use the relay's/`REX_PANE` default pane (block IDs), and ignore remote pane names. |
| Scratch pane disappears | A pane started with `rex run ... zsh -i` closed on its own twice. A plain `rex split --label ...` shell stayed up. If it vanishes, the bot's `rex_send` fails closed; restart the server with the new pane ID. |
| HUD flickers | Don't clear the screen every frame. This repo redraws only on change, overwrites in place and wraps updates in synchronized output (`\x1b[?2026h/l`). |
| Reply count looks wrong (e.g. "32 bots" but 34 listed) | The bot's own self-report can be off. Verify against the real list. |
| Rex panes: `rex run` ignores `~/.zshrc` | Pass `--interactive`, or source your env file in the command. |
