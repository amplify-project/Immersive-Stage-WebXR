#!/usr/bin/env bash
# Fails if a page or app module pulls something from the internet at load time.
# The server needs no internet; the browser must not either (LAN with no uplink).
# A new library with <script src="https://…"> goes to src/vendor/ instead.
cd "$(dirname "$0")/.."
hits=$(grep -rnE "https?://(cdn|fonts|unpkg|cdnjs)|googleapis|gstatic|jsdelivr|cdnjs" \
  index.html channel-test.html test.html editor.html shared-space.html timing.html \
  src/app src/styles 2>/dev/null)
if [[ -n "$hits" ]]; then echo "External load-time references:"; echo "$hits"; exit 1; fi
echo "offline check OK: no CDN / Google Fonts references"
