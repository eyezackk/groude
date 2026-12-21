#!/bin/sh
# groude installer: checks Node, installs dependencies, links the `groude` command, runs the tests.
set -e
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Node.js 18.18+ is required: https://nodejs.org" >&2; exit 1; }
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if (a<18||(a===18&&b<18)) { console.error("Node "+process.versions.node+" is too old (need 18.18+)"); process.exit(1) }'
echo "› installing dependencies"; npm ci --no-audit --no-fund --silent
echo "› running tests"; npm test --silent >/dev/null 2>&1 && echo "✓ tests pass" || { echo "✗ tests failed: run npm test to see why" >&2; exit 1; }
if npm link --silent >/dev/null 2>&1; then
  echo "✓ linked: $(command -v groude || echo 'groude (open a new shell if not found)')"
else
  echo "! could not npm link (permissions?). Use: alias groude='node $(pwd)/bin/groude.mjs'"
fi
for t in rex tmux tailscale claude; do command -v $t >/dev/null && echo "  found $t" || echo "  (optional) $t not found"; done
echo
echo "Next:  groude demo --autoplay     (try it, no setup)"
echo "       groude init --mock|--live && groude up --hud && groude doctor --e2e && groude register"
