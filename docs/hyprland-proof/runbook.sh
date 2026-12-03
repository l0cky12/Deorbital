#!/bin/bash
# Runs every desktop command of the Hyprland client for real, on one monitor, against a sandbox workspace, and writes
# the evidence. Run it as the signed-in user inside the Hyprland session:
#
#   DEORBITAL_ALLOWED_LAYERS=<names> docs/hyprland-proof/runbook.sh <monitor> [evidence-dir]
#
# <monitor> is a name from `hyprctl monitors`. DEORBITAL_ALLOWED_LAYERS is the owner's list of top and overlay layer
# namespaces that never take the keyboard, separated by commas (empty when no panel is up). The client refuses all input
# while any other top or overlay layer is up, so run `node client/hyprland-probe.ts layers` first and pick from it.
#
# Optional, for the live check of finding 11: DEORBITAL_EXCLUSIVE_LAYER_OPEN is a shell command that opens a layer that
# takes the keyboard exclusively and DEORBITAL_EXCLUSIVE_LAYER_CLOSE closes it again. Without them that check is skipped.
#
# No root, no network, no ydotool, no /dev/uinput. It uses client/hyprland-probe.ts, which wraps grim, hyprctl, wlrctl,
# wtype and wl-clipboard, and runs the laptop's own actions through the Backend. The test window is `wev`, which prints
# the pointer and key events it receives, so every result is read from what the window really got and not from what the
# tool says it sent. A stand-in for `wtype` on the PATH records its arguments, to show that typed text never is one.
#
# While it runs (about a minute) the sandbox workspace is shown on <monitor>, and the pointer and keyboard are used.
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
[ "${DEORBITAL_ALLOWED_LAYERS+set}" = set ] || { echo "runbook: set DEORBITAL_ALLOWED_LAYERS to the layers that never take the keyboard (empty for none). List them with: node client/hyprland-probe.ts layers" >&2; exit 2; }
for t in hyprctl grim wtype wlrctl wl-copy wl-paste jq wev node magick stdbuf awk; do
  command -v "$t" >/dev/null || { echo "runbook: $t is not installed" >&2; exit 2; }
done

# A stand-in for wtype that records its arguments and then runs the real one. Typed text must never be among them.
REAL_WTYPE=$(command -v wtype)
mkdir -p "$TMP/bin" "$TMP/home"
WTYPE_ARGV="$TMP/wtype-argv.log"; : > "$WTYPE_ARGV"
cat > "$TMP/bin/wtype" <<SHIM
#!/bin/sh
printf '%s\n' "\$*" >> "$WTYPE_ARGV"
exec "$REAL_WTYPE" "\$@"
SHIM
chmod +x "$TMP/bin/wtype"
probe() { PATH="$TMP/bin:$PATH" DEORBITAL_CLIENT_HOME="$TMP/home" DEORBITAL_SANDBOX="$SB" node --disable-warning=ExperimentalWarning "$ROOT/client/hyprland-probe.ts" "$@"; }
step() { printf '%s' "$1" | probe step "$MON"; } # one Step as the server sends it, on standard input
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
ORIG_MON=$(hyprctl -j monitors | jq -r '.[] | select(.focused) | .name')
ORIG_WIN=$(hyprctl -j activewindow | jq -r '.address // empty')
ORIG_CURSOR=$(hyprctl cursorpos | tr -d ' ')
CLIP_TYPE=$(wl-paste -l 2>/dev/null | head -1)
CLIP_FILE=""
CLIP_HASH=""
if [ -n "$CLIP_TYPE" ]; then CLIP_FILE="$TMP/clipboard.saved"; wl-paste -t "$CLIP_TYPE" > "$CLIP_FILE" 2>/dev/null; chmod 600 "$CLIP_FILE"; CLIP_HASH=$(sha256sum < "$CLIP_FILE"); fi
WEV_PIDS=()

