#!/usr/bin/env node
/**
 * groude: one CLI for the Claude Code <-> Grok Bot bridge.
 *
 *   groude init [--mock|--live]     create ~/.config/groude/env (tokens generated, secrets never printed)
 *   groude up [--hud] [--allow-terminal] [--backend rex|tmux|bg]
 *   groude down | status | logs | doctor [--e2e]
 *   groude register [--force] | unregister
 *   groude list | read <bot> [--limit n] | ask <bot> <message...> | chat <message...>
 *   groude hud | serve | demo [--autoplay] [--cli]
 *
 * Config lives in $GROUDE_HOME (default ~/.config/groude). Run `groude help` for details.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "groude.mjs");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

// ---------- output helpers ----------
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c("2");
const bold = c("1");
const cyan = c("36");
const green = c("32");
const red = c("31");
const yellow = c("33");
const ok = (m) => console.log(`${green("✓")} ${m}`);
const bad = (m) => console.log(`${red("✗")} ${m}`);
const warn = (m) => console.log(`${yellow("!")} ${m}`);
const info = (m) => console.log(`${cyan("›")} ${m}`);
function die(msg, code = 1) {
  console.error(`${red("error:")} ${msg}`);
  process.exit(code);
}

// ---------- paths & config ----------
function home() {
  return process.env.GROUDE_HOME || path.join(os.homedir(), ".config", "groude");
}
const envFile = () => path.join(home(), "env");
const stateFile = () => path.join(home(), "state.json");
const logDir = () => path.join(home(), "logs");

const SECRET_KEYS = new Set(["GROKBOT_WEBHOOK_KEY", "REX_MCP_TOKEN", "CLAUDE_MCP_TOKEN", "GROKBOT_MCP_TOKEN"]);
const ENV_ORDER = [
  "GROUDE_MODE",
  "GROKBOT_WEBHOOK_URL",
  "GROKBOT_WEBHOOK_KEY",
  "REX_PUBLIC_URL",
  "PORT",
  "MOCK_PORT",
  "REX_MCP_TOKEN",
  "CLAUDE_MCP_TOKEN",
  "GROKBOT_MCP_TOKEN",
  "REX_INBOX_PATH",
  "MCP_NAME",
];

export function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (v.startsWith('"')) {
      const end = v.indexOf('"', 1);
      v = end > 0 ? v.slice(1, end) : v.slice(1);
    } else if (v.startsWith("'")) {
      const end = v.indexOf("'", 1);
      v = end > 0 ? v.slice(1, end) : v.slice(1);
    } else {
      v = v.split(/\s+#/)[0].trim();
    }
    out[m[1]] = v;
  }
  return out;
}

function readEnvFile() {
  try {
    return parseEnv(fs.readFileSync(envFile(), "utf8"));
  } catch {
    return null;
  }
}

function writeEnvFile(cfg) {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  const keys = [...ENV_ORDER.filter((k) => k in cfg), ...Object.keys(cfg).filter((k) => !ENV_ORDER.includes(k))];
  const body =
    "# groude config. Contains secrets: keep it private (chmod 600), never commit it.\n" +
    keys.map((k) => `${k}="${String(cfg[k] ?? "").replace(/"/g, "")}"`).join("\n") +
    "\n";
  fs.writeFileSync(envFile(), body, { mode: 0o600 });
  fs.chmodSync(envFile(), 0o600);
}

/** Load config into process.env (real environment wins over the file). */
function loadConfig({ required = true } = {}) {
  const cfg = readEnvFile();
  if (!cfg) {
    if (required) die(`no config at ${envFile()}. Run: groude init --mock   (or: groude init --live)`);
    return null;
  }
  for (const [k, v] of Object.entries(cfg)) if (process.env[k] === undefined) process.env[k] = v;
  process.env.PORT ||= "8787";
  process.env.REX_INBOX_PATH ||= path.join(home(), "inbox.jsonl");
  const bots = path.join(home(), "bots.json");
  if (!process.env.GROUDE_BOTS && fs.existsSync(bots)) process.env.GROUDE_BOTS = bots;
  return cfg;
}

