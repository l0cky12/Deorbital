//! Deorbital's desktop shell: one native window that shows an existing Deorbital server.
//! It does not start, bundle or proxy the server, and it stores no password: sign-in is the
//! server's normal sign-in page, and the session cookie lives in the webview like in a browser.
//! When a bot asks for an approval or a question, it shows a desktop notification (`watch`,
//! `notify`); a click on it brings the window forward. A page can also ask for an https address
//! to be opened in the default browser (`open`), which is how signing in to a service works.

mod address;
mod controls;
mod notify;
mod open;
mod watch;

use std::path::PathBuf;
use std::sync::mpsc;
use std::time::Duration;

use gtk::prelude::GtkWindowExt;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// How often the shell reads what the page's own poll (every 1.5 seconds) last saw.
const WATCH_EVERY: Duration = Duration::from_secs(2);

/// `$XDG_CONFIG_HOME/deorbital/desktop-url`, or `~/.config/deorbital/desktop-url`.
fn config_path() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
    Some(base.join("deorbital").join("desktop-url"))
}

/// Unminimizes, shows and focuses the window: for the launcher picked again, and for a click on
/// a notification. On Wayland the compositor decides whether focus moves (`hyprland.conf`).
fn bring_forward(window: &WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// Sets up the notification. Without a session bus the window still works, with no notifications.
fn start_notifications(handle: &AppHandle) {
    let conn =
        match gtk::gio::bus_get_sync(gtk::gio::BusType::Session, None::<&gtk::gio::Cancellable>) {
            Ok(conn) => conn,
            Err(e) => {
                eprintln!("deorbital-desktop: no desktop notifications (no session bus: {e})");
                return;
            }
        };
    let clicked = handle.clone();
    // Runs on the GTK main thread: this is called from setup.
    let notifier = notify::Notifier::new(conn, move |token| {
        let Some(window) = clicked.get_webview_window("main") else {
            return;
        };
        // The daemon's activation token lets a Wayland compositor accept the focus request. On a
        // mapped window GTK 3 passes it straight to xdg_activation_v1_activate
        // (gdk_wayland_window_set_startup_id).
        if let (Some(token), Ok(gtk_window)) = (token, window.gtk_window()) {
            gtk_window.set_startup_id(&token);
        }
        bring_forward(&window);
    });
    let handle = handle.clone();
    std::thread::spawn(move || watch_loop(&handle, &notifier));
}

/// Every `WATCH_EVERY`, reads what the page's poll last saw and notifies when something is new.
fn watch_loop(handle: &AppHandle, notifier: &notify::Notifier) {
    let mut tracker = watch::Tracker::default();
    loop {
        std::thread::sleep(WATCH_EVERY);
        let Some(window) = handle.get_webview_window("main") else {
            continue;
        };
        // A channel per round: an answer that comes after the timeout goes nowhere, so a round
        // never reads the round before's answer.
        let (reply, answer) = mpsc::channel::<String>();
        if window
            .eval_with_callback(watch::READ, move |json| {
                let _ = reply.send(json);
            })
            .is_err()
        {
            continue;
        }
        let Ok(json) = answer.recv_timeout(Duration::from_secs(10)) else {
            continue;
        };
        let Some(waiting) = watch::parse(&json) else {
            continue;
        };
        if tracker.observe(&waiting) {
            if let Err(e) = notifier.show() {
                eprintln!("deorbital-desktop: could not show a notification: {e}");
            }
        }
    }
}

fn main() {
    // Native Wayland only: never fall back to XWayland. A GDK_BACKEND the person set stays.
    if std::env::var_os("GDK_BACKEND").is_none() {
        if std::env::var_os("WAYLAND_DISPLAY").is_none() {
            eprintln!(
                "deorbital-desktop: no Wayland session (WAYLAND_DISPLAY is not set). Run it from your Wayland desktop."
            );
            std::process::exit(2);
        }
        // SAFETY: nothing else runs yet, so no other thread reads the environment.
        unsafe { std::env::set_var("GDK_BACKEND", "wayland") };
    }

    let env_value = match std::env::var(address::ADDRESS_ENV) {
        Ok(value) => Some(value),
        Err(std::env::VarError::NotPresent) => None,
        Err(std::env::VarError::NotUnicode(_)) => {
            eprintln!(
                "deorbital-desktop: {} is not valid text",
                address::ADDRESS_ENV
            );
            std::process::exit(2);
        }
    };
    // Read only when DEORBITAL_URL is blank. No file means no config. A file that is there but
    // cannot be read is an error, so it never quietly opens the default instead.
    let load_config = || match config_path() {
        None => Ok(None),
        Some(p) => match std::fs::read_to_string(&p) {
            Ok(text) => Ok(Some((p.display().to_string(), text))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("cannot read {}: {e}", p.display())),
        },
    };
    let server = match address::resolve(env_value.as_deref(), load_config) {
        Ok(url) => url,
        Err(e) => {
            eprintln!("deorbital-desktop: {e}");
            std::process::exit(2);
        }
    };

    let app = tauri::Builder::default()
        .setup(move |app| {
            let allowed = server.clone();
            let window =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(server.clone()))
                    .title("Deorbital")
                    .inner_size(1200.0, 800.0)
                    .min_inner_size(400.0, 500.0)
                    // No frame: no title and no bar. `controls` floats the three buttons over the page.
                    .decorations(false)
                    .initialization_script(controls::page_script())
                    // Watches the page's own notification poll. It gives the page nothing to call.
                    .initialization_script(watch::OBSERVER)
                    // The one thing a page can ask for: an https address opened in the default browser.
                    .initialization_script(open::PAGE_SCRIPT)
                    .on_navigation(move |url| {
                        if url.scheme() == open::SCHEME {
                            match open::target(url) {
                                Some(target) => open::open(&target),
                                None => eprintln!(
                                    "deorbital-desktop: refused a request to open an address in the browser: only https addresses with no user name are opened"
                                ),
                            }
                            return false;
                        }
                        let ok = address::same_origin(url, &allowed);
                        if !ok {
                            // Only the origin: a path or query can carry a token.
                            eprintln!(
                                "deorbital-desktop: refused to open a page on {}",
                                url.origin().ascii_serialization()
                            );
                        }
                        ok
                    })
                    // Pages that ask for a new window (an external link, the chat page's "New window")
                    // get none: this first shell has one window and opens nothing else.
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .build()?;
            if let Err(e) = controls::install(&window) {
                // A window with no frame and no buttons cannot be closed or minimized.
                eprintln!("deorbital-desktop: could not add the window buttons: {e}");
                let _ = window.set_decorations(true);
            }
            start_notifications(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while starting the Deorbital window");

    // The first Ready is the start. Each later one is the launcher picked again while the window
    // is open: GTK hands that second start over to this process and quits it, so bring the
    // window forward instead of doing nothing.
    let mut started = false;
    app.run(move |handle, event| {
        if let tauri::RunEvent::Ready = event {
            if started {
                if let Some(window) = handle.get_webview_window("main") {
                    bring_forward(&window);
                }
            }
            started = true;
        }
    });
}
