//! Deorbital's desktop shell: one native window that shows an existing Deorbital server.
//! It does not start, bundle or proxy the server, and it stores no password: sign-in is the
//! server's normal sign-in page, and the session cookie lives in the webview like in a browser.

mod address;

use std::path::PathBuf;

use tauri::webview::NewWindowResponse;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// `$XDG_CONFIG_HOME/deorbital/desktop-url`, or `~/.config/deorbital/desktop-url`.
fn config_path() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
    Some(base.join("deorbital").join("desktop-url"))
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
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(server.clone()))
                .title("Deorbital")
                .inner_size(1200.0, 800.0)
                .min_inner_size(400.0, 500.0)
                .on_navigation(move |url| {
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
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            started = true;
        }
    });
}
