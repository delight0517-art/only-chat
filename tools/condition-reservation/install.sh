#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
NODE_PATH=$(command -v node)
LABEL=com.rogan.onlychat.condition-reservation
AGENT_DIR="$HOME/Library/LaunchAgents"
STATE_DIR="$HOME/Library/Application Support/Only Chat/condition-reservation"
PLIST="$AGENT_DIR/$LABEL.plist"
TEMPLATE="$SCRIPT_DIR/$LABEL.plist"

case "$NODE_PATH" in /*) ;; *) echo "node must resolve to an absolute path" >&2; exit 1 ;; esac
mkdir -p "$AGENT_DIR" "$STATE_DIR"
chmod 700 "$STATE_DIR"
python3 - "$TEMPLATE" "$PLIST" "$NODE_PATH" "$SCRIPT_DIR/condition-reservation.js" "$STATE_DIR" <<'PY'
import pathlib, sys
template, output, node, script, state = map(pathlib.Path, sys.argv[1:])
text = template.read_text()
for key, value in {
    "__NODE_PATH__": str(node),
    "__SCRIPT_PATH__": str(script),
    "__LOG_DIR__": str(state),
}.items():
    text = text.replace(key, value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))
if "__" in text:
    raise SystemExit("unexpanded LaunchAgent placeholder")
output.write_text(text)
output.chmod(0o600)
PY
plutil -lint "$PLIST"
launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL"
echo "Installed $LABEL. Reservation remains disarmed until the explicit arm command is run."
echo "Arm: node '$SCRIPT_DIR/condition-reservation.js' arm"
