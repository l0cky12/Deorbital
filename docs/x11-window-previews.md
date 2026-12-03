# X11 window managers that draw live window previews

Findings for #227, split from #170. This is an investigation, so it changes no code. Two window managers were run and checked first-hand: openbox 3.6.1 and xfwm4 4.20.0. The others in the table are from documentation and source only, and their "how to detect" entries are open questions.

## The problem

The Linux client keeps a never-capture window out of screenshots by painting that window's rectangle black in the copy of the screen (`client/linux.ts`, `capture`). That only works for a window sitting where the search found it. A window manager can also draw a copy of a window somewhere else: in an Alt+Tab switcher, an overview of all windows, or a taskbar hover preview. Those copies are part of the screen, are not on the never-capture list, and are not painted.

Two gaps stack here:

1. The search for never-capture windows uses `xdotool search --onlyvisible` (`client/linux.ts`, `privateWindows`). A minimised window, or one on another workspace, is not visible, so it is not found at all. Switchers usually list those windows too.
2. Nothing in the client notices that a switcher is open.

## What was run

Each window manager ran on its own throwaway Xvfb display (1024x768) inside its own D-Bus session. Three `display` windows were open: "Secret" (solid red), "OtherBlue" and "OtherGreen". "Secret" was the only never-capture line. The steps were:

1. Take a screenshot through the client's own code (`createDesktop` over `x11Backend`). "Secret" is black. A raw `import -window root` shows it red, as a check that it was on screen.
2. Minimise "Secret" with `xdotool windowminimize`, and take another. It is gone from both, as the README says.
3. Hold Alt, press Tab (and Tab again to select "Secret" in xfwm4), and take a screenshot through the client while the switcher is open. Compare the top-level windows under the root with `xwininfo -root -children`, `xwininfo -all` and `xprop` before and after.

### openbox 3.6.1

Reproduces the bug, with the title and not the content. The Alt+Tab list is a plain list of an icon and a title per window, and it lists the minimised "Secret". The client's screenshot shows the word "Secret" in it. There are no live thumbnails.

How to tell it is open: `_NET_SUPPORTING_WM_CHECK` names a window whose `_NET_WM_NAME` is "Openbox". While Alt+Tab is held a new override-redirect window appears (320x134 here), with no `WM_CLASS`, no `WM_NAME` and no type. Its only mark is that it is override-redirect, viewable and unnamed, which other programs' popups are too. Nothing in openbox's own properties says "this is the switcher".

### xfwm4 4.20.0

Reproduces the bug, with content, title and class. The Alt+Tab window draws a thumbnail for each window, and for the minimised "Secret" a dimmed red thumbnail. The client's screenshot carries it. Selecting "Secret" also prints its title under the thumbnails, and its class ("Display") above that. A client never-capture line can match a title, a class or a program, so all three leak.

xfwm4 logged "Another compositing manager is running on screen 0" and `_NET_WM_CM_S0` was not set, and it drew the thumbnails anyway. Its compositor itself would not start on this display: the binary refuses `llvmpipe`, `softpipe` and "Software Rasterizer" as GL renderers, and Xvfb only has software GL. So this is the switcher without the compositor. The compositor's own previews were not observed.

How to tell it is open: while Alt+Tab is held, two new top-level windows appear that are not there otherwise:

- an override-redirect window, `WM_CLASS` "xfwm4", "Xfwm4", `WM_NAME` "xfwm4", type `_NET_WM_WINDOW_TYPE_NORMAL`, 557x225 here. This is the switcher.
- an override-redirect window with `WM_CLASS` "xfwm4-wireframe", "Xfwm4", sized like the selected window and on top of it.

xfwm4 also has one window of class "Xfwm4" all the time: the one `_NET_SUPPORTING_WM_CHECK` names. It is 5x5 at -1000,-1000, so a search that finds the switcher by class must skip windows that are not on screen.

## The other window managers

"Confirmed" means a source I read says it. "Not confirmed" means I expect it from general knowledge and found nothing that says it. None of these was run.

| Window manager | View | Shows live window content | How a client could tell it is open |
| --- | --- | --- | --- |
| KWin (X11 session) | Alt+Tab switcher, Overview, Present Windows | Confirmed for the switcher: the compositor draws each thumbnail after the window renders. Without compositing it shows an icon. Not confirmed for Overview on X11. | Not known. The KDE docs do not say what window the switcher is, or its type or class. |
| Plasma task manager | Taskbar hover preview | Confirmed by KDE bug reports (second-hand): each preview is a PipeWire stream. | Not known. It lives in a plasmashell tooltip. |
| Cinnamon (Muffin) | Alt+Tab styles, Expo, Scale | Documentation of the Alt+Tab styles lists thumbnails and window previews. Expo and Scale are overviews. Secondary sources only. | Not known. |
| Compiz | Application, Ring and Shift switchers, Scale, Expo | Confirmed by the Compiz wiki for the switchers (live thumbnails). | Not known. |
| GNOME Shell (Mutter, X11 session) | Overview, Alt+Tab | Not confirmed. I found no source, only my understanding that these are drawn inside the shell's own stage. | Not known. |

Taskbar hover previews belong to a panel, not to openbox or xfwm4, and no panel was run.

Sources read: xfwm4 [`src/tabwin.c`](https://github.com/xfce-mirror/xfwm4/blob/master/src/tabwin.c) and the [2015 previews thread](https://mail.xfce.org/pipermail/xfce4-dev/2015-January/031035.html); the KDE [custom window switcher](https://develop.kde.org/docs/plasma/windowswitcher/) page; KDE Bugzilla reports on Plasma thumbnails ([446553](https://www.mail-archive.com/kde-bugs-dist@kde.org/msg628848.html), [504887](https://www.mail-archive.com/kde-bugs-dist@kde.org/msg1060750.html)); the [Compiz switcher](http://wiki.compiz.org/Plugins/Switcher) page; and a [description of Cinnamon's Alt+Tab styles](https://dev.to/nabbisen/cinnamon-desktop-alt--tab-switcher-style-5dgc).

## What a fix has to deal with

- The client can tell which window manager runs: `_NET_SUPPORTING_WM_CHECK` names a window whose `_NET_WM_NAME` was "Openbox" and "Xfwm4" in these runs.
- For xfwm4 the switcher is a separate X window the client can find by class. It can then be blacked out or the screenshot refused, as the Windows client does (#226, #247). The version tested is 4.20.0.
- For openbox the switcher has no mark of its own. Refusing the screenshot while any unnamed override-redirect window is on screen would also refuse for menus and tooltips.
- Where the compositor draws a thumbnail inside its own surface, as KWin documents, there may be no X window to find. The choices left are refusing every screenshot while a never-capture window exists in any state, or documenting the gap, which the README does now.
- Whichever way, the search for never-capture windows must also report minimised and other-workspace windows, as #247 did on Windows. Otherwise the client cannot know a hidden one exists, and it cannot decide whether a switcher matters.

## To finish #227

Not done: KWin on X11, Mutter on X11, Cinnamon, Compiz, and a taskbar preview from a real panel. For each, run the three steps above, and record `xprop -root _NET_SUPPORTING_WM_CHECK`, the window it names, and the top-level windows (type, class, override-redirect) that appear while the view is open.

For xfwm4, also run it on a display with real GL, so its compositor starts, and check whether the previews or the window that holds them change.
