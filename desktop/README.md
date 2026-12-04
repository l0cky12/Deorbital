# Deorbital desktop shell

Deorbital in its own window on a Wayland desktop, with a launcher entry and an icon. It is a small Tauri 2 program that shows the Deorbital server you already run, in the system webview (WebKitGTK 4.1).

It does not start, bundle or proxy the server, and it opens no network port. It stores no password: you sign in on the server's normal sign-in page, and the session cookie stays in the window's webview the way it would in a browser. The page gets no access to the desktop: no Tauri commands are exposed to it.

When a bot asks for an approval or asks you a question, it shows a desktop notification, and clicking it brings the window forward (see [Notifications](#notifications)).

This is part 3 of 3 (#183): one install and one uninstall for the window and the laptop client together.

## Install the window and the laptop client together

Build the window first (see [Build](#build)). Then, from this folder:

```sh
./install-all.sh
```

It runs [`install.sh`](install.sh) for the window (see [Install](#install)) and then sets up the laptop client next to it, for your user only and without sudo:

- the command `~/.local/bin/deorbital-client`, which runs `node <repo>/client/main.ts` with whatever you pass it
- the launcher `~/.local/share/applications/io.github.l0cky12.Deorbital.Client.desktop`, named "Deorbital laptop client". It opens a terminal, runs `deorbital-client run`, and waits for Enter after the client stops so you can read why.
- one config line, the repo's path, in `~/.config/deorbital/client-repo` (or `$XDG_CONFIG_HOME/deorbital/client-repo`). The command reads it each time, so if you move the repo, run `./install-all.sh` again from the new place. With a wrong path, `deorbital-client` prints which path and which file and stops.

The window and the client are separate programs. The install starts neither. Running it again is safe: it copies the same files over the old ones.

It refuses an install path or repo path that holds `"`, `` ` ``, `$`, `\` or `%`, the same as `install.sh`. A space is fine.

The client needs Node 22.18 or newer as `node` on the `PATH` the launcher sees. If you installed Node with nvm, a launcher may not see it. Run `deorbital-client run` from a terminal in that case.

### Pair the laptop once

The install never pairs the laptop. It only prints how. Make a pairing code on Deorbital's Devices page, then run this once yourself:

```sh
deorbital-client pair <server URL> <pairing code>
```

That is the same as `node client/main.ts pair <server URL> <pairing code>` from the repo. The pairing is saved in `~/.config/deorbital-client/`.

### X11 and Hyprland

On X11, the client runs. The window does not: it is Wayland only for now (see [Wayland only](#wayland-only)).

On Hyprland (Wayland), the window runs and the install sets up the client too. The client itself still refuses to start on Wayland: its start-up check (`client/preflight.ts`) says to pick an X11 session. That stays so until the Hyprland client work (#155, #156, #157) merges. The install prints a note about this when it runs in a Wayland session.

### Uninstall

```sh
./uninstall-all.sh
```

It removes exactly what `install-all.sh` put in place: the window's program, launcher and icons, the client's command and launcher, and the `client-repo` config line. Then it removes those folders only if they are empty. If other icons are still in `~/.local/share/icons/hicolor/`, it rebuilds that folder's `icon-theme.cache` without Deorbital's icons and leaves the file there, because it cannot tell whether you had one before. It keeps the laptop's pairing, the window's address file and the window's sign-in.

```sh
./uninstall-all.sh --purge
```

does the same and then also deletes, after one printed line that lists the ones it found:

- the laptop's pairing and never-capture list: `~/.config/deorbital-client/` (or `$DEORBITAL_CLIENT_HOME`)
- the window's address file: `~/.config/deorbital/desktop-url`
- the window's sign-in, cookies and page cache: `~/.local/share/io.github.l0cky12.Deorbital/` (or under `$XDG_DATA_HOME`), where Tauri keeps the webview's data on Linux

The server still lists the laptop after a purge. Revoke it on the Devices page.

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

## Which server it opens

1. `DEORBITAL_URL`, if set, such as `DEORBITAL_URL=http://127.0.0.1:3000 deorbital-desktop`.
2. Otherwise the first line of `~/.config/deorbital/desktop-url` (or `$XDG_CONFIG_HOME/deorbital/desktop-url`) that is not blank and not a `#` comment.
3. Otherwise `http://127.0.0.1:3000`, which is where `npm start` listens when `HOST` and `PORT` are not set (`src/main.ts`).

The address must start with `http://` or `https://` and must not hold a user name or password. A bad value stops the program with a message instead of opening the default, and so does a config file that is there but cannot be read.

A server on another machine also needs that host name in its `DEORBITAL_ALLOWED_HOSTS`, the same as for a browser.

The window only shows pages from that address (same scheme, host and port). A link to anywhere else, and any page's request to open a new window, does nothing for now. A server redirect to another address is refused too, which leaves the window blank: the program prints `deorbital-desktop: refused to open a page on <scheme, host and port>` in the terminal when that happens. Set the address the server finally lands on, such as `https://` instead of `http://`.

## Wayland only

The program runs on native Wayland and never falls back to XWayland. With no Wayland session (`WAYLAND_DISPLAY` not set) it stops with a message. If you set `GDK_BACKEND` yourself, it leaves your value alone.

On some NVIDIA setups WebKitGTK draws a blank window on Wayland. `WEBKIT_DISABLE_DMABUF_RENDERER=1 deorbital-desktop` is the usual workaround.

## Hyprland

The window's class is `io.github.l0cky12.Deorbital`, the `identifier` in `tauri.conf.json`. [`hyprland.conf`](hyprland.conf) has example rules keyed on it, in the `windowrule = match:class ...` syntax of Hyprland 0.53 and newer, with the older `windowrulev2` form and the Lua form in its comments. Paste them into `~/.config/hypr/hyprland.conf`, or add `source = /path/to/desktop/hyprland.conf` there. Check your version with `hyprctl version` and the class with `hyprctl clients`.

## Notifications

When a bot asks for your approval or asks you a question, a desktop notification says "Deorbital: A bot needs an answer". It never shows the bot's name, the question or what the bot wants to do. Clicking it brings the Deorbital window forward, the same as picking Deorbital in the launcher again.

How it knows: the chat page already asks the server `GET /api/notifications` every 1.5 seconds for its bell. The program adds a small script to the page ([`src/observer.js`](src/observer.js)) that watches that request's answer and keeps only the keys of what is waiting, such as `approval:12`. Every 2 seconds the program reads those keys from its own side ([`src/watch.rs`](src/watch.rs)). The page gets nothing to call, the program makes no request to the server and keeps no sign-in, and `gen/schemas/capabilities.json` stays `{}`.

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
