//! Which approvals and questions the page shows as waiting, and whether one of them is new.
//!
//! The shell has no sign-in of its own, so it never asks the server. `OBSERVER` is injected into the
//! page and keeps what the page's own poll of `GET /api/notifications` returned. The shell reads it
//! with `READ`, run from the shell's side (`eval_with_callback`), so the page has nothing to call.

/// Injected at the start of every page in the window. See the comments in `observer.js`.
pub const OBSERVER: &str = include_str!("observer.js");

/// Run by the shell in the page. Its value comes back as JSON: the waiting keys, or `null` before
/// the page has polled (the sign-in page, Settings, a page still loading).
pub const READ: &str =
    "typeof window.__deorbitalWaiting === 'function' ? window.__deorbitalWaiting() : null";

/// One thing waiting on the person, by the server's notification key (`approval:<id>`,
/// `question:<id>`). Each kind's ids come from its own table and only grow.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Waiting {
    Approval(u64),
    Question(u64),
}

/// `READ`'s answer. `None` when the page has not polled yet or the answer is not a list of keys,
/// which leaves the tracker as it was. Keys of other kinds are dropped.
pub fn parse(json: &str) -> Option<Vec<Waiting>> {
    let keys: Vec<String> = serde_json::from_str::<Option<Vec<String>>>(json).ok()??;
    Some(keys.iter().filter_map(|k| parse_key(k)).collect())
}

fn parse_key(key: &str) -> Option<Waiting> {
    let (kind, id) = key.split_once(':')?;
    let id = id.parse().ok()?;
    match kind {
        "approval" => Some(Waiting::Approval(id)),
        "question" => Some(Waiting::Question(id)),
        _ => None,
    }
}

/// The newest approval and question id the shell has seen, kept in memory only.
#[derive(Debug, Default)]
pub struct Tracker {
    newest: Option<Newest>,
}

#[derive(Debug, Default, Clone, Copy)]
struct Newest {
    approval: u64,
    question: u64,
}