LAYER_OPEN=0
F9_BOUND=0 # set only when this run added the F9 bind, so the owner's own is never removed
cleanup() {
  if [ "$LAYER_OPEN" = 1 ] && [ -n "${DEORBITAL_EXCLUSIVE_LAYER_CLOSE:-}" ]; then sh -c "$DEORBITAL_EXCLUSIVE_LAYER_CLOSE" >/dev/null 2>&1; fi
  [ "$F9_BOUND" = 1 ] && hyprctl eval 'hl.unbind("F9")' >/dev/null 2>&1
  for p in "${WEV_PIDS[@]}"; do kill "$p" 2>/dev/null; done
  sleep 0.3
  # each monitor gets its own workspace back: named ones need "name:", and the monitor is focused first so that it is the one that switches
  for m in "${!ORIG_WS[@]}"; do
    dispatch "hl.dsp.focus({ monitor = \"$m\" })"
    case "${ORIG_WS[$m]}" in -[0-9]*|[0-9]*) focus_ws "${ORIG_WS[$m]}" ;; *) focus_ws "name:${ORIG_WS[$m]}" ;; esac
  done
  [ -n "$ORIG_MON" ] && dispatch "hl.dsp.focus({ monitor = \"$ORIG_MON\" })"
  [ -n "$ORIG_WIN" ] && dispatch "hl.dsp.focus({ window = \"address:$ORIG_WIN\" })"
  dispatch "hl.dsp.cursor.move({ x = ${ORIG_CURSOR%,*}, y = ${ORIG_CURSOR#*,} })"
  if [ -n "$CLIP_FILE" ]; then
    wl-copy -t "$CLIP_TYPE" < "$CLIP_FILE" 2>/dev/null; sleep 0.3
    # only the hash is compared and printed, never the clipboard's text
    [ "$(wl-paste -t "$CLIP_TYPE" 2>/dev/null | sha256sum)" = "$CLIP_HASH" ] && echo "runbook: clipboard put back, same bytes" || echo "runbook: WARNING the clipboard could not be proven identical after the run" >&2
  fi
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
# The modifier mask (hex) of the last modifiers event after line $2, "00000000" when no modifier is down.
depressed_after() { awk -v from="$2" 'NR > from && /depressed:/ { l = $0 } END { sub(/.*depressed: /, "", l); sub(/:.*/, "", l); print l }' "$1"; }
# Every modifier mask (hex) wev reported after line $2, in order. `wtype -M` sends a modifiers event, not a Control key press.
# wev reports each change twice, so repeats are dropped.
modifiers_after() { awk -v from="$2" 'NR > from && /depressed:/ { sub(/.*depressed: /, ""); sub(/:.*/, ""); print }' "$1" | uniq | paste -sd' '; }
# The text of an answer, for pass or fail lines, with nothing that was typed in it.
err_of() { jq -r '.error // empty' <<< "$1"; }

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
WEV_PID_SANDBOX="$WEV_PID"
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
  R=$(probe click "$MON" "$px" "$py"); got=$(hyprctl cursorpos | tr -d ' '); sleep 0.3
  surf_got=$(pointer_after "$LOG1" "$n"); buttons=$(count_after "$LOG1" "$n" 'button:.*state: 1 [(]pressed[)]')
  res=$([ "$got" = "$want" ] && [ "$surf_got" = "$surf_want" ] && [ "$buttons" = 1 ] && echo PASS || echo FAIL)
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$pt" "$want" "$got" "$surf_want" "$surf_got" "$res" >> "$OUT/conversion.tsv"
  check "click at image pixel $pt: wev got one left click at its own point $surf_want" "$surf_got/$buttons" "$surf_want/1"
done

# ---- 3. scroll
n=$(lines "$LOG1")
SX=$((WX - MX + 200)); SY=$((WY - MY + 200))
probe scroll "$MON" "$SX" "$SY" down 3 >/dev/null; probe scroll "$MON" "$SX" "$SY" up 2 >/dev/null; probe scroll "$MON" "$SX" "$SY" right 1 >/dev/null; sleep 0.3
check "scroll down 3, up 2, right 1 reach wev as wheel notches (value120 = 120 per step)" "$(axis_after "$LOG1" "$n")" "vertical:360 vertical:-240 horizontal:120"

