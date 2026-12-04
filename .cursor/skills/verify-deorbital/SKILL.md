---
name: verify-deorbital
description: Launch Deorbital (a self-hosted, web-first bot app) on a disposable data dir with a fake OpenRouter, drive its chat, settings and usage pages in a headless browser, and capture proof. Use to confirm a Deorbital change works in the real app, or to run the feature map in features/.
---

# Verify Deorbital

Deorbital is a Node 22+ app with no runtime dependencies: `node src/main.ts` serves a web UI (`/` chat, `/settings`, `/usage`) and a JSON API on one port. A user touches it in a browser. This skill starts a throwaway instance, points it at a fake OpenRouter so no real key or money is involved, drives it with a headless browser, and keeps the evidence.

All commands run from the repo root. `S=.cursor/skills/verify-deorbital/scripts`.

## Launch

One-time, needs network: `$S/setup-tools.sh` installs `playwright-core` into `~/.cache/verify-deorbital/tools` (never into the repo) and the headless Chromium if it is missing.

```
$S/launch.sh [RUN_ID] [VAR=value ...]     # e.g. launch.sh my-run DEORBITAL_ALLOW_PRIVATE_NETWORKS=1
```

It creates `/tmp/verify-deorbital/<RUN_ID>/` with `data/` (empty, so the first-run state is real), `evidence/`, `logs/` and `state.env`; starts a fake OpenRouter and the app on free ports; and waits until the app logged `Deorbital is running` and `GET /api/auth/status` answers 200. It prints `ready: VD_RUN=<RUN_ID>` and points `/tmp/verify-deorbital/latest` at the run. Every later script uses `latest`; with several runs, set `VD_RUN=<RUN_ID>`.

Each run has its own ports and data dir, so runs can sit side by side. Never drive an instance this skill did not start: a real instance holds the user's real bots and keys.

Then start the browser once per run: `$S/vd.mjs browser-start`.

## Sign in

Every route except the sign-in page and its API needs a session. `$S/vd.mjs signin` sets the run's password (`PASSWORD` in `state.env`) with the setup code the app printed to `logs/app.log`, or signs in when the password is already set. It keeps the session cookie in `$RUN_DIR/session.cookie`, sends it on every `api` and `seed` call, and puts it in the browser, so pages open signed in. Run it after `browser-start`, or before: `browser-start` picks up a session that already exists. To drive the sign-in page itself, skip `signin` and open `/login`: the setup code is the last line of `logs/app.log`.

## Doctor

`$S/doctor.sh` is read-only and exits non-zero on any FAIL. It checks that the app and fake pids are alive and are the processes we started, the port is owned by our app, `/login` answers, `/api/bots` answers with the run's session once `signin` ran, the data dir is this run's, the code under `src/` has not changed since launch (a changed tree means the running app is stale: relaunch), the browser answers, and `playwright-core` is installed. Run it before the first drive, after any failed drive, and whenever a page looks wrong. If a page is wedged on a healthy process, `$S/vd.mjs goto /` or relaunch.

## Drive

`$S/vd.mjs` is the only driver. The browser persists between commands. `$S/vd.mjs` with no arguments lists the commands.

Locators, in order of preference: `--role <role> --name "<accessible name>"` (substring, case-insensitive; add `--exact`), `--label`, `--text`, `--selector "<css>"`. Several matches is an error: narrow the name or add `--nth <n>`.

```
$S/vd.mjs goto /settings
$S/vd.mjs fill --selector "#provider-name" --value "My OpenRouter"
$S/vd.mjs click --role button --name "Add provider"
$S/vd.mjs wait --text "Added My OpenRouter"          # wait for a result; never sleep a fixed time
$S/vd.mjs text --selector "#provider-status"           # read what the user would read
$S/vd.mjs snapshot --role region --name "Waiting for your answer"
$S/vd.mjs api GET /api/bots                            # second view of stored state
```

The fake provider is scripted with `vd.mjs fake`:

- `fake script '[{"text":"..."}, {"tool":[{"name":"http_request","arguments":{...}}]}, {"status":429}, {"hang":true}]'` queues replies, one per provider call, first come first served. With nothing queued it echoes the prompt.
- `fake log` lists every provider call (model, stream, tools offered, messages). `fake queue` shows unused entries. `fake reset` clears both. `fake default '{"cost":0.02}'` sets the cost it reports per reply.
- `vd.mjs wake <botId> <message> [--unsigned] [--replay]` sends a correctly signed wake webhook (the run's secret is in `state.env`).
- `vd.mjs seed` adds provider `Fake OR` and bots `Alpha` (no tools) and `Tooly` (`http_request`, `ask_user`, `memory`) through the API, and deletes the starter bot `Milo` that the provider makes, so the two are the whole fixture. Skip it for the first-run feature, which needs an empty app.
- Provider keys the fake knows: `good-key` is accepted, `bad-key` gets 401, `down-key` gets 500. Models: `fake/alpha`, `fake/beta`, `fake/fallback`.

The app sends the bot's instructions (after any About me text) as the start of the prompt, so the echo reads `Echo from fake/alpha: <instructions> <your message>`.

The headless browser reports no hover. Chat message buttons (`Copy`, `Edit`, `Regenerate`) show after a click on the message body. `vd.mjs hover` exists for pages that need it. Any provider call consumes the next scripted fake entry, so `fake reset` and script immediately before the action.

## Evidence

`vd.mjs snapshot --path <feature>/<name>.aria.txt` and `screenshot --path <feature>/<name>.png` write under `/tmp/verify-deorbital/<RUN_ID>/evidence/`. Name files `<feature-id>/NN-what.ext`.

Proof standards:

- Drive the real user path in the browser. Use the API only for setup the user does not need to see (seed) and as a second view of stored state.
- Capture the action and the resulting state: a snapshot or text after each step that matters, not only the final screen.
- Check a side effect from a second place: `vd.mjs api GET ...` for stored rows, `vd.mjs fake log` for what the provider received, the workspace folder under `data/workspaces/` for files.
- The fake provider stands in for OpenRouter, which is a production boundary. Nothing else is mocked. The Claude and Codex CLI providers are not covered; they need a signed-in tool on the machine.
- Tool calls such as `http_request` to the public internet are approval-gated; deny them or approve only calls that stay local (launch with `DEORBITAL_ALLOW_PRIVATE_NETWORKS=1`, and note woken runs and helpers still reach only public addresses).

## Cleanup

`$S/cleanup.sh [RUN_ID]` stops the browser, the app and the fake, using only the pids launch recorded and only while they still look like ours (never by process name), then deletes the run's `data/` and browser profile. It keeps `evidence/` and `logs/` and prints how many evidence files remain. Run it after the last drive, and after every failed attempt so no ports or processes are left behind.

`/tmp/verify-deorbital/<RUN_ID>/evidence/` is where proof lives. Copy anything a report must keep out of `/tmp` before the machine reboots.

## Helpers

| Script | Use |
| --- | --- |
| `setup-tools.sh` | Once: install the browser driver outside the repo. |
| `launch.sh [RUN_ID] [VAR=value ...]` | Start a disposable app and fake provider. |
| `doctor.sh [RUN_ID]` | Is this instance worth driving? |
| `vd.mjs <command>` | Browser, API and fake-provider driver. |
| `fake-openrouter.mjs <port>` | The fake provider; `launch.sh` runs it. |
| `fake-laptop.mjs <app url> <code> <jpg>` | A stand-in laptop on the signed link that answers every action with one screenshot. |
| `cleanup.sh [RUN_ID]` | Stop what the run started; keep evidence. |

## Feature map

`features/README.md` indexes one file per user-facing feature with its recipe. Keep it current with `$pstack-maintain-verification-skill`. Open source files (`src/web/*.html`, `src/web/server.ts`) when a recipe and the app disagree: that is drift to fix, or a product bug to report.

Features covered: first-run setup, chat (including the bot panel and the bot menu), approvals, schedules (through the API), usage caps, settings controls (About me, fallback, memories through the API, the removed Tool permissions, Your data and Bots addresses), the wake webhook and computer use. Skills (`<data dir>/skills`) have no recipe yet; every bot gets every skill, and the bot panel has no skill switches.

The chat page shows one chat per bot: a bot opens its newest chat, there is no `New chat` button, and older chats are reached through search. A new conversation starts on a bot's first message, or from a wake, a trigger or a schedule, named after its source.

Not covered: the Claude and Codex CLI providers, and MCP servers (needs a local stdio server and `mcp.json` in the data dir).