const port = () => Number(process.env.PORT || 8787);
const localUrl = () => `http://127.0.0.1:${port()}`;
const token = () => crypto.randomBytes(24).toString("hex");
const mask = (v) => (v ? `${"•".repeat(6)}${String(v).slice(-4)}` : dim("(unset)"));
// Webhook URLs often carry an unguessable id that acts like a credential: show host + last 4 only.
const maskUrl = (v) => {
  try {
    const u = new URL(v);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return v;
    return `${u.protocol}//${u.host}/…${"•".repeat(4)}${String(v).slice(-4)}`;
  } catch {
    return mask(v);
  }
};

// ---------- args ----------
function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") && VALUE_FLAGS.has(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { flags, pos };
}
const VALUE_FLAGS = new Set(["backend", "limit", "port", "mock-port", "webhook-url", "public-url", "name", "allow-pane", "lines"]);

// ---------- process helpers ----------
function has(cmd) {
  return spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" }).status === 0;
}
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return { code: r.status ?? 1, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() };
}
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function getJson(url, { timeoutMs = 1500, headers = {} } = {}) {
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch (err) {
    return { status: 0, error: err?.message || String(err) };
  }
}
async function httpStatus(url, init = {}) {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
    return r.status;
  } catch {
    return 0;
  }
}
async function waitHealthy(url, timeoutMs = 15000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = await getJson(`${url}/health`, { timeoutMs: 800 });
    if (r.status === 200 && r.body?.ok) return true;
    await new Promise((res) => setTimeout(res, 250));
  }
  return false;
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), "utf8"));
  } catch {
    return null;
  }
}
function writeState(s) {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
}

function detectBackend(requested) {
  if (requested) {
    if (!["rex", "tmux", "bg"].includes(requested)) die(`unknown backend "${requested}" (rex, tmux, bg)`);
    return requested;
  }
  if (process.env.REX_BLOCK && has("rex")) return "rex";
  if (process.env.TMUX && has("tmux")) return "tmux";
  return "bg";
}

// ---------- MCP client (talks to our own /mcp/claude) ----------
async function mcpCall(tool, args = {}) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (process.env.CLAUDE_MCP_TOKEN) headers.Authorization = `Bearer ${process.env.CLAUDE_MCP_TOKEN}`;
  const timeoutMs = Number(process.env.GROKBOT_TIMEOUT_MS || 60000) + 15000;
  let spinner;
  if (process.stderr.isTTY) {
    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    let i = 0;
    const t0 = Date.now();
    spinner = setInterval(() => {
      process.stderr.write(`\r${cyan(frames[i++ % frames.length])} ${dim(`waiting for ${args.bot || "Grok Bot"} · ${Math.floor((Date.now() - t0) / 1000)}s`)}\x1b[K`);
    }, 100);
  }
  try {
    const r = await fetch(`${localUrl()}/mcp/claude`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.status === 401) die("server rejected CLAUDE_MCP_TOKEN (401). Is the running server using this config?");
    let text = await r.text();
    if (text.startsWith("event:") || text.includes("\ndata:")) {
      text = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("");
    }
    const msg = JSON.parse(text);
    if (msg.error) throw new Error(msg.error.message || JSON.stringify(msg.error));
    const out = (msg.result?.content || []).map((p) => p.text || "").join("\n");
    return { text: out, isError: Boolean(msg.result?.isError) };
  } catch (err) {
    if (err?.cause?.code === "ECONNREFUSED" || /fetch failed/.test(err?.message || "")) {
      die(`server not reachable at ${localUrl()}. Start it with: groude up`);
    }
    throw err;
  } finally {
    if (spinner) {
      clearInterval(spinner);
      process.stderr.write("\r\x1b[K");
    }
  }
}

// ---------- prompts ----------
async function ask(question, def = "") {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = await new Promise((res) => rl.question(`${question}${def ? dim(` [${def}]`) : ""}: `, res));
  rl.close();
  return a.trim() || def;
}
async function askHidden(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const prompt = `${question} ${dim("(hidden)")}: `;
  rl._writeToOutput = (s) => {
    if (s.startsWith(prompt) || s === "\r\n" || s === "\n") process.stdout.write(s);
  };
  const a = await new Promise((res) => rl.question(prompt, res));
  rl.close();
  process.stdout.write("\n");
  return a.trim();
}

