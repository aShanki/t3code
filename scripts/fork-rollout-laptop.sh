#!/bin/bash
# Runs on the Linux laptop over SSH; scripts/fork-rollout.mjs sends it on stdin.
# Usage: fork-rollout-laptop.sh status | install <version> <sha256>
# status prints {version, busy}. install exits 3 after restoring the previous app and database.
set -euo pipefail
umask 077
XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XDG_RUNTIME_DIR
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
data="$HOME/.t3/userdata"
apps="$HOME/Applications/t3code"
app="$apps/T3-Code-fork.AppImage"
next="$apps/T3-Code-fork.next.AppImage"
previous="$apps/T3-Code-fork.prev.AppImage"
version_file="$apps/T3-Code-fork.version"
snapshot="$data/fork-rollout-snapshot"

# The server a running desktop started. A reused PID or a server run by hand does not count.
server_pid() {
  local pid
  pid="$(jq -er .pid "$data/server-runtime.json" 2>/dev/null)" || return 1
  [[ "$(cat "/proc/$pid/comm" 2>/dev/null)" == t3 ]] || return 1
  [[ "$(cat "/proc/$(parent_of "$pid")/comm" 2>/dev/null)" == t3code ]] || return 1
  echo "$pid"
}

parent_of() {
  awk '/^PPid:/{print $2}' "/proc/$1/status"
}

current_version() {
  if server_pid >/dev/null; then
    jq -r .serverVersion "$data/server-runtime.json"
  else
    cat "$version_file" 2>/dev/null || jq -r '.serverVersion // ""' "$data/server-runtime.json"
  fi
}

stop_desktop() {
  local server desktop
  server="$(server_pid)" || return 0
  desktop="$(parent_of "$server")"
  kill -TERM "$desktop"
  for _ in $(seq 90); do
    [[ -d "/proc/$desktop" || -d "/proc/$server" ]] || return 0
    sleep 1
  done
  kill -KILL "$desktop" "$server" 2>/dev/null || true
  sleep 2
}

start_desktop() {
  systemd-run --user --collect --quiet --unit="app-t3code-$(date +%s)" -p Type=exec \
    "$HOME/.local/bin/t3code"
}

# Database migrations run before the server answers, so allow them half an hour.
wait_for() {
  for _ in $(seq 360); do
    if server_pid >/dev/null &&
      [[ "$(curl --noproxy '*' -fsS -m 5 http://127.0.0.1:3773/.well-known/t3/environment 2>/dev/null |
        jq -r .serverVersion)" == "$1" ]]; then
      return 0
    fi
    sleep 5
  done
  return 1
}

case "${1:-}" in
  status)
    busy="$(python3 - "$data/statev2.sqlite" "$BUSY_SQL" <<'PY'
import sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True, timeout=10)
print(db.execute(sys.argv[2]).fetchone()[0])
PY
)"
    jq -cn --arg version "$(current_version)" --argjson busy "$busy" '{$version, $busy}'
    ;;
  install)
    version="$2"
    echo "$3  $next" | sha256sum --check --quiet
    chmod 755 "$next"
    running=false
    if server_pid >/dev/null; then running=true; fi
    old="$(current_version)"
    stop_desktop
    rm -rf "$snapshot"
    mkdir "$snapshot"
    # Shared extents on btrfs, so this is quick and takes no space until the database changes.
    for file in "$data"/statev2.sqlite "$data"/statev2.sqlite-wal; do
      [[ ! -e "$file" ]] || cp --reflink=auto "$file" "$snapshot/"
    done
    mv -f "$app" "$previous"
    mv -f "$next" "$app"
    echo "$version" >"$version_file"
    [[ "$running" == true ]] || exit 0
    start_desktop
    if ! wait_for "$version"; then
      stop_desktop
      # A window without a server would keep the single-instance lock from the restored app.
      systemctl --user stop 'app-t3code-*.service' 'app-com.t3tools.T3Code-*.scope' || true
      rm -f "$data"/statev2.sqlite "$data"/statev2.sqlite-wal "$data"/statev2.sqlite-shm
      cp --reflink=auto "$snapshot"/statev2.sqlite* "$data/"
      mv -f "$previous" "$app"
      echo "$old" >"$version_file"
      start_desktop
      echo "t3@$version did not start on the laptop; restored t3@$old." >&2
      exit 3
    fi
    rm -rf "$snapshot"
    ;;
  *)
    echo "Usage: fork-rollout-laptop.sh status | install <version> <sha256>" >&2
    exit 2
    ;;
esac
