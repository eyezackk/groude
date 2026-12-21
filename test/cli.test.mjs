// CLI tests: run the real `groude` binary against a throwaway GROUDE_HOME.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { parseEnv } from "../bin/groude.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "groude.mjs");
const run = (args, env = {}) =>
  spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", REX_BLOCK: "", TMUX: "", ...env } });

test("parseEnv handles quotes, export and inline comments", () => {
  const env = parseEnv(['export A="1"', "B='two words'", 'C=""   # comment', "D=plain # c", "# skip", "bad line"].join("\n"));
  assert.deepEqual(env, { A: "1", B: "two words", C: "", D: "plain" });
});

test("init --mock writes a private config with distinct secrets and never prints them", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "groude-cli-"));
  const r = run(["init", "--mock", "--yes", "--port", "9911"], { GROUDE_HOME: home });
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(home, "env");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const cfg = parseEnv(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.GROUDE_MODE, "mock");
  assert.equal(cfg.PORT, "9911");
  assert.notEqual(cfg.REX_MCP_TOKEN, cfg.CLAUDE_MCP_TOKEN);
  for (const k of ["REX_MCP_TOKEN", "CLAUDE_MCP_TOKEN", "GROKBOT_WEBHOOK_KEY"]) {
    assert.equal(cfg[k].length, 48);
    assert.ok(!r.stdout.includes(cfg[k]), `${k} leaked to stdout`);
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test("init --live refuses a non-https webhook", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "groude-cli-"));
  const r = run(["init", "--live", "--yes", "--webhook-url", "http://insecure", "--public-url", "https://x.example"], { GROUDE_HOME: home });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /https/);
  fs.rmSync(home, { recursive: true, force: true });
});

test("demo --cli completes a round trip", () => {
  const r = run(["demo", "--cli", "--port", String(9600 + Math.floor(Math.random() * 300))]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Your Grok Bots/);
  assert.match(r.stdout, /AI & Agents Scout \(mock\) received/);
});

test("commands without config explain what to do", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "groude-cli-"));
  const r = run(["list"], { GROUDE_HOME: home });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /groude init/);
  fs.rmSync(home, { recursive: true, force: true });
});

test("init --live does not print the webhook key or the webhook URL's secret path", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "groude-cli-"));
  const url = "https://hooks.example.com/automations/webhook/0123456789abcdef-secret-id";
  const r = run(["init", "--live", "--yes", "--webhook-url", url, "--public-url", "https://x.example"], { GROUDE_HOME: home, GROKBOT_WEBHOOK_KEY: "k".repeat(40) });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes("0123456789abcdef-secret-id"), "webhook path leaked");
  assert.ok(!r.stdout.includes("k".repeat(40)), "webhook key leaked");
  assert.match(r.stdout, /hooks\.example\.com/);
  fs.rmSync(home, { recursive: true, force: true });
});