function tailscaleHost() {
  if (!has("tailscale")) return "";
  const r = run("tailscale", ["status", "--json"], { timeout: 5000 });
  if (r.code !== 0) return "";
  try {
    return (JSON.parse(r.out).Self?.DNSName || "").replace(/\.$/, "");
  } catch {
    return "";
  }
}

// =====================================================================
// commands
// =====================================================================

async function cmdInit({ flags }) {
  const existing = readEnvFile();
  if (existing && !flags.force && !flags.mock && !flags.live) {
    info(`config already exists at ${envFile()} (mode: ${existing.GROUDE_MODE || "live"}).`);
    info("Re-run with --mock or --live to switch, or --force to start over.");
    return;
  }
  const interactive = process.stdin.isTTY && !flags.yes;
  const cfg = flags.force ? {} : { ...(existing || {}) };
  let mode = flags.mock ? "mock" : flags.live ? "live" : "";
  if (!mode) {
    mode = interactive
      ? ((await ask("Mode: 'mock' (local fake bot, try it now) or 'live' (your real Grok Bot)", "mock")).toLowerCase().startsWith("l") ? "live" : "mock")
      : "mock";
  }
  cfg.GROUDE_MODE = mode;
  cfg.PORT = String(flags.port || cfg.PORT || 8787);
  cfg.REX_INBOX_PATH = path.join(home(), "inbox.jsonl");
  cfg.MCP_NAME = String(flags.name || cfg.MCP_NAME || "groude");

  if (mode === "mock") {
    cfg.MOCK_PORT = String(flags["mock-port"] || cfg.MOCK_PORT || 8788);
    cfg.GROKBOT_WEBHOOK_URL = `http://127.0.0.1:${cfg.MOCK_PORT}/webhook`;
    cfg.GROKBOT_WEBHOOK_KEY = existing?.GROUDE_MODE === "mock" && existing.GROKBOT_WEBHOOK_KEY ? existing.GROKBOT_WEBHOOK_KEY : token();
    cfg.REX_PUBLIC_URL = `http://127.0.0.1:${cfg.PORT}`;
  } else {
    delete cfg.MOCK_PORT;
    if (existing?.GROUDE_MODE === "mock") {
      delete cfg.GROKBOT_WEBHOOK_URL;
      delete cfg.GROKBOT_WEBHOOK_KEY;
      delete cfg.REX_PUBLIC_URL;
    }
    let url = flags["webhook-url"] || cfg.GROKBOT_WEBHOOK_URL || "";
    if (interactive) url = await ask("Grok Bot webhook URL", url);
    if (!/^https:\/\//.test(url)) die("a live webhook URL must start with https://");
    cfg.GROKBOT_WEBHOOK_URL = url;
    let key = process.env.GROKBOT_WEBHOOK_KEY || cfg.GROKBOT_WEBHOOK_KEY || "";
    if (interactive && !key) key = await askHidden("Grok Bot webhook key (Enter to skip)");
    cfg.GROKBOT_WEBHOOK_KEY = key;
    const ts = tailscaleHost();
    let pub = flags["public-url"] || cfg.REX_PUBLIC_URL || (ts ? `https://${ts}` : "");
    if (interactive) pub = await ask("Public HTTPS URL that reaches this machine (Tailscale Funnel, Cloudflare tunnel…)", pub);
    if (!/^https:\/\//.test(pub)) die("the public URL must start with https:// (the bot calls it back over the internet)");
    cfg.REX_PUBLIC_URL = pub.replace(/\/+$/, "");
  }

  cfg.REX_MCP_TOKEN ||= token();
  cfg.CLAUDE_MCP_TOKEN ||= token();
  if (flags["allow-terminal"]) cfg.GROKBOT_MCP_TOKEN ||= token();

  writeEnvFile(cfg);
  ok(`wrote ${envFile()} ${dim("(chmod 600)")}`);
  for (const k of ENV_ORDER) {
    if (!(k in cfg)) continue;
    console.log(`  ${dim(k.padEnd(20))} ${SECRET_KEYS.has(k) ? mask(cfg[k]) : k === "GROKBOT_WEBHOOK_URL" ? maskUrl(cfg[k]) : cfg[k]}`);
  }
  console.log();
  if (mode === "live") {
    info(`expose port ${cfg.PORT} publicly, e.g. ${bold(`tailscale funnel --bg ${cfg.PORT}`)}`);
    info("make your Grok Bot routine POST its answer to payload.reply_url with header");
    info(`  Authorization: Bearer <payload.reply_bearer>  ${dim("(see docs/PROTOCOL.md)")}`);
  }
  info(`next: ${bold("groude up --hud")}, then ${bold("groude register")} and ${bold("groude doctor")}`);
}

async function startServer(backend, { allowPane } = {}) {
  const args = [BIN, "serve", ...(allowPane ? ["--allow-pane", allowPane] : [])];
  const envPrefix = ["GROUDE_HOME=" + home()];
  if (backend === "rex") {
    const anchor = process.env.REX_BLOCK ? ["-b", process.env.REX_BLOCK] : [];
    const r = run("rex", ["run", "--label", "groude-server", "--split=below", "--ratio", "25", "--focus=false", ...anchor, "--", "env", ...envPrefix, process.execPath, ...args]);
    if (r.code !== 0) die(`rex run failed: ${r.err || r.out}`);
    return { role: "server", kind: "rex", id: r.out.split("\n").pop() };
  }
  if (backend === "tmux") {
    const cmd = `${envPrefix.map(shq).join(" ")} ${shq(process.execPath)} ${args.map(shq).join(" ")}`;
    const r = run("tmux", ["split-window", "-v", "-l", "25%", "-d", "-P", "-F", "#{pane_id}", `env ${cmd}`]);
    if (r.code !== 0) die(`tmux split-window failed: ${r.err || r.out}`);
    return { role: "server", kind: "tmux", id: r.out };
  }
  fs.mkdirSync(logDir(), { recursive: true });
  const log = path.join(logDir(), "server.log");
  const fd = fs.openSync(log, "a");
  const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, GROUDE_HOME: home() } });
  child.unref();
  return { role: "server", kind: "pid", id: child.pid, log };
}

