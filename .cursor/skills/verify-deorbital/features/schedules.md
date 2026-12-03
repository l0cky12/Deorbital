# Schedules

A person gives a bot a five-field cron time and a prompt in Settings. Pressing `Run now` queues one run at once; the finished run appears in a new chat and in the bell.

## Sub-features

- `schedule-add` adds a schedule and shows its next run time.
- `schedule-run-now` queues one run, shows `Queued` then clears, and does not change the next run time.
- `schedule-result` shows `Job done` in the bell for the finished run.
- `schedule-toggle` turns a schedule off (`paused`) and on.
- `schedule-delete` deletes a schedule after a second click.
- `schedule-invalid` refuses a bad cron time with the reason.

## How to get to it (user POV)

- Open `/settings` and choose `Schedules` in the section list (or open `/settings#/settings/schedules`), then pick a bot in `Show schedules for`.
- Open `/` and choose the bell (`Notifications`) to see finished runs.

## Driving it with vd.mjs

Preconditions:

- A seeded run. `fake reset` has run.

- **Add.** Run `vd.mjs goto /settings#/settings/schedules`, `vd.mjs select --selector "#sched-bot" --value <Alpha id>`, `vd.mjs fill --selector "#sched-cron" --value "0 9 * * 1-5"`, `vd.mjs fill --selector "#sched-prompt" --value "Check the nightly build"`, `vd.mjs click --role button --name "Add schedule"`. `#sched-form-status` reads `Schedule added.` and `#sched-list` shows the prompt over `0 9 * * 1-5  Next run <tomorrow or the next weekday>, 9:00 AM`. `Add schedule` stays disabled until the form has an edit.
- **Run now.** Run `vd.mjs click --role button --name "Run now"` and read `vd.mjs text --selector "#sched-list"`. It shows `Queued`, then within a few seconds no status. `#sched-status` reads `Added to the bot's queue. The result goes in a new chat named after the schedule.` The next run time is unchanged.
- **Invalid.** Run `vd.mjs fill --selector "#sched-cron" --value "61 * * * *"`, fill a prompt, `vd.mjs click --role button --name "Add schedule"`. `#sched-cron-error`, under the When field, reads `minute runs from 0 to 59, got "61"` (it fills when the form is submitted or the field loses focus, not while you type). With `mon * * * *` it reads `"mon" is not a valid minute`. No schedule is added, and leaving the section asks `Keep editing` or `Discard changes` while the bad value sits in the form.
- **Toggle.** Run `vd.mjs uncheck --selector "#sched-list input[type=checkbox]"`. The row shows only `<cron>` (no next run) and its switch label reads `Off`, `#sched-status` reads `Schedule is off. It will not run until you turn it on.`, and `vd.mjs api GET /api/bots/<Alpha id>/schedules` shows `"enabled":false`. Run now still works on a schedule that is off.
- **In line.** Run `vd.mjs fake default '{"delayMs":5000}'`, click `Run now`, then `vd.mjs count --selector "#sched-list button:has-text('Run now'):disabled"` prints `1` while the row says `Queued`, and `0` again after the run finishes. Reset with `vd.mjs fake default '{"delayMs":0}'`.
- **Delete.** Run `vd.mjs click --selector "#sched-list button:has-text('Delete')"` (the button now reads `Click again to delete`), then `vd.mjs click --selector "#sched-list button:has-text('Click again')"`. `#sched-list` reads `No schedules for this bot yet. Add one below.` and `vd.mjs api GET /api/bots/<Alpha id>/schedules` has an empty `schedules` list.
- **Bell.** Run `vd.mjs goto /`, `vd.mjs click --role button --name "Notifications"`, `vd.mjs text --selector "#notes-panel"`. It lists `Check the nightly build` and `Job done · Alpha · <time>`. Capture `vd.mjs screenshot --path schedules/01-bell.png`.
- **Provider saw the prompt.** `vd.mjs fake log` shows a request to `fake/alpha` whose message contains `Check the nightly build`.

## Gotchas

- Times are in the computer's time zone; assert the shape of the next-run text, not a fixed date.
- `Run now` is disabled while the schedule's run is queued or running; a recipe that clicks it twice in a row waits for the first run to finish and then adds a second one.
- Settings uses `Delete` for bots, providers and schedules. Scope Delete and Save locators to the card (`#sched-list ...`).
- Rows show their on/off switch labelled `On` or `Off`; the empty list shows a placeholder row, so count `li` only after adding a schedule.
- A schedule over a bot's daily cap fails the job, and the bell shows a failure instead of `Job done`.
- The bell remembers when this browser last opened it; `Job done` entries count until opened.
