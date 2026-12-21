#!/usr/bin/env node
/**
 * Bi-directional Streamable HTTP MCP server bridging Rex (superlogical.com/rex) / Claude Code
 * and Grok Bot, with live per-bot status tracking for the Rex CLI HUD (tui.mjs).
 *
 * Routes:
 *   GET  /health       -> { ok: true, pending_requests, uptime_s }
 *   GET  /status       -> Live per-bot thinking status + recent inbox (localhost open; Bearer remote)
 *   POST /action       -> Localhost-only async trigger for tui.mjs
 *   *    /mcp/claude   -> Stateless Streamable HTTP MCP for Claude Code (optional CLAUDE_MCP_TOKEN)
 *   *    /mcp/grokbot  -> Stateless Streamable HTTP MCP for Grok Bot (requires GROKBOT_MCP_TOKEN + REX_GROKBOT_ALLOWED_PANE)
 *   POST /reply        -> HTTP callback endpoint (requires REX_MCP_TOKEN when set)
 */

import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const execFileAsync = promisify(execFile);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

// Example registry used for the HUD. Override with a bots.json next to this file
// (array of { name, group, icon, color, role }); unknown bots are still tracked ad hoc.
const EXAMPLE_BOTS = [
  { name: "Grok Bot", group: "Primary", icon: "◉", color: "#22d3ee", role: "Primary router & assistant" },
  { name: "Morning Brief", group: "Daily", icon: "☀", color: "#f59e0b", role: "Daily markets & tech brief" },
  { name: "AI & Agents Scout", group: "Scouts", icon: "◈", color: "#34d399", role: "New AI tools & coding agents" },
  { name: "Dev Tools Scout", group: "Scouts", icon: "⌘", color: "#818cf8", role: "CLIs, TUIs & local-first apps" },
  { name: "Macro Desk", group: "Desk", icon: "◆", color: "#eab308", role: "Rates, FX & central banks" },
  { name: "Risk Desk", group: "Desk", icon: "△", color: "#f87171", role: "Drawdown & exposure checks" },
  { name: "Screener", group: "Desk", icon: "◇", color: "#38bdf8", role: "Catalyst & factor screens" },
  { name: "Ideas: Wildcard", group: "Ideas", icon: "▹", color: "#f472b6", role: "Unconstrained ideas" },
];
function loadBotRegistry() {
  try {
    const file = process.env.GROUDE_BOTS || new URL("./bots.json", import.meta.url);
    const raw = readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length) return parsed;
  } catch {}
  return EXAMPLE_BOTS;
}
export const BOT_REGISTRY = loadBotRegistry();

function timingSafeBearerMatch(authHeader, expectedToken) {
  if (!expectedToken) return false;
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const provided = authHeader.slice("Bearer ".length).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isLocalhostRequest(req) {
  if (req.headers["x-forwarded-for"] || req.headers["forwarded"]) {
    return false;
  }
  const remote = req.socket?.remoteAddress || "";
  return remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
}

function signStripeStyle(secret, rawBody) {
  const ts = Math.floor(Date.now() / 1000).toString();
  const hmac = crypto.createHmac("sha256", secret);
  hmac.update(`${ts}.`);
  hmac.update(rawBody);
  return `t=${ts},v1=${hmac.digest("hex")}`;
}

function sendJson(res, statusCode, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload) + "\n";
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error("Request body too large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("Invalid JSON body");
    err.statusCode = 400;
    throw err;
  }
}

async function runRexCommand(args, { rexBin = "rex", timeoutMs = 15000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(rexBin, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env: process.env,
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return {
        ok: false,
        code: "ENOENT",
        error: `'${rexBin}' CLI not found in PATH. Install Rex (superlogical.com/rex) or set REX_BIN.`,
        stdout: "",
        stderr: "",
      };
    }
    return {
      ok: false,
      code: err?.code ?? "EXEC_ERROR",
      error: err?.message ?? String(err),
      stdout: err?.stdout ?? "",
      stderr: err?.stderr ?? "",
    };
  }
}

