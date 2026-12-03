#!/bin/bash
# Runs every desktop command of the Hyprland client for real, on one monitor, against a sandbox workspace, and writes
# the evidence. Run it as the signed-in user inside the Hyprland session:
#
#   docs/hyprland-proof/runbook.sh <monitor> [evidence-dir]        for example: runbook.sh DP-4
#
# No root, no network, no ydotool, no /dev/uinput. It uses client/hyprland-probe.ts, which wraps grim, hyprctl, wlrctl,
# wtype and wl-clipboard. The test window is `wev`, which prints the pointer and key events it receives, so every
# result is read from what the window really got and not from what the tool says it sent.
#
# While it runs (about 30 seconds) the sandbox workspace is shown on <monitor>, and the pointer and keyboard are used.
# Leave the mouse and keyboard alone. It puts your workspaces, focus, pointer and clipboard back when it ends.
# Clicks land only inside the wev window. Moves to the monitor's corners are hover only.
set -u

MON="${1:-}"
[ -n "$MON" ] || { echo "usage: runbook.sh <monitor name, as in hyprctl monitors>" >&2; exit 2; }
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="${2:-$ROOT/docs/hyprland-proof/evidence/$MON}"
SB=deorbital-sandbox
OTHER=deorbital-other
TMP=$(mktemp -d)
chmod 700 "$TMP"
mkdir -p "$OUT"

[ -n "${HYPRLAND_INSTANCE_SIGNATURE:-}" ] || { echo "runbook: this is not a Hyprland session" >&2; exit 2; }
[ "$(id -u)" -ne 0 ] || { echo "runbook: run this as the signed-in user, not root" >&2; exit 2; }
for t in hyprctl grim wtype wlrctl wl-copy wl-paste jq wev node magick stdbuf; do
  command -v "$t" >/dev/null || { echo "runbook: $t is not installed" >&2; exit 2; }
done

probe() { DEORBITAL_SANDBOX="$SB" node --disable-warning=ExperimentalWarning "$ROOT/client/hyprland-probe.ts" "$@"; }
dispatch() { hyprctl dispatch "$1" >/dev/null; }
focus_ws() { dispatch "hl.dsp.focus({ workspace = \"$1\" })"; }

PASS=0; FAIL=0
RESULTS="$OUT/results.txt"; : > "$RESULTS"
say() { echo "$*" | tee -a "$RESULTS"; }
check() { # check <label> <got> <want>
  if [ "$2" = "$3" ]; then PASS=$((PASS + 1)); say "PASS  $1"; else FAIL=$((FAIL + 1)); say "FAIL  $1 (got: $2, want: $3)"; fi
}

# ---- remember what to put back
declare -A ORIG_WS
while read -r name ws; do ORIG_WS[$name]="$ws"; done < <(hyprctl -j monitors | jq -r '.[] | "\(.name) \(.activeWorkspace.name)"')
ORIG_WIN=$(hyprctl -j activewindow | jq -r '.address // empty')
ORIG_CURSOR=$(hyprctl cursorpos | tr -d ' ')
CLIP_TYPE=$(wl-paste -l 2>/dev/null | head -1)
CLIP_FILE=""
if [ -n "$CLIP_TYPE" ]; then CLIP_FILE="$TMP/clipboard.saved"; wl-paste -t "$CLIP_TYPE" > "$CLIP_FILE" 2>/dev/null; chmod 600 "$CLIP_FILE"; fi
WEV_PIDS=()

cleanup() {
  for p in "${WEV_PIDS[@]}"; do kill "$p" 2>/dev/null; done
  sleep 0.3
  for m in "${!ORIG_WS[@]}"; do focus_ws "${ORIG_WS[$m]}"; done
  [ -n "$ORIG_WIN" ] && dispatch "hl.dsp.focus({ window = \"address:$ORIG_WIN\" })"
  dispatch "hl.dsp.cursor.move({ x = ${ORIG_CURSOR%,*}, y = ${ORIG_CURSOR#*,} })"
  if [ -n "$CLIP_FILE" ]; then wl-copy -t "$CLIP_TYPE" < "$CLIP_FILE" 2>/dev/null; fi
  rm -rf "$TMP"
}
trap cleanup EXIT

