---
name: verify-deorbital
description: Launch Deorbital on a disposable data dir with a fake OpenRouter, drive its chat, settings and usage pages in a headless browser, and capture proof. Use to confirm a Deorbital change works in the real app, or to run a recipe from features/.
---

# Verify Deorbital

All commands run from the repo root. `S=.cursor/skills/verify-deorbital/scripts`. Each script's first lines say what it does, and `$S/vd.mjs` with no arguments lists its commands.

1. Once, with network: `$S/setup-tools.sh`.
2. `$S/launch.sh [RUN_ID] [VAR=value ...]` starts an app on an empty data dir and a fake OpenRouter. It prints `ready: VD_RUN=<RUN_ID>`. With several runs, set `VD_RUN`.
3. `$S/vd.mjs browser-start`, then `$S/vd.mjs signin`.
4. `$S/doctor.sh` before the first drive and after any failed drive. If the app's code changed since launch, relaunch.
5. Drive with `$S/vd.mjs`. Locators in order of preference: `--role` with `--name`, `--label`, `--text`, `--selector`.
6. `$S/cleanup.sh [RUN_ID]` after the last drive and after every failed attempt. It keeps `evidence/`; copy what a report needs out of `/tmp`.

Never drive an instance this skill did not start: a real instance holds the user's real bots and keys.

## Proof standards

- Drive the real user path in the browser. Use the API only for setup the user does not need to see, and as a second view of stored state.
- Capture the action and the resulting state, not only the final screen: a snapshot or text after each step that matters.
- Check a side effect from a second place: `vd.mjs api GET ...` for stored rows, `vd.mjs fake log` for what the provider received, `data/workspaces/` for files.
- Wait on a result (`wait --text`), never a fixed sleep.
- Any provider call consumes the next scripted fake entry, so `fake reset` and script immediately before the action.
- Evidence goes under `/tmp/verify-deorbital/<RUN_ID>/evidence/<feature-id>/NN-what.ext`.
- The fake provider stands in for OpenRouter. Nothing else is mocked. Not covered: the Claude and Codex CLI providers, and MCP servers.
- `http_request` to the public internet is approval-gated. Launch with `DEORBITAL_ALLOW_PRIVATE_NETWORKS=1` to approve calls that stay local.

`features/README.md` indexes one recipe per user-facing feature. When a recipe and the app disagree, read `src/web/` and fix the recipe or report a product bug.
