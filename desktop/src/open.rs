//! The one thing a page can ask of the desktop: open an https address in the default browser.
//!
//! Signing in to a service (Google Calendar, for one) happens in the person's own browser, never
//! in this window, which only shows the Deorbital server. The page asks by calling
//! `window.deorbitalOpenExternal(url)`, which only navigates to `deorbital-open:<the address>`.
//! `on_navigation` sees that, hands the address to `xdg-open` and refuses the navigation, so the
//! page stays where it is. No Tauri command is exposed: `gen/schemas/capabilities.json` stays `{}`.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use url::Url;

/// At most one address is opened in this time, so a page that asks in a loop cannot flood the browser with tabs.
const MIN_GAP: Duration = Duration::from_secs(1);

static LAST_OPENED: Mutex<Option<Instant>> = Mutex::new(None);

/// The scheme of the request. Nothing is ever shown at it: the window refuses to go there.
pub const SCHEME: &str = "deorbital-open";

/// Defines `window.deorbitalOpenExternal`. A page that finds it knows it is in this window.
pub const PAGE_SCRIPT: &str = "window.deorbitalOpenExternal = function (url) { location.href = 'deorbital-open:' + encodeURIComponent(String(url)); };";

/// The address a `deorbital-open:` request names, when it is one the browser may be given: an
/// https address with a host and no user name or password. Anything else, such as `file:`, `http:`
/// or a command-looking value, is refused.
pub fn target(request: &Url) -> Option<Url> {
    if request.scheme() != SCHEME {
        return None;
    }
    let raw = percent_decode(request.path())?;
    let url = Url::parse(&raw).ok()?;
    let ok = url.scheme() == "https"
        && url.host_str().is_some_and(|h| !h.is_empty())
        && url.username().is_empty()
        && url.password().is_none();
    ok.then_some(url)
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = text.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// True, and the time is noted, when `MIN_GAP` has passed since the last open.
fn due(last: &mut Option<Instant>, now: Instant) -> bool {
    if last.is_some_and(|t| now.duration_since(t) < MIN_GAP) {
        return false;
    }
    *last = Some(now);
    true
}

/// Hands `url` to the desktop's default browser. The address is one argument, never a shell line.
/// Only the origin is printed on failure: the path and query of a sign-in address carry its state.
pub fn open(url: &Url) {
    let allowed = due(
        &mut LAST_OPENED.lock().unwrap_or_else(|e| e.into_inner()),
        Instant::now(),
    );
    if !allowed {
        eprintln!(
            "deorbital-desktop: ignored a request to open another address in the browser so soon after the last one"
        );
        return;
    }
    match std::process::Command::new("xdg-open")
        .arg(url.as_str())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        // xdg-open hands over and exits; waiting in a thread keeps it from lingering as a zombie.
        Ok(mut child) => {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
        Err(e) => eprintln!(
            "deorbital-desktop: could not open {} in the browser ({e}). Is xdg-open installed?",
            url.origin().ascii_serialization()
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(address: &str) -> Url {
        Url::parse(&format!("{SCHEME}:{}", encode(address))).unwrap()
    }

    fn encode(text: &str) -> String {
        text.bytes()
            .map(|b| match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    (b as char).to_string()
                }
                _ => format!("%{b:02X}"),
            })
            .collect()
    }

    #[test]
    fn an_https_address_is_opened_with_its_query_intact() {
        let want = "https://accounts.google.com/o/oauth2/v2/auth?client_id=a&redirect_uri=http%3A%2F%2F127.0.0.1%3A5%2F&state=s";
        assert_eq!(target(&ask(want)).unwrap().as_str(), want);
    }

    #[test]
    fn only_https_without_credentials_is_opened() {
        for bad in [
            "http://accounts.google.com/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user:pw@accounts.google.com/",
            "https://user@accounts.google.com/",
            "xdg-open --help",
            "",
        ] {
            assert!(target(&ask(bad)).is_none(), "{bad} must be refused");
        }
    }

    #[test]
    fn other_schemes_and_broken_escapes_are_not_requests() {
        assert!(target(&Url::parse("https://accounts.google.com/").unwrap()).is_none());
        assert!(target(&Url::parse("deorbital-open:%zz").unwrap()).is_none());
        assert!(target(&Url::parse("deorbital-open:%FF").unwrap()).is_none());
    }

    #[test]
    fn a_second_open_within_a_second_is_ignored() {
        let start = Instant::now();
        let mut last = None;
        assert!(due(&mut last, start));
        assert!(!due(&mut last, start + Duration::from_millis(900)));
        assert!(due(&mut last, start + Duration::from_millis(1100)));
    }

    #[test]
    fn the_page_script_only_navigates_to_the_scheme() {
        assert!(PAGE_SCRIPT.contains("'deorbital-open:'"));
        assert!(PAGE_SCRIPT.contains("encodeURIComponent"));
    }
}
