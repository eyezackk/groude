/**
 * Mock Grok Bot: speaks the same protocol as a real Grok Bot routine so the whole bridge can be
 * tried, tested and recorded locally with no account, webhook or tunnel.
 *
 *   POST /webhook  { request_id, action, bot?, message?, limit?, reply_url, reply_bearer }
 *     -> 200 { success: true, runUuid }            (accepted, like the real webhook)
 *     -> later: POST reply_url  Authorization: Bearer <reply_bearer>
 *                { request_id, bot, reply, status: "ok" }
 *   GET  /health   -> { ok: true }
 */
import crypto from "node:crypto";
import http from "node:http";

import { BOT_REGISTRY } from "./server.mjs";

function cannedReply({ action, bot, message, limit }) {
  const name = bot || "Grok Bot";
  switch (action) {
    case "list_bots": {
      const groups = new Map();
      for (const b of BOT_REGISTRY) {
        if (!groups.has(b.group)) groups.set(b.group, []);
        groups.get(b.group).push(`- ${b.name} — ${b.role}`);
      }
      const body = [...groups].map(([g, lines]) => `${g}:\n${lines.join("\n")}`).join("\n");
      return `Your Grok Bots (${BOT_REGISTRY.length}, mock):\n${body}`;
    }
    case "read_chat": {
      const n = Math.max(1, Math.min(Number(limit) || 3, 5));
      const items = [
        `[${name}, 08:00] Daily run finished: 5 picks delivered (mock data).`,
        `[${name}, 08:01] Top pick: an open-source agent harness with model-managed context.`,
        `[${name}, 08:02] Also notable: a terminal dashboard pattern for multi-agent status.`,
        `[${name}, 12:30] Midday check: nothing new above the relevance bar.`,
        `[${name}, 17:45] Evening wrap: 2 follow-ups queued for tomorrow.`,
      ];
      return `Recent messages in "${name}" (mock):\n${items.slice(0, n).join("\n")}`;
    }
    case "ask_bot":
    case "chat":
      return `${name} (mock) received: "${String(message || "").slice(0, 200)}". In real mode the bot's answer arrives here.`;
    default:
      return `${name} (mock): unknown action "${action}".`;
  }
}

/**
 * @param {{ webhookKey?: string, minDelayMs?: number, maxDelayMs?: number, dropReplies?: boolean, log?: (m: string) => void }} opts
 */
export function createMockBot(opts = {}) {
  const webhookKey = (opts.webhookKey ?? process.env.GROKBOT_WEBHOOK_KEY ?? "").trim();
  const minDelay = opts.minDelayMs ?? Number(process.env.MOCK_MIN_DELAY_MS ?? 900);
  const maxDelay = Math.max(minDelay, opts.maxDelayMs ?? Number(process.env.MOCK_MAX_DELAY_MS ?? 2600));
  const log = opts.log ?? ((m) => console.log(`[mock-bot] ${m}`));
  const received = [];

  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true,"mock":true}\n');
      return;
    }
    if (req.method !== "POST" || req.url !== "/webhook") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (webhookKey && req.headers.authorization !== `Bearer ${webhookKey}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end('{"error":"Unauthorized"}\n');
      return;
    }
    let payload;
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    received.push(payload);
    const runUuid = crypto.randomUUID();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: true, runUuid, mock: true }) + "\n");
    log(`${payload.action} ${payload.bot ? `→ ${payload.bot} ` : ""}(#${payload.request_id})`);

    if (opts.dropReplies || !payload.reply_url) return;
    const delay = minDelay + Math.floor(Math.random() * (maxDelay - minDelay + 1));
    setTimeout(async () => {
      try {
        const r = await fetch(payload.reply_url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(payload.reply_bearer ? { Authorization: `Bearer ${payload.reply_bearer}` } : {}),
          },
          body: JSON.stringify({
            request_id: payload.request_id,
            bot: payload.bot || "Grok Bot",
            reply: cannedReply(payload),
            status: "ok",
          }),
        });
        log(`replied #${payload.request_id} → HTTP ${r.status}`);
      } catch (err) {
        log(`reply #${payload.request_id} failed: ${err?.message || err}`);
      }
    }, delay);
  });

  return {
    server,
    received,
    listen(port = Number(process.env.MOCK_PORT ?? 8788), host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve(server.address()));
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
