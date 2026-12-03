# X11 window managers that draw live window previews

Findings for #227, split from #170. This is an investigation, so it changes no code. Four window managers were run and checked first-hand: openbox 3.6.1, xfwm4 4.20.0, KWin 6.3.6 and mutter 48.7. The rest are from documentation only, and their "how to detect" entries are open questions.

Result in one line: openbox, xfwm4 and KWin all show a minimised never-capture window in their Alt+Tab switcher, and in the client's screenshot. xfwm4 and KWin show its live content. KWin's Overview and Window View do too. Mutter on its own has no switcher.

## The problem

The Linux client keeps a never-capture window out of screenshots by painting that window's rectangle black in the copy of the screen (`client/linux.ts`, `capture`). That only works for a window sitting where the search found it. A window manager can also draw a copy of a window somewhere else: in an Alt+Tab switcher, an overview of all windows, or a taskbar hover preview. Those copies are part of the screen, are not on the never-capture list, and are not painted.

Two gaps stack here:

1. The search for never-capture windows uses `xdotool search --onlyvisible` (`client/linux.ts`, `privateWindows`). A minimised window, or one on another workspace, is not visible, so it is not found at all. Switchers usually list those windows too.
2. Nothing in the client notices that a switcher is open.

## What was run

Each window manager ran on its own throwaway Xvfb display (1024x768). Three `display` windows were open: "Secret" (solid red), "OtherBlue" and "OtherGreen". "Secret" was the only never-capture line. The steps were:

1. Take a screenshot through the client's own code (`createDesktop` over `x11Backend`). "Secret" is black. A raw `import -window root` shows it red, as a check that it was on screen.
2. Minimise "Secret" with `xdotool windowminimize`, and take another. It is gone from both, as the README says.
3. Open a view with `xdotool` keys, take a screenshot through the client while it is open, and compare the top-level windows under the root (`xwininfo -root -children`, `xwininfo -all`, `xprop`) before and after.

openbox and xfwm4 ran on the host. KWin and mutter ran in a Debian 13 container with its X socket shared with the host, so the same host-side probe drove them. The probe scripts were throwaway and are not in the repo.

### openbox 3.6.1

Reproduces the bug, with the title and not the content. The Alt+Tab list is a plain list of an icon and a title per window, and it lists the minimised "Secret". The client's screenshot shows the word "Secret" in it. There are no live thumbnails.

How to tell it is open: `_NET_SUPPORTING_WM_CHECK` names a window whose `_NET_WM_NAME` is "Openbox". While Alt+Tab is held a new override-redirect window appears (320x134 here), with no `WM_CLASS`, no `WM_NAME` and no type. Its only mark is that it is override-redirect, viewable and unnamed, which other programs' popups are too.

### xfwm4 4.20.0

Reproduces the bug, with content, title and class. The Alt+Tab window draws a thumbnail for each window, and for the minimised "Secret" a dimmed red thumbnail. The client's screenshot carries it. Selecting "Secret" also prints its title under the thumbnails, and its class ("Display") above that. A never-capture line can match a title, a class or a program, so all three leak.

xfwm4 logged "Another compositing manager is running on screen 0" and `_NET_WM_CM_S0` was not set, and it drew the thumbnails anyway. Its compositor itself would not start on this display: the binary refuses `llvmpipe`, `softpipe` and "Software Rasterizer" as GL renderers, and Xvfb only has software GL. So this is the switcher without the compositor. The compositor's own previews were not observed.

How to tell it is open: while Alt+Tab is held, two new top-level windows appear:

- an override-redirect window, `WM_CLASS` "xfwm4", "Xfwm4", `WM_NAME` "xfwm4", type `_NET_WM_WINDOW_TYPE_NORMAL`, 557x225 here. This is the switcher.
- an override-redirect window with `WM_CLASS` "xfwm4-wireframe", "Xfwm4", sized like the selected window and on top of it.

xfwm4 also has one window of class "Xfwm4" all the time: the one `_NET_SUPPORTING_WM_CHECK` names. It is 5x5 at -1000,-1000, so a search that finds the switcher by class must skip windows that are not on screen.

### KWin 6.3.6

Reproduces the bug in all three views tried, with live content and title. KWin's compositor was active (checked over D-Bus), on software GL.

- Alt+Tab (the default shortcut): a switcher with a live thumbnail of each window and a label, "Secret" included, minimised. The client's screenshot carries the red thumbnail and the title. The selected window is also drawn back at its old place, by the compositor, with no X window behind it. So it sits at "Secret"'s old position on screen and is not black, because the client's search does not find a minimised window.
- Overview (Meta+W) and Window View (Ctrl+F9): both show a live thumbnail of "Secret" with its title, in the client's screenshot. While they are open KWin maps "Secret" again at its old place (302x237 at 30,30), so the client's search finds it and paints that spot black. The thumbnail is somewhere else, and it is not.

How to tell each is open:

