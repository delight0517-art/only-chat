#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
LABEL=com.rogan.onlychat.condition-reservation
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
node "$SCRIPT_DIR/condition-reservation.js" cancel
launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
rm -f "$PLIST"
echo "Uninstalled $LABEL. Reservation evidence and state were preserved."
