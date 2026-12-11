#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET_APP="${ONLY_CHAT_APP_PATH:-$HOME/Applications/Only Chat.app}"
TARGET_DIR="$(dirname "$TARGET_APP")"
WAIT_PID="${ONLY_CHAT_WAIT_PID:-}"
QUIT_APP="${ONLY_CHAT_QUIT_APP:-1}"
SKIP_RELAUNCH="${ONLY_CHAT_SKIP_RELAUNCH:-0}"

STAGING_ROOT="$(mktemp -d /tmp/onlychat-rebuild-XXXXXX)"
STAGED_APP="$STAGING_ROOT/Only Chat.app"
ROLLBACK_APP="$TARGET_DIR/.Only Chat.rollback-prev.app"

cleanup() {
  rm -rf "$STAGING_ROOT"
}
trap cleanup EXIT INT TERM

# 1. Build and verify into temporary staging first so the live app stays intact if compilation fails.
ONLY_CHAT_APP_PATH="$STAGED_APP" "$ROOT/scripts/build-macos-app.sh"

# 2. Gracefully stop the currently running Only Chat app / server if requested.
if [ "$QUIT_APP" = "1" ]; then
  osascript -e 'tell application id "com.rogan.onlychat" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do
    if ! pgrep -f "$TARGET_APP/Contents/MacOS/OnlyChat" >/dev/null 2>&1; then
      break
    fi
    sleep 0.2
  done
  pkill -TERM -f "$TARGET_APP/Contents/MacOS/OnlyChat" >/dev/null 2>&1 || true
fi

if [ -n "$WAIT_PID" ]; then
  for _ in $(seq 1 50); do
    if ! kill -0 "$WAIT_PID" >/dev/null 2>&1; then
      break
    fi
    sleep 0.2
  done
fi

# 3. Atomically swap the verified bundle while keeping a rollback copy.
mkdir -p "$TARGET_DIR"
if [ -e "$TARGET_APP" ]; then
  rm -rf "$ROLLBACK_APP"
  mv "$TARGET_APP" "$ROLLBACK_APP"
fi

if ! mv "$STAGED_APP" "$TARGET_APP"; then
  if [ -e "$ROLLBACK_APP" ] && [ ! -e "$TARGET_APP" ]; then
    mv "$ROLLBACK_APP" "$TARGET_APP"
  fi
  echo "Failed to install rebuilt app at: $TARGET_APP" >&2
  exit 1
fi

echo "Rebuilt and installed: $TARGET_APP"

if [ "$SKIP_RELAUNCH" != "1" ]; then
  open "$TARGET_APP"
  echo "Relaunched: $TARGET_APP"
fi
