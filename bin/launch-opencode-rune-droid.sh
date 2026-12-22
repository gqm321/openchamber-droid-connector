#!/usr/bin/env bash
# Launch Rune Desktop with this repository's Droid adapter, and stop the
# adapter when Rune exits. No credentials are printed or persisted by this script.
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<'EOF'
Usage: bin/launch-opencode-rune-droid.sh [Rune arguments...]

Environment overrides:
  OCDROID_HOST          Adapter listen host (default: 127.0.0.1)
  OCDROID_PORT          Adapter listen port (default: 4096)
  OCDROID_DIRECTORY     Workspace exposed to Rune (default: current directory)
  RUNE_APP              Rune executable (default: squashfs-root/AppRun)
  RUNE_PROFILE_ROOT     Isolated Rune profile root
  OCDROID_ADAPTER_LOG   Adapter log path (default: <profile>/adapter.log)

The script starts the adapter with a random Basic Auth password, waits for
/api/info, then runs Rune in the foreground. The adapter is stopped on exit.
EOF
  exit 0
fi

HOST="${OCDROID_HOST:-127.0.0.1}"
PORT="${OCDROID_PORT:-4096}"
WORKSPACE="${OCDROID_DIRECTORY:-$PWD}"
RUNE_APP="${RUNE_APP:-$ROOT_DIR/squashfs-root/AppRun}"
PROFILE_ROOT="${RUNE_PROFILE_ROOT:-${XDG_STATE_HOME:-$HOME/.local/state}/opencode-rune-droid}"
ADAPTER_LOG="${OCDROID_ADAPTER_LOG:-$PROFILE_ROOT/adapter.log}"
SERVER_URL="http://$HOST:$PORT"
ADAPTER_PID=""

for command_name in node curl; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "Required command not found: $command_name" >&2
    exit 1
  fi
done
if [[ ! -x "$ROOT_DIR/bin/opencode-droid" ]]; then
  echo "Adapter wrapper is not executable: $ROOT_DIR/bin/opencode-droid" >&2
  exit 1
fi
if [[ ! -x "$RUNE_APP" ]]; then
  echo "Rune executable is not executable: $RUNE_APP" >&2
  echo "Set RUNE_APP to the extracted Rune AppRun or another Linux Rune binary." >&2
  exit 1
fi

mkdir -p \
  "$PROFILE_ROOT/data" \
  "$PROFILE_ROOT/config" \
  "$PROFILE_ROOT/state" \
  "$(dirname -- "$ADAPTER_LOG")"

cleanup() {
  status=$?
  trap - EXIT INT TERM
  if [[ -n "$ADAPTER_PID" ]] && kill -0 "$ADAPTER_PID" 2>/dev/null; then
    kill "$ADAPTER_PID" 2>/dev/null || true
    wait "$ADAPTER_PID" 2>/dev/null || true
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

PASSWORD="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')"
OPENCODE_SERVER_PASSWORD="$PASSWORD" \
OCDROID_DEBUG_LOG="${OCDROID_DEBUG_LOG:-$PROFILE_ROOT/http.log}" \
  "$ROOT_DIR/bin/opencode-droid" serve \
  --hostname "$HOST" \
  --port "$PORT" \
  --directory "$WORKSPACE" \
  >"$ADAPTER_LOG" 2>&1 &
ADAPTER_PID=$!

ready=0
for ((attempt = 0; attempt < 150; attempt++)); do
  if ! kill -0 "$ADAPTER_PID" 2>/dev/null; then
    echo "Adapter exited before becoming ready; last log lines:" >&2
    tail -n 50 "$ADAPTER_LOG" >&2 || true
    exit 1
  fi
  if curl -fsS -u "opencode:$PASSWORD" "$SERVER_URL/api/info" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.1
done
if [[ "$ready" -ne 1 ]]; then
  echo "Adapter did not become ready at $SERVER_URL; last log lines:" >&2
  tail -n 50 "$ADAPTER_LOG" >&2 || true
  exit 1
fi

echo "Adapter ready at $SERVER_URL (workspace: $WORKSPACE)"
echo "Adapter log: $ADAPTER_LOG"
echo "Rune profile: $PROFILE_ROOT"

OPENCODE_NO_LOCAL_SERVER=1 \
OPENCODE_SERVER_URL="$SERVER_URL" \
OPENCODE_SERVER_PASSWORD="$PASSWORD" \
XDG_DATA_HOME="$PROFILE_ROOT/data" \
XDG_CONFIG_HOME="$PROFILE_ROOT/config" \
XDG_STATE_HOME="$PROFILE_ROOT/state" \
  "$RUNE_APP" "$@"
