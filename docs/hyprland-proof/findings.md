# Hyprland client, phase 1: findings (#155, epic #138)

Run on the Arch Linux Hyprland PC, as the signed-in user, with no root, no network and no model. Hyprland 0.57.2
(Lua config), grim 1.5.0, slurp 1.5.0, wtype 0.4, wlrctl 0.2.2, wl-clipboard 2.3.0, jq 1.8.2, wev 1.1.0. All of them were
already installed, so nothing was installed and no sudo was used. The monitors were DP-4, 1280x1024 turned a quarter
(`transform 1`), and HDMI-A-3, 2560x1080 at x=1024. Both are at scale 1.

## Verdict

**Phase 2 (#156) is buildable on this evidence.** Screenshots, an exact pointer move, click, scroll, typing (including
newline as Return), window reads and the clipboard all work as the signed-in user, on both monitors, and each result was
read from what a real window received (`wev`), not from what the tool said it sent. The sandbox refusals work on the real
desktop. A compositor-run `systemctl --user stop` stops a hung service.

Three things are **not** proven and phase 2 must not assume them (full list at the end): a fractional scale (this PC has
none), the kill bind fired by a physical key press (software cannot press it, see finding 4), and the real
`deorbital-client.service` (a dummy unit stood in).

## Evidence

Run again with `docs/hyprland-proof/runbook.sh <monitor>` and `docs/hyprland-proof/killswitch.sh test`. Output is in
`docs/hyprland-proof/evidence/`. Each runbook run is 32 checks, 32 passed, on each monitor.

| Done-when item | Result | Evidence |
|---|---|---|
| `XDG_SESSION_TYPE` is `wayland`, tools present | yes | `evidence/*/environment.txt` |
| `grim -s 1` image is the monitor's logical size | DP-4 1024x1280, HDMI-A-3 2560x1080 | `evidence/*/results.txt` |
| Image pixel to `movecursor` conversion, written down and tested | scale 1 on both monitors, including a rotated one with an offset neighbour; fractional scale in unit tests only | below, `evidence/*/conversion.tsv`, `client/test/hyprland.test.ts` |
| `movecursor` plus `wlrctl` click hits the right spot on each monitor | 4 clicks per monitor, each at the point `wev` reported | `evidence/*/conversion.tsv` |
| `wtype`: ASCII, newline as Return, simple keys | yes, plus Tab, Escape, arrows and non-ASCII | `evidence/*/results.txt` |
| Refused when another workspace is active | yes, on the real desktop: screenshot, move, click, scroll, type and key were refused and the decoy window received nothing | `evidence/*/results.txt` |
| Kill bind stops a hung service | the command the bind runs stopped a SIGTERM-ignoring and a SIGSTOP-frozen unit; the physical key press is not proven | `evidence/kill-switch-test.txt` |
| CLI or module with mocked-subprocess tests, every command also run for real | `client/hyprland.ts`, `client/hyprland-probe.ts`, 23 unit tests | `client/test/hyprland.test.ts` |
| Timing | below | `evidence/*/timing.json` |
| No `ydotool`, `/dev/uinput` or `run_command` | a test asserts that only hyprctl, grim, wlrctl, wtype, wl-copy and wl-paste are ever run | `client/test/hyprland.test.ts` |

## The conversion, from image pixel to pointer

`grim -s 1 -o <monitor>` writes an image whose size is the monitor's logical size, so one image pixel is one logical
pixel. Hyprland's pointer and its monitor positions are in the same layout pixels. So:

```
logical width  = round(mode width  / scale)   (mode height and width swap first when transform is 1, 3, 5 or 7)
logical height = round(mode height / scale)
pointer x = monitor.x + pixel x
pointer y = monitor.y + pixel y
```

Nothing is multiplied by the scale: `monitor.x` and `monitor.y` are already layout pixels. This PC checked out as:

| Monitor | Mode | Transform | Image from `grim -s 1` | Position | Image pixel (500, 400) is pointer |
|---|---|---|---|---|---|
| DP-4 | 1280x1024 | 1 (90 degrees) | 1024x1280 | 0,0 | 500,400 |
| HDMI-A-3 | 2560x1080 | 0 | 2560x1080 | 1024,0 | 1524,400 |

