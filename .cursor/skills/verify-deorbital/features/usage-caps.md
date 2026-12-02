# Usage and spend caps

The Usage page lists what each bot spent today and over seven days. A person sets a daily dollar cap for a bot; once spend reaches it, the bot stops answering and leaves one alert in the bell.

## Sub-features

- `usage-table` lists each bot with today's cost, runs, 7-day cost, runs and tokens.
- `usage-set-cap` saves a daily cap and confirms it.
- `usage-cap-stops` makes the chat answer HTTP 402 once spend reaches the cap.
- `usage-cap-alert` shows `Daily cap reached` once in the bell.
- `usage-clear-cap` removes the cap when the field is emptied and saved.

## How to get to it (user POV)

- Choose the `Usage` icon at the bottom of the chat sidebar, or open `/usage`.

## Driving it with vd.mjs

Preconditions:

- A seeded run. `fake reset` has run. `vd.mjs fake default '{"cost":0.02}'` so one reply costs $0.02 (the default $0.001 is below the cap field's $0.01 minimum).

- **Spend.** Create a chat with Alpha through the API and send one message: `vd.mjs api POST /api/bots/<Alpha id>/conversations`, then `vd.mjs api POST /api/conversations/<chat id>/messages '{"content":"spend"}'`.
- **Table.** Run `vd.mjs goto /usage` and `vd.mjs text --selector "#rows"`. The Alpha row shows `$0.02` today and at least `1` run. The header reads `Bot, Today, Runs today, Last 7 days, Runs, Tokens (7 days), Daily cap`.
- **Set cap.** Run `vd.mjs fill --role spinbutton --name "Daily cap in dollars for Alpha" --value "0.01"` and `vd.mjs click --selector "#rows tr:has-text('Alpha') button"`. `#status` reads `Alpha is capped at $0.01 a day.`
- **Stops.** Run `vd.mjs api POST /api/conversations/<chat id>/messages '{"content":"again"}'`. The reply is `HTTP 402` with `Alpha reached its daily cap of $0.01 ($0.02 spent today) and was stopped. It runs again tomorrow, or when you raise the cap.`
- **Alert.** Run `vd.mjs goto /`, `vd.mjs click --role button --name "Notifications"`, `vd.mjs text --selector "#notes-panel"`. It lists the same sentence with `Daily cap reached · Alpha · <time>`. Capture `vd.mjs screenshot --path usage-caps/01-cap.png`.
- **Clear cap.** Run `vd.mjs goto /usage`, `vd.mjs fill --role spinbutton --name "Daily cap in dollars for Alpha" --value ""` and `vd.mjs click --selector "#rows tr:has-text('Alpha') button"`. `#status` reads `Alpha has no daily cap.` and `vd.mjs api GET /api/usage` shows `"capUsd":null` for Alpha.

## Gotchas

- The cap field has `min="0.01"`. A smaller value fails the browser's form check silently: no request is sent and `#status` stays empty.
- Cost comes from what the provider reports. The fake reports $0.001 per reply unless `fake default` changes it.
- A run that starts under the cap can finish over it. Check the cap with spend already at or above it.
- Days start at midnight in the computer's time zone, so a run near midnight can reset spend.
- `Save` appears once per row. Scope it to the row: `#rows tr:has-text('Alpha') button`.
