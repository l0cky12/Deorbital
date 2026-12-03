#!/usr/bin/env bash
# stop-desktop.sh <work dir>  Stop what desktop.sh started: ffmpeg first, with SIGTERM so the recording gets its index
# (a background job ignores SIGINT), then every process of this user whose HOME is <work dir>/home, then Xvfb.
set -uo pipefail
WORK=${1:?usage: stop-desktop.sh <work dir>}
. "$WORK/desktop.env"
is() { tr '\0' ' ' 2>/dev/null < "/proc/$1/cmdline" | grep -qF -- "$2"; } # a pid may have been reused since the start
if is "$FFMPEG_PID" "$WORK/evidence/laptop-screen.mp4"; then
  kill -TERM "$FFMPEG_PID"; for _ in $(seq 1 50); do kill -0 "$FFMPEG_PID" 2>/dev/null || break; sleep 0.1; done
fi
ours() { for p in $(pgrep -u "$(id -u)"); do tr '\0' '\n' 2>/dev/null < "/proc/$p/environ" | grep -qxF "HOME=$WORK/home" && echo "$p"; done; }
kill $(ours) 2>/dev/null; sleep 1; kill -KILL $(ours) 2>/dev/null
is "$XVFB_PID" "Xvfb $DISPLAY " && kill "$XVFB_PID"
rm -f "$WORK/desktop.env"
echo "desktop stopped"