The rotated monitor is the useful case: the mode says 1280x1024, the image is 1024x1280, and the second monitor starts
at x=1024, which is DP-4's *turned* width. `grim` without `-s 1` also gave 1024x1280 here at scale 1, but only `-s 1` is
defined as one pixel per logical pixel at any scale.

At a fractional scale the logical size is a rounded division, for example 2560x1600 at 1.5 is 1707x1067. Whether Hyprland
and grim round it the same way is not verified, because this PC has no fractional scale. `screenshot()` in `client/hyprland.ts` therefore
compares the image size from grim with the computed size and refuses when they differ by more than one pixel, so a wrong
guess fails closed instead of putting the pointer at the wrong pixel.

The orientation was checked by comparing a window region cut out of the full-monitor image with `grim -g` of the same
layout rectangle: zero differing pixels on both monitors. The pointer side was checked by clicking inside a `wev` window
and reading the surface-local point it got, which was the pointer position minus the window position, every time.

## Findings that change the design

1. **On Hyprland 0.55 and later `hyprctl dispatch movecursor X Y` is a syntax error.** The config is Lua and
   `dispatch` takes a Lua expression. What works is `hyprctl dispatch 'hl.dsp.cursor.move({ x = 500, y = 400 })'`, which
   prints `ok`. The module tries that and falls back to the old form for older Hyprland, which is only covered by a unit
   test. The coordinates must be whole numbers; the module refuses anything else, so nothing but digits reaches the Lua.
2. **`wtype` types `\n` as Return and `\t` as Tab by itself**, so #146's rule needs no extra code on this path. A lone
   `--` before the text keeps text that starts with `-` from being read as an option.
3. **`wlrctl pointer scroll N 0` is `8 x N` units of 1/120 of a wheel step**, so 15 is one full step. It is linear
   (1, 3, 5 and 10 gave 8, 24, 40 and 80). Positive is down and right. Phase 2 should say "scroll 3 steps" and send 45, or
   say so in the action's documentation.
4. **`wtype` cannot fire the owner's Hyprland binds.** Five runtime binds were tried (plain `F12`, `SHIFT+F12`, `SUPER+F12`,
   `SUPER+ALT+F12` and `SUPER+ALT+Escape`; each only touched a file or stopped the dummy unit). None fired, and `wev` received the key, so the compositor treated it as
   ordinary input to the focused window. That is good for safety, because a bot using this path does not press the owner's
   binds. It also means no software step can test the kill bind. Do not build safety on this. It was seen on one Hyprland
   version with the virtual-keyboard protocol, and the blocklist and allowlist in phase 2 stay in force. The test should be
   repeated after a Hyprland update.
5. **`wlrctl` clicks where the pointer is.** There are no coordinates, so a click is two steps and a person moving the
   mouse in between would move the click. `Hyprland.click` reads the pointer and checks the monitor under it is showing the
   sandbox, but it does not know that the pointer is still where `move` put it. Phase 2 should read it back and compare
   to the exact point just before the click.
6. **A screenshot is of a monitor, not of a workspace.** `grim -o <monitor>` returns everything the compositor draws on that
   monitor: the windows of the workspace showing there and also the panel layer (bar), notification pop-ups (overlay layer),
   desktop widgets (bottom layer) and the pointer. This PC draws a software cursor (`cursor:no_hardware_cursors` is 1), so
   the arrow is in the image. So "only the sandbox workspace" is two rules together: capture a monitor only while the
   sandbox is the workspace showing on it (done and tested here), and phase 2 decides what to do about layer surfaces
   (crop to the windows of the sandbox workspace from `hyprctl -j clients`, and refuse when an overlay-level surface
   overlaps the crop). A notification pop-up over the sandbox could otherwise carry private text to the model.
   `hyprctl -j monitors` also has a `specialWorkspace` field for the scratchpad, which draws over the workspace and has to
   count as "not the sandbox" when it is non-empty. That is not tested here.
7. **Only one workspace shows per monitor.** The sandbox is a named workspace (`name:deorbital-sandbox`, created on first
   use and gone again when empty and not showing). To use a monitor it has to be the one showing there, which hides what the
   owner had on that monitor. That is the cost of "sandbox workspace" on a monitor the owner also uses.
