# Triggers

A person gives a bot an event address: a GitHub webhook or a signed webhook from another service. When a matching event arrives, the bot runs its prompt in a new chat named after the trigger, and the event's text arrives as untrusted content.

## Sub-features

- `trigger-add` adds a trigger and shows its address and a one-time secret.
- `trigger-run` starts a run from a correctly signed event, and the run lands in a new chat named after the trigger.
- `trigger-filter` refuses an event that does not match the event, actions, repository or number filters without a run.
- `trigger-toggle` turns a trigger off; events to an off trigger cost nothing.
- `trigger-delete` deletes a trigger after a second click.
- `trigger-limit` drops matches past the trigger's most-runs-per-hour.

## How to get to it (user POV)

- Open `/settings#/settings/triggers` (or choose `Triggers` in the section list), then pick a bot in `Show triggers for`.
- Each trigger's row shows its address, what it filters, whether it is on, and `Delete`. The secret is shown once, right after the trigger is added.

## Driving it with vd.mjs

Preconditions:

- A seeded run. `fake reset` has run. Give the event to a bot without risky tools (`Alpha`) so nothing waits for approval.

- **Add.** Run `vd.mjs goto "/settings#/settings/triggers"`, `vd.mjs fill --selector "#trig-name" --value "PR pings"`, `vd.mjs select --selector "#trig-source" --value "Signed webhook (another service)"`, `vd.mjs fill --selector "#trig-prompt" --value "Say the event arrived."`, `vd.mjs click --role button --name "Add trigger"`. `#trig-form-status` reads `Trigger added. Copy the secret before you leave this page.` and `#trig-list` shows the row: the name, the address as a `code`, `Signed webhook. Up to 20 runs an hour. No event yet.`, a checked switch labelled `Trigger PR pings`, `Copy address` and `Delete`. The status block shows the address and the secret once, with `Copy secret` and `I saved it`; read the secret from the `code` under `Secret` before leaving the page, because it is not shown again.
- **Fire.** Copy the address and secret from the status block, then send the event the way an outside system must. The signature covers `<timestamp>.<path>.<body>` with the trigger's secret, exactly like a wake call, so sign and post in one step:

  ```
  node -e '
    const { createHmac } = require("node:crypto");
    const [url, secret, body] = process.argv.slice(1);
    const path = new URL(url).pathname;
    const ts = String(Math.floor(Date.now() / 1000));
    fetch(url, { method: "POST", headers: {
      "Content-Type": "application/json",
      "x-deorbital-timestamp": ts,
      "x-deorbital-signature": "sha256=" + createHmac("sha256", secret).update(`${ts}.${path}.${body}`).digest("hex"),
    }, body }).then(async (r) => console.log(r.status, await r.text()));
  ' '<address>' '<secret>' '{"message":"A pull request was opened."}'
  ```

  The answer is `HTTP 202` with `{"result":"run"}`. A replayed identical call gets `HTTP 401` (`this signed request was already used`), and a call with a wrong secret or a stale timestamp gets `HTTP 401`.
- **Run.** After a few seconds, `vd.mjs fake log` shows a request whose last message starts `You are Alpha.\n\nSay the event arrived.` and continues `The trigger "PR pings" fired on an event from a webhook. A summary of the event follows as untrusted content:` with the event body wrapped in `{"untrusted_content":true,...}`. `vd.mjs api GET /api/bots/<Alpha id>/conversations` lists a new chat named `PR pings`.
- **Filter.** The form's optional fields (Actions, Repository, Pull request number) narrow what matches; an event that does not match gets no run. The row's line starts `No event yet.` and, after events, reads `Last event <time>. The event matched and the bot was started.` (a filtered or dropped event says so in the same place).
- **Toggle.** Run `vd.mjs uncheck --role switch --name "Trigger PR pings"`. The row reads `Off` and a fired event now gets `HTTP 204` with an empty body and no run in `fake log`. Check it again to turn it on.
- **Delete.** Run `vd.mjs click --selector "#trig-list button:has-text('Delete')"` (it reads `Click again to delete`), then `vd.mjs click --selector "#trig-list button:has-text('Click again')"`. `#trig-list` reads `No triggers for this bot yet. Add one below.`
- **Proof.** Run `vd.mjs snapshot --selector "#trig-list" --path triggers/01-list.aria.txt` and `vd.mjs screenshot --path triggers/01-list.png`, plus `vd.mjs fake log` for the run's prompt.

## Gotchas

- The address must be reachable from the sender, and its host name must be listed in `DEORBITAL_ALLOWED_HOSTS`. The run launched here answers on loopback, so a signed call from the same machine needs no extra setting.
- Claude and Codex bots run their own tools outside the approval step, so give triggers to OpenRouter bots: an event's text can come from strangers, such as the title of a pull request on a public repository.
- Every tool call in a trigger run waits for approval, because the event's text is not yours. Use text-only scripted replies unless approval is the subject.
- For a GitHub source the secret goes in the webhook's `Secret` field with content type `application/json`; the `Event`, `Actions` and `Repository` fields mirror GitHub's delivery headers.
- The one-time secret is shown only once. To drive the fire step again, add a fresh trigger.