# ---- 4. typing
n=$(lines "$LOG1"); printf '%s' "hello from wtype" | probe type "$MON" >/dev/null; sleep 0.3
check "wtype types ASCII" "$(keys_after "$LOG1" "$n")" "h e l l o space f r o m space w t y p e"
n=$(lines "$LOG1"); printf '%s' 'one\ntwo' | probe type "$MON" >/dev/null; sleep 0.3
check "a newline in typed text presses Return (#146)" "$(keys_after "$LOG1" "$n")" "o n e Return t w o"
n=$(lines "$LOG1"); for k in Return Tab Escape Left; do probe key "$MON" "$k" >/dev/null; done; sleep 0.3
check "plain keys Return, Tab, Escape, Left" "$(keys_after "$LOG1" "$n")" "Return Tab Escape Left"
n=$(lines "$LOG1"); printf '%s' 'héllo ✓' | probe type "$MON" >/dev/null; sleep 0.3
check "non-ASCII text" "$(keys_after "$LOG1" "$n")" "h eacute l l o space checkmark"
n=$(lines "$LOG1"); printf 'x%.0s' $(seq 1 130) | probe type "$MON" >/dev/null; sleep 0.5
check "130 characters typed in chunks of 40 all reach wev" "$(keys_after "$LOG1" "$n" | wc -w)" "130"

# ---- 5. window read, clipboard
probe window | jq -e '.class == "wev" and .workspace == "'"$SB"'"' >/dev/null; check "hyprctl -j activewindow read" "$?" "0"
printf '%s' "clipboard test" | probe copy >/dev/null
check "wl-copy then wl-paste" "$(probe paste | jq -r .text)" "clipboard test"

# ---- 6. timing
probe bench "$MON" 20 | tee "$OUT/timing.json" > /dev/null
say "timing ($MON, 20 runs, ms): $(jq -c '{screenshotMs, moveAndClickMs}' "$OUT/timing.json")"

