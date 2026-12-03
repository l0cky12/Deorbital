//! Which Deorbital address the window opens, and which pages it may show.

use url::Url;

/// What `npm start` listens on when neither `HOST` nor `PORT` is set (`src/main.ts`).
pub const DEFAULT_ADDRESS: &str = "http://127.0.0.1:3000/";

/// The environment variable that names the address. It wins over the config file.
pub const ADDRESS_ENV: &str = "DEORBITAL_URL";

/// Picks the address: `DEORBITAL_URL` first, then the config file's first line that is not blank
/// or a `#` comment, then the default. `config_file` is the file's path, for messages, and its text. A value that is set but is not an http or https address is
/// an error, so a typo never quietly opens the default instead.
pub fn resolve(env_value: Option<&str>, config_file: Option<(&str, &str)>) -> Result<Url, String> {
    if let Some(value) = env_value.map(str::trim).filter(|v| !v.is_empty()) {
        return parse(value).map_err(|e| format!("{ADDRESS_ENV} {e}"));
    }
    if let Some((path, text)) = config_file {
        let first = text
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty() && !line.starts_with('#'));
        if let Some(value) = first {
            return parse(value).map_err(|e| format!("the address in {path} {e}"));
        }
    }
    Ok(Url::parse(DEFAULT_ADDRESS).expect("the default address parses"))
}

/// Errors never repeat the value: it can hold a password, and they are printed to the terminal.
fn parse(value: &str) -> Result<Url, String> {
    let url = Url::parse(value).map_err(|e| format!("is not an address ({e})"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(format!(
            "must start with http:// or https://, not {}:",
            url.scheme()
        ));
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err("has no host name".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(
            "must not hold a user name or password; sign in on the page instead".to_string(),
        );
    }
    Ok(url)
}

/// True when `target` is on the same scheme, host and port as the server, so the window only
/// ever shows Deorbital's own pages. Everything else is refused.
pub fn same_origin(target: &Url, server: &Url) -> bool {
    target.origin() == server.origin()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONF: &str = "/home/me/.config/deorbital/desktop-url";

    #[test]
    fn default_is_what_the_server_binds_without_host_or_port() {
        assert_eq!(
            resolve(None, None).unwrap().as_str(),
            "http://127.0.0.1:3000/"
        );
    }

    #[test]
    fn env_wins_over_the_config_file() {
        let url = resolve(
            Some("http://localhost:4000"),
            Some((CONF, "http://127.0.0.1:5000")),
        )
        .unwrap();
        assert_eq!(url.as_str(), "http://localhost:4000/");
    }

    #[test]
    fn blank_env_falls_through_to_the_config_file() {
        let url = resolve(
            Some("  "),
            Some((CONF, "# my box\n\n  https://bots.example.net  \n")),
        )
        .unwrap();
        assert_eq!(url.as_str(), "https://bots.example.net/");
    }

    #[test]
    fn config_file_with_only_comments_gives_the_default() {
        assert_eq!(
            resolve(None, Some((CONF, "# nothing yet\n\n")))
                .unwrap()
                .as_str(),
            DEFAULT_ADDRESS
        );
    }

    #[test]
    fn a_bad_value_is_an_error_not_the_default() {
        assert!(resolve(Some("127.0.0.1:3000"), None).is_err());
        assert!(resolve(Some("file:///etc/passwd"), None).is_err());
        assert!(resolve(None, Some((CONF, "ftp://example.net"))).is_err());
        assert!(resolve(Some("not a url"), None).is_err());
    }

    #[test]
    fn no_error_repeats_a_password() {
        for value in [
            "http://me:secret@127.0.0.1:3000",
            "ftp://me:secret@example.net",
            "http://me:secret@[::1",
        ] {
            let err = resolve(Some(value), None).unwrap_err();
            assert!(
                !err.contains("secret"),
                "the error must not repeat the password: {err}"
            );
            let err = resolve(None, Some((CONF, value))).unwrap_err();
            assert!(
                !err.contains("secret"),
                "the error must not repeat the password: {err}"
            );
        }
    }

    #[test]
    fn a_bad_config_line_names_the_file() {
        let err = resolve(None, Some((CONF, "ftp://example.net"))).unwrap_err();
        assert!(err.contains(CONF), "the error must name the file: {err}");
    }

    #[test]
    fn only_the_servers_own_origin_is_allowed() {
        let server = Url::parse("http://127.0.0.1:3000/").unwrap();
        let ok = |s: &str| same_origin(&Url::parse(s).unwrap(), &server);
        assert!(ok("http://127.0.0.1:3000/settings#/settings/providers"));
        assert!(!ok("http://127.0.0.1:3001/"));
        assert!(!ok("https://127.0.0.1:3000/"));
        assert!(!ok("http://localhost:3000/"));
        assert!(!ok("https://github.com/"));
    }
}
