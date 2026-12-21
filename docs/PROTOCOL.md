# Protocol: what your Grok Bot routine must do

groude talks to any agent that can (1) receive an HTTPS webhook and (2) make an HTTPS POST back.
`src/mock-bot.mjs` is a complete reference implementation in ~100 lines.

## 1. groude → bot (webhook)

```http
POST <GROKBOT_WEBHOOK_URL>
Content-Type: application/json
Authorization: Bearer <GROKBOT_WEBHOOK_KEY>
X-Webhook-Signature: t=<unix>,v1=<hex HMAC-SHA256(key, "<unix>." + body)>
```

```json
{
  "request_id": "3f9c1a2b-7d4",
  "action": "list_bots | read_chat | ask_bot | chat",
  "bot": "AI & Agents",          // for read_chat / ask_bot / chat
  "message": "…",                // for ask_bot / chat
  "limit": 10,                   // for read_chat
  "reply_url": "https://<your-host>/reply",
  "reply_bearer": "<REX_MCP_TOKEN>"
}
```

Verify **either** the bearer key **or** the signature (both are sent). Respond `2xx` quickly
(e.g. `{"success": true}`) and do the work asynchronously.

## 2. bot → groude (callback)

```http
POST <reply_url>
Content-Type: application/json
Authorization: Bearer <reply_bearer>
```

```json
{ "request_id": "3f9c1a2b-7d4", "bot": "AI & Agents", "reply": "plain text answer", "status": "ok" }
```

- Send **exactly one** callback per `request_id`, carrying the **final** answer. The first callback
  with a matching id resolves the waiting tool call. An early "working on it…" ack with the same id
  would be returned to Claude *instead of* the answer (this happened in practice). If you want acks or
  follow-ups, give them another id (e.g. `<id>-ack`, `<id>-more`); they are logged to the inbox and shown in the HUD.
- `reply` is plain text. Keep it readable; it is shown verbatim in the HUD and in Claude Code.
- Do not choose a terminal pane. A `pane` field is accepted for compatibility but ignored.

## 3. Timeouts

groude waits `GROKBOT_TIMEOUT_MS` (default 60 s). After that the tool returns "timed out, still in
flight", and a late callback is still logged to the inbox and shown in the HUD.

## 4. Optional: bot → terminal (`/mcp/grokbot`)

Off unless the user runs `groude up --allow-terminal` (Rex only). It is a Streamable HTTP MCP endpoint at
`https://<host>/mcp/grokbot` with `Authorization: Bearer <GROKBOT_MCP_TOKEN>` (a different token from
`reply_bearer`). Tools: `rex_list_panes`, `rex_capture`, `rex_send`, `rex_reply`, `rex_inbox`. Every
pane argument must equal the one allow-listed scratch pane.
