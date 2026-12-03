#!/usr/bin/env bash
# desktop.sh <work dir>
# Start a throwaway 1280x800 X11 desktop for the proof of concept: Xvfb on the first free display from :99, openbox,
# Mousepad (the allowed app) and xterm (an app the bot may not use), and an ffmpeg recording of the display.
# Every program gets a fresh HOME under <work dir> and only the variables below, so nothing reaches the real desktop.
# Writes <work dir>/desktop.env with DISPLAY and the Xvfb and ffmpeg pids. Stop it with stop-desktop.sh <work dir>.
set -euo pipefail
WORK=${1:?usage: desktop.sh <work dir>}
[ -e "$WORK" ] && { echo "$WORK exists; give a new folder so the run starts fresh" >&2; exit 1; }
mkdir -p "$WORK/home" "$WORK/logs" "$WORK/evidence"

N=99
while [ -e "/tmp/.X11-unix/X$N" ] || [ -e "/tmp/.X$N-lock" ]; do N=$((N + 1)); done
DISPLAY=":$N"
Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp > "$WORK/logs/xvfb.log" 2>&1 &
XVFB_PID=$!
for _ in $(seq 1 50); do [ -e "/tmp/.X11-unix/X$N" ] && break; sleep 0.1; done
# Another X server may have taken the number after the check above. Go on only if the lock names our Xvfb.
[ "$(tr -d ' \n' 2>/dev/null < "/tmp/.X$N-lock")" = "$XVFB_PID" ] || { echo "Xvfb did not get $DISPLAY; see $WORK/logs/xvfb.log" >&2; kill "$XVFB_PID" 2>/dev/null; exit 1; }

run() { env -i -C "$WORK/home" HOME="$WORK/home" USER=poc PATH=/usr/bin:/bin DISPLAY="$DISPLAY" LANG=C.UTF-8 PS1='$ ' setsid "$@"; }
run ffmpeg -nostdin -loglevel error -f x11grab -draw_mouse 0 -framerate 4 -video_size 1280x800 -i "$DISPLAY" \
  -c:v libx264 -preset veryfast -crf 32 -pix_fmt yuv420p "$WORK/evidence/laptop-screen.mp4" < /dev/null > "$WORK/logs/ffmpeg.log" 2>&1 &
printf 'DISPLAY=%s\nXVFB_PID=%s\nFFMPEG_PID=%s\n' "$DISPLAY" "$XVFB_PID" "$!" > "$WORK/desktop.env"

run dbus-run-session -- openbox > "$WORK/logs/openbox.log" 2>&1 &
sleep 1
run xterm -geometry 60x10+850+560 -T "scratch terminal" -e bash --norc --noprofile > "$WORK/logs/xterm.log" 2>&1 &
run dbus-run-session -- mousepad > "$WORK/logs/mousepad.log" 2>&1 &
WID=
for _ in $(seq 1 50); do
  WID=$(env -i DISPLAY="$DISPLAY" xdotool search --onlyvisible --class mousepad 2>/dev/null | head -1) || true
  [ -n "$WID" ] && break; sleep 0.2
done
[ -n "$WID" ] || { echo "Mousepad did not open; see $WORK/logs/mousepad.log, then run stop-desktop.sh $WORK" >&2; exit 1; }
env -i DISPLAY="$DISPLAY" xdotool windowmove "$WID" 40 40 windowsize "$WID" 760 520
cat "$WORK/desktop.env"