- Alt+Tab: one new override-redirect window, 902x270 here, `WM_CLASS` "kwin_x11", "kwin", `WM_NAME` "KWin", types `_NET_WM_WINDOW_TYPE_UTILITY`, `_KDE_NET_WM_WINDOW_TYPE_OVERRIDE` and `_NET_WM_WINDOW_TYPE_NORMAL`. A search by class would find it.
- Overview and Window View: new override-redirect windows, one the size of the screen (1024x768 at 0,0) and one 326x249, and no class, name or type on either. They have no mark of their own.
- The window that `_NET_SUPPORTING_WM_CHECK` names has `_NET_WM_NAME` "KWin" and no `WM_CLASS`.

### mutter 48.7, on its own

No leak. Standalone mutter ran as an X11 window and compositing manager (its check window is named "Mutter"), and its Alt+Tab key only moves focus. No switcher is drawn, and no new window appears. Mutter's own windows carry `WM_CLASS` "mutter-x11-frames". This says nothing about GNOME Shell, which draws the overview and the switcher itself.

### GNOME Shell 48.7, not checked

mutter started under it as an X11 window manager, but the shell's UI stopped on `org.freedesktop.login1`, which is `systemd-logind` and cannot run in a plain container without a privileged one. So the GNOME overview and Alt+Tab switcher were not observed. This is still open.

## Which versions can run on X11 at all

- Arch's `kwin` 6.8.3 ships `kwin_wayland` and no `kwin_x11`, from its package file list. Plasma 6.8 has no X11 session.
- GNOME 50 removed X11 support from mutter and GNOME Shell (reported by several outlets, for example [Phoronix](https://www.phoronix.com/news/GNOME-Mutter-Drops-X11)). Arch's `mutter` is 51.2.

So the KWin and GNOME findings above apply to older releases (KWin up to 6.7, GNOME up to 49), which a laptop on X11 may still run, and not to the newest.

## The other window managers

"Confirmed" means a source I read says it. "Not confirmed" means I expect it from general knowledge and found nothing that says it. None of these was run.

| Window manager | View | Shows live window content | How a client could tell it is open |
| --- | --- | --- | --- |
| Plasma task manager | Taskbar hover preview | Confirmed by KDE bug reports (second-hand): each preview is a PipeWire stream. | Not known. It lives in a plasmashell tooltip. |
| Cinnamon (Muffin) | Alt+Tab styles, Expo, Scale | Documentation of the Alt+Tab styles lists thumbnails and window previews. Expo and Scale are overviews. Secondary sources only. | Not known. |
| Compiz | Application, Ring and Shift switchers, Scale, Expo | Confirmed by the Compiz wiki for the switchers (live thumbnails). | Not known. |
| GNOME Shell | Overview, Alt+Tab | Not confirmed, and not run (see above). | Not known. |

Taskbar hover previews belong to a panel, not to the window managers run here, and no panel was run.

Sources read: xfwm4 [`src/tabwin.c`](https://github.com/xfce-mirror/xfwm4/blob/master/src/tabwin.c) and the [2015 previews thread](https://mail.xfce.org/pipermail/xfce4-dev/2015-January/031035.html); the KDE [custom window switcher](https://develop.kde.org/docs/plasma/windowswitcher/) page; KDE Bugzilla reports on Plasma thumbnails ([446553](https://www.mail-archive.com/kde-bugs-dist@kde.org/msg628848.html), [504887](https://www.mail-archive.com/kde-bugs-dist@kde.org/msg1060750.html)); the [Compiz switcher](http://wiki.compiz.org/Plugins/Switcher) page; and a [description of Cinnamon's Alt+Tab styles](https://dev.to/nabbisen/cinnamon-desktop-alt--tab-switcher-style-5dgc).

## What a fix has to deal with

- The client can tell which window manager runs: `_NET_SUPPORTING_WM_CHECK` names a window whose `_NET_WM_NAME` was "Openbox", "Xfwm4", "KWin" and "Mutter" in these runs.
- For the Alt+Tab switchers of xfwm4 and KWin the view is a separate X window the client can find by class (`Xfwm4`, `kwin`). It can then be blacked out or the screenshot refused, as the Windows client does (#226, #247).
- For openbox's switcher, and for KWin's Overview and Window View, the new window has no class, name or type. Refusing the screenshot while any unnamed full-screen override-redirect window is on screen is a guess that may also refuse for other programs.
- Some of what leaks is drawn by the compositor with no X window: KWin's Alt+Tab shows the selected minimised window back at its old place. A search by window cannot blank that.
- Whichever way, the search for never-capture windows must also report minimised and other-workspace windows, as #247 did on Windows. Otherwise the client cannot know a hidden one exists, and it cannot decide whether a switcher matters.
- The only approach that did not depend on recognising the switcher is refusing every screenshot while any never-capture window exists in any state. It also stops the black-out behaviour the README promises for a window that is plainly on screen, so it is a decision for the owner.

## To finish #227

Not done: GNOME Shell's overview and Alt+Tab (needs `systemd-logind`, so a real or privileged-container session), Cinnamon, Compiz, and a taskbar preview from a real panel. For each, run the three steps above, and record `xprop -root _NET_SUPPORTING_WM_CHECK`, the window it names, and the top-level windows (type, class, override-redirect) that appear while the view is open.

For xfwm4, also run it on a display with real GL, so its compositor starts, and check whether the previews or the window that holds them change.
