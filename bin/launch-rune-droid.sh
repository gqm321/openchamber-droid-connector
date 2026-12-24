#!/bin/sh
# POSIX entry point for the cross-platform Node launcher.
# Usage: bin/launch-rune-droid.sh [Rune arguments...]
set -eu
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "launch-rune-droid: node (22+) is required on PATH" >&2
  exit 1
fi
exec node "$SCRIPT_DIR/launch-rune-droid.mjs" "$@"
