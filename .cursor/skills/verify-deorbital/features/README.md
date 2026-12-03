# Deorbital verification map

This directory is the maintained source for verifying what a person can do in Deorbital. Read this index, then use the matching feature file as the recipe.

## Baseline preconditions

- Launch with `.cursor/skills/verify-deorbital/scripts/launch.sh`, start the browser with `vd.mjs browser-start`, and sign in with `vd.mjs signin`. The data dir starts empty.
- `S=.cursor/skills/verify-deorbital/scripts`. Every command below is `$S/vd.mjs <command>`.
- Run `$S/doctor.sh` and require every line to PASS.
- Approving a call (`approvals.md`) needs `launch.sh <id> DEORBITAL_ALLOW_PRIVATE_NETWORKS=1`. Other features run on a plain launch.
- Features other than `first-run-setup` assume a seeded app: run `vd.mjs seed` once (provider `Fake OR`, bots `Alpha` and `Tooly`; the seed deletes `Milo`, the starter bot the provider makes, so these two stay the whole fixture).
- Never drive an instance this verification run did not start.

## Driving conventions

- Prefer ARIA roles and accessible names. Some Settings controls have none (see `settings-controls.md`); use the row text there. The settings and usage pages have stable ids (`#provider-name`, `#bot-submit`, `#sched-cron`, `#rows`); Settings shows one section at a time, so open `/settings#/settings/<slug>` first; the chat page has labelled regions (`Messages`, `Waiting for your answer`, `Notifications`).
- Treat every command as literal. Keep quoted names unchanged.
- Wait on a result (`wait --text`, `wait --role`), not a fixed sleep.
- Bot buttons in the chat sidebar are named `<Bot>. <preview>`; use `--name "Tooly. "` (with the trailing space) to avoid also matching `Actions for Tooly`.
- Script the fake provider with `vd.mjs fake script` before the action that calls it, and `fake reset` first so an earlier call cannot consume the entry.

## Proof and skip reporting

- Capture the action and the resulting state, not only the final screen.
- UI proof is an ARIA snapshot plus a screenshot under `evidence/<feature-id>/`.
- Mutation proof includes a second view: `vd.mjs api GET ...` or `vd.mjs fake log`.
- Report an unreachable path with the command tried and the unmet precondition. Do not report a skipped entry point as verified through another.

## Feature entry contract

Each feature file starts with an H1 and one paragraph on the user-visible behavior, then exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with vd.mjs`, `Gotchas`.

## Features

- [First-run setup](first-run-setup.md) covers the empty-app welcome steps, adding a provider (bad key, good key), creating a bot, and the first message.
- [Chat](chat.md) covers sending, new chats, regenerate, edit, stop, search, the memory switch, and attachments.
- [Approvals](approvals.md) covers the approval card for a risky tool call, Approve, Always allow and Deny, and the activity log.
- [Schedules](schedules.md) covers adding a schedule, a bad cron time, turning it off, Run now, delete, and the finished run in the bell.
- [Usage and spend caps](usage-caps.md) covers per-bot spend, setting and clearing a daily cap, and the stopped bot.
- [Settings controls](settings-controls.md) covers About me, the fallback model, tool rules, memories, and the removed Your data address.
- [Wake on webhook](wake-webhook.md) covers the signed HTTP call that starts a bot, and its refusals.
- [Computer use](computer.md) covers a stand-in laptop on the signed link, the computer tool's bot settings and CLI refusal, the approval card with the marked screenshot, Stop everything, and the activity links.
