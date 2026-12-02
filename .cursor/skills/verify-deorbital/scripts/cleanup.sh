#!/usr/bin/env bash
# cleanup.sh [RUN_ID]  Stop what launch.sh and vd.mjs started for this run, and remove its data, browser profile and session.
# Keeps $RUN_DIR/evidence and $RUN_DIR/logs. Kills only recorded pids, and only while they still look like ours.
. "$(dirname "$0")/lib.sh"
[ $# -gt 0 ] && VD_RUN=$1
load_run || exit 1
[ -f "$RUN_DIR/browser.env" ] && . "$RUN_DIR/browser.env"
stop() { # pid, command-line fragment
  ours "$1" "$2" || return 0
  kill -TERM -- "-$1" 2>/dev/null || kill -TERM "$1" 2>/dev/null
  for _ in $(seq 1 50); do ours "$1" "$2" || return 0; sleep 0.1; done
  kill -KILL -- "-$1" 2>/dev/null || kill -KILL "$1" 2>/dev/null
}
stop "${BROWSER_PID:-}" chrome-headless-shell
stop "${APP_PID:-}" src/main.ts
stop "${FAKE_PID:-}" fake-openrouter.mjs
rm -rf "$RUN_DIR/data" "$RUN_DIR/browser-profile" "$RUN_DIR/browser.env" "$RUN_DIR/session.cookie"
grep -q '^CLEANED=' "$RUN_DIR/state.env" || echo "CLEANED=1" >> "$RUN_DIR/state.env"
echo "cleaned $RUN; evidence kept in $RUN_DIR/evidence ($(find "$RUN_DIR/evidence" -type f | wc -l) files)"
