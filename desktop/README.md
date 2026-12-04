# Deorbital desktop shell

Deorbital in its own window on a Wayland desktop, with a launcher entry and an icon. It is a small Tauri 2 program that shows the Deorbital server you already run, in the system webview (WebKitGTK 4.1).

It does not start, bundle or proxy the server, and it opens no network port. It stores no password: you sign in on the server's normal sign-in page, and the session cookie stays in the window's webview the way it would in a browser. The page gets no access to the desktop: no Tauri commands are exposed to it.

This is part 1 of 3. Desktop notifications for approvals and questions (#171) come in a later part.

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
