# Deorbital verification map

One recipe per user-facing feature. `test/docs-lint.test.ts` checks that every recipe has the same sections, that its commands, `#ids` and API paths exist, and that it is listed here.

## Before any recipe

- Launch, sign in and run `doctor.sh` as `../SKILL.md` says. Every doctor line must PASS.
- Every feature except `first-run-setup` assumes a seeded app: run `vd.mjs seed` once. It leaves the provider `Fake OR` and the bots `Alpha` and `Tooly`.
- Approving a call (`approvals.md`) needs `launch.sh <id> DEORBITAL_ALLOW_PRIVATE_NETWORKS=1`.
- Report an unreachable path with the command tried and the unmet precondition. Do not report a skipped entry point as verified through another.

## Driving the app

- Settings shows one section at a time: open `/settings#/settings/<slug>` first. Some Settings controls have no accessible name; `settings-controls.md` says which.
- The chat page has no `New chat` button. A bot opens its newest chat; older chats come through search.
- A sidebar bot button is named `<Bot>. <preview>`, or `<Bot>, <n> unread. <preview>`. Use `--name "Tooly. "` with the trailing space so `Actions for Tooly` does not match.
- The `Model` field in the bot panel and the New bot dialog is an input with a datalist. `fill` it.

## Features

- [First-run setup](first-run-setup.md)
- [Chat](chat.md)
- [Approvals](approvals.md)
- [Schedules](schedules.md)
- [Usage and spend caps](usage-caps.md)
- [Settings controls](settings-controls.md)
- [Wake on webhook](wake-webhook.md)
- [Computer use](computer.md)
