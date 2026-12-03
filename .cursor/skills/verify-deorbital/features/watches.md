# Watches

A person has a bot keep an eye on a web page or an API. Deorbital reads the page on an interval and, when its text changes, runs the bot's prompt in a new chat named after the page, with the diff as untrusted content.

## Sub-features

- `watch-add` adds a watch and saves the page as already seen, so adding one runs nothing.
- `watch-address` refuses an address Deorbital may not read: not on the public internet (without `DEORBITAL_ALLOW_PRIVATE_NETWORKS=1`), or refused by the site's robots.txt.
- `watch-run` starts a run when the page changes, and the run lands in a new chat named after the page.
- `watch-toggle` turns a watch off; no checks happen while it is off.
- `watch-delete` deletes a watch after a second click.
- `watch-failures` turns a watch off by itself after 3 failed checks in a row and says so in the bell.

## How to get to it (user POV)

- Open `/settings#/settings/watches` (or choose `Watches` in the section list), then pick a bot in `Show watches for`.
- Each watch's row shows its address, its interval and next check, what the last check found, whether it is on, and `Delete`. A person can have 10 watches.

## Driving it with vd.mjs

Preconditions:

- A seeded run. `fake reset` has run.
- A page that can change: serve one outside the repo, for example `mkdir -p /tmp/vd-watch-page && printf '<html><body><p>In stock: 3 units</p></body></html>' > /tmp/vd-watch-page/index.html && (cd /tmp/vd-watch-page && setsid python3 -m http.server 46123 &> /tmp/vd-watch-page/server.log &)`.
- The run must have been launched with `launch.sh <id> DEORBITAL_ALLOW_PRIVATE_NETWORKS=1`, because the loopback page is not on the public internet.

- **Refused address.** On a run launched without the flag, filling `#watch-url` with `http://127.0.0.1:46123/` shows, under the field, `the page could not be read: that address is not on the public internet`, and `Add watch` stays disabled. The same check is what refuses a page the site asks bots not to read.
- **Add.** Run `vd.mjs goto "/settings#/settings/watches"`, `vd.mjs fill --selector "#watch-url" --value "http://127.0.0.1:46123/"`, `vd.mjs fill --selector "#watch-interval" --value "5"` (at least 5), `vd.mjs fill --selector "#watch-prompt" --value "Tell me what changed on the page."`, `vd.mjs click --role button --name "Add watch"`. `#watch-form-status` reads `Watch added. The page as it is now counts as seen.` and `#watch-list` shows the row: the prompt, the address as a `code`, `Every 5 minutes. Next check <time>.`, `Last checked <time of add>. Saved the page as it was when you added the watch.`, a switch reading `On`, and `Delete`.
- **Change.** Run `printf '<html><body><p>In stock: 7 units</p></body></html>' > /tmp/vd-watch-page/index.html` and wait for the next check (up to the interval you set). `vd.mjs fake log` gains a request whose message contains `The page http://127.0.0.1:46123/ changed since the last check.` and an `{"untrusted_content":true,...}` block with the diff (`"added":["In stock: 7 units"]`, `"removed":["In stock: 3 units"]`) and the page's text. The bell lists the reply with `Job done · <bot> · <time>`, and `vd.mjs api GET /api/bots/<bot id>/watches` shows `lastResult: "changed"` with a fresh `lastCheckedAt` and `nextCheckAt`. `#watch-list` reads `Last checked <time>. The page changed and the bot was started.` (the row can lag one poll behind the run; reload the section before asserting on it).
- **Toggle.** Run `vd.mjs uncheck --role switch --name "Check http://127.0.0.1:46123/ on its interval"`. The row reads `Off` and no check runs while it is off. Check it again to turn it on.
- **Delete.** Run `vd.mjs click --selector "#watch-list button:has-text('Delete')"` (it reads `Click again to delete`), then `vd.mjs click --selector "#watch-list button:has-text('Click again')"`. `#watch-list` reads `No watches for this bot yet. Add one below.`
- **Proof.** Run `vd.mjs snapshot --selector "#watch-list" --path watches/01-list.aria.txt`, `vd.mjs screenshot --path watches/01-list.png`, and keep the `fake log` request for the run's prompt.

## Gotchas

- A page must be on the public internet unless the run was launched with `DEORBITAL_ALLOW_PRIVATE_NETWORKS=1`; the add-time check reads the page, so a bad address is refused before the watch exists.
- `Must contain` narrows a change: with it set, a change runs the bot only if the page has that text, in any letter case.
- The page as it was when you added the watch counts as already seen, so adding one runs nothing; the first possible run is the first check after a change.
- Every tool call in a watch run waits for approval, because the page's text is not yours. Use text-only scripted replies unless approval is the subject.
- The interval is whole minutes, at least 5. The row's `Last checked` line names what happened: saved as seen, changed and started, a read failure, or refused by robots.txt.