# ---- test windows
# launch_wev <workspace> <log>: opens wev on that workspace and focuses it; its pid is left in WEV_PID.
# It must not run in a $(...) subshell, or WEV_PIDS would not remember the pid for cleanup.
WEV_PID=""
launch_wev() {
  : > "$2"
  hyprctl dispatch "hl.dsp.exec_cmd(\"sh -c 'exec stdbuf -oL wev > $2 2>&1'\", { workspace = \"name:$1\" })" >/dev/null
  local pid=""
  for _ in $(seq 1 50); do
    pid=$(hyprctl -j clients | jq -r --arg w "$1" '[.[] | select(.class == "wev" and .workspace.name == $w)][0].pid // empty')
    [ -n "$pid" ] && break; sleep 0.1
  done
  [ -n "$pid" ] || return 1
  WEV_PIDS+=("$pid"); WEV_PID="$pid"
  dispatch "hl.dsp.focus({ window = \"pid:$pid\" })"; sleep 0.4
}

# What a wev log got after line $2: pressed key names, the last pointer position, scroll steps.
keys_after() { awk -v from="$2" 'NR > from && /state: 1 \(pressed\)/ { p = 1; next } p && /sym:/ { gsub(/^ +sym: /, ""); split($0, a, / +\(/); printf "%s ", a[1]; p = 0 }' "$1" | sed 's/ $//'; }
pointer_after() { awk -v from="$2" 'NR > from && /(motion|enter):.*x, y:/ { l = $0 } END { sub(/.*x, y: /, "", l); gsub(/\.000000/, "", l); gsub(/ /, "", l); print l }' "$1"; }
axis_after() { awk -v from="$2" 'NR > from && /axis_value120/ { gsub(/.*axis: [01] \(/, ""); gsub(/\).*value120: /, ":"); printf "%s ", $0 }' "$1" | sed 's/ $//'; }
count_after() { awk -v from="$2" -v pat="$3" 'NR > from && $0 ~ pat { n++ } END { print n + 0 }' "$1"; }
lines() { wc -l < "$1"; }

# ---- environment
{
  echo "session type: ${XDG_SESSION_TYPE:-unset}"
  hyprctl version | sed -n 1p
  echo "packages: $(pacman -Q grim slurp wtype wl-clipboard jq wlrctl wev 2>/dev/null | tr '\n' ' ')"
  echo "node: $(node -v)"
  echo "uid is not 0: $([ "$(id -u)" -ne 0 ] && echo yes)"
} > "$OUT/environment.txt"
cat "$OUT/environment.txt" >> "$RESULTS"
check "session type is wayland" "${XDG_SESSION_TYPE:-unset}" "wayland"
probe monitors | jq '[.[] | {name, width, height, scale, x, y, transform, logical}]' > "$OUT/monitors.json"
MJ=$(probe monitors | jq --arg m "$MON" '.[] | select(.name == $m)')
[ -n "$MJ" ] || { say "FAIL  no monitor named $MON"; exit 2; }
MX=$(jq .x <<< "$MJ"); MY=$(jq .y <<< "$MJ"); LW=$(jq .logical.width <<< "$MJ"); LH=$(jq .logical.height <<< "$MJ"); SCALE=$(jq .scale <<< "$MJ")
say "monitor $MON: mode $(jq .width <<< "$MJ")x$(jq .height <<< "$MJ"), scale $SCALE, transform $(jq .transform <<< "$MJ"), position $MX,$MY, layout size ${LW}x${LH}"

