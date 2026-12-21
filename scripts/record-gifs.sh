#!/bin/sh
# Re-record the README GIFs. Needs: vhs + ttyd + ffmpeg  (macOS: brew install vhs ttyd)
set -e
cd "$(dirname "$0")/.."
command -v vhs >/dev/null || { echo "vhs not found: brew install vhs ttyd" >&2; exit 1; }
mkdir -p docs/media
for t in docs/tapes/quickstart.tape docs/tapes/hud.tape; do
  echo "recording $t"
  vhs "$t"
done
ls -lh docs/media
