#!/bin/bash
# Desktop session for the interface measurements: Xvfb, openbox, D-Bus and an unlocked keyring,
# all as the `bench` account. Prints the D-Bus address into $BENCH_ROOT/run/dbus.
set -euo pipefail
source "$(dirname "$0")/env.sh"
for d in ${1:-$BENCH_DISPLAY}; do
  [ -e "/tmp/.X11-unix/X${d#:}" ] || { nohup Xvfb "$d" -screen 0 1400x900x24 -nolisten tcp >/dev/null 2>&1 & sleep 1; }
  setpriv --reuid=bench --regid=bench --init-groups env -i HOME=/home/bench PATH=/usr/bin:/bin DISPLAY="$d" \
    nohup openbox >/dev/null 2>&1 &
done
if [ ! -f "$BENCH_ROOT/run/dbus" ]; then
  setpriv --reuid=bench --regid=bench --init-groups env -i HOME=/home/bench PATH=/usr/bin:/bin \
    dbus-daemon --session --fork --print-address 1 > "$BENCH_ROOT/run/dbus"
  as() { setpriv --reuid=bench --regid=bench --init-groups env -i HOME=/home/bench PATH=/usr/bin:/bin \
    DBUS_SESSION_BUS_ADDRESS="$(cat "$BENCH_ROOT/run/dbus")" "$@"; }
  printf bench | as gnome-keyring-daemon --unlock --components=secrets >/dev/null
  sleep 1
  printf orbit-secret | as secret-tool store --label orbit-bench service com.orbit.app username bench-s3
fi