# ---- the sandbox workspace on this monitor, with a wev window
dispatch "hl.dsp.focus({ monitor = \"$MON\" })"
focus_ws "name:$SB"; sleep 0.4
SHOWING=$(hyprctl -j monitors | jq -r --arg m "$MON" '.[] | select(.name == $m) | .activeWorkspace.name')
if [ "$SHOWING" != "$SB" ]; then dispatch "hl.dsp.workspace.move({ workspace = \"name:$SB\", monitor = \"$MON\" })"; focus_ws "name:$SB"; sleep 0.4; fi
check "the sandbox workspace is showing on $MON" "$(hyprctl -j monitors | jq -r --arg m "$MON" '.[] | select(.name == $m) | .activeWorkspace.name')" "$SB"
LOG1="$TMP/wev1.log"
launch_wev "$SB" "$LOG1" || { say "FAIL  could not start wev on the sandbox workspace"; exit 2; }
probe window > "$OUT/window.json"
check "the focused window is wev on the sandbox workspace" "$(jq -r '.class + " " + .workspace' "$OUT/window.json")" "wev $SB"
WX=$(jq .at.x "$OUT/window.json"); WY=$(jq .at.y "$OUT/window.json"); WW=$(jq .size.width "$OUT/window.json"); WH=$(jq .size.height "$OUT/window.json")
say "wev window: at $WX,$WY size ${WW}x${WH} (layout pixels)"
sleep 0.3

# ---- 1. screenshot size and orientation
SHOT="$TMP/shot.jpg"
R=$(probe shot "$MON" "$SHOT")
check "grim -s 1 image is the monitor's layout size" "$(jq -r '"\(.size.width)x\(.size.height)"' <<< "$R")" "${LW}x${LH}"
grim -s 1 -o "$MON" -t png "$TMP/full.png"
grim -s 1 -g "$WX,$WY ${WW}x${WH}" -t png "$TMP/region.png"
magick "$TMP/full.png" -crop "${WW}x${WH}+$((WX - MX))+$((WY - MY))" +repage "$TMP/crop.png"
AE=$(magick compare -metric AE "$TMP/region.png" "$TMP/crop.png" null: 2>&1 | awk '{print $1}')
check "image pixel (x,y) is layout point (monitor position + x,y): the window region of the image equals grim's layout region" "$AE" "0"
cp "$TMP/region.png" "$OUT/sandbox-window.png"

