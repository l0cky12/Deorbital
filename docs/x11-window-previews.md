# X11 window managers that draw live window previews

Findings for #227, split from #170. This is an investigation, so it changes no code. It is written from documentation and source, plus one check on a throwaway display. No window manager other than none at all was run, so every "how to detect" entry below is an open question, not an answer.

## The problem

The Linux client keeps a never-capture window out of screenshots by painting that window's rectangle black in the copy of the screen (`client/linux.ts`, `capture`). That only works for a window sitting where the search found it. A window manager or compositor can also draw a live copy of a window somewhere else: in an Alt+Tab switcher, an overview of all windows, or a taskbar hover preview. Those copies are part of the screen, are not on the never-capture list, and are not painted.

Two gaps stack here:

1. The search for never-capture windows uses `xdotool search --onlyvisible` (`client/linux.ts`, `privateWindows`). A minimised window, or one on another workspace, is not visible, so it is not found at all. Previews usually show those windows too.
2. Nothing in the client notices that a preview view is open.

## What each window manager does

"Confirmed" means a source I read says it. "Not confirmed" means I expect it from general knowledge and found nothing that says it.

| Window manager | View | Shows live window content | How a client could tell it is open |
| --- | --- | --- | --- |
| xfwm4 | Alt+Tab | Confirmed, when the compositor is on and `cycle_preview` is on. Otherwise it shows icons. The 2015 design thread says previews include minimised windows. | Not known. The source names the widget `xfwm-tabwin` (a GTK popup). That is a CSS name, and I saw no `WM_CLASS` or type hint set in the part of the file I could read. |
| KWin (X11 session) | Alt+Tab switcher, Overview, Present Windows | Confirmed for the switcher: the compositor draws each thumbnail after the window renders. Without compositing it shows an icon. Not confirmed for Overview on X11. | Not known. The KDE docs do not say what window the switcher is, or its type or class. |
| Plasma task manager | Taskbar hover preview | Confirmed by KDE bug reports (second-hand): each preview is a PipeWire stream. | Not known. It lives in a plasmashell tooltip. |
| Cinnamon (Muffin) | Alt+Tab styles, Expo, Scale | Documentation of the Alt+Tab styles lists thumbnails and window previews. Expo and Scale are overviews. Secondary sources only. | Not known. |
| Compiz | Application, Ring and Shift switchers, Scale, Expo | Confirmed by the Compiz wiki for the switchers (live thumbnails). | Not known. |
| GNOME Shell (Mutter, X11 session) | Overview, Alt+Tab | Not confirmed. I found no source, only my understanding that these are drawn inside the shell's own stage. | Not known. |
| openbox, i3 and other plain window managers | none expected | Not checked. The proof of concept in [computer-use-poc.md](computer-use-poc.md) ran under openbox, which is not evidence either way. | Not applicable if there is no preview. |

Sources read: xfwm4 [`src/tabwin.c`](https://github.com/xfce-mirror/xfwm4/blob/master/src/tabwin.c) and the [2015 previews thread](https://mail.xfce.org/pipermail/xfce4-dev/2015-January/031035.html); the KDE [custom window switcher](https://develop.kde.org/docs/plasma/windowswitcher/) page; KDE Bugzilla reports on Plasma thumbnails ([446553](https://www.mail-archive.com/kde-bugs-dist@kde.org/msg628848.html), [504887](https://www.mail-archive.com/kde-bugs-dist@kde.org/msg1060750.html)); the [Compiz switcher](http://wiki.compiz.org/Plugins/Switcher) page; and a [description of Cinnamon's Alt+Tab styles](https://dev.to/nabbisen/cinnamon-desktop-alt--tab-switcher-style-5dgc).

## What was run

On a throwaway Xvfb display with no window manager, `xprop -root _NET_SUPPORTING_WM_CHECK _NET_SUPPORTED _NET_CLIENT_LIST` reports "no such atom on any window" for all three. So the client's test harness cannot show any of these views. A Linux test written today would draw a window of my own making and test my own guess about its class.

## What a fix has to deal with

- Where a view is a separate X window, the client can find it and treat it as it treats a never-capture window, or refuse the screenshot, as the Windows client does (#226, #247). That needs the window's class or type for each window manager, read off a real one.
- Where the compositor draws the thumbnail inside its own surface, there may be no X window to find. The client then has no per-view handle. The choices left are refusing every screenshot while a never-capture window exists in any state, or documenting the gap, which the README does now.
- The client could tell which window manager runs from `_NET_SUPPORTING_WM_CHECK` and the name on the window it points to. That is standard (EWMH). I have not tried it against a real window manager.
- Whichever way, the search for never-capture windows must also report minimised and other-workspace windows, as #247 did on Windows, or the fix cannot know a hidden one exists.

## To finish #227

Run each of xfwm4, KWin on X11, Mutter on X11, Cinnamon and Compiz in a real or nested X session. For each, open the Alt+Tab switcher, the overview and a taskbar preview, and record:

- `xprop -root` (`_NET_SUPPORTING_WM_CHECK`, `_NET_SUPPORTED`)
- the top-level windows under the root while the view is open, with their type, class and override-redirect flag, compared with the list before it opened

The result is the list the issue asks for. Code comes after it.
