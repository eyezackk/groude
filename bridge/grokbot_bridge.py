#!/usr/bin/env python3
"""
Lightweight two-way bridge between Rex (superlogical.com/rex) / Claude Code and Grok Bot.

Two modes:
1. Client CLI (Rex/Claude Code -> Grok Bot):
   export GROKBOT_WEBHOOK_URL="https://..."
   export GROKBOT_WEBHOOK_KEY="whsec_..."      # sender key from Grok Bot routine panel (optional if URL carries token)
   export REX_REPLY_URL="https://<your-tailscale-funnel>/reply"  # optional callback URL

   python3 grokbot_bridge.py list-bots
   python3 grokbot_bridge.py read-chat --bot "UI & Components" --limit 10
   python3 grokbot_bridge.py ask --bot "AI & Agents" --message "Any standout agentic repos today?"
   python3 grokbot_bridge.py chat --message "Summarize my Morning Podcasts pick today"

2. Callback Relay Server (Grok Bot -> Rex Claude Code pane):
   python3 grokbot_bridge.py serve --port 8787 --default-pane claude
   # Expose over HTTPS with: tailscale funnel 8787
   # Every reply POSTed to /reply is logged to ~/.rex-grokbot-inbox.jsonl AND injected into the Rex pane via `rex send`.
"""

import argparse
import datetime
import hashlib
import hmac
import http.server
import json
import os
import subprocess
import sys
import time
import urllib.request
import uuid

INBOX_PATH = os.path.expanduser("~/.rex-grokbot-inbox.jsonl")


def sign_stripe_style(secret: str, raw_body: bytes) -> str:
    ts = str(int(time.time()))
    signed = f"{ts}.".encode("utf-8") + raw_body
    sig = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
    return f"t={ts},v1={sig}"


def send_webhook(payload: dict) -> None:
    url = os.environ.get("GROKBOT_WEBHOOK_URL", "").strip()
    if not url:
        sys.exit("Error: set GROKBOT_WEBHOOK_URL to your Grok Bot routine's webhook URL.")

    raw_body = json.dumps(payload).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "rex-grokbot-bridge/1.0",
    }

    key = os.environ.get("GROKBOT_WEBHOOK_KEY", "").strip()
    if key:
        # Send both Bearer and Stripe-style HMAC header so whichever verification mode is active works cleanly.
        headers["Authorization"] = f"Bearer {key}"
        headers["X-Webhook-Signature"] = sign_stripe_style(key, raw_body)

    req = urllib.request.Request(url, data=raw_body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            print(f"Sent to Grok Bot (HTTP {resp.status}, request_id={payload['request_id']})")
            if body.strip():
                print(body.strip())
    except Exception as e:
        sys.exit(f"Webhook POST failed: {e}")


def make_handler(default_pane: str, callback_token: str):
    class ReplyHandler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path not in ("/reply", "/"):
                self.send_response(404)
                self.end_headers()
                return

            if callback_token:
                auth = self.headers.get("Authorization", "")
                if auth != f"Bearer {callback_token}":
                    self.send_response(401)
                    self.end_headers()
                    return

            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            try:
                data = json.loads(raw.decode("utf-8"))
            except Exception:
                self.send_response(400)
                self.end_headers()
                return

            data["received_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
            with open(INBOX_PATH, "a", encoding="utf-8") as f:
                f.write(json.dumps(data, ensure_ascii=False) + "\n")

            pane = default_pane  # ignore remote-supplied pane; relay decides
            bot = data.get("bot", "Grok Bot")
            reply = data.get("reply", "").strip()

            if pane and reply:
                msg = f"\n[Grok Bot / {bot}]: {reply}\n"
                try:
                    subprocess.run(["rex", "send", "-b", pane, msg], check=False)
                except FileNotFoundError:
                    print("Warning: `rex` CLI not found in PATH; saved reply to inbox file only.", file=sys.stderr)

            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"ok":true}\n')

        def log_message(self, fmt, *args):
            print(f"[rex-grokbot-bridge] {fmt % args}")

    return ReplyHandler


def main():
    parser = argparse.ArgumentParser(description="Rex <-> Grok Bot two-way bridge")
    sub = parser.add_subparsers(dest="cmd", required=True)

    def add_common(p):
        p.add_argument("--pane", default=os.environ.get("REX_PANE", "claude"), help="Rex pane label for replies")
        p.add_argument("--reply-url", default=os.environ.get("REX_REPLY_URL", ""), help="HTTPS callback URL")
        p.add_argument("--notify-chat", action="store_true", help="Also post reply in Grok Bot app chat")

    p_list = sub.add_parser("list-bots", help="List all Grok Bots")
    add_common(p_list)

    p_read = sub.add_parser("read-chat", help="Read recent messages from a Grok Bot chat")
    p_read.add_argument("--bot", required=True, help="Bot name or id (e.g. 'UI & Components')")
    p_read.add_argument("--limit", type=int, default=10, help="Number of messages (default 10)")
    add_common(p_read)

    p_ask = sub.add_parser("ask", help="Send a question to a specific Grok Bot")
    p_ask.add_argument("--bot", required=True, help="Bot name or id")
    p_ask.add_argument("--message", required=True, help="Message to send")
    add_common(p_ask)

    p_chat = sub.add_parser("chat", help="Chat directly with primary Grok Bot")
    p_chat.add_argument("--message", required=True, help="Message to send")
    add_common(p_chat)

    p_serve = sub.add_parser("serve", help="Run local callback relay server that injects replies into Rex")
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--port", type=int, default=8787)
    p_serve.add_argument("--default-pane", default=os.environ.get("REX_PANE", "claude"))

    args = parser.parse_args()

    if args.cmd == "serve":
        token = os.environ.get("REX_CALLBACK_TOKEN", "").strip()
        server = http.server.ThreadingHTTPServer(
            (args.host, args.port),
            make_handler(args.default_pane, token),
        )
        print(f"Listening on http://{args.host}:{args.port}/reply (default Rex pane: {args.default_pane})")
        print(f"Inbox log: {INBOX_PATH}")
        server.serve_forever()
        return

    payload = {
        "request_id": str(uuid.uuid4())[:8],
        "pane": args.pane,
        "notify_chat": args.notify_chat,
    }
    if args.reply_url:
        payload["reply_url"] = args.reply_url
    if os.environ.get("REX_CALLBACK_TOKEN"):
        payload["reply_bearer"] = os.environ["REX_CALLBACK_TOKEN"]

    if args.cmd == "list-bots":
        payload["action"] = "list_bots"
    elif args.cmd == "read-chat":
        payload["action"] = "read_chat"
        payload["bot"] = args.bot
        payload["limit"] = args.limit
    elif args.cmd == "ask":
        payload["action"] = "ask_bot"
        payload["bot"] = args.bot
        payload["message"] = args.message
    elif args.cmd == "chat":
        payload["action"] = "chat"
        payload["bot"] = "Grok Bot"
        payload["message"] = args.message

    send_webhook(payload)


if __name__ == "__main__":
    main()
