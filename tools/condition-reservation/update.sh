#!/bin/sh
set -eu
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
"$SCRIPT_DIR/install.sh"
echo "Updated the existing condition-reservation LaunchAgent; reservation state was preserved."
