# Computer use

A bot with the `computer` tool acts on a paired laptop's screen, one approved action at a time, and only in the apps its settings allow. The approval card shows the window the action reaches and the latest screenshot with the proposed point marked, and Stop everything ends the run. Each action, the window it reached and the screenshot after it are in the bot's activity log. Screenshots are stored encrypted and deleted after `DEORBITAL_SCREENSHOT_DAYS` (default 7). `type_secret` types a stored secret the model knows only by name.

## Sub-features

- `computer-settings` turns on **Use a laptop's screen** for a bot, picks its laptop, sets the steps, minutes and spend for one run, and lists the apps it may click and type in (`#computer-apps`, one per line, `gedit` or `firefox: GitHub`). The switch is off and disabled while a Claude or Codex CLI provider is picked, and the API refuses that combination with 400.
- `computer-allowlist` refuses, without a card, an action whose window (from the laptop's answer to a `locate` step) is not an allowed app. The activity log says `Refused`, with the window and the reason.
- `computer-secrets` in Settings, Devices, `Secrets a bot can type`: save a name and value; the list shows names only.
- `computer-card` shows `<Bot> is waiting for your approval to use computer`, the action in words (`Click at (806, 413) on "Test laptop"`), the window (`In gedit, window “Untitled Document 1 - gedit”.`), on a click `Approving also lets the bot type and press editing keys in this window without asking, up to 20 more times this run.`, the screenshot it was aimed at with a ring on the point, a note that clicks cannot be undone, and `Approve`, `Deny`, `Stop everything`. It never offers `Always allow`.
- `computer-typing-pass`: after an approved click, a `type` or a plain `key` (such as `ctrl+s` or `Return`) in the same window runs with no card. The activity log says `Ran`, with `Why: No card: you approved a click into this window earlier in this run (1 of 20 without a card)`. A key with alt or super still gets a card, and so does everything after a denied card.
- `computer-run` sends each approved action to the laptop over the signed link and the screenshot after it to the model. Only the newest screenshot is in each provider request, and each request of the run has `"provider": {"zdr": true}` when the model is on OpenRouter's zero-retention list (the fake lists `fake/alpha`).
- `computer-stop` denies the waiting request, tells the laptop to stop, and ends the run with `Stopped: the laptop was stopped or unpaired, so nothing more was sent to it.`
- `computer-activity` lists each action with a `The screen after it` link to `/api/screenshots/<id>`, which needs a session.

## How to get to it (user POV)

- Pair a laptop in Settings, Devices. Here a stand-in laptop pairs itself with a code.
- Settings, Bots, Edit a bot on an OpenRouter provider, open `Tools it may use`, turn on `Use a laptop's screen`, pick the laptop, and save.
- Chat with the bot. Each action's card appears in `Waiting for your answer`.

## Driving it with vd.mjs

Preconditions: a seeded run. A JPEG screenshot to serve, such as `convert bench/click-accuracy/fixtures/01.png $RUN_DIR/screen.jpg` (its Save button is at about (806, 413)).

- **Laptop.** `CODE=$(vd.mjs api POST /api/devices/pairing-code | grep -o '[A-Z]\{4\}-[A-Z]\{4\}')`, then start `node $S/fake-laptop.mjs <APP_URL> $CODE $RUN_DIR/screen.jpg > $RUN_DIR/logs/fake-laptop.log &`. It prints `paired` and `connected`, and one line per step it receives (`locate`, `action`, or `refused` when the step's allowed apps do not include its window). Every point is in one window, `FAKE_WINDOW`, by default `{"title":"Untitled Document 1 - gedit","class":"Gedit","program":"gedit"}`. A `type_secret` value is logged as a 12-digit SHA-256 prefix only. `vd.mjs api GET /api/devices` shows `Test laptop` with a `connection` that holds its platform and screen size.
- **Settings.** `vd.mjs goto /usage`, then `vd.mjs goto "/settings#/settings/bots"` (a fresh load, so new providers are listed), `vd.mjs click --role button --name "Edit" --nth 0`, `vd.mjs click --selector "#tools-fold > summary"`, `vd.mjs click --selector '#tools input[value="computer"]'`, `vd.mjs select --selector "#computer-device" --value <laptop id>`, `vd.mjs fill --selector "#computer-apps" --value gedit`, `vd.mjs click --selector "#bot-submit"`, `vd.mjs wait --text "Saved Alpha."`. `vd.mjs api GET /api/bots/<Alpha id>` shows `"tools": ["computer"]`, `computer.deviceId` and `computer.allowedApps: [{"app": "gedit"}]`.
- **CLI refusal.** Add a provider with `vd.mjs api POST /api/providers '{"name":"Claude","kind":"claude_cli"}'`, reload Settings, edit Alpha and pick it: `vd.mjs count --selector '#tools input[value=computer]:disabled'` is 1 and `#computer-fields` is hidden. `vd.mjs api PATCH /api/bots/<Alpha id> '{"providerId":"<cli id>","model":"sonnet"}'` answers 400. Press Cancel.
- **Run.** `vd.mjs fake reset`, `vd.mjs fake script '[{"tool":[{"name":"computer","arguments":{"action":"screenshot"}}]},{"tool":[{"name":"computer","arguments":{"action":"click","x":806,"y":413}}]},{"text":"Clicked Save."}]'`, then send a message to Alpha in a new chat. `Approve` the screenshot card, `vd.mjs wait --selector ".shot img"`, capture `vd.mjs screenshot --path computer/04-click-card.png`, `Approve` again, `vd.mjs wait --text "Clicked Save."`. The laptop log has a `screenshot` and a `click` at 806, 413. `vd.mjs fake log`: the second and third requests each hold exactly one `image_url`.
- **Stop.** Script `[{"tool":[{"name":"computer","arguments":{"action":"screenshot"}}]},{"tool":[{"name":"computer","arguments":{"action":"key","key":"ctrl+s"}}]},{"text":"should not be reached"}]`, send in a new chat, `Approve` the screenshot, `vd.mjs wait --text "Press ctrl+s on"`, `vd.mjs click --role button --name "Stop everything"`, `vd.mjs wait --text "Stopped: the laptop was stopped"`. The laptop log ends with `stop` and no `key` action, and `vd.mjs fake queue` still holds the unused text entry.
- **Outside the allowed apps.** Set the apps to `firefox`, script a screenshot then a click, approve the screenshot. The click gets no card; the reply follows at once. The laptop log has a `locate` and no click; `vd.mjs fake log` shows the tool result `not_allowed`; `What Alpha did` lists `Refused` with `Window: gedit: ...`.
- **Secret.** In Devices save `bank login` with a value, script `{"tool":[{"name":"computer","arguments":{"action":"type_secret","secret":"bank login"}}]}` after a screenshot and approve. The card says `Type the secret "bank login" on "Test laptop"`. The laptop log's sha256 prefix matches the value's; `grep -rlaF <value> $RUN_DIR/data $RUN_DIR/logs` finds nothing, nor does `vd.mjs fake log`.
- **Encrypted, then deleted.** A `computer_screenshots.data` blob is 28 bytes longer than the JPEG and does not start with `FFD8`; `/api/screenshots/<id>` answers the JPEG with `Cache-Control: no-store`. To see the sweep, set a row's `created_at` 8 days back with `node:sqlite`, restart the app on the same data dir with launch.sh's `env` line, and the row is gone; `/api/screenshots/<id>` answers 404 and the activity entry no longer links it. Stop the restarted app yourself: `cleanup.sh` only knows the first pid.
- **Activity.** `vd.mjs click --role button --name "Actions for Alpha"`, `vd.mjs click --role menuitem --name "What Alpha did"`, `vd.mjs wait --text "The screen after it"`.

## Gotchas

- The stand-in laptop answers every action with the same JPEG, so a model that checks its work sees nothing change.
- The first screenshot card has no image: there is no screenshot until the first action ran. Every action but a screenshot or a wait is refused until then, without a card.
- The fake laptop holds its stream until it is killed. `cleanup.sh` does not know its pid, so stop it yourself (`pkill -f fake-laptop.mjs` only if no other run uses one, or kill the pid you started).