# ---- 7. the laptop's own actions, through the Backend (what the client runs), read from wev
# Each action is a Step as the server sends it, on standard input. The approved window is the one `locate` reports.
LAYERS=$(probe layers); echo "$LAYERS" > "$OUT/layers.json"
check "no top or overlay layer outside the allowed list is up (otherwise every input is refused)" "$(jq -c .notAllowed <<< "$LAYERS")" "[]"
ALLOW='[{"app":"wev"}]'
act() { step "{\"type\":\"act\",\"action\":$1,\"allowed\":$ALLOW,\"approved\":${2:-$TARGET}}"; }
R=$(step '{"type":"locate","aim":"keyboard"}'); TARGET=$(jq -c .target <<< "$R")
say "info: locate answered: $(jq -c . <<< "$R")"
check "locate says the keyboard goes to the wev window" "$(jq -r '.target.class + " " + .target.program' <<< "$R")" "wev wev"
SHOTFILE="$TMP/laptop-shot.jpg"
R=$(DEORBITAL_PROBE_SHOT="$SHOTFILE" act '{"type":"screenshot"}' null)
SW=$(jq .screenshot.width <<< "$R"); SH=$(jq .screenshot.height <<< "$R")
check "a screenshot action returns a JPEG scaled to fit 1280x800 with the monitor's aspect" "$(jq -r .ok <<< "$R")/$([ "$SW" -le 1280 ] && [ "$SH" -le 800 ] && echo fits)/$(magick identify -format '%m %wx%h' "$SHOTFILE")" "true/fits/JPEG ${SW}x${SH}"
# screenshot pixel -> screen pixel, as client/desktop.ts does it, for the middle of the wev window
shot_x() { echo $(( ($1 * SW) / LW )); }
shot_y() { echo $(( ($1 * SH) / LH )); }
screen_x() { echo $(( ((2 * $1 + 1) * LW) / (2 * SW) )); }
screen_y() { echo $(( ((2 * $1 + 1) * LH) / (2 * SH) )); }
CX=$((WX - MX + WW / 2)); CY=$((WY - MY + WH / 2))
PX=$(shot_x "$CX"); PY=$(shot_y "$CY")
SURF="$(( $(screen_x "$PX") + MX - WX )),$(( $(screen_y "$PY") + MY - WY ))"
n=$(lines "$LOG1"); R=$(act "{\"type\":\"click\",\"x\":$PX,\"y\":$PY}"); sleep 0.3
check "a click action lands at the surface point $SURF of the wev window" "$(jq -r .ok <<< "$R")/$(pointer_after "$LOG1" "$n")/$(count_after "$LOG1" "$n" 'button:.*state: 1 [(]pressed[)]')" "true/$SURF/1"
n=$(lines "$LOG1"); R=$(act "{\"type\":\"double_click\",\"x\":$PX,\"y\":$PY}"); sleep 0.4
check "a double_click action is two presses at the same point" "$(jq -r .ok <<< "$R")/$(pointer_after "$LOG1" "$n")/$(count_after "$LOG1" "$n" 'button:.*state: 1 [(]pressed[)]')" "true/$SURF/2"
n=$(lines "$LOG1"); R=$(act "{\"type\":\"click\",\"x\":$PX,\"y\":$PY,\"button\":\"right\"}"); sleep 0.3
check "a right click is one press of another button" "$(jq -r .ok <<< "$R")/$(count_after "$LOG1" "$n" 'button:.*state: 1 [(]pressed[)]')/$(count_after "$LOG1" "$n" 'button:.*(0x111|273).*state: 1')" "true/1/1"
say "info: wev's button lines for the right click: $(awk -v from="$n" 'NR > from && /button:/' "$LOG1" | sed 's/^ *//' | tr '\n' '|')"
n=$(lines "$LOG1"); R=$(act "{\"type\":\"move\",\"x\":$((PX + 20)),\"y\":$((PY + 20))}"); sleep 0.3
check "a move action puts the pointer on the mapped point" "$(jq -r .ok <<< "$R")/$(pointer_after "$LOG1" "$n")" "true/$(( $(screen_x $((PX + 20))) + MX - WX )),$(( $(screen_y $((PY + 20))) + MY - WY ))"
n=$(lines "$LOG1"); R=$(act "{\"type\":\"scroll\",\"x\":$PX,\"y\":$PY,\"direction\":\"down\",\"amount\":2}"); sleep 0.3
check "a scroll action of 2 steps is two wheel notches" "$(jq -r .ok <<< "$R")/$(axis_after "$LOG1" "$n")" "true/vertical:240"
n=$(lines "$LOG1"); R=$(act '{"type":"type","text":"one\ntwo"}'); sleep 0.3
check "a type action presses Return for a newline" "$(jq -r .ok <<< "$R")/$(keys_after "$LOG1" "$n")" "true/o n e Return t w o"
SECRET="abc 123
xyz"
n=$(lines "$LOG1"); R=$(act "$(printf '%s' "$SECRET" | jq -Rsc '{type:"type_secret",text:.}')"); sleep 0.3
check "a type_secret action types the secret, newline as Return" "$(jq -r .ok <<< "$R")/$(keys_after "$LOG1" "$n")" "true/a b c space 1 2 3 Return x y z"
check "the answer to type_secret does not contain the secret" "$(grep -c -e 'abc' -e 'xyz' <<< "$R")" "0"
check "no wtype argument ever held typed text: every typing call was just '-' (standard input)" "$(grep -v -x -e '-' -e '-M .*' -e '-k .*' -e '-m .*' "$WTYPE_ARGV" | wc -l)" "0"
check "the wtype argument log has no part of any typed text or the secret" "$(grep -c -e 'hello' -e 'one' -e 'two' -e 'abc' -e 'xyz' -e '123' "$WTYPE_ARGV")" "0"
n=$(lines "$LOG1"); R=$(act '{"type":"key","keys":"ctrl+s"}'); sleep 0.3
check "a key action ctrl+s presses s with Control held, and lets go" "$(jq -r .ok <<< "$R")/$(keys_after "$LOG1" "$n")/$(modifiers_after "$LOG1" "$n")" "true/s/00000004 00000000"
n=$(lines "$LOG1"); R=$(act '{"type":"key","keys":"ctrl+Left"}'); sleep 0.3
check "a key action ctrl+Left presses Left with Control held, and lets go" "$(jq -r .ok <<< "$R")/$(keys_after "$LOG1" "$n")/$(modifiers_after "$LOG1" "$n")" "true/Left/00000004 00000000"
n=$(lines "$LOG1"); R=$(act '{"type":"wait","ms":200}'); sleep 0.2
check "a wait action does nothing to the window" "$(jq -r .ok <<< "$R")/$(count_after "$LOG1" "$n" 'key:|button:|axis:')" "true/0"
n=$(lines "$LOG1")
for bad in super+Return alt+F4 ctrl+alt+Delete ctrl+w XF86PowerOff ctrl+alt+t super+l; do
  R=$(act "{\"type\":\"key\",\"keys\":\"$bad\"}")
  check "the key $bad is refused, with a reason" "$(jq -r .ok <<< "$R")/$([ -n "$(err_of "$R")" ] && echo reason)" "false/reason"
