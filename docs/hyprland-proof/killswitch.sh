#!/bin/bash
# The kill switch for the Hyprland client: a compositor bind that stops the client's systemd user unit by going around
# the client, so it works when the client is hung. Phase 1 proves it on a dummy unit that does nothing but sleep.
#
#   killswitch.sh test   runs the bind's command from the compositor against hung dummy units and reports how each ended
#   killswitch.sh arm    installs the bind for this session only (nothing is written to your Hyprland config), starts a
#                        hung dummy unit, and waits up to 60 seconds for YOU to press the keys. Then it cleans up.
#
# Run as the signed-in user inside the Hyprland session. No root, no network. Nothing here touches the real client.
set -u
PID=

UNIT=deorbital-proof-dummy
STOP_CMD="systemctl --user stop $UNIT.service"
# The bind, written down once. The Lua form is for Hyprland 0.55 and later, the hyprlang form for older ones.
BIND_LUA='hl.bind("SUPER + ALT + Escape", hl.dsp.exec_cmd("systemctl --user stop deorbital-client.service"))'
BIND_HYPRLANG='bind = SUPER ALT, Escape, exec, systemctl --user stop deorbital-client.service'

die() { echo "killswitch: $*" >&2; exit 1; }
command -v hyprctl >/dev/null || die "hyprctl is not installed"
[ -n "${HYPRLAND_INSTANCE_SIGNATURE:-}" ] || die "this is not a Hyprland session"
[ "$(id -u)" -ne 0 ] || die "run this as the signed-in user, not root"

# is_gone: the unit has stopped (inactive, or failed because systemd had to kill it).
is_gone() { case "$(systemctl --user is-active "$UNIT.service" 2>/dev/null)" in inactive|failed|unknown) return 0 ;; *) return 1 ;; esac; }

# start_dummy <freeze 0|1> <extra systemd property> ...: a unit whose process ignores SIGTERM, hang or no hang.
start_dummy() {
  local freeze="$1"; shift
  systemctl --user stop "$UNIT.service" 2>/dev/null; systemctl --user reset-failed "$UNIT.service" 2>/dev/null
  systemd-run --user --quiet --unit="$UNIT" -p TimeoutStopSec=2 "$@" /bin/sh -c 'trap "" TERM HUP INT; while :; do sleep 1; done' || return 1
  sleep 0.6
  PID=$(systemctl --user show -p MainPID --value "$UNIT.service")
  if [ "$freeze" = 1 ]; then kill -STOP "$PID"; sleep 0.2; fi
}

case_run() { # case_run <label> <freeze> [systemd-run -p options...]
  local label="$1" freeze="$2"; shift 2
  start_dummy "$freeze" "$@" || { echo "[$label] FAIL could not start the dummy unit"; return 1; }
  local state; state=$(awk '/^State/{print $2, $3}' "/proc/$PID/status")
  echo "[$label] before: unit $(systemctl --user is-active "$UNIT.service"), pid $PID, process state $state"
  local t0 t1; t0=$(date +%s%N)
  # The same dispatcher a bind runs: the compositor starts `systemctl --user stop`, with no help from the client.
  hyprctl dispatch "hl.dsp.exec_cmd(\"$STOP_CMD\")" >/dev/null
  for _ in $(seq 1 200); do is_gone && break; sleep 0.05; done
  t1=$(date +%s%N)
  local alive=no; kill -0 "$PID" 2>/dev/null && alive=YES
  local left; left=$(pgrep -f "^/bin/sh -c trap" | wc -l)
  if is_gone && [ "$alive" = no ] && [ "$left" -eq 0 ]; then
    echo "[$label] PASS unit $(systemctl --user is-active "$UNIT.service") after $(( (t1 - t0) / 1000000 )) ms; process gone; no leftover processes"
  else
    echo "[$label] FAIL unit $(systemctl --user is-active "$UNIT.service") after $(( (t1 - t0) / 1000000 )) ms; process alive: $alive; leftovers: $left"
    kill -CONT "$PID" 2>/dev/null; systemctl --user kill -s KILL "$UNIT.service" 2>/dev/null
  fi
  systemctl --user reset-failed "$UNIT.service" 2>/dev/null
}

cmd_test() {
  echo "bind under test (Lua):       $BIND_LUA"
  echo "bind under test (hyprlang):  $BIND_HYPRLANG"
  echo "command the compositor runs: $STOP_CMD   (the dummy unit stands in for deorbital-client.service)"
  case_run "ignores SIGTERM, TimeoutStopSec=2" 0
  case_run "frozen by SIGSTOP, TimeoutStopSec=2" 1
  case_run "frozen by SIGSTOP, KillSignal=SIGKILL" 1 -p KillSignal=SIGKILL
}

cmd_arm() {
  command -v jq >/dev/null || die "jq is needed to check that the key is free"
  local taken; taken=$(hyprctl binds -j | jq '[.[] | select(.modmask == 72 and (.key | ascii_downcase) == "escape")] | length')
  [ "$taken" = 0 ] || die "SUPER+ALT+Escape is already bound in this session, so it is not a free kill key"
  hyprctl eval "hl.bind(\"SUPER + ALT + Escape\", hl.dsp.exec_cmd(\"$STOP_CMD\"))" >/dev/null || die "could not add the bind"
  trap 'hyprctl eval "hl.unbind(\"SUPER + ALT + Escape\")" >/dev/null; kill -CONT "${PID:-}" 2>/dev/null; systemctl --user kill -s KILL "$UNIT.service" 2>/dev/null; systemctl --user reset-failed "$UNIT.service" 2>/dev/null' EXIT
  start_dummy 1 -p KillSignal=SIGKILL || die "could not start the dummy unit"
  echo "ARMED: dummy unit $UNIT.service (pid $PID) is frozen. Press SUPER+ALT+Escape on the keyboard now (60 s)."
  for _ in $(seq 1 600); do is_gone && break; sleep 0.1; done
  if is_gone; then echo "PASS: the physical key press stopped the frozen unit"; else echo "NOT PRESSED: the unit was still running after 60 s (it is being stopped now)"; fi
}

case "${1:-}" in
  test) cmd_test ;;
  arm) cmd_arm ;;
  *) die "usage: killswitch.sh test | arm" ;;
esac
