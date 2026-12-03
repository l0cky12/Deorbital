# Settings controls

On the Settings page a person writes an About me text every bot sees, picks a fallback model, sets a tool rule per bot, reviews and edits what a bot remembers.

## Sub-features

- `about-me` saves a text that is added to every bot's prompt.
- `fallback-set` and `fallback-off` pick, and turn off, the model a bot tries when its own provider runs out of retries.
- `rules-set` sets a tool to `Allow`, `Ask me first`, `Block` or `Default` for one bot.
- `memories-edit` and `memories-forget` edit and forget a bot's saved notes.
- `data-page-gone` sends the old `#/settings/data` address to About me. Export and import have no screen; `/api/export` and `/api/import` remain.

## How to get to it (user POV)

- Open `/settings`, or choose the `Settings` link at the bottom of the chat sidebar. The page shows one section at a time; the section list on the left (a drawer under 720px) opens the others. Each section has its own address: `/settings#/settings/<slug>` with `about`, `account`, `providers`, `fallback`, `bots`, `schedules`, `watches`, `memories`, `permissions`. Controls in a closed section are hidden, so `goto` the section's address before you fill or click in it.

## Driving it with vd.mjs

Preconditions:

- A seeded run. For memories, `Tooly` needs one saved note (see the Memories step).

- **About me.** Run `vd.mjs goto /settings`, `vd.mjs fill --selector "#about-text" --value "I live in Leeds. Use metric units."`, `vd.mjs click --role button --name "Save" --nth 0`. `#about-status` reads `Saved. Every bot sees this from its next reply.` Send any chat message to `Alpha`: `vd.mjs fake log` shows the prompt starting `I live in Leeds. Use metric units.\n\nYou are Alpha.`
- **Fallback.** Run `vd.mjs goto /settings#/settings/fallback`. `#fallback-current` reads `Fallback is off` and `When a bot's provider runs out of retries, the reply fails and you get an alert.` Run `vd.mjs select --selector "#fallback-model" --value "fake/fallback"` and `vd.mjs click --role button --name "Save fallback"`. `#fallback-status` reads `Fallback saved.`, `#fallback-current` reads `Fallback is on` and `fake/fallback from Fake OR (OpenRouter)`, and `vd.mjs api GET /api/fallback` returns that provider and model. Then `vd.mjs click --role button --name "Turn off"`: `#fallback-status` reads `Turned off. Bots no longer try another model.`
- **Tool rule.** Run `vd.mjs goto /settings#/settings/permissions`, `vd.mjs select --selector "#perm-bot" --value <Tooly id>`, then `vd.mjs select --selector "#perm-rules li:has-text('HTTP requests') select" --value allow`. The `HTTP requests` row reads `Saved: now “Allow”.` under its name (`#perm-status` carries only errors) and `vd.mjs api GET /api/bots/<Tooly id>/rules` shows `{"tool":"http_request","rule":"allow"}`. Select value `""` (`Default`) puts it back to `"rule":null`. Capture `vd.mjs screenshot --path settings-controls/01-rules.png`.
- **Memories.** Give `Tooly` the memory rule `allow` (`vd.mjs api PUT /api/bots/<Tooly id>/rules/memory '{"rule":"allow"}'`), run `vd.mjs fake script '[{"tool":[{"name":"memory","arguments":{"op":"remember","content":"Prefers metric units"}}]},{"text":"Remembered."}]'`, send a message to `Tooly`, and `vd.mjs wait --text "Remembered."`. Run `vd.mjs goto /settings#/settings/memories` and `vd.mjs select --selector "#mem-bot" --value <Tooly id>`: `#mem-usage` reads `1 memory · 20 of 20000 characters used` and `#mem-list` shows `Prefers metric units`. Run `vd.mjs click --selector "#mem-list button:has-text('Edit')"`, `vd.mjs fill --selector "#mem-list textarea" --value "Prefers imperial units"`, `vd.mjs click --selector "#mem-list button:has-text('Save')"`; `#mem-status` reads `Saved.` and `vd.mjs api GET /api/bots/<Tooly id>/memories` shows the new text. Run `vd.mjs click --selector "#mem-list button:has-text('Forget')"` twice (the second button reads `Click again to forget`): `#mem-status` reads `Forgot it.` and `#mem-usage` reads `0 memories · 0 of 20000 characters used`.
- **No Your data page.** Run `vd.mjs goto "/settings#/settings/data"`. The address becomes `/settings#/settings/about` and `#about-title` is visible. The section list has no `Your data` row, and `vd.mjs count --selector "#export-json, #import-file"` prints 0. Capture `vd.mjs screenshot --path settings-controls/02-no-your-data.png`.
- **Export.** The routes stay, with no screen. Run `vd.mjs api GET /api/export` (it uses the run's session): JSON with `format: "deorbital-export"`, `version: 1`, and `providers`, `bots`, `settings`, `conversations`. No API key appears.
- **Import.** Run `vd.mjs api POST /api/import '<that JSON>'`. The body reads `created` with `bots`, `providers` and `conversations` all 0, and `alreadyHad` with the counts that were already here (they match the run).

## Gotchas

- The selects, the schedule toggles and the memory textarea set `aria-label` as a JavaScript property, so they have no accessible name. Locate them by the row text, as above, not by `--role combobox --name "HTTP requests rule"`.
- `Forget` and `Delete` buttons arm on the first click and act on the second, within a few seconds.
- `Save` appears in several sections. Only the open section's buttons are visible; still scope it to the card or use `--nth`.
- The import route only adds. To prove it adds something, import into a fresh run (add provider `Fake OR` with `good-key` first, since keys are never exported).
