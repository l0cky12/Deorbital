//! The desktop notification, through the freedesktop notification service on the session bus
//! (mako, dunst, swaync, GNOME and KDE all serve it). It uses GIO's D-Bus client, which GTK already
//! brings, so there is no extra library and no notification plugin for the page to reach.
//!
//! The text is fixed and holds nothing from the server: no bot name, no question, no summary.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use gtk::gio;
use gtk::glib::{self, ToVariant, Variant};

const BUS: &str = "org.freedesktop.Notifications";
const PATH: &str = "/org/freedesktop/Notifications";
const IFACE: &str = "org.freedesktop.Notifications";

/// The launcher's id and icon name (`install.sh`, the `.desktop` file).
const APP_ID: &str = "io.github.l0cky12.Deorbital";
pub const APP_NAME: &str = "Deorbital";
pub const BODY: &str = "A bot needs an answer";
/// The action a click on the notification's body sends. A daemon that draws buttons shows the label.
const DEFAULT_ACTION: &str = "default";
const DEFAULT_LABEL: &str = "Open Deorbital";

/// The notifications this program sent, so a click on someone else's is ignored, and the
/// activation token the daemon sent for a click, which lets the compositor accept the focus request.
#[derive(Debug, Default)]
struct Sent {
    ids: VecDeque<u32>,
    token: Option<(u32, String)>,
}

impl Sent {
    const KEEP: usize = 16;

    fn sent(&mut self, id: u32) {
        if !self.ids.contains(&id) {
            self.ids.push_back(id);
            if self.ids.len() > Self::KEEP {
                self.ids.pop_front();
            }
        }
    }

    fn ours(&self, id: u32) -> bool {
        self.ids.contains(&id)
    }

    fn activation_token(&mut self, id: u32, token: String) {
        if self.ours(id) {
            self.token = Some((id, token));
        }
    }

    /// `Some(token)` when this is a click on one of ours: the token, if the daemon sent one first.
    fn action(&mut self, id: u32, key: &str) -> Option<Option<String>> {
        if key != DEFAULT_ACTION || !self.ours(id) {
            return None;
        }
        let token = self.token.take().filter(|(t, _)| *t == id).map(|(_, t)| t);
        Some(token)
    }
}

/// Sends the notification and hears clicks on it.
pub struct Notifier {
    conn: gio::DBusConnection,
    sent: Arc<Mutex<Sent>>,
    /// The last one sent, which the next replaces, so one stays on screen and they never pile up.
    last: Mutex<u32>,
}

impl Notifier {
    /// Subscribes to the service's click signals. `on_click` runs on the thread whose default main
    /// context is current here (the GTK main thread when called from Tauri's setup), with the
    /// activation token when the daemon sent one.
    pub fn new(conn: gio::DBusConnection, on_click: impl Fn(Option<String>) + 'static) -> Self {
        let sent = Arc::new(Mutex::new(Sent::default()));
        let tokens = Arc::clone(&sent);
        conn.signal_subscribe(
            Some(BUS),
            Some(IFACE),
            Some("ActivationToken"),
            Some(PATH),
            None,
            gio::DBusSignalFlags::NONE,
            move |_, _, _, _, _, params| {
                if let Some((id, token)) = params.get::<(u32, String)>() {
                    lock(&tokens).activation_token(id, token);
                }
            },
        );
        let clicks = Arc::clone(&sent);
        conn.signal_subscribe(
            Some(BUS),
            Some(IFACE),
            Some("ActionInvoked"),
            Some(PATH),
            None,
            gio::DBusSignalFlags::NONE,
            move |_, _, _, _, _, params| {
                let Some((id, key)) = params.get::<(u32, String)>() else {
                    return;
                };
                let click = lock(&clicks).action(id, &key);
                if let Some(token) = click {
                    on_click(token);
                }
            },
        );
        Notifier {
            conn,
            sent,
            last: Mutex::new(0),
        }
    }