function startHud(backend) {
  const args = [BIN, "hud"];
  if (backend === "rex") {
    const r = run("rex", ["run", "--label", "groude-hud", "--", "env", "GROUDE_HOME=" + home(), process.execPath, ...args]);
    if (r.code !== 0) die(`rex run failed: ${r.err || r.out}`);
    return { role: "hud", kind: "rex", id: r.out.split("\n").pop() };
  }
  if (backend === "tmux") {
    const r = run("tmux", ["new-window", "-d", "-P", "-F", "#{pane_id}", "-n", "groude-hud", `env ${shq("GROUDE_HOME=" + home())} ${shq(process.execPath)} ${args.map(shq).join(" ")}`]);
    if (r.code !== 0) die(`tmux new-window failed: ${r.err || r.out}`);
    return { role: "hud", kind: "tmux", id: r.out };
  }
  return null; // bg: caller runs the HUD in the foreground
}

async function cmdUp({ flags }) {
  loadConfig();
  const backend = detectBackend(flags.backend);
  const health = await getJson(`${localUrl()}/health`);
  const prev = readState();
  const items = [];
  if (health.status === 200) {
    info(`server already running on ${localUrl()} ${dim("(leaving it alone)")}`);
  } else {
    let allowPane = "";
    if (flags["allow-terminal"]) {
      if (!process.env.GROKBOT_MCP_TOKEN) die("--allow-terminal needs GROKBOT_MCP_TOKEN. Run: groude init --force --allow-terminal (read docs/SECURITY.md first)");
      if (backend !== "rex") die("--allow-terminal is only supported with the rex backend (the bot's tools drive Rex panes)");
      const r = run("rex", ["split", "-b", process.env.REX_BLOCK, "--split=below", "--ratio", "25", "--label", "groude-scratch"]);
      if (r.code !== 0) die(`could not create scratch pane: ${r.err || r.out}`);
      allowPane = r.out.split("\n").pop();
      items.push({ role: "scratch", kind: "rex", id: allowPane });
      warn(`bot may type into ONE pane only: ${allowPane}`);
    }
    items.push(await startServer(backend, { allowPane }));
    if (!(await waitHealthy(localUrl()))) {
      writeState({ backend, items: [...(prev?.items || []), ...items] });
      die(`server did not become healthy on ${localUrl()}. ${backend === "bg" ? `See ${path.join(logDir(), "server.log")}` : "Check the groude-server pane."}`);
    }
    ok(`server up on ${localUrl()} ${dim(`(${backend}${process.env.GROUDE_MODE === "mock" ? ", mock bot" : ""})`)}`);
  }
  let hud = null;
  if (flags.hud) {
    hud = startHud(backend);
    if (hud) items.push(hud);
  }
  writeState({ backend, startedAt: new Date().toISOString(), items: [...(prev?.items || []), ...items] });
  if (!hud && !flags.hud) info(`try: ${bold("groude list")}  ·  ${bold("groude hud")}  ·  ${bold("groude down")} to stop`);
  if (flags.hud && !hud) await cmdHud();
}

