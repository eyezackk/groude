// End-to-end tests: real bridge server + mock Grok Bot on ephemeral ports. No network, no Rex needed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { createMockBot } from "../src/mock-bot.mjs";
import { BOT_REGISTRY, createBridgeServer } from "../src/server.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "groude-test-"));
const TOKENS = { reply: "r".repeat(48), claude: "c".repeat(48), terminal: "t".repeat(48), webhook: "w".repeat(48) };

let bridge, mock, base;

async function mcp(route, tool, args = {}, token = TOKENS.claude, extraHeaders = {}) {
  const r = await fetch(`${base}${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}
const textOf = (res) => res.body.result.content.map((p) => p.text).join("\n");

before(async () => {
  mock = createMockBot({ webhookKey: TOKENS.webhook, minDelayMs: 50, maxDelayMs: 150, log: () => {} });
  const m = await mock.listen(0);
  bridge = createBridgeServer({
    port: 0,
    grokbotWebhookUrl: `http://127.0.0.1:${m.port}/webhook`,
    grokbotWebhookKey: TOKENS.webhook,
    rexMcpToken: TOKENS.reply,
    claudeMcpToken: TOKENS.claude,
    grokbotMcpToken: TOKENS.terminal,
    allowedPane: "block:allowed",
    grokbotTimeoutMs: 3000,
    inboxPath: path.join(tmp, "inbox.jsonl"),
    enableAsyncPaneInject: false,
  });
  const a = await bridge.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${a.port}`;
  bridge.config.rexPublicUrl = base; // reply_url the mock calls back
});

after(async () => {
  await bridge?.close();
  await mock?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("round trip through the mock bot", () => {
  test("list_bots returns every registered bot", async () => {
    const res = await mcp("/mcp/claude", "grokbot_list_bots");
    assert.equal(res.status, 200);
    const text = textOf(res);
    for (const b of BOT_REGISTRY) assert.match(text, new RegExp(b.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  test("ask_bot gets the bot's reply synchronously", async () => {
    const res = await mcp("/mcp/claude", "grokbot_ask_bot", { bot: "Risk Desk", message: "ping-123" });
    assert.match(textOf(res), /Risk Desk/);
    assert.match(textOf(res), /ping-123/);
  });

  test("replies are logged to the inbox", async () => {
    const lines = fs.readFileSync(path.join(tmp, "inbox.jsonl"), "utf8").trim().split("\n");
    assert.ok(lines.length >= 2);
    assert.ok(lines.some((l) => JSON.parse(l).reply.includes("ping-123")));
  });

  test("status shows the bot as replied", async () => {
    const r = await fetch(`${base}/status?bot=Risk Desk`);
    const s = await r.json();
    assert.equal(s.bots[0].status, "replied");
  });

  test("the webhook receives the reply bearer and reply url", async () => {
    const last = mock.received.at(-1);
    assert.equal(last.reply_bearer, TOKENS.reply);
    assert.equal(last.reply_url, `${base}/reply`);
  });
});

describe("security", () => {
  test("/mcp/claude rejects a missing or wrong token", async () => {
    assert.equal((await mcp("/mcp/claude", "grokbot_list_bots", {}, "")).status, 401);
    assert.equal((await mcp("/mcp/claude", "grokbot_list_bots", {}, "nope")).status, 401);
  });

  test("/reply rejects a missing token", async () => {
    const r = await fetch(`${base}/reply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"reply":"x"}' });
    assert.equal(r.status, 401);
  });

  test("/mcp/grokbot does not accept the reply token (separate tokens)", async () => {
    assert.equal((await mcp("/mcp/grokbot", "rex_inbox", {}, TOKENS.reply)).status, 401);
  });

  test("bot terminal tools are limited to the allow-listed pane", async () => {
    const send = await mcp("/mcp/grokbot", "rex_send", { pane: "block:other", text: "rm -rf ~" }, TOKENS.terminal);
    assert.equal(send.body.result.isError, true);
    assert.match(textOf(send), /denied/);
    const cap = await mcp("/mcp/grokbot", "rex_capture", { pane: "claude" }, TOKENS.terminal);
    assert.match(textOf(cap), /denied/);
  });

  test("rex_run is not exposed by default", async () => {
    const r = await fetch(`${base}/mcp/grokbot`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${TOKENS.terminal}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const names = (await r.json()).result.tools.map((t) => t.name);
    assert.ok(!names.includes("rex_run"));
  });

  test("proxied (public) requests cannot use /action or read /status", async () => {
    const proxied = { "X-Forwarded-For": "203.0.113.7", "Content-Type": "application/json" };
    const a = await fetch(`${base}/action`, { method: "POST", headers: proxied, body: '{"action":"list_bots"}' });
    assert.equal(a.status, 403);
    const s = await fetch(`${base}/status`, { headers: proxied });
    assert.equal(s.status, 401);
  });
});

test("a bot that never replies times out cleanly", async () => {
  const silent = createMockBot({ dropReplies: true, log: () => {} });
  const sm = await silent.listen(0);
  const b2 = createBridgeServer({
    port: 0,
    grokbotWebhookUrl: `http://127.0.0.1:${sm.port}/webhook`,
    rexMcpToken: "x".repeat(48),
    grokbotTimeoutMs: 300,
    inboxPath: path.join(tmp, "inbox2.jsonl"),
  });
  const a = await b2.listen(0, "127.0.0.1");
  const r = await fetch(`http://127.0.0.1:${a.port}/mcp/claude`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "grokbot_chat", arguments: { message: "hi" } } }),
  });
  const body = await r.json();
  assert.match(body.result.content[0].text, /timed out/);
  await b2.close();
  await silent.close();
});
