#!/usr/bin/env bash
# Launch Rune Desktop with this repository's Droid adapter, and stop the
# adapter when Rune exits. The Basic Auth password is kept in the Rune profile
# (mode 0600) so a restarted adapter still accepts Rune's reconnects; nothing
# is printed to the terminal.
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
  RUNE_PROFILE_ROOT     Isolated Rune profile root (Rune's own dirs: <root>/rune)
  OCDROID_ADAPTER_LOG   Adapter log path (default: <profile>/adapter.log)

The script starts the adapter (or reuses one already listening on the same
host/port with this profile's password), waits for /api/info, then runs Rune in
the foreground. The adapter is stopped on exit. The Basic Auth password is
generated once per profile and stored as <profile>/.server-password (0600).
EOF
  exit 0
fi

HOST="${OCDROID_HOST:-127.0.0.1}"
PORT="${OCDROID_PORT:-4096}"
WORKSPACE="${OCDROID_DIRECTORY:-$PWD}"
RUNE_APP="${RUNE_APP:-$ROOT_DIR/squashfs-root/AppRun}"
PROFILE_ROOT="${RUNE_PROFILE_ROOT:-${XDG_STATE_HOME:-$HOME/.local/state}/opencode-rune-droid}"
# Isolate Rune with its own RUNE_DIRS_ROOT switch instead of redirected
# XDG_*_HOME variables: child processes Rune launches (the default browser,
# the file manager, ...) inherit the environment, and a redirected
# XDG_CONFIG_HOME makes Edge/Chromium start with a brand-new profile instead
# of the user's.
RUNE_DIRS="$PROFILE_ROOT/rune"
ADAPTER_LOG="${OCDROID_ADAPTER_LOG:-$PROFILE_ROOT/adapter.log}"
PASSWORD_FILE="$PROFILE_ROOT/.server-password"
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

mkdir -p "$RUNE_DIRS" "$(dirname -- "$ADAPTER_LOG")"

# One stable password per profile: a running Rune keeps its credentials in
# memory, so a fresh random password on every launch breaks every reconnect
# after the adapter restarts.
if [[ -s "$PASSWORD_FILE" ]]; then
  PASSWORD="$(<"$PASSWORD_FILE")"
else
  PASSWORD="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')"
  (umask 077 && printf '%s' "$PASSWORD" >"$PASSWORD_FILE")
fi
chmod 600 "$PASSWORD_FILE" 2>/dev/null || true

# A second Rune launch only focuses the first instance and ignores the server
# URL/password in the environment, so refuse instead of silently doing nothing.
running_rune_pids() {
  local exe pid_dir pid exe_target environ_dump
  exe="$(readlink -f -- "$RUNE_APP")"
  for pid_dir in /proc/[0-9]*; do
    pid="${pid_dir#/proc/}"
    [[ "$pid" == "$$" ]] && continue
    [[ -e "$pid_dir/exe" ]] || continue
    exe_target="$(readlink -f -- "$pid_dir/exe" 2>/dev/null || true)"
    [[ "$exe_target" == "$exe" ]] || continue
    environ_dump="$(tr '\0' '\n' <"$pid_dir/environ" 2>/dev/null || true)"
    # Current launches isolate Rune with RUNE_DIRS_ROOT; keep matching the
    # XDG redirect used by older versions of this script so a running Rune
    # from either scheme is still detected.
    if grep -qxF "RUNE_DIRS_ROOT=$RUNE_DIRS" <<<"$environ_dump" ||
      grep -qxF "XDG_DATA_HOME=$PROFILE_ROOT/data" <<<"$environ_dump"; then
      printf '%s ' "$pid"
    fi
  done
}
RUNNING_RUNE="$(running_rune_pids)"
if [[ -n "$RUNNING_RUNE" ]]; then
  echo "Rune is already running for profile $PROFILE_ROOT (pid: ${RUNNING_RUNE% })." >&2
  echo "Close that window first: a second launch only focuses it and ignores the new server URL/password." >&2
  exit 1
fi

port_in_use() {
  node -e '
    const net = require("node:net");
    const socket = net.connect({ host: process.argv[1], port: Number(process.argv[2]) });
    const done = (code) => { socket.destroy(); process.exit(code); };
    socket.once("connect", () => done(0));
    socket.once("error", () => done(1));
    setTimeout(() => done(1), 1000);
  ' "$HOST" "$PORT"
}

# True only when the listener speaks the adapter's /api/info (same password),
# so an unrelated HTTP server on the port is not mistaken for the adapter.
adapter_answers() {
  curl -fsS -u "opencode:$PASSWORD" "$SERVER_URL/api/info" 2>/dev/null | grep -q '"capabilities"'
}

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

if port_in_use; then
  if adapter_answers; then
    echo "Reusing the adapter already listening at $SERVER_URL"
  else
    echo "Port $PORT on $HOST is already in use by another process (not this adapter)." >&2
    echo "Stop it, or pick another port with OCDROID_PORT=..." >&2
    exit 1
  fi
else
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
    if adapter_answers; then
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
fi

echo "Adapter ready at $SERVER_URL (workspace: $WORKSPACE)"
echo "Adapter log: $ADAPTER_LOG"
echo "Rune profile: $PROFILE_ROOT (Rune dirs: $RUNE_DIRS)"

OPENCODE_NO_LOCAL_SERVER=1 \
OPENCODE_SERVER_URL="$SERVER_URL" \
OPENCODE_SERVER_PASSWORD="$PASSWORD" \
RUNE_DIRS_ROOT="$RUNE_DIRS" \
  "$RUNE_APP" "$@"