impl Tracker {
    /// Takes the page's latest list and says whether to notify: true when it holds an approval or
    /// a question newer than any seen before. The first list only sets the starting point, so
    /// opening the window does not announce what the page already shows. An item answered and
    /// gone, or seen again, never fires.
    pub fn observe(&mut self, waiting: &[Waiting]) -> bool {
        let first = self.newest.is_none();
        let newest = self.newest.get_or_insert_with(Newest::default);
        let mut fresh = false;
        for item in waiting {
            let (slot, id) = match *item {
                Waiting::Approval(id) => (&mut newest.approval, id),
                Waiting::Question(id) => (&mut newest.question, id),
            };
            if id > *slot {
                *slot = id;
                fresh = true;
            }
        }
        fresh && !first
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feeds `READ` answers in order, the way the poll loop does, and returns which ones fired.
    fn feed(answers: &[&str]) -> Vec<bool> {
        let mut tracker = Tracker::default();
        answers
            .iter()
            .map(|json| parse(json).is_some_and(|w| tracker.observe(&w)))
            .collect()
    }

    #[test]
    fn the_first_list_sets_the_starting_point_without_firing() {
        assert_eq!(feed(&[r#"["approval:4","question:2"]"#]), [false]);
        assert_eq!(feed(&["[]"]), [false]);
    }

    #[test]
    fn a_new_approval_fires_once() {
        assert_eq!(
            feed(&[
                "[]",
                r#"["approval:1"]"#,
                r#"["approval:1"]"#,
                r#"["approval:1"]"#
            ]),
            [false, true, false, false]
        );
    }

    #[test]
    fn a_new_question_fires_even_when_its_id_is_below_the_newest_approval() {
        // Approvals and questions are numbered in separate tables.
        assert_eq!(
            feed(&[r#"["approval:9"]"#, r#"["approval:9","question:3"]"#]),
            [false, true]
        );
    }

    #[test]
    fn an_answered_item_leaving_or_an_older_one_showing_again_never_fires() {
        assert_eq!(
            feed(&[
                r#"["approval:5","approval:6"]"#,
                r#"["approval:5"]"#,
                "[]",
                r#"["approval:6"]"#,
                r#"["approval:2"]"#,
            ]),
            [false, false, false, false, false]
        );
    }

    #[test]
    fn several_new_items_in_one_poll_fire_one_notification() {
        assert_eq!(
            feed(&[
                "[]",
                r#"["approval:7","approval:8","question:1"]"#,
                r#"["approval:8"]"#
            ]),
            [false, true, false]
        );
    }

    #[test]
    fn a_page_that_has_not_polled_changes_nothing() {
        // Settings, the sign-in page and a reload answer null; an eval that failed answers "".
        assert_eq!(
            feed(&[
                "null",
                r#"["approval:3"]"#,
                "null",
                "",
                "{}",
                r#"["approval:3"]"#
            ]),
            [false, false, false, false, false, false]
        );
        // A question that came while the page was on Settings fires once the chat page polls again.
        assert_eq!(
            feed(&[
                r#"["approval:3"]"#,
                "null",
                r#"["approval:3","question:1"]"#
            ]),
            [false, false, true]
        );
    }

    #[test]
    fn other_kinds_and_malformed_keys_are_ignored() {
        assert_eq!(
            feed(&[
                "[]",
                r#"["job:40","alert:2","approval:","approval:x","approval"]"#
            ]),
            [false, false]
        );
        assert_eq!(
            parse(r#"["job:1","question:12","approval:3"]"#),
            Some(vec![Waiting::Question(12), Waiting::Approval(3)])
        );
    }

    /// The observer script in a fake page under Node: it keeps only the waiting keys from the
    /// page's own poll, leaves other requests alone and gives the page the response unread.
    /// Skipped when `node` is not on PATH.
    #[test]
    fn the_observer_keeps_only_waiting_keys_from_the_pages_poll() {
        let harness = format!(
            r#"
const feed = [
  {{ key: "approval:7", kind: "needs_approval", botId: "b1", text: "secret summary", at: "2026-12-03T10:00:00Z" }},
  {{ key: "question:2", kind: "question", botId: "b1", text: "secret question", at: "2026-12-03T09:00:00Z" }},
  {{ key: "job:5", kind: "job_done", botId: "b1", text: "done", at: "2026-12-03T08:00:00Z" }},
];
const calls = [];
globalThis.location = new URL("http://127.0.0.1:3000/");
globalThis.window = globalThis;
globalThis.fetch = async (input, init) => {{
  calls.push(String(input));
  const url = new URL(String(input), location.href);
  return new Response(JSON.stringify(url.pathname === "/api/notifications" ? feed : [{{ key: "approval:99", kind: "needs_approval" }}]), {{ status: 200 }});
}};
const read = () => (0, eval)({read});
(0, eval)({observer});
(async () => {{
  const before = read();
  await (await fetch("/api/bots")).json();
  const afterOther = read();
  await (await fetch("/api/notifications", {{ method: "POST" }})).json();
  const afterPost = read();
  const body = await (await fetch("/api/notifications", {{ cache: "no-store" }})).json();
  await new Promise((r) => setTimeout(r, 10));
  window.__deorbitalWaiting = () => ["approval:1000"]; // the page cannot replace the reader
  console.log(JSON.stringify({{ before, afterOther, afterPost, after: read(), pageGotAll: body.length, calls }}));
}})();
"#,
            read = serde_json::to_string(READ).unwrap(),
            observer = serde_json::to_string(OBSERVER).unwrap(),
        );
        let out = match std::process::Command::new("node")
            .arg("-e")
            .arg(&harness)
            .output()
        {
            Ok(out) => out,
            Err(_) => {
                eprintln!("skipped: node is not on PATH");
                return;
            }
        };
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let got: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(
            got,
            serde_json::json!({
                "before": null,
                "afterOther": null,
                "afterPost": null,
                "after": ["approval:7", "question:2"],
                "pageGotAll": 3,
                "calls": ["/api/bots", "/api/notifications", "/api/notifications"],
            })
        );
        let keys = parse(&got["after"].to_string()).unwrap();
        assert_eq!(keys, [Waiting::Approval(7), Waiting::Question(2)]);
    }
}
