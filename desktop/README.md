# Deorbital desktop shell

Deorbital in its own window on a Wayland desktop, with a launcher entry and an icon. It is a small Tauri 2 program that shows the Deorbital server you already run, in the system webview (WebKitGTK 4.1).

It does not start, bundle or proxy the server, and it opens no network port. It stores no password: you sign in on the server's normal sign-in page, and the session cookie stays in the window's webview the way it would in a browser. The page gets almost no access to the desktop: no Tauri commands are exposed to it, and the one thing it can ask for is to open an https address in your default browser (see [Signing in to a service](#signing-in-to-a-service)).

When a bot asks for an approval or asks you a question, it shows a desktop notification, and clicking it brings the window forward (see [Notifications](#notifications)).

## Build

Needs Rust (rustup) and the WebKitGTK 4.1 development files (Debian and Ubuntu: `libwebkit2gtk-4.1-dev`; Arch: `webkit2gtk-4.1`).

```sh
cd desktop
cargo build --release
cargo test
```

## Install

```sh
./install.sh
```

It copies, for your user only and without sudo:

- the program to `~/.local/bin/deorbital-desktop`
- the launcher to `~/.local/share/applications/io.github.l0cky12.Deorbital.desktop`
- the icon to `~/.local/share/icons/hicolor/` (SVG and 256px PNG)

Then pick Deorbital in your app launcher. Picking it again while the window is open asks the desktop to bring that window forward instead of opening a second one (on Hyprland, the `focus_on_activate` rule in [`hyprland.conf`](hyprland.conf) lets it). If picking it shows nothing at all, run `deorbital-desktop` in a terminal: every reason it stops is printed there.

## The window

The window has no title and no bar. The page fills it, and three small buttons (minimize, maximize or restore, close) float over its top-right corner. They use your GTK theme's colors, a little see-through until you point at them, and the close button turns red. The program tells every page how much room they take through two CSS variables, `--window-controls` and `--window-controls-h` ([`src/controls.js`](src/controls.js), sized in [`src/controls.rs`](src/controls.rs)), and the chat and settings pages keep their own controls, drawers and dialogs clear of that corner. Update the shell and the server together: an older server knows nothing of the variables, so its top-right button can sit under these.

Without a title bar there is nothing to drag. Move and resize the window the way your desktop does for any window. On Hyprland a tiled window needs neither, and a floating one moves and resizes with Hyprland's own bindings (`bindm = SUPER, mouse:272, movewindow` and `bindm = SUPER, mouse:273, resizewindow`), because Hyprland resizes from a window's border only when `general:resize_on_border` is on. Hyprland ignores a client's request to minimize, so there the minimize button hides the window instead. Pick Deorbital in your launcher again, or click a notification, to bring it back; it keeps running and still shows notifications while hidden.

## Which server it opens

1. `DEORBITAL_URL`, if set, such as `DEORBITAL_URL=http://127.0.0.1:3000 deorbital-desktop`.
2. Otherwise the first line of `~/.config/deorbital/desktop-url` (or `$XDG_CONFIG_HOME/deorbital/desktop-url`) that is not blank and not a `#` comment.
3. Otherwise `http://127.0.0.1:3000`, which is where `npm start` listens when `HOST` and `PORT` are not set (`src/main.ts`).

The address must start with `http://` or `https://` and must not hold a user name or password. A bad value stops the program with a message instead of opening the default, and so does a config file that is there but cannot be read.

A server on another machine also needs that host name in its `DEORBITAL_ALLOWED_HOSTS`, the same as for a browser.

The window only shows pages from that address (same scheme, host and port). A link to anywhere else, and any page's request to open a new window, does nothing for now. A server redirect to another address is refused too, which leaves the window blank: the program prints `deorbital-desktop: refused to open a page on <scheme, host and port>` in the terminal when that happens. Set the address the server finally lands on, such as `https://` instead of `http://`.

## Signing in to a service

Signing in to Google Calendar or another connected app happens in your own browser, never in this window, which only shows Deorbital. Pressing Connect makes the page call `window.deorbitalOpenExternal(url)`. That function only navigates to `deorbital-open:<the address>`. The program sees the navigation, refuses it so the page stays where it is, and hands the address to `xdg-open` ([`src/open.rs`](src/open.rs)). Only an `https://` address with a host and no user name or password is opened. Anything else, such as `http:`, `file:` or `javascript:`, is refused, and the terminal prints only the address's origin, because the rest carries the sign-in's state.

This is not a Tauri command: `gen/schemas/capabilities.json` stays `{}`, and the page cannot read anything back. It cannot tell whether the browser opened, so the page keeps an "Open the sign-in page again" button and stops waiting after ten minutes. Pages from other addresses still cannot show up here. `xdg-open` has to be installed; if it is not, the terminal says so.

When you allow access, Google sends your browser back to a short-lived address on `127.0.0.1` on the machine that runs the Deorbital server. If the server is on another computer, the browser shows a page that cannot be reached; copy its address from the address bar and paste it into the box on the Marketplace page.

## Wayland only

The program runs on native Wayland and never falls back to XWayland. With no Wayland session (`WAYLAND_DISPLAY` not set) it stops with a message. If you set `GDK_BACKEND` yourself, it leaves your value alone.

On some NVIDIA setups WebKitGTK draws a blank window on Wayland. `WEBKIT_DISABLE_DMABUF_RENDERER=1 deorbital-desktop` is the usual workaround.

## Hyprland

The window's class is `io.github.l0cky12.Deorbital`, the `identifier` in `tauri.conf.json`. [`hyprland.conf`](hyprland.conf) has example rules keyed on it, in the `windowrule = match:class ...` syntax of Hyprland 0.53 and newer, with the older `windowrulev2` form and the Lua form in its comments. Paste them into `~/.config/hypr/hyprland.conf`, or add `source = /path/to/desktop/hyprland.conf` there. Check your version with `hyprctl version` and the class with `hyprctl clients`.

## Notifications

When a bot asks for your approval or asks you a question, a desktop notification says "Deorbital: A bot needs an answer". It never shows the bot's name, the question or what the bot wants to do. Clicking it brings the Deorbital window forward, the same as picking Deorbital in the launcher again.

How it knows: the chat page already asks the server `GET /api/notifications` every 1.5 seconds. The program adds a small script to the page ([`src/observer.js`](src/observer.js)) that watches that request's answer and keeps only the keys of what is waiting, such as `approval:12`. Every 2 seconds the program reads those keys from its own side ([`src/watch.rs`](src/watch.rs)). The page gets nothing to call, the program makes no request to the server and keeps no sign-in, and `gen/schemas/capabilities.json` stays `{}`.

When it fires:

- Once for each approval or question newer than the newest one it has seen. One poll with several new ones gives one notification, and each new one replaces the last on screen.
- Not for what was already waiting when the window opened: the page shows those.
- Only while the chat page is open in the window. On Settings or the sign-in page nothing is watched; back on the chat page, anything new since then fires once.
- Also while the window has focus.

What "seen" means is kept in memory only. Closing the program forgets it, and the next start begins again from what is waiting then.

It goes through the desktop notification service on the session bus (`org.freedesktop.Notifications`, [`src/notify.rs`](src/notify.rs)), with a `default` action that a click sends. With no session bus the window still works, without notifications, and the terminal says why.

### Clicking it on Hyprland

What a click does depends on the notification daemon:

- mako: a left click sends the default action (`on-button-left=invoke-default-action`, mako's default).
- dunst: a left click only closes it by default. A middle click (`mouse_middle_click = do_action, close_current`, dunst's default) or the context menu opens Deorbital. To open it on a left click, set `mouse_left_click = do_action, close_current` in `~/.config/dunst/dunstrc`.
- swaync: a click on the notification sends the default action.

Whether the window then takes focus is up to Hyprland. If the daemon sends an activation token with the click (the spec's `ActivationToken` signal), the program hands it to the window before asking for focus. Without one, Hyprland follows the window's `focus_on_activate` rule from [`hyprland.conf`](hyprland.conf); without that rule it may only mark the window urgent.

Not checked on a real desktop yet: the build and tests ran on a machine with no desktop session. The click route is tested against a fake notification daemon on a private D-Bus (`cargo test clicking_our_notification`), and the page script against a fake page under Node (`cargo test the_observer`).