done
sleep 0.3
check "wev received nothing from the blocked keys" "$(count_after "$LOG1" "$n" 'key:')" "0"
n=$(lines "$LOG1"); R=$(act '{"type":"click","x":'"$((SW + 5))"',"y":0}'); sleep 0.2
check "a click outside the screenshot is refused and nothing reaches wev" "$(jq -r .ok <<< "$R")/$(count_after "$LOG1" "$n" 'button:|motion')" "false/0"
n=$(lines "$LOG1"); R=$(act '{"type":"type","text":"x"}' '{"id":"0x1","title":"wev","class":"wev","program":"wev"}'); sleep 0.2
check "an action whose window is not the one the owner approved is refused" "$(jq -r .ok <<< "$R")/$(count_after "$LOG1" "$n" 'key:')" "false/0"
unset SECRET

# ---- 8. a key that is one of the owner's own binds is refused (a bind added for this session only, then removed)
if hyprctl -j binds | jq -e '[.[] | select(.modmask == 0 and .key == "F9")] | length == 0' >/dev/null; then
  hyprctl eval 'hl.bind("F9", hl.dsp.exec_cmd("true"))' >/dev/null && F9_BOUND=1
  n=$(lines "$LOG1"); R=$(probe key "$MON" F9); sleep 0.3
  check "F9, bound for this session, is refused as one of the owner's binds" "$(err_of "$R" | grep -c 'key binds')/$(count_after "$LOG1" "$n" 'key:')" "1/0"
  hyprctl eval 'hl.unbind("F9")' >/dev/null; F9_BOUND=0
  n=$(lines "$LOG1"); probe key "$MON" F9 >/dev/null; sleep 0.3
  check "F9, once unbound, is pressed" "$(keys_after "$LOG1" "$n")" "F9"
else
  say "SKIP  F9 is already bound on this desktop, so the owner-bind check did not run"
fi

