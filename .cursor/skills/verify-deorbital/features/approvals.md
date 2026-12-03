# Approvals

When a bot wants to use a tool that reaches the internet, the chat page shows an approval card. The person approves or denies it, and the bot carries on with the answer. What happened is in the bot's activity log.

## Sub-features

- `approval-card` shows `<Bot> is waiting for your approval to use <tool>` with the call spelled out and `Approve`, `Deny` (no `Always allow`).
- `approval-deny` tells the bot the call was refused and the run finishes.
- `approval-approve` runs the call and the bot continues with its result.
- `approval-activity` records the request and the outcome, shows them in `What <Bot> did`, and serves them at `/api/bots/<id>/activity`.

## How to get to it (user POV)

- Chat with a bot that has the `HTTP requests` tool and no rule for it. The default rule asks first.
- The card appears in the region `Waiting for your answer` above the message box; the bell (`Notifications`) counts it.
- Choose `Actions for <Bot>` in the sidebar, then `What <Bot> did`, for the activity log.

## Driving it with vd.mjs

Preconditions:

- A seeded run. `Tooly` has `http_request`. `fake reset` has run. No rule is set for `Tooly`.
- For Approve, launch with `launch.sh <id> DEORBITAL_ALLOW_PRIVATE_NETWORKS=1` so the scripted call can target the app itself.

- **Script a tool call.** Run `vd.mjs fake script '[{"tool":[{"name":"http_request","arguments":{"url":"https://example.com/ping","method":"GET"}}]},{"text":"Done: the call was handled."}]'`.
- **Ask.** Run `vd.mjs goto /`, `vd.mjs click --role button --name "Tooly. "`, `vd.mjs fill --role textbox --name "Message" --value "ping again"`, `vd.mjs click --role button --name "Send"`. There is no `New chat` button on the chat page; the message goes to the bot's open chat, which is enough for the card.
- **Card.** Run `vd.mjs wait --role region --name "Waiting for your answer"` then `vd.mjs snapshot --role region --name "Waiting for your answer"`. It shows `Tooly is waiting for your approval to use`, code `http_request`, `GET https://example.com/ping`, and buttons `Approve` and `Deny` only. Capture `vd.mjs screenshot --path approvals/01-card.png`.
- **Deny.** Run `vd.mjs click --role button --name "Deny"` and `vd.mjs wait --text "Done: the call was handled."`. The card is gone and `#log` shows the final reply.
- **Activity.** Run `vd.mjs api GET /api/bots/<Tooly id>/activity`. Two entries: `kind: "approval"` with `decision: "denied"`, and `kind: "action"` with `outcome: "denied"`, both asking `GET https://example.com/ping`.
- **Approve.** Script `{"tool":[{"name":"http_request","arguments":{"url":"<APP_URL>/api/bots","method":"GET"}}]}` followed by `{"text":"Approved call finished."}` (`vd.mjs env` prints `APP_URL`), send a message to `Tooly`, `vd.mjs wait --role region --name "Waiting for your answer"`, `vd.mjs click --role button --name "Approve"`, `vd.mjs wait --text "Approved call finished."`. The next provider request ends with a tool message whose content starts `{"untrusted_content":true`. Activity shows `kind: "action"` with `outcome: "ran"` and `kind: "approval"` with `decision: "approved"`.
- **No Always allow.** The card has no `Always allow` button — the snapshot above shows only `Approve` and `Deny`. A rule for a bot and tool can no longer be saved from the UI at all; `vd.mjs api GET /api/bots/<Tooly id>/rules` shows `"rule":null` for `http_request` after an approval.
- **Activity dialog.** Run `vd.mjs click --role button --name "Actions for Tooly"`, `vd.mjs click --role menuitem --name "Activity"`, `vd.mjs wait --role dialog --name "What Tooly did"`. The list `What the bot did, newest first` has entries with `http_request`, `Ran` or `You approved`, a time and the call text. `vd.mjs click --role button --name "Approvals" --exact` keeps only the approval entries. Capture `vd.mjs screenshot --path approvals/03-activity.png`.
- **Provider saw the refusal.** Run `vd.mjs fake log`. The last request ends with a `tool` message whose content has `"reason":"denied"`.

## Gotchas

- Never click `Approve` on a call to a public URL during verification: it reaches the real internet. Point approved calls at the app itself (`<APP_URL>/api/bots`, a GET that changes nothing) on a run launched with `DEORBITAL_ALLOW_PRIVATE_NETWORKS=1`.
- A request nobody answers is denied after a timeout, so a slow run can lose its card; answer promptly.
- Settings has no page for tool rules. A rule saved by an older version still applies and can be read or changed only through `/api/bots/<id>/rules`.
- The scripted tool entry is consumed by whatever provider call comes next. Send the message right after `fake script`.
