#!/usr/bin/env bash
# stop-desktop.sh <work dir>  Stop what desktop.sh started: ffmpeg first, with SIGTERM so the recording gets its index
# (a background job ignores SIGINT), then every process of this user whose HOME is <work dir>/home, then Xvfb.
set -uo pipefail
WORK=$(realpath -m "${1:?usage: stop-desktop.sh <work dir>}")
. "$WORK/desktop.env"
# A pid counts as ours only while its start time is the one desktop.sh recorded, since pids are reused.
is() { [ "$(sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f20)" = "$2" ]; }
if is "$FFMPEG_PID" "$FFMPEG_START"; then
  kill -TERM "$FFMPEG_PID"; for _ in $(seq 1 50); do is "$FFMPEG_PID" "$FFMPEG_START" || break; sleep 0.1; done
fi
ours() { for p in $(pgrep -u "$(id -u)"); do tr '\0' '\n' 2>/dev/null < "/proc/$p/environ" | grep -qxF "HOME=$WORK/home" && echo "$p"; done; }
kill $(ours) 2>/dev/null; sleep 1; kill -KILL $(ours) 2>/dev/null
is "$XVFB_PID" "$XVFB_START" && kill "$XVFB_PID"
rm -f "$WORK/desktop.env"
echo "desktop stopped"