# ---- 9. never-capture: the window is blanked in screenshots and refused for input
region() { # region <image> <x> <y> <w> <h>: mean brightness of a crop, 0 (black) to 1
  magick "$1" -crop "${4}x${5}+${2}+${3}" +repage -colorspace Gray -format '%[fx:mean]' info:
}
RX=$(( (WX - MX) * SW / LW + 4 )); RY=$(( (WY - MY) * SH / LH + 4 )); RW=$(( WW * SW / LW - 8 )); RH=$(( WH * SH / LH - 8 ))
R=$(DEORBITAL_PROBE_SHOT="$TMP/open.jpg" act '{"type":"screenshot"}' null)
OPEN_MEAN=$(region "$TMP/open.jpg" "$RX" "$RY" "$RW" "$RH")
echo "wev" > "$TMP/home/never-capture.txt"
R=$(DEORBITAL_PROBE_SHOT="$TMP/blank.jpg" act '{"type":"screenshot"}' null)
BLANK_MEAN=$(region "$TMP/blank.jpg" "$RX" "$RY" "$RW" "$RH")
check "the never-capture window is black in the screenshot (mean brightness $BLANK_MEAN; unblanked $OPEN_MEAN)" "$(awk -v b="$BLANK_MEAN" -v o="$OPEN_MEAN" 'BEGIN { print (b < 0.02 && o > b + 0.02) ? "blanked" : "not blanked" }')" "blanked"
n=$(lines "$LOG1")
R=$(step "{\"type\":\"locate\",\"aim\":{\"x\":$PX,\"y\":$PY}}")
check "locate refuses a never-capture window" "$(err_of "$R" | grep -c 'never shows')" "1"
R=$(act "{\"type\":\"click\",\"x\":$PX,\"y\":$PY}" null)
check "a click aimed at a never-capture window is refused" "$(jq -r .ok <<< "$R")/$(err_of "$R" | grep -c 'never shows')" "false/1"
R=$(act '{"type":"type","text":"x"}' null)
check "typing into a never-capture window is refused" "$(jq -r .ok <<< "$R")/$(err_of "$R" | grep -c 'never shows')" "false/1"
sleep 0.3
check "wev got nothing from the refused actions" "$(count_after "$LOG1" "$n" 'key:|button:')" "0"
: > "$TMP/home/never-capture.txt"

# ---- 10. a stopped key press lets go of its modifier (releaseHeld)
n=$(lines "$LOG1")
"$REAL_WTYPE" -M ctrl -s 6000 -m ctrl & HOLD=$!
sleep 1
say "info: modifiers down while the holder runs: $(depressed_after "$LOG1" "$n") (00000004 is Control)"
kill -9 "$HOLD" 2>/dev/null; wait "$HOLD" 2>/dev/null; sleep 0.4
say "info: modifiers down right after the holder was killed: $(depressed_after "$LOG1" "$n")"
probe release >/dev/null; sleep 0.3
check "after releaseHeld no modifier is down" "$(depressed_after "$LOG1" "$n")" "00000000"
n=$(lines "$LOG1"); probe key "$MON" a >/dev/null; sleep 0.3
check "and the next key is a plain a" "$(keys_after "$LOG1" "$n")" "a"