async function cmdDown() {
  const st = readState();
  if (!st || !st.items?.length) {
    info("nothing recorded as started by groude.");
    return;
  }
  for (const it of st.items.slice().reverse()) {
    if (it.kind === "rex") {
      const r = run("rex", ["block", "close", String(it.id)]);
      r.code === 0 ? ok(`closed ${it.role} pane ${dim(it.id)}`) : warn(`${it.role} pane ${it.id}: ${r.err || "already gone"}`);
    } else if (it.kind === "tmux") {
      const r = run("tmux", ["kill-pane", "-t", String(it.id)]);
      r.code === 0 ? ok(`closed ${it.role} pane ${dim(it.id)}`) : warn(`${it.role} pane ${it.id}: already gone`);
    } else if (it.kind === "pid") {
      try {
        process.kill(Number(it.id), "SIGTERM");
        ok(`stopped ${it.role} ${dim(`pid ${it.id}`)}`);
      } catch {
        warn(`${it.role} pid ${it.id}: already gone`);
      }
    }
  }
  fs.rmSync(stateFile(), { force: true });
}

async function cmdServe({ flags }) {
  loadConfig();
  if (flags["allow-pane"]) process.env.REX_GROKBOT_ALLOWED_PANE = String(flags["allow-pane"]);
  const { createBridgeServer } = await import(pathToFileURL(path.join(ROOT, "src", "server.mjs")).href);
  let mock = null;
  if (process.env.GROUDE_MODE === "mock") {
    const { createMockBot } = await import(pathToFileURL(path.join(ROOT, "src", "mock-bot.mjs")).href);
    mock = createMockBot();
    await mock.listen(Number(process.env.MOCK_PORT || 8788));
    console.log(`[groude] mock Grok Bot on http://127.0.0.1:${process.env.MOCK_PORT || 8788}/webhook`);
  }
  const bridge = createBridgeServer();
  await bridge.listen();
  console.log(`[groude] bridge on ${localUrl()}  mode=${process.env.GROUDE_MODE || "live"}  public=${process.env.REX_PUBLIC_URL || "-"}`);
  console.log(`[groude] /mcp/grokbot ${process.env.GROKBOT_MCP_TOKEN && process.env.REX_GROKBOT_ALLOWED_PANE ? `ENABLED for pane ${process.env.REX_GROKBOT_ALLOWED_PANE}` : "disabled"}`);
  const stop = async () => {
    await bridge.close().catch(() => {});
    if (mock) await mock.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function cmdHud(extra = []) {
  loadConfig();
  const child = spawn(process.execPath, [path.join(ROOT, "src", "tui.mjs"), "--url", localUrl(), ...extra], { stdio: "inherit", env: process.env });
  await new Promise((res) => child.on("exit", res));
}

async function cmdStatus() {
  loadConfig();
  const r = await getJson(`${localUrl()}/status`);
  if (r.status !== 200) die(`server not reachable at ${localUrl()} (start it with: groude up)`);
  const s = r.body;
  console.log(`${green("●")} online ${dim(`· up ${s.uptime_s}s · pending ${s.pending_count} · mode ${process.env.GROUDE_MODE || "live"}`)}`);
  for (const b of s.bots) {
    const st = b.status === "thinking" ? yellow("thinking") : b.status === "replied" ? green("replied ") : b.status === "error" ? red("error   ") : dim("idle    ");
    console.log(`  ${st} ${b.name.padEnd(24)} ${dim(b.last_reply_preview ? b.last_reply_preview.slice(0, 60) : "")}`);
  }
}

async function cmdLogs() {
  const f = path.join(logDir(), "server.log");
  if (!fs.existsSync(f)) die(`no log file (${f}). Logs exist only for the bg backend; with rex/tmux look at the groude-server pane.`);
  process.stdout.write(fs.readFileSync(f, "utf8").split("\n").slice(-40).join("\n") + "\n");
}

async function cmdRegister({ flags }) {
  loadConfig();
  if (!has("claude")) die("the `claude` CLI is not on PATH. Install Claude Code first.");
  const name = String(flags.name || process.env.MCP_NAME || "groude");
  const exists = run("claude", ["mcp", "get", name]).code === 0;
  if (exists && !flags.force) {
    ok(`MCP server "${name}" is already registered ${dim("(use --force to replace)")}`);
    return;
  }
  if (exists) run("claude", ["mcp", "remove", name, "-s", "user"]);
  const r = run("claude", ["mcp", "add", "--scope", "user", "--transport", "http", name, `${localUrl()}/mcp/claude`, "--header", `Authorization: Bearer ${process.env.CLAUDE_MCP_TOKEN}`]);
  if (r.code !== 0) die(`claude mcp add failed: ${(r.err || r.out).replaceAll(process.env.CLAUDE_MCP_TOKEN, "<redacted>")}`);
  ok(`registered MCP server "${name}" → ${localUrl()}/mcp/claude ${dim("(user scope)")}`);
  info("restart Claude Code (or run /mcp) and ask: “list my Grok Bots”");
}

async function cmdUnregister({ flags }) {
  loadConfig();
  const name = String(flags.name || process.env.MCP_NAME || "groude");
  const r = run("claude", ["mcp", "remove", name, "-s", "user"]);
  r.code === 0 ? ok(`removed MCP server "${name}"`) : warn(`"${name}" was not registered`);
}

async function cmdDoctor({ flags }) {
  let failures = 0;
  const fail = (m) => {
    failures += 1;
    bad(m);
  };
  console.log(bold(`groude doctor ${dim(`v${VERSION} · ${home()}`)}`));

  const [maj, min] = process.versions.node.split(".").map(Number);
  maj > 18 || (maj === 18 && min >= 18) ? ok(`node ${process.versions.node}`) : fail(`node ${process.versions.node} (need >= 18.18)`);
  try {
    await import("@modelcontextprotocol/sdk/server/mcp.js");
    ok("dependencies installed");
  } catch {
    fail("dependencies missing: run `npm ci` in the repo");
  }

  const cfg = loadConfig({ required: false });
  if (!cfg) {
    fail(`no config at ${envFile()} → groude init --mock`);
    return finish();
  }
  const mode = cfg.GROUDE_MODE || "live";
  ok(`config found ${dim(`(mode ${mode})`)}`);
  const perm = fs.statSync(envFile()).mode & 0o777;
  perm & 0o077 ? fail(`config is readable by others (${perm.toString(8)}): chmod 600 ${envFile()}`) : ok("config permissions 600");
  for (const k of ["GROKBOT_WEBHOOK_URL", "REX_PUBLIC_URL", "REX_MCP_TOKEN", "CLAUDE_MCP_TOKEN"]) {
    if (!cfg[k]) fail(`${k} is empty`);
  }
  if (mode === "live" && !cfg.GROKBOT_WEBHOOK_KEY) warn("GROKBOT_WEBHOOK_KEY is empty (fine only if your webhook URL carries its own secret)");
  const toks = ["REX_MCP_TOKEN", "CLAUDE_MCP_TOKEN", "GROKBOT_MCP_TOKEN"].map((k) => cfg[k]).filter(Boolean);
  new Set(toks).size === toks.length ? ok("tokens are distinct") : fail("tokens must all be different");

  const backend = detectBackend();
  ok(`pane backend: ${backend}${backend === "bg" ? dim(" (no rex/tmux session detected: background processes + logs)") : ""}`);

  const h = await getJson(`${localUrl()}/health`);
  if (h.status === 200) ok(`server healthy on ${localUrl()}`);
  else fail(`server not running on ${localUrl()} → groude up`);

  if (mode === "mock") {
    const m = await getJson(`http://127.0.0.1:${cfg.MOCK_PORT || 8788}/health`);
    m.status === 200 ? ok("mock bot healthy") : h.status === 200 ? fail("mock bot not responding") : null;
  }

  if (/^https:\/\//.test(cfg.REX_PUBLIC_URL || "")) {
    const P = cfg.REX_PUBLIC_URL.replace(/\/+$/, "");
    const json = { "Content-Type": "application/json" };
    const checks = [
      ["GET /health reaches this server", await httpStatus(`${P}/health`), [200]],
      ["GET /status needs a token", await httpStatus(`${P}/status`), [401]],
      ["POST /mcp/claude needs a token", await httpStatus(`${P}/mcp/claude`, { method: "POST", headers: json, body: "{}" }), [401]],
      ["POST /reply needs a token", await httpStatus(`${P}/reply`, { method: "POST", headers: json, body: "{}" }), [401]],
      ["POST /action is local-only", await httpStatus(`${P}/action`, { method: "POST", headers: json, body: '{"action":"none"}' }), [403]],
      ["POST /mcp/grokbot is locked", await httpStatus(`${P}/mcp/grokbot`, { method: "POST", headers: json, body: "{}" }), [401, 404]],
    ];
    for (const [label, got, want] of checks) {
      want.includes(got) ? ok(`public: ${label} ${dim(`(${got})`)}`) : fail(`public: ${label}: got ${got || "no response"}, want ${want.join("/")}`);
    }
  } else if (mode === "live") {
    fail("REX_PUBLIC_URL must be https:// in live mode");
  } else {
    ok(dim("public checks skipped (mock mode is local-only)"));
  }

  if (has("claude")) {
    const name = cfg.MCP_NAME || "groude";
    run("claude", ["mcp", "get", name]).code === 0 ? ok(`Claude Code has MCP server "${name}"`) : warn(`not registered in Claude Code → groude register`);
  } else warn("`claude` CLI not found (only needed to use the tools from Claude Code)");

  if (flags.e2e && h.status === 200) {
    try {
      const t0 = Date.now();
      const r = await mcpCall("grokbot_list_bots");
      !r.isError && !/timed out/.test(r.text) ? ok(`end-to-end: list_bots answered in ${((Date.now() - t0) / 1000).toFixed(1)}s`) : fail(`end-to-end: ${r.text.slice(0, 120)}`);
    } catch (err) {
      fail(`end-to-end: ${err.message}`);
    }
  }
  return finish();

  function finish() {
    console.log();
    failures ? console.log(red(`${failures} problem(s) found`)) : console.log(green("all good"));
    process.exitCode = failures ? 1 : 0;
  }
}

async function cmdTool(tool, { pos, flags }) {
  loadConfig();
  let args = {};
  if (tool === "grokbot_read_chat") {
    if (!pos[0]) die('usage: groude read "<bot>" [--limit 10]');
    args = { bot: pos[0], limit: Number(flags.limit || 10) };
  } else if (tool === "grokbot_ask_bot") {
    if (pos.length < 2) die('usage: groude ask "<bot>" <message...>');
    args = { bot: pos[0], message: pos.slice(1).join(" ") };
  } else if (tool === "grokbot_chat") {
    if (!pos.length) die("usage: groude chat <message...>");
    args = { message: pos.join(" ") };
  }
  const r = await mcpCall(tool, args);
  console.log(r.text);
  if (r.isError) process.exitCode = 1;
}

async function cmdDemo({ flags }) {
  // Self-contained: temp config, mock bot, separate ports; nothing touches your real setup.
  process.env.GROUDE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "groude-demo-"));
  const P = Number(flags.port || 8797);
  const MP = Number(flags["mock-port"] || P + 1);
  writeEnvFile({
    GROUDE_MODE: "mock",
    PORT: String(P),
    MOCK_PORT: String(MP),
    GROKBOT_WEBHOOK_URL: `http://127.0.0.1:${MP}/webhook`,
    GROKBOT_WEBHOOK_KEY: token(),
    REX_PUBLIC_URL: `http://127.0.0.1:${P}`,
    REX_MCP_TOKEN: token(),
    CLAUDE_MCP_TOKEN: token(),
    REX_INBOX_PATH: path.join(home(), "inbox.jsonl"),
  });
  loadConfig();
  const { createBridgeServer } = await import(pathToFileURL(path.join(ROOT, "src", "server.mjs")).href);
  const { createMockBot } = await import(pathToFileURL(path.join(ROOT, "src", "mock-bot.mjs")).href);
  const mock = createMockBot({ log: () => {} });
  const bridge = createBridgeServer();
  try {
    await mock.listen(MP);
    await bridge.listen();
  } catch (err) {
    die(`demo ports ${P}/${MP} busy (${err.code || err.message}). Try: groude demo --port 9797`);
  }
  const cleanup = async () => {
    await bridge.close().catch(() => {});
    await mock.close().catch(() => {});
    fs.rmSync(home(), { recursive: true, force: true });
  };

  if (flags.cli) {
    info("groude list");
    console.log((await mcpCall("grokbot_list_bots")).text + "\n");
    info('groude ask "AI & Agents Scout" "what is new today?"');
    console.log((await mcpCall("grokbot_ask_bot", { bot: "AI & Agents Scout", message: "what is new today?" })).text);
    await cleanup();
    return;
  }

  const timers = [];
  if (flags.autoplay) {
    const act = (body) =>
      fetch(`${localUrl()}/action`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
    const script = [
      [800, { action: "list_bots", bot: "Grok Bot" }],
      [2600, { action: "ask_bot", bot: "AI & Agents Scout", message: "Any standout agent tools today?" }],
      [3400, { action: "read_chat", bot: "Macro Desk", limit: 3 }],
      [4200, { action: "ask_bot", bot: "Risk Desk", message: "Flag anything unusual in today's moves." }],
      [6500, { action: "ask_bot", bot: "Dev Tools Scout", message: "Best new TUI this week?" }],
    ];
    for (const [ms, body] of script) timers.push(setTimeout(() => act(body), ms));
  }
  await cmdHud();
  timers.forEach(clearTimeout);
  await cleanup();
}

function cmdHelp() {
  console.log(`${bold("groude")} ${dim(`v${VERSION}`)}: Claude Code <-> Grok Bot bridge

${bold("Try it in 10 seconds (no account needed)")}
  groude demo --autoplay           live HUD against a local mock bot
  groude demo --cli                one-shot CLI round trip

${bold("Set up")}
  groude init --mock | --live      write config (${dim("~/.config/groude/env")}, secrets generated)
  groude up [--hud]                start the bridge (Rex panes, tmux, or background)
  groude register [--force]        add the MCP server to Claude Code
  groude doctor [--e2e]            check everything, incl. public endpoint lockdown
  groude down                      stop what groude started

${bold("Use")}
  groude list
  groude read "<bot>" [--limit 10]
  groude ask "<bot>" <message...>
  groude chat <message...>
  groude status | hud | logs

${bold("Options")}
  --backend rex|tmux|bg   force a pane backend (default: auto-detect)
  --allow-terminal        (rex only) let the bot drive ONE scratch pane. Read docs/SECURITY.md
  GROUDE_HOME=<dir>       use another config dir (several setups side by side)
`);
}

// ---------- main ----------
const COMMANDS = {
  init: cmdInit,
  up: cmdUp,
  down: cmdDown,
  serve: cmdServe,
  hud: () => cmdHud(),
  status: cmdStatus,
  logs: cmdLogs,
  register: cmdRegister,
  unregister: cmdUnregister,
  doctor: cmdDoctor,
  list: (a) => cmdTool("grokbot_list_bots", a),
  read: (a) => cmdTool("grokbot_read_chat", a),
  ask: (a) => cmdTool("grokbot_ask_bot", a),
  chat: (a) => cmdTool("grokbot_chat", a),
  demo: cmdDemo,
  help: cmdHelp,
  version: () => console.log(VERSION),
};

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [cmd = "help", ...rest] = process.argv.slice(2);
  const handler = COMMANDS[cmd === "-h" || cmd === "--help" ? "help" : cmd === "-v" || cmd === "--version" ? "version" : cmd];
  if (!handler) {
    cmdHelp();
    die(`unknown command "${cmd}"`);
  }
  Promise.resolve(handler(parseArgs(rest))).catch((err) => die(err?.stack || err?.message || String(err)));
}