    /// Shows "A bot needs an answer". Blocks on the bus for up to 5 seconds, so call it off the
    /// GTK main thread.
    pub fn show(&self) -> Result<u32, glib::Error> {
        let replaces = *lock(&self.last);
        let mut hints: HashMap<String, Variant> = HashMap::new();
        hints.insert("desktop-entry".into(), APP_ID.to_variant());
        hints.insert("urgency".into(), 1u8.to_variant()); // normal
        let params = (
            APP_NAME,
            replaces,
            APP_ID,
            APP_NAME,
            BODY,
            vec![DEFAULT_ACTION, DEFAULT_LABEL],
            hints,
            -1i32, // the daemon's own timeout
        )
            .to_variant();
        let reply = self.conn.call_sync(
            Some(BUS),
            PATH,
            IFACE,
            "Notify",
            Some(&params),
            Some(glib::VariantTy::new("(u)").expect("a valid type")),
            gio::DBusCallFlags::NONE,
            5000,
            None::<&gio::Cancellable>,
        )?;
        let (id,) = reply.get::<(u32,)>().unwrap_or_default();
        *lock(&self.last) = id;
        lock(&self.sent).sent(id);
        Ok(id)
    }
}

/// A panic elsewhere never stops notifications: the data is plain ids.
fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};
    use std::rc::Rc;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    #[test]
    fn a_click_counts_only_on_our_notification_and_its_default_action() {
        let mut sent = Sent::default();
        sent.sent(7);
        assert_eq!(sent.action(99, "default"), None, "someone else's");
        assert_eq!(sent.action(7, "dismiss"), None, "another action");
        assert_eq!(sent.action(7, "default"), Some(None), "no token sent");
        sent.activation_token(99, "theirs".into());
        sent.activation_token(7, "ours".into());
        assert_eq!(sent.action(7, "default"), Some(Some("ours".into())));
        assert_eq!(
            sent.action(7, "default"),
            Some(None),
            "a token is used once"
        );
    }

    #[test]
    fn only_the_last_sixteen_ids_are_kept() {
        let mut sent = Sent::default();
        for id in 1..=20 {
            sent.sent(id);
        }
        assert!(!sent.ours(4));
        assert!(sent.ours(5) && sent.ours(20));
    }

    /// A private session bus from `dbus-daemon`, stopped when dropped.
    struct Bus(Child, String);

    impl Drop for Bus {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn private_bus() -> Option<Bus> {
        let mut child = Command::new("dbus-daemon")
            .args(["--session", "--nofork", "--print-address"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let mut line = String::new();
        BufReader::new(child.stdout.take()?)
            .read_line(&mut line)
            .ok()?;
        Some(Bus(child, line.trim().to_string()))
    }

    fn connect(address: &str) -> gio::DBusConnection {
        gio::DBusConnection::for_address_sync(
            address,
            gio::DBusConnectionFlags::AUTHENTICATION_CLIENT
                | gio::DBusConnectionFlags::MESSAGE_BUS_CONNECTION,
            None,
            None::<&gio::Cancellable>,
        )
        .expect("connect to the private bus")
    }

    const FAKE_SERVICE: &str = r#"<node><interface name="org.freedesktop.Notifications">
      <method name="Notify">
        <arg type="s" direction="in"/><arg type="u" direction="in"/><arg type="s" direction="in"/>
        <arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="as" direction="in"/>
        <arg type="a{sv}" direction="in"/><arg type="i" direction="in"/><arg type="u" direction="out"/>
      </method></interface></node>"#;

    /// A fake notification daemon on its own thread. Each Notify gets id 7, then the daemon sends
    /// what a click does under the spec: a click on someone else's notification (99), the
    /// activation token for 7, and the default action on 7.
    fn fake_daemon(address: String) -> mpsc::Receiver<Variant> {
        let (calls, received) = mpsc::channel();
        let (ready, is_ready) = mpsc::channel();
        std::thread::spawn(move || {
            let ctx = glib::MainContext::new();
            ctx.with_thread_default(|| {
                let conn = connect(&address);
                conn.call_sync(
                    Some("org.freedesktop.DBus"),
                    "/org/freedesktop/DBus",
                    "org.freedesktop.DBus",
                    "RequestName",
                    Some(&(BUS, 4u32).to_variant()),
                    None,
                    gio::DBusCallFlags::NONE,
                    5000,
                    None::<&gio::Cancellable>,
                )
                .expect("own the notification service name");
                let info = gio::DBusNodeInfo::for_xml(FAKE_SERVICE)
                    .unwrap()
                    .lookup_interface(IFACE)
                    .unwrap();
                conn.register_object(
                    PATH,
                    &info,
                    move |conn, _, _, _, _, params, invocation| {
                        calls.send(params).unwrap();
                        invocation.return_value(Some(&(7u32,).to_variant()));
                        let emit = |name: &str, args: Variant| {
                            conn.emit_signal(None, PATH, IFACE, name, Some(&args))
                                .unwrap()
                        };
                        emit("ActionInvoked", (99u32, "default").to_variant());
                        emit("ActivationToken", (7u32, "token-7").to_variant());
                        emit("ActionInvoked", (7u32, "default").to_variant());
                    },
                    |_, _, _, _, _| unreachable!(),
                    |_, _, _, _, _, _| false,
                )
                .unwrap();
                ready.send(()).unwrap();
                glib::MainLoop::new(Some(&ctx), false).run();
            })
            .unwrap();
        });
        is_ready.recv_timeout(Duration::from_secs(5)).unwrap();
        received
    }

    /// The whole route on a real D-Bus daemon: Notify goes out with the fixed text and the default
    /// action, and a click on it (only on it) reaches `on_click` with its activation token, which
    /// `main.rs` hands to the window before `bring_forward`. Skipped when `dbus-daemon` is missing.
    #[test]
    fn clicking_our_notification_calls_focus_with_its_token() {
        let Some(bus) = private_bus() else {
            eprintln!("skipped: dbus-daemon is not on PATH");
            return;
        };
        let calls = fake_daemon(bus.1.clone());
        let ctx = glib::MainContext::new();
        ctx.with_thread_default(|| {
            let clicks: Rc<RefCell<Vec<Option<String>>>> = Rc::default();
            let seen = Rc::clone(&clicks);
            let notifier =
                Notifier::new(connect(&bus.1), move |token| seen.borrow_mut().push(token));

            assert_eq!(notifier.show().unwrap(), 7);
            let first = calls.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(notifier.show().unwrap(), 7);
            let second = calls.recv_timeout(Duration::from_secs(5)).unwrap();

            type Notify = (
                String,
                u32,
                String,
                String,
                String,
                Vec<String>,
                HashMap<String, Variant>,
                i32,
            );
            let (app, replaces, icon, summary, body, actions, hints, timeout) =
                first.get::<Notify>().unwrap();
            assert_eq!(
                (app.as_str(), replaces, icon.as_str(), summary.as_str()),
                ("Deorbital", 0, APP_ID, "Deorbital")
            );
            assert_eq!(body, "A bot needs an answer");
            assert_eq!(actions, ["default", "Open Deorbital"]);
            assert_eq!(hints["desktop-entry"].get::<String>().unwrap(), APP_ID);
            assert_eq!(timeout, -1);
            assert_eq!(
                second.get::<Notify>().unwrap().1,
                7,
                "replaces the last one"
            );

            let deadline = Instant::now() + Duration::from_secs(5);
            while clicks.borrow().len() < 2 && Instant::now() < deadline {
                ctx.iteration(false);
                std::thread::sleep(Duration::from_millis(5));
            }
            // A little longer, so a click that should not count has time to arrive.
            let settle = Instant::now() + Duration::from_millis(200);
            while Instant::now() < settle {
                ctx.iteration(false);
            }
            assert_eq!(
                *clicks.borrow(),
                [Some("token-7".to_string()), Some("token-7".to_string())]
            );
        })
        .unwrap();
    }
}
