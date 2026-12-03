# Settings controls

On the Settings page a person writes an About me text every bot sees, picks a fallback model. What a bot remembers has no screen; the API reads and changes it.

## Sub-features

- `about-me` saves a text that is added to every bot's prompt.
- `fallback-set` and `fallback-off` pick, and turn off, the model a bot tries when its own provider runs out of retries.
- `permissions-gone` has no Tool permissions row, and the old address opens About me.
- `memories-edit` and `memories-forget` edit and forget a bot's saved notes through the API. Settings has no Memories row.
- `bots-gone` has no Bots row or section: bots are made, edited and deleted on the chat page. The old `#/settings/bots`, `/settings?new=1` and `/settings?edit=<id>` addresses open About me.
- `data-page-gone` sends the old `#/settings/data` address to About me. Export and import have no screen; `/api/export` and `/api/import` remain.

## How to get to it (user POV)

- Open `/settings`, or choose the `Settings` link at the bottom of the chat sidebar. The page shows one section at a time; the section list on the left (a drawer under 720px) opens the others. Each section has its own address: `/settings#/settings/<slug>` with `about`, `account`, `devices`, `providers`, `fallback`. Controls in a closed section are hidden, so `goto` the section's address before you fill or click in it.

## Driving it with vd.mjs

Preconditions:

- A seeded run. For memories, `Tooly` needs one saved note (see the Memories step).

- **About me.** Run `vd.mjs goto /settings`, `vd.mjs fill --selector "#about-text" --value "I live in Leeds. Use metric units."`, `vd.mjs click --role button --name "Save" --nth 0`. `#about-status` reads `Saved. Every bot sees this from its next reply.` Send any chat message to `Alpha`: `vd.mjs fake log` shows the prompt starting `I live in Leeds. Use metric units.\n\nYou are Alpha.`
- **Fallback.** Run `vd.mjs goto /settings#/settings/fallback`. `#fallback-current` reads `Fallback is off` and `When a bot's provider runs out of retries, the reply fails and you get an alert.` Run `vd.mjs select --selector "#fallback-model" --value "fake/fallback"` and `vd.mjs click --role button --name "Save fallback"`. `#fallback-status` reads `Fallback saved.`, `#fallback-current` reads `Fallback is on` and `fake/fallback from Fake OR (OpenRouter)`, and `vd.mjs api GET /api/fallback` returns that provider and model. Then `vd.mjs click --role button --name "Turn off"`: `#fallback-status` reads `Turned off. Bots no longer try another model.`
- **No Tool permissions.** Run `vd.mjs goto /settings#/settings/permissions`. The open section is About me (`#about-text` is visible) and the nav has no `Tool permissions` row. `vd.mjs text --selector "#nav-groups"` lists two groups, You and Models, with no `Tool permissions`, no `Memory` and no `Bots` group.
- **No Bots section.** Run `vd.mjs goto "/settings#/settings/bots"`: the open section is About me and `#nav-groups` has no `Bots` row. Then `vd.mjs goto "/settings?edit=<Tooly id>"` and `vd.mjs goto "/settings?new=1"`: each opens About me and the page has no `#bot-form`. Bots are made with the chat sidebar's `Add a bot` button and edited in its `Bot` panel (see chat.md and computer.md).
- **Memories.** Settings has no page for memories, so the API reads and changes them. Give `Tooly` the memory rule `allow` (`vd.mjs api PUT /api/bots/<Tooly id>/rules/memory '{"rule":"allow"}'`), run `vd.mjs fake script '[{"tool":[{"name":"memory","arguments":{"op":"remember","content":"Prefers metric units"}}]},{"text":"Remembered."}]'`, start a chat (`vd.mjs api POST /api/bots/<Tooly id>/conversations`) and send it a message (`vd.mjs api POST /api/conversations/<chat id>/messages '{"content":"Remember that I like metric units"}'`). The stream ends with `Remembered.`. `vd.mjs api GET /api/bots/<Tooly id>/memories` lists `Prefers metric units` with `usedChars: 20` and `limitChars: 20000`. `vd.mjs api PATCH /api/memories/<id> '{"content":"Prefers imperial units"}'` returns the new text. `vd.mjs api DELETE /api/memories/<id>` returns `{"removed":<id>}` and the list is empty again. `vd.mjs goto "/settings#/settings/memories"` opens About me.
- **No Your data page.** Run `vd.mjs goto "/settings#/settings/data"`. The address becomes `/settings#/settings/about` and `#about-title` is visible. The section list has no `Your data` row, and `vd.mjs count --selector "#export-json, #import-file"` prints 0. Capture `vd.mjs screenshot --path settings-controls/02-no-your-data.png`.
- **Export.** The routes stay, with no screen. Run `vd.mjs api GET /api/export` (it uses the run's session): JSON with `format: "deorbital-export"`, `version: 1`, and `providers`, `bots`, `settings`, `conversations`. No API key appears.
- **Import.** Run `vd.mjs api POST /api/import '<that JSON>'`. The body reads `created` with `bots`, `providers` and `conversations` all 0, and `alreadyHad` with the counts that were already here (they match the run).

## Gotchas

- The selects, the schedule toggles and the memory textarea set `aria-label` as a JavaScript property, so they have no accessible name. Locate them by the row text, as above, not by `--role combobox --name "HTTP requests rule"`.
- `Forget` and `Delete` buttons arm on the first click and act on the second, within a few seconds.
- `Save` appears in several sections. Only the open section's buttons are visible; still scope it to the card or use `--nth`.
- The import route only adds. To prove it adds something, import into a fresh run (add provider `Fake OR` with `good-key` first, since keys are never exported).