# ---- 2. image pixel -> pointer, checked where wev receives the click
printf 'pixel\texpected layout point\tpointer read back\twev surface point (expected)\twev surface point (got)\tresult\n' > "$OUT/conversion.tsv"
hover_points=("0,0" "$((LW - 1)),0" "0,$((LH - 1))" "$((LW - 1)),$((LH - 1))" "$((LW / 2)),$((LH / 2))")
click_points=("$((WX - MX + 10)),$((WY - MY + 10))" "$((WX - MX + WW / 2)),$((WY - MY + WH / 2))" "$((WX - MX + WW - 10)),$((WY - MY + WH - 10))" "$((WX - MX + 100)),$((WY - MY + WH - 50))")
for pt in "${hover_points[@]}"; do
  px=${pt%,*}; py=${pt#*,}
  R=$(probe move "$MON" "$px" "$py"); got=$(jq -r '"\(.pointer.x),\(.pointer.y)"' <<< "$R")
  want="$((MX + px)),$((MY + py))"
  [ "$got" = "$(hyprctl cursorpos | tr -d ' ')" ] || got="$got (cursorpos disagrees)"
  printf '%s\t%s\t%s\t-\t-\t%s\n' "$pt" "$want" "$got" "$([ "$got" = "$want" ] && echo PASS || echo FAIL)" >> "$OUT/conversion.tsv"
  check "move to image pixel $pt lands on layout point $want (hover only)" "$got" "$want"
done
for pt in "${click_points[@]}"; do
  px=${pt%,*}; py=${pt#*,}
  want="$((MX + px)),$((MY + py))"; surf_want="$((MX + px - WX)),$((MY + py - WY))"
  n=$(lines "$LOG1")
  R=$(probe move "$MON" "$px" "$py"); got=$(jq -r '"\(.pointer.x),\(.pointer.y)"' <<< "$R")
  probe click left >/dev/null; sleep 0.3
  surf_got=$(pointer_after "$LOG1" "$n"); buttons=$(count_after "$LOG1" "$n" 'button:.*state: 1 [(]pressed[)]')
  res=$([ "$got" = "$want" ] && [ "$surf_got" = "$surf_want" ] && [ "$buttons" = 1 ] && echo PASS || echo FAIL)
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$pt" "$want" "$got" "$surf_want" "$surf_got" "$res" >> "$OUT/conversion.tsv"
  check "click at image pixel $pt: wev got one left click at its own point $surf_want" "$surf_got/$buttons" "$surf_want/1"
done

# ---- 3. scroll
n=$(lines "$LOG1")
probe move "$MON" "$((WX - MX + 200))" "$((WY - MY + 200))" >/dev/null
probe scroll down 3 >/dev/null; probe scroll up 2 >/dev/null; probe scroll right 1 >/dev/null; sleep 0.3
check "scroll down 3, up 2, right 1 reach wev as wheel steps (value120 = 8 per step)" "$(axis_after "$LOG1" "$n")" "vertical:24 vertical:-16 horizontal:8"

# ---- 4. typing
n=$(lines "$LOG1"); probe type "hello from wtype" >/dev/null; sleep 0.3
check "wtype types ASCII" "$(keys_after "$LOG1" "$n")" "h e l l o space f r o m space w t y p e"
n=$(lines "$LOG1"); probe type 'one\ntwo' >/dev/null; sleep 0.3
check "a newline in typed text presses Return (#146)" "$(keys_after "$LOG1" "$n")" "o n e Return t w o"
n=$(lines "$LOG1"); probe key Return >/dev/null; probe key Tab >/dev/null; probe key Escape >/dev/null; probe key Left >/dev/null; sleep 0.3
check "plain keys Return, Tab, Escape, Left" "$(keys_after "$LOG1" "$n")" "Return Tab Escape Left"
n=$(lines "$LOG1"); probe type 'héllo ✓' >/dev/null; sleep 0.3
check "non-ASCII text" "$(keys_after "$LOG1" "$n")" "h eacute l l o space checkmark"
n=$(lines "$LOG1"); R=$(probe key 'ctrl+s'); sleep 0.2
check "a key combination is refused by the probe and nothing reaches wev" "$(jq -r .ok <<< "$R")/$(keys_after "$LOG1" "$n")" "false/"

# ---- 5. window read, clipboard
probe window | jq -e '.class == "wev" and .workspace == "'"$SB"'"' >/dev/null; check "hyprctl -j activewindow read" "$?" "0"
probe copy "clipboard test" >/dev/null
check "wl-copy then wl-paste" "$(probe paste | jq -r .text)" "clipboard test"

# ---- 6. timing
probe bench "$MON" 20 | tee "$OUT/timing.json" > /dev/null
say "timing ($MON, 20 runs, ms): $(jq -c '{screenshotMs, moveMs, clickMs}' "$OUT/timing.json")"

# ---- 7. refused when another workspace is showing
LOG2="$TMP/wev2.log"
dispatch "hl.dsp.focus({ monitor = \"$MON\" })"
focus_ws "name:$OTHER"; sleep 0.3
launch_wev "$OTHER" "$LOG2" || { say "FAIL  could not start the decoy window"; exit 2; }
dispatch "hl.dsp.cursor.move({ x = $((MX + 300)), y = $((MY + 300)) })"; sleep 0.2
check "the decoy workspace is showing on $MON" "$(hyprctl -j monitors | jq -r --arg m "$MON" '.[] | select(.name == $m) | .activeWorkspace.name')" "$OTHER"
n1=$(lines "$LOG1"); n2=$(lines "$LOG2")
for what in "shot $MON $TMP/refused.jpg" "move $MON 100 100" "click left" "scroll down 2" "type refused" "key Return"; do
  # shellcheck disable=SC2086
  R=$(probe $what); err=$(jq -r '.error // empty' <<< "$R")
  case "$err" in *"sandbox workspace $SB"*) r=refused ;; *) r="NOT refused: $R" ;; esac
  check "off the sandbox, '${what%% *}' is refused" "$r" "refused"
done
sleep 0.3
check "the decoy window got no click, scroll or key, and the sandbox window got nothing either" "$(count_after "$LOG2" "$n2" 'button:|axis:|key:')/$(count_after "$LOG1" "$n1" 'button:|axis:|key:')" "0/0"
[ ! -e "$TMP/refused.jpg" ]; check "no screenshot file was written while refused" "$?" "0"
focus_ws "name:$SB"; sleep 0.3
check "back on the sandbox: a screenshot works again" "$(probe shot "$MON" "$TMP/again.jpg" | jq -r .ok)" "true"

say ""
say "result: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
