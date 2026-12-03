# Hyprland client: findings (phase 1 #155, phase 2 #156, epic #138)

Run on the Arch Linux Hyprland PC, as the signed-in user, with no root, no network and no model. Hyprland 0.57.2
(Lua config), grim 1.5.0, slurp 1.5.0, wtype 0.4, wlrctl 0.2.2, wl-clipboard 2.3.0, jq 1.8.2, wev 1.1.0. All of them were
already installed, so nothing was installed and no sudo was used. This PC is one test machine, not a target: it has two
monitors (one turned a quarter, `transform 1`, and one wide one), both at scale 1, the Quickshell shell and a Lua config.
Nothing about it is built into the client. The monitor, the sandbox workspace and the panels that never take the keyboard
are the owner's settings.

## Verdict

**Phase 1 (#155): screenshots, an exact pointer move, click, scroll, typing (including newline as Return), window reads
and the clipboard all work as the signed-in user, and each result was read from what a real window received (`wev`), not
from what the tool said it sent.** A compositor-run `systemctl --user stop` stops a hung service.

**Phase 2 (#156): the Hyprland `Backend` is built and the runbook ran against it on the real desktop, on every monitor
this PC has and at a fractional scale: 82 of 82 checks each time.** That covers each laptop action through the shared
steps and desktop code (screenshot, click, double click, move, scroll, type, type_secret, key, wait), the key blocklist
and allowlist, a key refused because it is one of the owner's own binds, never-capture blanking and refusal, a stopped
key press letting go of its modifier, the sandbox refusals, and finding 11 live.

Not proven, and phase 2 does not claim it (full list at the end): rounding at a non-whole fractional size, monitors at
negative positions, flipped and 180 or 270 degree transforms, the older `hyprland.conf` style and the old `movecursor`
dispatcher, a desktop with no bar or another shell, a scratchpad over the sandbox on the real desktop, the physical kill
key, and the real `deorbital-client.service` (phase 3).

**About finding 11.** Phase 1's own write-up and code for finding 11 were in two commits that were lost before they were
pushed. The text below and the code that implements it were rebuilt in phase 2 from the owner's description of them, and
the live case was run again for real (runbook section 11). The first run's evidence is gone.

## Evidence

Run again with `docs/hyprland-proof/runbook.sh <monitor>` and `docs/hyprland-proof/killswitch.sh test`. Output is in
`docs/hyprland-proof/evidence/`. In phase 1 each runbook run was 32 checks; phase 2 extended it to 82 (results below).

| Done-when item | Result | Evidence |
|---|---|---|
| `XDG_SESSION_TYPE` is `wayland`, tools present | yes | `evidence/*/environment.txt` |
| `grim -s 1` image is the monitor's logical size | DP-4 1024x1280, HDMI-A-3 2560x1080 | `evidence/*/results.txt` |
| Image pixel to `movecursor` conversion, written down and tested | scale 1 on both monitors, including a rotated one with an offset neighbour; fractional scale in unit tests only | below, `evidence/*/conversion.tsv`, `client/test/hyprland.test.ts` |
| `movecursor` plus `wlrctl` click hits the right spot on each monitor | 4 clicks per monitor, each at the point `wev` reported | `evidence/*/conversion.tsv` |
| `wtype`: ASCII, newline as Return, simple keys | yes, plus Tab, Escape, arrows and non-ASCII | `evidence/*/results.txt` |
| Refused when another workspace is active | yes, on the real desktop: screenshot, move, click, scroll, type and key were refused and the decoy window received nothing | `evidence/*/results.txt` |
| Kill bind stops a hung service | the command the bind runs stopped a SIGTERM-ignoring and a SIGSTOP-frozen unit; the physical key press is not proven | `evidence/kill-switch-test.txt` |
| CLI or module with mocked-subprocess tests, every command also run for real | `client/hyprland.ts`, `client/hyprland-probe.ts`, unit tests | `client/test/hyprland*.test.ts` |
| Timing | below | `evidence/*/timing.json` |
| No `ydotool`, `/dev/uinput` or `run_command` | a test asserts that only hyprctl, grim, wlrctl, wtype, wl-copy and wl-paste are ever run | `client/test/hyprland.test.ts` |

Phase 2 results, from `docs/hyprland-proof/runbook.sh` (82 checks each, 82 passed, 0 failed, no check skipped):

| Run | Layout size | Evidence |
|---|---|---|
| DP-4, scale 1, turned a quarter | 1024x1280 | `evidence/DP-4/results.txt` |
| HDMI-A-3, scale 1 | 2560x1080 | `evidence/HDMI-A-3/results.txt` |
| HDMI-A-3, scale 1.25 (set with `hyprctl eval 'hl.monitor(...)'`, put back afterwards) | 2048x864 | `evidence/HDMI-A-3-scale-1.25/results.txt` |

Each run's `layers.json` lists the top and overlay layers that were up, and `layers-with-exclusive-open.json` lists them
with a keyboard-taking panel open. The workspaces, focus, pointer, clipboard and monitor settings were checked after the
runs and were as before.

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
   count as "not the sandbox" when it is non-empty. Phase 2 does that, and decides about layer surfaces in finding 15.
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

11. **A layer-shell surface that takes the keyboard exclusively freezes Hyprland's focus on every monitor, and Hyprland
    does not say so.** A launcher, a menu or a panel from any shell can do it. While it is up, keys and clicks go to the
    layer, `hyprctl -j activewindow` keeps naming the window that had the focus before, and `hyprctl -j layers` does not say which layers take
    the keyboard, so a client that reads the focus first would type into the wrong place and believe it was the sandbox.
    The client therefore refuses every input (move, click, scroll, type, key) and every read of the keyboard target while
    any top-level or overlay-level layer is up that is not on the owner's allowed list, on any monitor. Background and
    bottom layers cannot take the keyboard and are not counted. The list is the owner's and differs on every desktop, so it
    is client configuration (`hyprland.json` in the client's home, or `DEORBITAL_ALLOWED_LAYERS`), never a built-in
    default, and with no list at all every input is refused. An empty list is a choice: no panel is known to be safe, so any top or overlay layer that is up refuses input, which suits a desktop with no bar. The
    list says "never takes the keyboard" and nothing about privacy (finding 15). Proven live: with the sandbox window
    focused, the owner's own panel `quickshell-timer` was opened, all five input commands and the click, type and key actions were
    refused with a sentence naming the layer, the keyboard target was refused too, `wev` received nothing, and after the
    panel was closed input worked again (runbook section 11, on every run). This also covers a layer opening between two
    chunks of typed text: the keyboard is checked again before each chunk.
12. **`wtype -` reads the text from standard input**, one character at a time, as it does for text given as an argument,
    so a typed secret is never on a command line that any program can list. The runbook puts a stand-in `wtype` first on
    the `PATH` that records its arguments and then runs the real one: across a whole run, the only arguments were `-` and
    key and modifier flags, with no part of any typed text. A newline in text from standard input is Return, and 130
    characters sent in chunks of 40 all arrived. Failures of a command that was given text on its input report only the
    exit code, never its stderr. `wl-copy` takes its text the same way.
13. **`wtype -M ctrl -k s -m ctrl` sends a modifier state, not a Control key press.** `wev` shows the modifiers event
    `00000004`, the key `s`, then `00000000`, and no `Control_L` key. **A `wtype` that is killed while a modifier is down
    leaves it down**: after `kill -9` of `wtype -M ctrl -s 6000 -m ctrl`, `wev` still reported `00000004`. Running
    `wtype -m shift -m ctrl -m alt -m logo -m altgr` from a new process let go of it (`00000000`). That is what
    `releaseHeld` does. `wlrctl` only sends whole clicks, so no button can be left down.
14. **A named workspace has no numeric id in `hyprctl -j monitors` or `hyprctl -j clients`.** The sandbox is one, and the
    first real run found no windows on it because they were matched by id. Windows and monitors are matched by workspace
    name. The fake desktop in the unit tests now leaves the id out for a named workspace, like the real one.
15. **A layer's rectangle is not its input region, and a layer the owner allowed is still in the screenshot.** The
    notification overlay on this desktop is as big as each monitor and always up. A top or overlay surface as big as the
    monitor is treated as a transparent canvas, and a smaller one (a bar) takes a click for itself, so a click or scroll on
    it is refused and `windowAt` says so. Layers that are not on the allowed list are painted black in screenshots, so on
    a desktop where a full-size canvas is not on the list every screenshot is black (and every input is refused anyway).
    The layers that are on the list are not painted: a notification pop-up on an allowed layer would be in a screenshot,
    which is the open risk from finding 6. Pause notifications while the bot is in control, or leave that layer off the list.
    Layer positions in `hyprctl -j layers` are layout pixels (a layer on the monitor at x=1024 has x=1024), the same frame
    as windows and the pointer, and the client subtracts the monitor's position to get screenshot pixels. The list matches
    by namespace only: a shell that puts its bar and its launcher under one namespace would let the launcher through once
    the owner allows that namespace, so allow a namespace only when nothing under it takes the keyboard.
16. **At a fractional scale.** The runbook passed 82 of 82 at scale 1.25 (layout 2048x864), including the pixel to pointer
    conversion at the corners and four clicks inside the test window. Asking for 1.5 on a 2560x1080 mode made Hyprland
    choose 1.6 (1600x675), so the non-whole size 1706.67 did not come up on this version, and `grim -s 1` gave exactly the
    computed 1600x675. Plain `grim` without `-s 1` gave the physical 2560x1080, so `-s 1` is needed at any scale other
    than 1. The size check stays: a screenshot more than a pixel off the computed layout size is refused. On the Lua
    Hyprland `hyprctl keyword monitor` answers "unknown request"; `hyprctl eval 'hl.monitor({ ... })'` sets a monitor and
    put the old mode, position and scale back exactly.
17. **One scroll step is one wheel notch, which is 15 `wlrctl` units.** `scroll down 3, up 2, right 1` reached `wev` as
    `vertical:360 vertical:-240 horizontal:120` (value120), and a `scroll` action of 2 steps as `vertical:240`. Scrolls of
    more than 10 steps go in batches with the pointer and the desktop checked between them.
18. **Combinations.** `ctrl+s` and `ctrl+Left` reach `wev` with Control held (finding 13). Each of `super+Return`, `alt+F4`,
    `ctrl+alt+Delete`, `ctrl+w`, `XF86PowerOff`, `ctrl+alt+t` and `super+l` was refused with a reason and `wev` received
    nothing. A key that is one of the owner's own binds is refused (an `F9` bind was added for the session only, refused,
    removed, and then pressed). The binds are read from `hyprctl -j binds` before every key press, in the submap Hyprland is
    in now. Binds written as `code:N` show up with `key: ""` and a `keycode`, and the client cannot tell which key that is
    without the keymap, so a key combination is refused whenever any such bind has the same modifiers. That can refuse
    more than needed. It never refuses less. Typed text gets the same check against the binds of the submap Hyprland is in
   (a resize submap that binds h, j, k and l would act on typed letters), before every chunk, and a bare `code:N` bind
   or a catch-all bind in that submap refuses all typing.
19. **Never-capture.** With `wev` on the owner's list the test window was black in the screenshot (mean brightness 0.004
    against 0.67 without the rule), `locate` refused it, a click and typing aimed at it were refused, and `wev` got
    nothing. A window is matched by title, class, original title, original class and program name, and a pinned window
    from another workspace that shows over the sandbox counts. A window dragged half onto the monitor is found by where it is,
   since Hyprland reports it on the monitor that holds its centre. The program name is the executable's file name from
   `/proc/<pid>/exe`, falling back to `comm`, which the kernel cuts to 15 characters; a process that cannot be read has no
   program name, and its title and class are still matched. If the window list or the layer list cannot be read, no
    screenshot is made.
20. **The old dispatcher form is sent as one argument** (`movecursor X Y`) so that a negative coordinate is not read as a
    flag by `hyprctl`. It is covered by unit tests only, because this Hyprland answers it with a syntax error.
21. **The client never moves the focus itself.** A click focuses the window under it, and a window other than the one the
    owner approved is refused. There is no `focus` dispatcher to keep in step with Lua and the old form.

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

| | DP-4 (1024x1280) | HDMI-A-3 (2560x1080) | HDMI-A-3 at 1.25 (2048x864) |
|---|---|---|---|
| Screenshot, JPEG q80, including the guard's `hyprctl` read | 18 / 19 / 27 | 30 / 32 / 48 | 32 / 39 / 66 |
| Pointer move, click: guard reads, dispatch, read back, guard reads, `wlrctl` | 23 / 24 / 26 | 21 / 23 / 25 | 22 / 25 / 31 |

The Backend's screenshot adds the in-process work, measured on a real 2560x1080 image from `grim`: paint, scale and encode
take about 57 ms (53 to 70), and `grim` writes the raw image instead of a JPEG. A click costs about three `hyprctl`
reads more than phase 1's, which is what the checks cost. All of it is far below a model's own latency. Typing is
`wtype` at its own pace, 40 characters per call with the keyboard checked between calls, and was not timed.

## Not proven, so not claimed

Proven on this PC only, with no other desktop to check against: two monitors, one turned a quarter, scale 1 and 1.25,
Hyprland 0.57.2 with a Lua config, and Quickshell's panels.

Covered by unit tests only, with a fake desktop that answers like the real tools (`client/test/hyprland*.test.ts`, which
go through a single monitor, monitors stacked vertically, a monitor left of and above 0,0, all eight transforms, scales
1, 1.25, 1.5, 5/3 and 2 mixed on one desktop, and a monitor unplugged, moved, turned or rescaled mid-session):

- **Rounding at a non-whole fractional size.** Hyprland chose a scale that gives a whole size here (finding 16). Another
  version might not, and then the screenshot is refused if it is more than a pixel off.
- **Negative monitor positions, flipped transforms (4 to 7), and 180 and 270 degrees.** This PC has one monitor turned
  a quarter (transform 1), at the origin and to its left.
- **A monitor unplugged, moved, turned or rescaled mid-session.** `resized()`, `lost` and every input path refuse; none of
  it was done to the real desktop beyond setting a scale between runs.
- **The older `hyprland.conf` style and the old `movecursor X Y` dispatcher.** The runbook adds its test bind with Lua.
- **A desktop with no bar, and other shells** (Waybar, eww, AGS and the like): an empty allowed list works in the tests.
- **A scratchpad over the sandbox.** The real `specialWorkspace` field was read (empty when none is open), and every input
  and screenshot is refused while it is not, but no scratchpad was opened on the real desktop.
- **Monitors that mirror another or are switched off.** They are never chosen and the client refuses them.

Not done:

- **The physical kill key.** See above. One press by the owner, in phase 3.
- **The real `deorbital-client.service`.** Phase 3 writes it. A dummy unit stood in.
- **Animations.** Found by the last review and not tested. `hyprctl` is believed to report where a window is going, not
  where it is drawn now, so during an open, move, resize or workspace slide (about 300 ms by default) a never-capture
  window could be drawn partly outside its blank rectangle, and a closing window's fade has no rectangle. A fix is a
  settle delay and a refusal while anything changed a moment ago. Not done, and not proven either way.
- **Bottom and background layers** are assumed unable to take the keyboard. A layer-shell surface with on-demand
  interactivity can take it when clicked, at any level. Unverified.
- **Monitor ids.** A monitor that does not move but is renumbered by a hotplug ends the session as "changed".
- **The first click needs a window already focused on the sandbox**, so with `follow_mouse` 0 or 2, or the focus on another
  monitor, the first click is refused and the owner must focus the sandbox window.
- **`wlrctl` killed between press and release** might leave a button down. `releaseHeld` lets go of modifiers only.
- **The lock screen. This fails open.** A session lock is not a layer and nothing in `hyprctl` says the session is locked,
  so the client cannot tell. `hyprctl -j activewindow` goes stale and the checks pass, so a bot could type into the lock
  screen, which means guessing a password. Do not leave the client running while the screen can lock. This needs an owner
  decision (for example stopping the client from the idle or lock hook) and is not solved here.
- **The runbook and `killswitch.sh` are Lua only** (`hl.dsp.*`, `hyprctl eval`), so they cannot run on a `hyprland.conf`
  desktop. The client's own dispatcher has the fallback and both forms are unit tested. The hyprlang kill bind was never run.
- **With no never-capture rules the window list is not read**, so a screenshot is made even if `hyprctl clients` is down.
  There is nothing to hide, and every input reads the layers and the focus itself.
- **A notification pop-up on an allowed overlay layer** is in screenshots (finding 15).
- **Hyprland versions other than 0.57.2.** Repeat the runbook after an update: `wtype` did not fire the owner's binds here
  (finding 4), and that was on one version.
- **Other compositors** (Sway and the rest of the wlroots family may work the same way, but nothing here ran on them).
- **Drag.** There is no drag action and no `ydotool`.
- **The X11 path.** Unchanged. `npm run test:client` passes with its Xvfb suites, which is the only check of it here.