8. **`wl-copy` leaves a background process that holds its stdout open**, so `execFile` waits for its timeout. The module
   starts it with its output ignored and waits for its own exit. The clipboard tests overwrite the clipboard, and the
   runbook puts back the first type it had.
9. **Typing and clicking are never refused by the tools themselves.** Every refusal comes from `client/hyprland.ts`, which
   asks `hyprctl` first. Phase 2 must keep every call going through that one place.
10. **A headless monitor was not used to fake a fractional scale.** The owner's `hypr-monitor-watch.py` runs a monitor
    profile whenever a monitor is added, and the effect of an extra output on the real two was not known. Doing it needs
    the owner's say-so.

## The kill switch

The bind, to be recorded on the pull request:

```lua
-- hyprland.lua (Hyprland 0.55 and later)
hl.bind("SUPER + ALT + Escape", hl.dsp.exec_cmd("systemctl --user stop deorbital-client.service"))
```
```
# hyprland.conf (older)
bind = SUPER ALT, Escape, exec, systemctl --user stop deorbital-client.service
```

`SUPER+ALT+Escape` was unbound on this PC (`hyprctl binds` has `SUPER+CTRL+Escape` and `SUPER+CTRL+SHIFT+Escape`, so
pick the key with that check in mind). The bind runs in the compositor, so it does not go through the client.

What was run, as the signed-in user, by `killswitch.sh test`. It runs `systemctl --user stop` through
`hyprctl dispatch hl.dsp.exec_cmd(...)`, so the compositor starts the command, as it does for a bind:

| Dummy unit | Stopped after | Process |
|---|---|---|
| ignores SIGTERM, `TimeoutStopSec=2` | 2035 ms (systemd waits the 2 s, then SIGKILL) | gone, no leftovers |
| frozen with SIGSTOP, `TimeoutStopSec=2` | 2035 ms | gone, no leftovers |
| frozen with SIGSTOP, `KillSignal=SIGKILL` | 70 ms | gone, no leftovers |

A hung process is stopped, but a stop with the default `TimeoutStopSec` is 90 seconds. **The real unit must set
`TimeoutStopSec=2` at most, and `KillSignal=SIGKILL` makes the stop immediate.** A stop that ends in SIGKILL leaves the
unit `failed`, which is fine for a kill switch.

**Not proven: the physical key press.** `wtype` cannot fire a bind (finding 4) and there is no root-free way to press a
real key from software, so the only proof of "key to bind to stop" is a hand. Run
`docs/hyprland-proof/killswitch.sh arm`. It adds the bind for this session only (nothing is written to the Hyprland config),
starts a frozen dummy unit and waits 60 seconds for the press. It prints PASS when the key stopped it, and removes the bind
afterwards.

## Timing

Measured inside one process with `client/hyprland-probe.ts bench <monitor> 20`: milliseconds, min / median / max.

| | DP-4 (1024x1280) | HDMI-A-3 (2560x1080) |
|---|---|---|
| Screenshot (JPEG q80, including the guard's `hyprctl` read) | 18 / 19 / 25 | 32 / 34 / 48 |
| Pointer move (dispatch, then read back) | 12 / 13 / 14 | 12 / 14 / 16 |
| Click (guard read, then `wlrctl`) | 9 / 10 / 11 | 9 / 11 / 14 |

All of these are far below a model's own latency. Typing is `wtype` at its own pace, not measured here.

## Not proven, so not claimed

- **Fractional scale.** This PC has none. The maths is in unit tests (1.25, 1.5, 2, rotated), and the screenshot size check
  fails closed. It needs one run on a Hyprland machine with a fractional scale.
- **The physical kill key.** See above. One press by the owner.
- **The real `deorbital-client.service`.** Phase 3 writes it. A dummy unit stood in.
- **Special workspaces, overlay layers and notification pop-ups** over the sandbox (finding 6).
- **Key combinations, double click, drag and held keys.** They are phase 2's.
- **Hyprland versions other than 0.57.2,** and the old `movecursor X Y` form, which is only unit tested.
- **Other compositors** (Sway and the rest of the wlroots family may work the same way, but nothing here ran on them).
- **The X11 path.** Unchanged. `npm run test:client` passes, which is the only check of it here.
