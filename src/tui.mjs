#!/usr/bin/env node
/**
 * Minimalistic dark-mode CLI TUI HUD for Rex (superlogical.com/rex) & Grok Bot.
 *
 * Launch in a Rex pane:
 *   rex run --label grokbot-hud -- node ~/rex-grokbot-mcp/tui.mjs
 *
 * Flags:
 *   --snapshot        Render one 100x30 frame without alt-screen/raw mode and exit 0
 *   --port <port>     MCP server port (default: process.env.PORT || 8787)
 *   --url <baseUrl>   Override MCP server base URL (e.g. http://127.0.0.1:8787)
 *   --cols <n>        Override column count (useful with --snapshot)
 *   --rows <n>        Override row count (useful with --snapshot)
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { BOT_REGISTRY } from "./server.mjs";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
// Filters are derived from the bot groups: All · <each group> · Active
function getFilters(bots) {
  const groups = [];
  for (const b of bots || []) if (b.group && !groups.includes(b.group)) groups.push(b.group);
  return ["All", ...groups, "Active"];
}

const PALETTE = {
  bg: "#09090b",
  surface: "#18181b",
  selectedBg: "#27272a",
  border: "#3f3f46",
  muted: "#71717a",
  subtle: "#a1a1aa",
  text: "#e4e4e7",
  bright: "#fafafa",
  cyan: "#22d3ee",
  emerald: "#34d399",
  amber: "#f59e0b",
  rose: "#f87171",
  violet: "#a78bfa",
};

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";

function hexToRgb(hex) {
  const clean = (hex || "#a1a1aa").replace("#", "");
  const n = parseInt(clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function fg(hex) {
  const [r, g, b] = hexToRgb(hex);
  return `\x1b[38;2;${r};${g};${b}m`;
}

function bg(hex) {
  const [r, g, b] = hexToRgb(hex);
  return `\x1b[48;2;${r};${g};${b}m`;
}

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

function stripAnsi(str) {
  return String(str).replace(ANSI_RE, "");
}

function charWidth(cp) {
  // Zero-width combining/variation selectors
  if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0x200d) return 0;
  // Common wide emoji / high-voltage symbol / CJK ranges
  if (
    cp === 0x26a1 || // ⚡
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff01 && cp <= 0xff60)
  ) {
    return 2;
  }
  return 1;
}

function visWidth(str) {
  const plain = stripAnsi(str);
  let w = 0;
  for (const ch of plain) {
    w += charWidth(ch.codePointAt(0));
  }
  return w;
}

function truncPlain(str, maxWidth) {
  if (maxWidth <= 0) return "";
  let w = 0;
  let out = "";
  for (const ch of String(str)) {
    const cw = charWidth(ch.codePointAt(0));
    if (w + cw > maxWidth) {
      if (maxWidth >= 1 && out.length > 0) {
        // replace last char with ellipsis if room
        let trimmed = out;
        let tw = w;
        while (trimmed.length > 0 && tw + 1 > maxWidth) {
          const chars = Array.from(trimmed);
          const removed = chars.pop();
          tw -= charWidth(removed.codePointAt(0));
          trimmed = chars.join("");
        }
        return trimmed + "…";
      }
      return out;
    }
    out += ch;
    w += cw;
  }
  return out;
}

function padRightVis(str, width) {
  const w = visWidth(str);
  if (w >= width) return str;
  return str + " ".repeat(width - w);
}

function formatAge(isoStr, nowMs = Date.now()) {
  if (!isoStr) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(isoStr).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

function wrapText(text, maxWidth) {
  if (maxWidth <= 4) return [truncPlain(text, Math.max(1, maxWidth))];
  const paragraphs = String(text || "").split(/\r?\n/);
  const lines = [];
  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push("");
      continue;
    }
    let current = "";
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (visWidth(candidate) <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        if (visWidth(word) > maxWidth) {
          current = truncPlain(word, maxWidth);
        } else {
          current = word;
        }
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

function parseArgs(argv) {
  const opts = {
    snapshot: false,
    port: Number(process.env.PORT || 8787),
    url: "",
    cols: 0,
    rows: 0,
    inboxPath: process.env.REX_INBOX_PATH || path.join(os.homedir(), ".config", "groude", "inbox.jsonl"),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--snapshot") opts.snapshot = true;
    else if (arg === "--port" && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (arg === "--cols" && argv[i + 1]) opts.cols = Number(argv[++i]);
    else if (arg === "--rows" && argv[i + 1]) opts.rows = Number(argv[++i]);
  }
  if (!opts.url) opts.url = `http://127.0.0.1:${opts.port}`;
  return opts;
}

function defaultBots() {
  return BOT_REGISTRY.map((b) => ({
    ...b,
    status: "idle",
    current_action: null,
    request_id: null,
    started_at: null,
    last_reply_at: null,
    last_reply_preview: null,
    reply_count: 0,
  }));
}

async function readLocalInbox(inboxPath, limit = 25) {
  try {
    const raw = await fs.readFile(inboxPath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return lines.slice(-limit).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { bot: "Grok Bot", reply: l, received_at: null };
      }
    });
  } catch {
    return [];
  }
}

function filterBots(bots, filterName) {
  if (!filterName || filterName === "All") return bots;
  if (filterName === "Active") {
    const active = bots.filter((b) => b.status === "thinking" || b.status === "replied" || b.status === "error" || (b.reply_count || 0) > 0);
    return active.length > 0 ? active : bots.slice(0, 1);
  }
  return bots.filter((b) => b.group === filterName);
}

export function renderFrame(state, { cols = 100, rows = 30 } = {}) {
  const W = Math.max(60, cols);
  const H = Math.max(16, rows);
  const leftWidth = Math.min(36, Math.max(28, Math.floor(W * 0.35)));
  const leftInner = leftWidth - 2; // inside │ ... │
  const rightInner = W - leftWidth - 1; // after middle │ up to final │
  const nowMs = Date.now();
  const spin = SPINNER[state.spinIdx % SPINNER.length];

  const borderFg = fg(PALETTE.border);
  const mutedFg = fg(PALETTE.muted);
  const subtleFg = fg(PALETTE.subtle);
  const textFg = fg(PALETTE.text);
  const brightFg = fg(PALETTE.bright);

  const FILTERS = getFilters(state.bots);
  if (state.filterIdx >= FILTERS.length) state.filterIdx = 0;
  const visibleBots = filterBots(state.bots, FILTERS[state.filterIdx]);
  if (state.selectedIdx >= visibleBots.length) {
    state.selectedIdx = Math.max(0, visibleBots.length - 1);
  }
  const selectedBot = visibleBots[state.selectedIdx] || state.bots[0];

  const lines = [];

  // Top border
  lines.push(`${borderFg}┌${"─".repeat(W - 2)}┐${RESET}`);

  // Header bar
  const titlePart = ` ${fg(PALETTE.cyan)}${BOLD}◉ GROK BOT HUD${RESET}`;
  const onlinePart = state.online
    ? `${fg(PALETTE.emerald)}● ONLINE${RESET}`
    : `${fg(PALETTE.muted)}○ OFFLINE${RESET}`;
  const thinkingCount = state.thinkingBots.length;
  const thinkPart = thinkingCount > 0
    ? `${fg(PALETTE.amber)}${BOLD}${spin} ${thinkingCount} thinking${RESET}`
    : `${mutedFg}· ready${RESET}`;
  const funnelPart = state.publicUrl && state.publicUrl.startsWith("https://")
    ? `${fg(PALETTE.emerald)}● PUBLIC${RESET}`
    : `${mutedFg}○ LOCAL${RESET}`;

  const leftHeader = `${titlePart}  ${mutedFg}·${RESET}  ${onlinePart}  ${mutedFg}·${RESET}  ${thinkPart}`;
  const rightHeader = `${funnelPart} `;
  const headerGap = Math.max(1, W - 2 - visWidth(leftHeader) - visWidth(rightHeader));
  lines.push(`${borderFg}│${RESET}${leftHeader}${" ".repeat(headerGap)}${rightHeader}${borderFg}│${RESET}`);

  // Split header separator
  lines.push(`${borderFg}├${"─".repeat(leftInner)}┬${"─".repeat(rightInner)}┤${RESET}`);

  const bodyHeight = H - 6; // top(1) + header(1) + sep(1) + body + sep(1) + footer(1) + bottom(1)

  // Build LEFT column lines
  const leftLines = [];
  // Filter tabs row
  // Compact filter selector (scales to any number of groups)
  const tabStr = `${mutedFg}◂${RESET}${bg(PALETTE.selectedBg)}${brightFg}${BOLD} ${truncPlain(FILTERS[state.filterIdx], leftInner - 14)} ${RESET}${mutedFg}▸ ${state.filterIdx + 1}/${FILTERS.length}${RESET}`;
  leftLines.push(padRightVis(" " + tabStr, leftInner));
  leftLines.push(`${borderFg}${"─".repeat(leftInner)}${RESET}`);

  const listViewport = Math.max(1, bodyHeight - 2);
  // Keep scrollOffset tracking selectedIdx
  if (state.selectedIdx < state.scrollOffset) {
    state.scrollOffset = state.selectedIdx;
  } else if (state.selectedIdx >= state.scrollOffset + listViewport) {
    state.scrollOffset = state.selectedIdx - listViewport + 1;
  }
  const maxScroll = Math.max(0, visibleBots.length - listViewport);
  state.scrollOffset = Math.max(0, Math.min(state.scrollOffset, maxScroll));

  for (let i = 0; i < listViewport; i += 1) {
    const idx = state.scrollOffset + i;
    const bot = visibleBots[idx];
    if (!bot) {
      leftLines.push(" ".repeat(leftInner));
      continue;
    }
    const isSel = idx === state.selectedIdx;
    const rowBg = isSel ? bg(PALETTE.selectedBg) : "";
    const prefix = isSel ? `${fg(bot.color)}▌${RESET}${rowBg}` : " ";

    let badge = `${mutedFg}·${RESET}${rowBg}`;
    let badgeWidth = 1;
    if (bot.status === "thinking") {
      const elapsed = formatAge(bot.started_at, nowMs) || "0s";
      const txt = `${spin} ${elapsed}`;
      badge = `${fg(PALETTE.amber)}${BOLD}${txt}${RESET}${rowBg}`;
      badgeWidth = visWidth(txt);
    } else if (bot.status === "replied") {
      const age = formatAge(bot.last_reply_at, nowMs) || "now";
      const txt = `✓ ${age}`;
      badge = `${fg(PALETTE.emerald)}${txt}${RESET}${rowBg}`;
      badgeWidth = visWidth(txt);
    } else if (bot.status === "error") {
      const txt = "! err";
      badge = `${fg(PALETTE.rose)}${txt}${RESET}${rowBg}`;
      badgeWidth = visWidth(txt);
    }

    const iconStr = bot.icon || "○";
    const iconW = visWidth(iconStr);
    // Available width for name: leftInner - prefix(1) - space(1) - iconW - space(1) - space(1) - badgeWidth - trailing(1)
    const maxNameW = Math.max(4, leftInner - 1 - 1 - iconW - 1 - 1 - badgeWidth - 1);
    const nameStr = truncPlain(bot.name, maxNameW);
    const nameColor = isSel ? `${brightFg}${BOLD}` : textFg;

    const leftPart = `${prefix} ${fg(bot.color)}${iconStr}${RESET}${rowBg} ${nameColor}${nameStr}${RESET}${rowBg}`;
    const gap = Math.max(1, leftInner - visWidth(leftPart) - badgeWidth - 1);
    const fullRow = `${rowBg}${leftPart}${" ".repeat(gap)}${badge} ${RESET}`;
    leftLines.push(fullRow);
  }

  // Build RIGHT column lines
  const rightLines = [];
  if (selectedBot) {
    // Bot header line
    let statusBadge = `${mutedFg}IDLE${RESET}`;
    if (selectedBot.status === "thinking") {
      const elapsed = formatAge(selectedBot.started_at, nowMs) || "0s";
      statusBadge = `${fg(PALETTE.amber)}${BOLD}${spin} THINKING ${elapsed}${RESET}`;
    } else if (selectedBot.status === "replied") {
      const age = formatAge(selectedBot.last_reply_at, nowMs) || "just now";
      statusBadge = `${fg(PALETTE.emerald)}✓ REPLIED ${age}${RESET}`;
    } else if (selectedBot.status === "error") {
      statusBadge = `${fg(PALETTE.rose)}! ERROR${RESET}`;
    }

    const headLeft = ` ${fg(selectedBot.color)}${BOLD}${selectedBot.icon}${RESET} ${brightFg}${BOLD}${truncPlain(selectedBot.name, Math.max(8, rightInner - 24))}${RESET} ${mutedFg}[${selectedBot.group}]${RESET}`;
    const headGap = Math.max(1, rightInner - visWidth(headLeft) - visWidth(statusBadge) - 1);
    rightLines.push(`${headLeft}${" ".repeat(headGap)}${statusBadge} `);

    const roleLine = ` ${subtleFg}${truncPlain(selectedBot.role || "Grok Bot", rightInner - 2)}${RESET}`;
    rightLines.push(padRightVis(roleLine, rightInner));
    rightLines.push(`${borderFg}${"─".repeat(rightInner)}${RESET}`);

    if (selectedBot.status === "thinking") {
      const elapsed = formatAge(selectedBot.started_at, nowMs) || "0s";
      const banner = ` ${fg(PALETTE.amber)}${BOLD}${spin} Waiting for ${selectedBot.name}${RESET} ${mutedFg}(${selectedBot.current_action || "request"} · ${elapsed}${selectedBot.request_id ? ` · ${selectedBot.request_id}` : ""})${RESET}`;
      rightLines.push(padRightVis(banner, rightInner));
      rightLines.push(" ".repeat(rightInner));
    }

    // Filter recent inbox for selected bot (or show all if Grok Bot selected & none direct)
    const botNeedle = selectedBot.name.toLowerCase();
    const botEntries = state.recentInbox.filter((e) => (e.bot || "").toLowerCase() === botNeedle);
    const showingAll = botEntries.length === 0 && selectedBot.name === "Grok Bot" && state.recentInbox.length > 0;
    const entries = (showingAll ? state.recentInbox : botEntries).slice().reverse();

    const availRows = Math.max(1, bodyHeight - rightLines.length - (state.toast ? 1 : 0));
    if (entries.length === 0) {
      rightLines.push(padRightVis(` ${mutedFg}No replies logged yet for ${selectedBot.name}.${RESET}`, rightInner));
      rightLines.push(padRightVis(` ${mutedFg}Press ${subtleFg}Enter${mutedFg} to read recent chat or ${subtleFg}a${mutedFg} to ask a question.${RESET}`, rightInner));
    } else {
      let used = 0;
      for (const entry of entries) {
        if (used >= availRows) break;
        const ts = entry.received_at ? formatAge(entry.received_at, nowMs) + " ago" : "";
        const meta = ` ${fg(selectedBot.color)}▸${RESET} ${brightFg}${truncPlain(entry.bot || selectedBot.name, 24)}${RESET} ${mutedFg}${ts}${entry.request_id ? ` · #${entry.request_id}` : ""}${RESET}`;
        rightLines.push(padRightVis(meta, rightInner));
        used += 1;

        const wrapped = wrapText(entry.reply || "", Math.max(10, rightInner - 4));
        for (const wline of wrapped.slice(0, 6)) {
          if (used >= availRows) break;
          rightLines.push(padRightVis(`   ${textFg}${wline}${RESET}`, rightInner));
          used += 1;
        }
        if (used < availRows) {
          rightLines.push(" ".repeat(rightInner));
          used += 1;
        }
      }
    }
  }

  // Pad rightLines to bodyHeight (reserving last line for toast if present)
  const targetRight = state.toast ? bodyHeight - 1 : bodyHeight;
  while (rightLines.length < targetRight) {
    rightLines.push(" ".repeat(rightInner));
  }
  if (rightLines.length > targetRight) {
    rightLines.length = targetRight;
  }
  if (state.toast) {
    const toastColor = state.toast.isError ? fg(PALETTE.rose) : fg(PALETTE.cyan);
    rightLines.push(padRightVis(` ${toastColor}${truncPlain(state.toast.text, rightInner - 2)}${RESET}`, rightInner));
  }

  // Combine left + right rows
  for (let r = 0; r < bodyHeight; r += 1) {
    const l = leftLines[r] ?? " ".repeat(leftInner);
    const rr = rightLines[r] ?? " ".repeat(rightInner);
    lines.push(`${borderFg}│${RESET}${l}${borderFg}│${RESET}${rr}${borderFg}│${RESET}`);
  }

  // Footer separator
  lines.push(`${borderFg}├${"─".repeat(leftInner)}┴${"─".repeat(rightInner)}┤${RESET}`);

  // Footer bar (either inline Ask prompt or keybind legend)
  let footerInner;
  if (state.inputMode) {
    const promptPrefix = ` ${fg(PALETTE.cyan)}${BOLD}Ask ${truncPlain(selectedBot?.name || "Grok Bot", 20)}:${RESET} `;
    const suffix = `  ${mutedFg}(Enter send · Esc cancel)${RESET}`;
    const maxInputW = Math.max(8, W - 2 - visWidth(promptPrefix) - visWidth(suffix) - 2);
    const shownInput = state.inputText.length > maxInputW ? state.inputText.slice(-maxInputW) : state.inputText;
    footerInner = padRightVis(`${promptPrefix}${brightFg}${shownInput}█${RESET}${suffix}`, W - 2);
  } else {
    const legend =
      ` ${brightFg}↑/↓${RESET} ${mutedFg}j/k move · ${RESET}` +
      `${brightFg}Enter${RESET} ${mutedFg}read chat · ${RESET}` +
      `${brightFg}a${RESET} ${mutedFg}ask bot · ${RESET}` +
      `${brightFg}l${RESET} ${mutedFg}list bots · ${RESET}` +
      `${brightFg}Tab${RESET} ${mutedFg}filter (${FILTERS[state.filterIdx]}) · ${RESET}` +
      `${brightFg}q${RESET} ${mutedFg}quit${RESET}`;
    footerInner = padRightVis(legend, W - 2);
  }
  lines.push(`${borderFg}│${RESET}${footerInner}${borderFg}│${RESET}`);

  // Bottom border
  lines.push(`${borderFg}└${"─".repeat(W - 2)}┘${RESET}`);

  return lines.join("\n");
}

async function fetchStatus(baseUrl, inboxPath) {
  try {
    const resp = await fetch(`${baseUrl}/status`, { signal: AbortSignal.timeout(1200) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    return {
      online: true,
      publicUrl: data.public_url || null,
      thinkingBots: Array.isArray(data.thinking_bots) ? data.thinking_bots : [],
      bots: Array.isArray(data.bots) && data.bots.length > 0 ? data.bots : defaultBots(),
      recentInbox: Array.isArray(data.recent_inbox) ? data.recent_inbox : [],
    };
  } catch {
    const localInbox = await readLocalInbox(inboxPath, 25);
    const bots = defaultBots();
    for (const entry of localInbox) {
      const target = bots.find((b) => b.name.toLowerCase() === (entry.bot || "").toLowerCase());
      if (target) {
        target.status = "replied";
        target.last_reply_at = entry.received_at || null;
        target.last_reply_preview = String(entry.reply || "").slice(0, 140);
        target.reply_count += 1;
      }
    }
    return {
      online: false,
      publicUrl: null,
      thinkingBots: [],
      bots,
      recentInbox: localInbox,
    };
  }
}

async function triggerAction(baseUrl, payload) {
  try {
    const resp = await fetch(`${baseUrl}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      return { ok: false, error: data.error || `HTTP ${resp.status}` };
    }
    return data;
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function run() {
  const opts = parseArgs(process.argv.slice(2));
  const state = {
    online: false,
    publicUrl: null,
    thinkingBots: [],
    bots: defaultBots(),
    recentInbox: [],
    filterIdx: 0,
    selectedIdx: 0,
    scrollOffset: 0,
    spinIdx: 0,
    inputMode: false,
    inputText: "",
    toast: null,
  };

  let toastTimer = null;
  function setToast(text, isError = false) {
    state.toast = { text, isError };
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = null;
    }, 4500);
  }

  async function refresh() {
    const snap = await fetchStatus(opts.url, opts.inboxPath);
    state.online = snap.online;
    state.publicUrl = snap.publicUrl;
    state.thinkingBots = snap.thinkingBots;
    state.bots = snap.bots;
    state.recentInbox = snap.recentInbox;
  }

  await refresh();

  if (opts.snapshot) {
    const frame = renderFrame(state, {
      cols: opts.cols || 100,
      rows: opts.rows || 30,
    });
    process.stdout.write(frame + "\n");
    process.exit(0);
  }

  let cleanedUp = false;
  let lastTitle = "";

  function updateTitle() {
    const n = state.thinkingBots.length;
    const title = n > 0 ? `Grok Bots · ${n} thinking` : "Grok Bots · ready";
    if (title !== lastTitle) {
      lastTitle = title;
      process.stdout.write(`\x1b]0;${title}\x07`);
    }
  }

  // Flicker-free drawing: skip identical frames, overwrite in place (no full-screen clear),
  // and batch each update in a synchronized-output block (ignored by terminals without support).
  let lastFrameKey = "";
  function draw() {
    const cols = opts.cols || process.stdout.columns || 100;
    const rows = opts.rows || process.stdout.rows || 30;
    const frame = renderFrame(state, { cols, rows });
    const key = `${cols}x${rows}\0${frame}`;
    if (key === lastFrameKey) {
      updateTitle();
      return;
    }
    lastFrameKey = key;
    const body = frame.split("\n").join("\x1b[K\n");
    process.stdout.write("\x1b[?2026h\x1b[H" + body + "\x1b[K\x1b[J\x1b[?2026l");
    updateTitle();
  }
  function fullRedraw() {
    lastFrameKey = "";
    process.stdout.write("\x1b[2J");
    draw();
  }

  function cleanup(code = 0) {
    if (cleanedUp) return;
    cleanedUp = true;
    clearInterval(pollTimer);
    clearInterval(spinTimer);
    if (toastTimer) clearTimeout(toastTimer);
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
      try {
        process.stdin.setRawMode(false);
      } catch {}
    }
    process.stdin.pause();
    process.stdout.write("\x1b[?25h\x1b[?1049l");
    process.exit(code);
  }

  // Enter alt-screen and hide cursor
  process.stdout.write("\x1b[?1049h\x1b[?25l");
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === "function") {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  process.on("SIGINT", () => cleanup(0));
  process.on("SIGTERM", () => cleanup(0));
  process.stdout.on("resize", fullRedraw);

  process.stdin.on("data", async (key) => {
    // Ctrl+C always exits cleanly
    if (key === "\x03") {
      cleanup(0);
      return;
    }

    const FILTERS = getFilters(state.bots);
    const visibleBots = filterBots(state.bots, FILTERS[state.filterIdx]);
    const selectedBot = visibleBots[state.selectedIdx] || state.bots[0];

    if (state.inputMode) {
      if (key === "\x1b") {
        // Escape cancels prompt
        state.inputMode = false;
        state.inputText = "";
        draw();
        return;
      }
      if (key === "\r" || key === "\n") {
        const msg = state.inputText.trim();
        state.inputMode = false;
        state.inputText = "";
        if (msg && selectedBot) {
          const action = selectedBot.name === "Grok Bot" ? "chat" : "ask_bot";
          const res = await triggerAction(opts.url, { action, bot: selectedBot.name, message: msg });
          if (res.ok) {
            setToast(`Sent to ${selectedBot.name} (req #${res.request_id})`);
            await refresh();
          } else {
            setToast(`Failed: ${res.error}`, true);
          }
        }
        draw();
        return;
      }
      if (key === "\x7f" || key === "\b") {
        state.inputText = state.inputText.slice(0, -1);
        draw();
        return;
      }
      if (!key.startsWith("\x1b")) {
        state.inputText += key;
        draw();
      }
      return;
    }

    if (key === "q" || key === "Q") {
      cleanup(0);
      return;
    }
    if (key === "\x1b[A" || key === "k") {
      state.selectedIdx = Math.max(0, state.selectedIdx - 1);
      draw();
      return;
    }
    if (key === "\x1b[B" || key === "j") {
      state.selectedIdx = Math.min(Math.max(0, visibleBots.length - 1), state.selectedIdx + 1);
      draw();
      return;
    }
    if (key === "\t") {
      state.filterIdx = (state.filterIdx + 1) % FILTERS.length;
      state.selectedIdx = 0;
      state.scrollOffset = 0;
      draw();
      return;
    }
    if (key === "a") {
      state.inputMode = true;
      state.inputText = "";
      draw();
      return;
    }
    if (key === "\r" || key === "\n") {
      if (selectedBot) {
        const res = await triggerAction(opts.url, { action: "read_chat", bot: selectedBot.name, limit: 10 });
        if (res.ok) {
          setToast(`Reading ${selectedBot.name} chat (req #${res.request_id})`);
          await refresh();
        } else {
          setToast(`Failed: ${res.error}`, true);
        }
        draw();
      }
      return;
    }
    if (key === "l") {
      const res = await triggerAction(opts.url, { action: "list_bots", bot: "Grok Bot" });
      if (res.ok) {
        setToast(`Listing Grok Bots (req #${res.request_id})`);
        await refresh();
      } else {
        setToast(`Failed: ${res.error}`, true);
      }
      draw();
    }
  });

  draw();

  const spinTimer = setInterval(() => {
    // Only animate the spinner while something is actually thinking; otherwise the frame never changes.
    if (state.thinkingBots.length === 0) return;
    state.spinIdx = (state.spinIdx + 1) % SPINNER.length;
    draw();
  }, 120);

  const pollTimer = setInterval(async () => {
    await refresh();
    draw();
  }, 400);
}

run().catch((err) => {
  process.stdout.write("\x1b[?25h\x1b[?1049l");
  console.error("[tui] fatal:", err);
  process.exit(1);
});
