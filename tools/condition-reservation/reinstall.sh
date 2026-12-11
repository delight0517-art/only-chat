#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
"$SCRIPT_DIR/install.sh"
echo "Reinstalled the Only Chat condition-reservation LaunchAgent; the armed reservation and evidence were preserved."
