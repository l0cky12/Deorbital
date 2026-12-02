# Wake on webhook

An outside system starts a bot by sending a signed HTTP call. The app accepts a correctly signed call, refuses anything else, and the bot's run appears as a chat and a finished job in the bell.

## Sub-features

- `wake-signed` accepts a correctly signed call with `202` and a conversation id.
- `wake-replay` refuses the same signed request a second time.
- `wake-unsigned` refuses a call with no signature.
- `wake-result` shows the woken run as a chat and as `Job done` in the bell.

## How to get to it (user POV)

- There is no page. The person sets `DEORBITAL_WAKE_SECRET` and another system calls `POST /api/bots/<bot id>/wake`. `launch.sh` always sets a secret and records it as `WAKE_SECRET` in `state.env`.

## Driving it with vd.mjs

Preconditions:

- A seeded run. `fake reset` has run.

- **Signed.** Run `vd.mjs wake <Alpha id> "wake message one" --replay`. The first answer is `HTTP 202` with a `conversationId`. The second, from the identical request, is `HTTP 401` with `this signed request was already used`.
- **Unsigned.** Run `vd.mjs wake <Alpha id> "no signature" --unsigned`. The answer is `HTTP 401` with `unsigned request`. `vd.mjs fake log` shows no request containing `no signature`.
- **Result.** After a second or two, `vd.mjs fake log` has one request containing `wake message one`. Run `vd.mjs goto /`, `vd.mjs click --role button --name "Notifications"`, `vd.mjs text --selector "#notes-panel"`: it lists `wake message one` and `Job done · Alpha · <time>`.

## Gotchas

- The signature covers `<timestamp>.<path>.<body>`, so a call signed for one bot gets `401` against another. A timestamp more than five minutes off also gets `401`.
- Every tool call in a woken run waits for approval, even for a tool whose rule is `allow`. Use text-only scripted replies unless approval is the subject.
- Without `DEORBITAL_WAKE_SECRET` every call is refused with `503`; `launch.sh` always sets one, so that path needs a manual launch without it.
