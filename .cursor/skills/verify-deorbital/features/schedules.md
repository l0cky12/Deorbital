# Schedules

A bot runs a prompt on a five-field cron time. Settings has no page for schedules, so the API adds and changes them. Run now queues one run at once; the finished run appears in a new chat and in the bell.

## Sub-features

- `schedule-add` adds a schedule through the API and returns its next run time.
- `schedule-run-now` queues one run, and a second call while that run is in line adds nothing.
- `schedule-result` shows `Job done` in the bell for the finished run.
- `schedule-toggle` turns a schedule off and on.
- `schedule-delete` removes a schedule.
- `schedule-invalid` refuses a bad cron time with the reason.
- `schedule-no-page` shows that Settings has no Schedules row and that the old address opens About me.

## How to get to it (user POV)

- No screen adds or changes a schedule. Call the API: `POST /api/bots/<id>/schedules`, `GET /api/schedules`, `PATCH /api/schedules/<id>`, `POST /api/schedules/<id>/run`, `DELETE /api/schedules/<id>`.
- Open `/` and choose the bell (`Notifications`) to see finished runs.

## Driving it with vd.mjs

Preconditions:

- A seeded run. `fake reset` has run.

- **Add.** Run `vd.mjs api POST /api/bots/<Alpha id>/schedules '{"cron":"0 9 * * 1-5","prompt":"Check the nightly build"}'`. The answer is `201` with `enabled: true` and a `nextRunAt`. `vd.mjs api GET /api/schedules` lists it with `botName: "Alpha"` and the server's `timeZone`.
- **Run now.** Run `vd.mjs api POST /api/schedules/<id>/run`. The answer is `202` with a `job`. A second call before the run ends answers `200` with the same job id.
- **Invalid.** Post `'{"cron":"61 * * * *","prompt":"x"}'`. The answer is `400` and the error reads `minute runs from 0 to 59, got "61"`. With `mon * * * *` it names `"mon"` as not a valid minute.
- **Toggle.** Run `vd.mjs api PATCH /api/schedules/<id> '{"enabled":false}'`. The answer shows `enabled: false`. Send `true` to turn it on again. Run now still works while it is off.
- **Delete.** Run `vd.mjs api DELETE /api/schedules/<id>`. The answer is `{"removed":"<id>"}` and `GET /api/schedules` lists no schedule.
- **Due time.** Add a schedule with `* * * * *`. Within a minute `vd.mjs api GET /api/bots/<Alpha id>/conversations` lists a chat titled `Scheduled (* * * * *): Check the nightly build`. It keeps firing after the app restarts on the same data dir.
- **Bell.** Run `vd.mjs goto /`, `vd.mjs click --role button --name "Notifications"`, `vd.mjs text --selector "#notes-panel"`. It lists `Check the nightly build` and `Job done · Alpha · <time>`. Capture `vd.mjs screenshot --path schedules/01-bell.png`.
- **Provider saw the prompt.** `vd.mjs fake log` shows a request to `fake/alpha` whose message contains `Check the nightly build`.
- **No page.** Run `vd.mjs goto "/settings#/settings/schedules"`. The address becomes `/settings#/settings/about`, `#about-title` is visible, and `vd.mjs text --selector "#nav-groups"` lists no `Schedules`, `Watches`, `Triggers` or `Memories` row. Watches, triggers and memories have no page either, and `#/settings/watches`, `#/settings/triggers` and `#/settings/memories` open About me the same way.

## Gotchas

- Times are in the computer's time zone; assert the shape of the next-run text, not a fixed date.
- A schedule that is off keeps its `nextRunAt` in the answer. Do not read that field as a sign it will run.
- `Run now` while the schedule's run is queued or running adds nothing; wait for the first run to finish before expecting a second one.
- A schedule over a bot's daily cap fails the job, and the bell shows a failure instead of `Job done`.
- The bell remembers when this browser last opened it; `Job done` entries count until opened.
- A schedule fires every minute on `* * * * *`. Delete it when the recipe ends so it does not fill the chat list.