export function createBridgeServer(overrides = {}) {
  const config = {
    host: overrides.host ?? process.env.HOST ?? "127.0.0.1",
    port: overrides.port ?? Number(process.env.PORT ?? 8787),
    grokbotWebhookUrl: (overrides.grokbotWebhookUrl ?? process.env.GROKBOT_WEBHOOK_URL ?? "").trim(),
    grokbotWebhookKey: (overrides.grokbotWebhookKey ?? process.env.GROKBOT_WEBHOOK_KEY ?? "").trim(),
    grokbotTimeoutMs: Number(overrides.grokbotTimeoutMs ?? process.env.GROKBOT_TIMEOUT_MS ?? 60000),
    rexMcpToken: (overrides.rexMcpToken ?? process.env.REX_MCP_TOKEN ?? "").trim(),
    grokbotMcpToken: (overrides.grokbotMcpToken ?? process.env.GROKBOT_MCP_TOKEN ?? "").trim(),
    allowedPane: (overrides.allowedPane ?? process.env.REX_GROKBOT_ALLOWED_PANE ?? "").trim(),
    claudeMcpToken: (overrides.claudeMcpToken ?? process.env.CLAUDE_MCP_TOKEN ?? "").trim(),
    rexPublicUrl: (overrides.rexPublicUrl ?? process.env.REX_PUBLIC_URL ?? "").trim(),
    rexReplyUrl: (overrides.rexReplyUrl ?? process.env.REX_REPLY_URL ?? "").trim(),
    defaultPane: (overrides.defaultPane ?? process.env.REX_PANE ?? "").trim(),
    rexAllowRun: (overrides.rexAllowRun ?? process.env.REX_ALLOW_RUN ?? "0") === "1" || overrides.rexAllowRun === true,
    rexBin: (overrides.rexBin ?? process.env.REX_BIN ?? "rex").trim(),
    inboxPath: overrides.inboxPath ?? process.env.REX_INBOX_PATH ?? path.join(os.homedir(), ".rex-grokbot-inbox.jsonl"),
    enableAsyncPaneInject: overrides.enableAsyncPaneInject ?? (process.env.REX_ASYNC_INJECT === "1"), // opt-in
  };

  const startedAtMs = Date.now();
  /** @type {Map<string, { resolve: (val: any) => void, timer: NodeJS.Timeout, action: string, bot: string, createdAt: number }>} */
  const pendingRequests = new Map();

  // Initialize live per-bot state map preserving registry order
  /** @type {Map<string, any>} */
  const botStates = new Map();
  for (const meta of BOT_REGISTRY) {
    botStates.set(meta.name, {
      ...meta,
      status: "idle",
      current_action: null,
      request_id: null,
      started_at: null,
      last_reply_at: null,
      last_reply_preview: null,
      reply_count: 0,
    });
  }

  function resolveBotState(botName) {
    const target = (botName || "Grok Bot").trim();
    if (botStates.has(target)) return botStates.get(target);
    const lower = target.toLowerCase();
    for (const state of botStates.values()) {
      if (state.name.toLowerCase() === lower) return state;
    }
    const adHoc = {
      name: target,
      group: "Utility",
      icon: "○",
      color: "#a1a1aa",
      role: "Grok Bot",
      status: "idle",
      current_action: null,
      request_id: null,
      started_at: null,
      last_reply_at: null,
      last_reply_preview: null,
      reply_count: 0,
    };
    botStates.set(target, adHoc);
    return adHoc;
  }

  function markBotThinking(botName, { action, request_id }) {
    const state = resolveBotState(botName);
    state.status = "thinking";
    state.current_action = action;
    state.request_id = request_id;
    state.started_at = new Date().toISOString();
    return state;
  }

  function markBotReplied(botName, { reply, request_id, received_at }) {
    const state = resolveBotState(botName);
    const preview = typeof reply === "string"
      ? reply.replace(/\s+/g, " ").trim().slice(0, 140)
      : JSON.stringify(reply).slice(0, 140);
    state.status = "replied";
    if (!request_id || state.request_id === request_id) {
      state.current_action = null;
      state.request_id = null;
      state.started_at = null;
    }
    state.last_reply_at = received_at || new Date().toISOString();
    state.last_reply_preview = preview;
    state.reply_count = (state.reply_count || 0) + 1;
    return state;
  }

  function markBotFinishedNonReply(botName, { request_id, nextStatus = "error" }) {
    const state = resolveBotState(botName);
    if (state.request_id === request_id) {
      state.status = nextStatus;
      state.current_action = null;
      state.request_id = null;
      state.started_at = null;
    }
    return state;
  }

  function getReplyUrl() {
    if (config.rexReplyUrl) return config.rexReplyUrl;
    if (config.rexPublicUrl) {
      return `${config.rexPublicUrl.replace(/\/+$/, "")}/reply`;
    }
    return "";
  }

  async function appendInbox(entry) {
    const dir = path.dirname(config.inboxPath);
    await fs.mkdir(dir, { recursive: true });
    await fs.appendFile(config.inboxPath, JSON.stringify(entry) + "\n", "utf8");
  }

  async function readInbox(limit = 20) {
    const clamped = Math.max(1, Math.min(100, Number(limit) || 20));
    try {
      const raw = await fs.readFile(config.inboxPath, "utf8");
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const slice = lines.slice(-clamped);
      return slice.map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return { raw: line };
        }
      });
    } catch (err) {
      if (err && err.code === "ENOENT") return [];
      throw err;
    }
  }

  async function getStatusSnapshot({ bot, inboxLimit = 25 } = {}) {
    const allBots = Array.from(botStates.values());
    const thinkingBots = allBots.filter((b) => b.status === "thinking").map((b) => b.name);
    const recentInbox = await readInbox(inboxLimit);

    if (bot) {
      const needle = bot.trim().toLowerCase();
      const matched = allBots.filter((b) => b.name.toLowerCase() === needle || b.name.toLowerCase().includes(needle));
      const filteredInbox = recentInbox.filter((e) => (e.bot || "").toLowerCase().includes(needle));
      return {
        ok: true,
        uptime_s: Math.floor((Date.now() - startedAtMs) / 1000),
        public_url: config.rexPublicUrl || null,
        pending_count: pendingRequests.size,
        thinking_bots: thinkingBots,
        bots: matched,
        recent_inbox: filteredInbox,
      };
    }

    return {
      ok: true,
      uptime_s: Math.floor((Date.now() - startedAtMs) / 1000),
      public_url: config.rexPublicUrl || null,
      pending_count: pendingRequests.size,
      thinking_bots: thinkingBots,
      bots: allBots,
      recent_inbox: recentInbox,
    };
  }

  async function handleIncomingReply({ request_id, bot = "Grok Bot", reply = "", pane } = {}) {
    const receivedAt = new Date().toISOString();
    let targetBot = bot || "Grok Bot";
    let resolvedPending = false;

    if (request_id && pendingRequests.has(request_id)) {
      const pending = pendingRequests.get(request_id);
      pendingRequests.delete(request_id);
      clearTimeout(pending.timer);
      if (pending.bot && (!bot || bot === "Grok Bot")) {
        targetBot = pending.bot;
      }
      const entry = {
        request_id,
        bot: targetBot,
        reply: typeof reply === "string" ? reply : JSON.stringify(reply),
        pane: pane || null,
        received_at: receivedAt,
      };
      try {
        await appendInbox(entry);
      } catch (err) {
        console.error("[rex-grokbot-mcp] Failed to write inbox:", err?.message || err);
      }
      markBotReplied(targetBot, { reply: entry.reply, request_id, received_at: receivedAt });
      pending.resolve(entry);
      resolvedPending = true;

      return {
        ok: true,
        resolved_pending: resolvedPending,
        injected_pane: null,
        inbox_path: config.inboxPath,
      };
    }

    const entry = {
      request_id: request_id || null,
      bot: targetBot,
      reply: typeof reply === "string" ? reply : JSON.stringify(reply),
      pane: pane || null,
      received_at: receivedAt,
    };

    try {
      await appendInbox(entry);
    } catch (err) {
      console.error("[rex-grokbot-mcp] Failed to write inbox:", err?.message || err);
    }
    markBotReplied(targetBot, { reply: entry.reply, request_id, received_at: receivedAt });

    let injectedPane = null;
    if (config.enableAsyncPaneInject && entry.reply.trim()) {
      // Hardening: ignore any remote-supplied pane; always inject into the configured default pane.
      const targetPane = (config.defaultPane || "").trim();
      if (targetPane) {
        const formatted = `\n[Grok Bot / ${entry.bot}]: ${entry.reply.trim()}\n`;
        const res = await runRexCommand(["send", "-b", targetPane, formatted], { rexBin: config.rexBin });
        if (res.ok) {
          injectedPane = targetPane;
        }
      }
    }

    return {
      ok: true,
      resolved_pending: resolvedPending,
      injected_pane: injectedPane,
      inbox_path: config.inboxPath,
    };
  }

  /**
   * Starts a webhook request + registers pending promise + sets bot status to "thinking".
   * Returns immediately once the webhook POST succeeds (or fails) with { ok, request_id, bot, action, replyPromise }.
   */
  async function dispatchGrokbotAction({ action, bot, limit, message, pane }) {
    const targetBot = (bot || "Grok Bot").trim();
    if (!config.grokbotWebhookUrl) {
      return {
        ok: false,
        error: "GROKBOT_WEBHOOK_URL is not configured on the MCP server. Set GROKBOT_WEBHOOK_URL (and GROKBOT_WEBHOOK_KEY) in the environment.",
      };
    }

    const requestId = crypto.randomUUID().slice(0, 12);
    const replyUrl = getReplyUrl();
    const payload = {
      request_id: requestId,
      action,
      pane: pane || config.defaultPane,
    };
    if (bot !== undefined) payload.bot = bot;
    if (limit !== undefined) payload.limit = limit;
    if (message !== undefined) payload.message = message;
    if (replyUrl) payload.reply_url = replyUrl;
    if (config.rexMcpToken) payload.reply_bearer = config.rexMcpToken;

    const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
    const headers = {
      "Content-Type": "application/json",
      "User-Agent": "rex-grokbot-mcp/1.0",
    };
    if (config.grokbotWebhookKey) {
      headers["Authorization"] = `Bearer ${config.grokbotWebhookKey}`;
      headers["X-Webhook-Signature"] = signStripeStyle(config.grokbotWebhookKey, rawBody);
    }

    let resolveReply;
    const replyPromise = new Promise((resolve) => {
      resolveReply = resolve;
    });

    const timeoutMs = Number.isFinite(config.grokbotTimeoutMs) && config.grokbotTimeoutMs > 0
      ? config.grokbotTimeoutMs
      : 60000;

    const timer = setTimeout(() => {
      if (pendingRequests.has(requestId)) {
        pendingRequests.delete(requestId);
        markBotFinishedNonReply(targetBot, { request_id: requestId, nextStatus: "idle" });
        resolveReply({ timedOut: true });
      }
    }, timeoutMs);

    pendingRequests.set(requestId, {
      resolve: resolveReply,
      timer,
      action,
      bot: targetBot,
      createdAt: Date.now(),
    });
    markBotThinking(targetBot, { action, request_id: requestId });

    try {
      const resp = await fetch(config.grokbotWebhookUrl, {
        method: "POST",
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(20000),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        const pending = pendingRequests.get(requestId);
        if (pending) {
          pendingRequests.delete(requestId);
          clearTimeout(pending.timer);
        }
        markBotFinishedNonReply(targetBot, { request_id: requestId, nextStatus: "error" });
        return {
          ok: false,
          request_id: requestId,
          bot: targetBot,
          action,
          error: `Grok Bot webhook returned HTTP ${resp.status} for request_id=${requestId}: ${text.slice(0, 500)}`,
        };
      }
    } catch (err) {
      const pending = pendingRequests.get(requestId);
      if (pending) {
        pendingRequests.delete(requestId);
        clearTimeout(pending.timer);
      }
      markBotFinishedNonReply(targetBot, { request_id: requestId, nextStatus: "error" });
      return {
        ok: false,
        request_id: requestId,
        bot: targetBot,
        action,
        error: `Failed to POST to Grok Bot webhook (request_id=${requestId}): ${err?.message || String(err)}`,
      };
    }

    return {
      ok: true,
      request_id: requestId,
      bot: targetBot,
      action,
      timeoutMs,
      replyPromise,
    };
  }

  async function callGrokbotWebhook(params) {
    const dispatched = await dispatchGrokbotAction(params);
    if (!dispatched.ok) {
      return {
        isError: true,
        content: [{ type: "text", text: dispatched.error }],
      };
    }

    const result = await dispatched.replyPromise;
    if (result && result.timedOut) {
      return {
        content: [
          {
            type: "text",
            text: `Request ${dispatched.request_id} (${dispatched.action}) timed out after ${Math.round(dispatched.timeoutMs / 1000)}s while waiting for Grok Bot's reply. The request is still in flight; when Grok Bot finishes, the reply will be logged to ${config.inboxPath} (and injected into Rex if configured).`,
          },
        ],
      };
    }

    const replyText = result?.reply ?? "";
    const botLabel = result?.bot ? `[${result.bot}]\n` : "";
    return {
      content: [
        {
          type: "text",
          text: replyText ? `${botLabel}${replyText}` : `(Empty reply from ${result?.bot || "Grok Bot"} for request_id=${dispatched.request_id})`,
        },
      ],
    };
  }

  function createClaudeMcpServer() {
    const mcp = new McpServer({
      name: "rex-grokbot-claude",
      version: "1.1.0",
    });

    mcp.tool(
      "grokbot_list_bots",
      "List all of the user's Grok Bots via the Grok Bot bridge.",
      {},
      async () => callGrokbotWebhook({ action: "list_bots" })
    );

    mcp.tool(
      "grokbot_read_chat",
      "Read the most recent messages from a specific Grok Bot's chat.",
      {
        bot: z.string().min(1).describe("Name or ID of the Grok Bot (e.g. 'UI & Components', 'Morning Podcasts')"),
        limit: z.number().int().min(1).max(30).default(10).describe("Number of recent messages to return (1-30, default 10)"),
      },
      async ({ bot, limit }) => callGrokbotWebhook({ action: "read_chat", bot, limit })
    );

    mcp.tool(
      "grokbot_ask_bot",
      "Ask a specific Grok Bot a question and wait synchronously for its reply.",
      {
        bot: z.string().min(1).describe("Name or ID of the Grok Bot"),
        message: z.string().min(1).describe("Question or message to send to that bot"),
      },
      async ({ bot, message }) => callGrokbotWebhook({ action: "ask_bot", bot, message })
    );

    mcp.tool(
      "grokbot_chat",
      "Chat directly with the primary Grok Bot and wait synchronously for its reply.",
      {
        message: z.string().min(1).describe("Message to send to primary Grok Bot"),
      },
      async ({ message }) => callGrokbotWebhook({ action: "chat", bot: "Grok Bot", message })
    );

    mcp.tool(
      "grokbot_status",
      "Inspect live per-bot status (idle, thinking, replied, error), any in-flight requests, and recent inbox replies.",
      {
        bot: z.string().optional().describe("Optional bot name filter (case-insensitive substring match)"),
      },
      async ({ bot }) => {
        const snapshot = await getStatusSnapshot({ bot, inboxLimit: 15 });
        return {
          content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }],
        };
      }
    );

    return mcp;
  }

  function createGrokbotMcpServer() {
    const mcp = new McpServer({
      name: "rex-grokbot-rex",
      version: "1.1.0",
    });

    mcp.tool(
      "rex_list_panes",
      "List active Rex terminal panes on the user's Mac.",
      {},
      async () => ({
        // Hardening: do not reveal the user's other sessions/panes; only the allow-listed scratch pane.
        content: [{ type: "text", text: `Only this pane is accessible to you: ${config.allowedPane}` }],
      })
    );

    mcp.tool(
      "rex_capture",
      "Capture recent terminal output from a Rex pane.",
      {
        pane: z.string().min(1).describe("Rex pane label or ID (e.g. 'claude', 'grokbot-hud')"),
        lines: z.number().int().min(1).max(2000).default(80).describe("Number of trailing lines to return (default 80)"),
      },
      async ({ pane, lines }) => {
        if (pane !== config.allowedPane) {
          return { isError: true, content: [{ type: "text", text: `rex_capture denied: only pane ${config.allowedPane} is allowed.` }] };
        }
        const res = await runRexCommand(["capture", "-b", pane], { rexBin: config.rexBin });
        if (!res.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: `rex_capture failed: ${res.error}${res.stderr ? `\n${res.stderr}` : ""}` }],
          };
        }
        const allLines = res.stdout.split(/\r?\n/);
        const tail = allLines.slice(-lines).join("\n");
        return {
          content: [{ type: "text", text: tail }],
        };
      }
    );

    mcp.tool(
      "rex_send",
      "Send text (and optional Enter newline) to a Rex pane.",
      {
        pane: z.string().min(1).describe("Rex pane label or ID"),
        text: z.string().describe("Text to send to the pane"),
        enter: z.boolean().default(true).describe("Append newline to submit (default true)"),
      },
      async ({ pane, text, enter }) => {
        if (pane !== config.allowedPane) {
          return { isError: true, content: [{ type: "text", text: `rex_send denied: only pane ${config.allowedPane} is allowed.` }] };
        }
        const payload = enter && !text.endsWith("\n") ? `${text}\n` : text;
        const res = await runRexCommand(["send", "-b", pane, payload], { rexBin: config.rexBin });
        if (!res.ok) {
          return {
            isError: true,
            content: [{ type: "text", text: `rex_send failed: ${res.error}${res.stderr ? `\n${res.stderr}` : ""}` }],
          };
        }
        return {
          content: [{ type: "text", text: `Sent ${payload.length} chars to Rex pane '${pane}'.` }],
        };
      }
    );

    mcp.tool(
      "rex_reply",
      "Deliver a reply back to Claude Code (resolves any pending synchronous grokbot_* call with matching request_id, updates live bot status, logs to inbox, and optionally injects into a Rex pane on async push).",
      {
        request_id: z.string().optional().describe("Pending request_id from Claude Code, if replying to a specific request"),
        bot: z.string().default("Grok Bot").describe("Name of the Grok Bot sending the reply"),
        reply: z.string().describe("Reply text"),
        pane: z.string().optional().describe("Optional Rex pane label to inject into if request_id is not pending"),
      },
      async ({ request_id, bot, reply, pane }) => {
        const outcome = await handleIncomingReply({ request_id, bot, reply, pane });
        return {
          content: [{ type: "text", text: JSON.stringify(outcome) }],
        };
      }
    );

    mcp.tool(
      "rex_inbox",
      "Read recent entries from ~/.rex-grokbot-inbox.jsonl.",
      {
        limit: z.number().int().min(1).max(100).default(10).describe("Number of recent inbox entries to return (default 10)"),
      },
      async ({ limit }) => {
        const entries = await readInbox(limit);
        return {
          content: [{ type: "text", text: JSON.stringify(entries, null, 2) }],
        };
      }
    );

    if (config.rexAllowRun) {
      mcp.tool(
        "rex_run",
        "Start a new command in a Rex pane (enabled only when REX_ALLOW_RUN=1).",
        {
          label: z.string().optional().describe("Optional pane label"),
          command: z.string().min(1).describe("Command to run in the new Rex pane"),
          split: z.enum(["right", "down", "left", "up"]).optional().describe("Optional split direction"),
        },
        async ({ label, command, split }) => {
          const args = ["run"];
          if (label) args.push("--label", label);
          if (split) args.push("--split", split);
          args.push("--", command);
          const res = await runRexCommand(args, { rexBin: config.rexBin });
          if (!res.ok) {
            return {
              isError: true,
              content: [{ type: "text", text: `rex_run failed: ${res.error}${res.stderr ? `\n${res.stderr}` : ""}` }],
            };
          }
          return {
            content: [{ type: "text", text: res.stdout.trim() || `Started Rex pane${label ? ` '${label}'` : ""}.` }],
          };
        }
      );
    }

    return mcp;
  }

  async function handleStatelessMcp(req, res, buildServer) {
    let parsedBody;
    if (req.method === "POST") {
      try {
        parsedBody = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, {
          jsonrpc: "2.0",
          error: { code: -32700, message: err.message || "Parse error" },
          id: null,
        });
        return;
      }
    }

    const mcpServer = buildServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      console.error("[rex-grokbot-mcp] MCP request error:", err);
      sendJson(res, 500, {
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    if (pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        pending_requests: pendingRequests.size,
        uptime_s: Math.floor((Date.now() - startedAtMs) / 1000),
      });
      return;
    }

    if (pathname === "/status" && req.method === "GET") {
      if (!isLocalhostRequest(req)) {
        if (!config.rexMcpToken || !timingSafeBearerMatch(req.headers.authorization, config.rexMcpToken)) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }
      }
      const botParam = url.searchParams.get("bot") || undefined;
      const snapshot = await getStatusSnapshot({ bot: botParam });
      sendJson(res, 200, snapshot);
      return;
    }

    if (pathname === "/action" && req.method === "POST") {
      if (!isLocalhostRequest(req)) {
        sendJson(res, 403, { error: "Forbidden: /action is localhost-only" });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message || "Invalid JSON" });
        return;
      }
      if (!body || typeof body !== "object") {
        sendJson(res, 400, { error: "Expected JSON object body" });
        return;
      }
      const allowed = new Set(["list_bots", "read_chat", "ask_bot", "chat"]);
      if (!allowed.has(body.action)) {
        sendJson(res, 400, { error: "action must be one of list_bots, read_chat, ask_bot, chat" });
        return;
      }
      const dispatched = await dispatchGrokbotAction({
        action: body.action,
        bot: body.bot,
        limit: body.limit,
        message: body.message,
        pane: body.pane,
      });
      if (!dispatched.ok) {
        sendJson(res, 502, { ok: false, error: dispatched.error, request_id: dispatched.request_id || null });
        return;
      }
      // Keep replyPromise observed so unhandled rejections can never occur
      dispatched.replyPromise.catch(() => {});
      sendJson(res, 202, {
        ok: true,
        request_id: dispatched.request_id,
        bot: dispatched.bot,
        action: dispatched.action,
      });
      return;
    }

    if (pathname === "/mcp/claude") {
      if (config.claudeMcpToken && !timingSafeBearerMatch(req.headers.authorization, config.claudeMcpToken)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      await handleStatelessMcp(req, res, createClaudeMcpServer);
      return;
    }

    if (pathname === "/mcp/grokbot") {
      // Separate token from the /reply callback token, and a mandatory pane allow-list.
      if (!config.grokbotMcpToken || !config.allowedPane || !timingSafeBearerMatch(req.headers.authorization, config.grokbotMcpToken)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      await handleStatelessMcp(req, res, createGrokbotMcpServer);
      return;
    }

    if (pathname === "/reply" && req.method === "POST") {
      if (config.rexMcpToken && !timingSafeBearerMatch(req.headers.authorization, config.rexMcpToken)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { error: err.message || "Invalid JSON" });
        return;
      }
      if (!body || typeof body !== "object") {
        sendJson(res, 400, { error: "Expected JSON object body" });
        return;
      }
      const outcome = await handleIncomingReply(body);
      sendJson(res, 200, outcome);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  function clearPending() {
    for (const [, pending] of pendingRequests) {
      clearTimeout(pending.timer);
    }
    pendingRequests.clear();
  }

  return {
    config,
    httpServer,
    pendingRequests,
    botStates,
    listen(port = config.port, host = config.host) {
      return new Promise((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(port, host, () => {
          httpServer.off("error", reject);
          resolve(httpServer.address());
        });
      });
    },
    close() {
      clearPending();
      return new Promise((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const bridge = createBridgeServer();
  if (!bridge.config.rexMcpToken) {
    console.warn(
      "[rex-grokbot-mcp] WARNING: REX_MCP_TOKEN is not set! /reply is unauthenticated until REX_MCP_TOKEN is configured."
    );
  }
  bridge
    .listen()
    .then((addr) => {
      const host = typeof addr === "object" && addr ? addr.address : bridge.config.host;
      const port = typeof addr === "object" && addr ? addr.port : bridge.config.port;
      console.log(`[rex-grokbot-mcp] Listening on http://${host}:${port}`);
      console.log(`  GET  /health`);
      console.log(`  GET  /status       (live bot HUD feed)`);
      console.log(`  POST /action       (localhost TUI trigger)`);
      console.log(`  POST /mcp/claude   (auth: ${bridge.config.claudeMcpToken ? "Bearer CLAUDE_MCP_TOKEN" : "open on localhost"})`);
      console.log(`  POST /mcp/grokbot  (auth: Bearer GROKBOT_MCP_TOKEN, allow-listed pane only, rex_run: ${bridge.config.rexAllowRun ? "ENABLED" : "disabled"})`);
      console.log(`  POST /reply        (inbox: ${bridge.config.inboxPath})`);
    })
    .catch((err) => {
      console.error("[rex-grokbot-mcp] Failed to start:", err);
      process.exit(1);
    });

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      bridge.close().finally(() => process.exit(0));
    });
  }
}
