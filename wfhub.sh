#!/bin/bash
# WFHub launcher: runs a pre-built copy of the app instead of the dev server.
#
#   wfhub          start WFHub (rebuilds automatically if the code changed)
#   wfhub update   force a rebuild, then start
#   wfhub-dev      old way (live reload while editing code)
cd "$(dirname "$0")" || exit 1
[ -f "$HOME/.cargo/env" ] && source "$HOME/.cargo/env"
APP="target/wfhub-app"

NEED=0
[ "$1" = "update" ] && NEED=1
[ ! -x "$APP" ] && NEED=1
if [ $NEED = 0 ] && [ -n "$(find src src-tauri/src src-tauri/Cargo.toml src-tauri/tauri.conf.json index.html overlay.html public -newer "$APP" -type f 2>/dev/null | head -1)" ]; then
  echo "Code changed since last build, updating..."
  NEED=1
fi

if [ $NEED = 1 ]; then
  echo "Building WFHub..."
  npm run tauri build -- --debug --no-bundle || { echo "Build failed. Paste the error to Claude."; exit 1; }
  cp target/debug/wfhub "$APP" || exit 1
  echo "Build done. WFHub is running. This window stays busy until you quit WFHub."
else
  echo "WFHub is running. This window stays busy until you quit WFHub."
fi

exec "./$APP"