# ---- 11. finding 11, live: a layer that may hold the keyboard refuses every input
if [ -n "${DEORBITAL_EXCLUSIVE_LAYER_OPEN:-}" ] && [ -n "${DEORBITAL_EXCLUSIVE_LAYER_CLOSE:-}" ]; then
  n=$(lines "$LOG1")
  LAYER_OPEN=1; sh -c "$DEORBITAL_EXCLUSIVE_LAYER_OPEN" >/dev/null 2>&1; sleep 1.2
  UP=$(probe layers); echo "$UP" > "$OUT/layers-with-exclusive-open.json"
  check "the layer is up and is not on the allowed list" "$(jq -r '.notAllowed | length > 0' <<< "$UP")" "true"
  say "info: the layer reported: $(jq -c .notAllowed <<< "$UP")"
  for what in "move $MON 100 100" "click $MON $CX $CY" "scroll $MON $CX $CY down 2" "type $MON refused" "key $MON Return"; do
    # shellcheck disable=SC2086
    R=$(probe $what); case "$(err_of "$R")" in *"may be holding the keyboard"*) r=refused ;; *) r="NOT refused: $R" ;; esac
    check "with the layer up, '${what%% *}' is refused" "$r" "refused"
  done
  for a in '{"type":"click","x":'"$PX"',"y":'"$PY"'}' '{"type":"type","text":"x"}' '{"type":"key","keys":"Return"}'; do
    R=$(act "$a"); check "with the layer up, the $(jq -r .type <<< "$a") action is refused" "$(jq -r .ok <<< "$R")/$(err_of "$R" | grep -c 'holding the keyboard')" "false/1"
  done
  R=$(step '{"type":"locate","aim":"keyboard"}'); check "with the layer up, the keyboard target is refused too, since Hyprland's focus is stale" "$(err_of "$R" | grep -c 'holding the keyboard')" "1"
  sleep 0.3
  check "wev got nothing while the layer was up" "$(count_after "$LOG1" "$n" 'key:|button:|axis:')" "0"
  R=$(DEORBITAL_PROBE_SHOT="$TMP/with-layer.jpg" act '{"type":"screenshot"}' null)
  check "a screenshot still works while the layer is up, with that layer painted black" "$(jq -r .ok <<< "$R")" "true"
  sh -c "$DEORBITAL_EXCLUSIVE_LAYER_CLOSE" >/dev/null 2>&1; LAYER_OPEN=0; sleep 1
  check "the layer is gone" "$(probe layers | jq -c .notAllowed)" "[]"
  dispatch "hl.dsp.focus({ window = \"pid:$WEV_PID_SANDBOX\" })"; sleep 0.3
  n=$(lines "$LOG1"); probe key "$MON" a >/dev/null; sleep 0.3
  check "once it is closed, input works again" "$(keys_after "$LOG1" "$n")" "a"
else
  say "SKIP  the live finding 11 check did not run: set DEORBITAL_EXCLUSIVE_LAYER_OPEN and DEORBITAL_EXCLUSIVE_LAYER_CLOSE"
fi

# ---- 12. refused when another workspace is showing
LOG2="$TMP/wev2.log"
dispatch "hl.dsp.focus({ monitor = \"$MON\" })"
focus_ws "name:$OTHER"; sleep 0.3
launch_wev "$OTHER" "$LOG2" || { say "FAIL  could not start the decoy window"; exit 2; }
dispatch "hl.dsp.cursor.move({ x = $((MX + 300)), y = $((MY + 300)) })"; sleep 0.2
check "the decoy workspace is showing on $MON" "$(hyprctl -j monitors | jq -r --arg m "$MON" '.[] | select(.name == $m) | .activeWorkspace.name')" "$OTHER"
n1=$(lines "$LOG1"); n2=$(lines "$LOG2")
for what in "shot $MON $TMP/refused.jpg" "move $MON 100 100" "click $MON 300 300" "scroll $MON 300 300 down 2" "type $MON refused" "key $MON Return"; do
  # shellcheck disable=SC2086
  R=$(probe $what); err=$(err_of "$R")
  case "$err" in *"sandbox workspace $SB"*) r=refused ;; *) r="NOT refused: $R" ;; esac
  check "off the sandbox, '${what%% *}' is refused" "$r" "refused"
done
R=$(act '{"type":"screenshot"}' null); check "off the sandbox, a screenshot action is refused" "$(jq -r .ok <<< "$R")/$(err_of "$R" | grep -c 'sandbox workspace')" "false/1"
sleep 0.3
check "the decoy window got no click, scroll or key, and the sandbox window got nothing either" "$(count_after "$LOG2" "$n2" 'button:|axis:|key:')/$(count_after "$LOG1" "$n1" 'button:|axis:|key:')" "0/0"
[ ! -e "$TMP/refused.jpg" ]; check "no screenshot file was written while refused" "$?" "0"
focus_ws "name:$SB"; sleep 0.3
check "back on the sandbox: a screenshot works again" "$(probe shot "$MON" "$TMP/again.jpg" | jq -r .ok)" "true"

say ""
say "result: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
