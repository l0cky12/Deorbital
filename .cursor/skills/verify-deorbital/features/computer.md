# Computer use

A bot with the `computer` tool acts on a paired laptop's screen, one approved action at a time. The approval card shows the latest screenshot with the proposed point marked, and Stop everything ends the run. Each action and the screenshot after it are in the bot's activity log.

## Sub-features

- `computer-settings` turns on **Use a laptop's screen** for a bot, picks its laptop, and sets the steps, minutes and spend for one run. The switch is off and disabled while a Claude or Codex CLI provider is picked, and the API refuses that combination with 400.
- `computer-card` shows `<Bot> is waiting for your approval to use computer`, the action in words (`Click at (806, 413) on "Test laptop"`), the screenshot it was aimed at with a ring on the point, a note that clicks cannot be undone, and `Approve`, `Deny`, `Stop everything`. It never offers `Always allow`.
- `computer-run` sends each approved action to the laptop over the signed link and the screenshot after it to the model. Only the newest screenshot is in each provider request.
- `computer-stop` denies the waiting request, tells the laptop to stop, and ends the run with `Stopped: the laptop was stopped or unpaired, so nothing more was sent to it.`
- `computer-activity` lists each action with a `The screen after it` link to `/api/screenshots/<id>`, which needs a session.

## How to get to it (user POV)

- Pair a laptop in Settings, Devices. Here a stand-in laptop pairs itself with a code.
- Settings, Bots, Edit a bot on an OpenRouter provider, open `Tools it may use`, turn on `Use a laptop's screen`, pick the laptop, and save.
- Chat with the bot. Each action's card appears in `Waiting for your answer`.

## Driving it with vd.mjs

Preconditions: a seeded run. A JPEG screenshot to serve, such as `convert bench/click-accuracy/fixtures/01.png $RUN_DIR/screen.jpg` (its Save button is at about (806, 413)).

- **Laptop.** `CODE=$(vd.mjs api POST /api/devices/pairing-code | grep -o '[A-Z]\{4\}-[A-Z]\{4\}')`, then start `node $S/fake-laptop.mjs <APP_URL> $CODE $RUN_DIR/screen.jpg > $RUN_DIR/logs/fake-laptop.log &`. It prints `paired` and `connected`, and one line per action it receives. `vd.mjs api GET /api/devices` shows `Test laptop` with a `connection` that holds its platform and screen size.
- **Settings.** `vd.mjs goto /usage`, then `vd.mjs goto "/settings#/settings/bots"` (a fresh load, so new providers are listed), `vd.mjs click --role button --name "Edit" --nth 0`, `vd.mjs click --selector "#tools-fold > summary"`, `vd.mjs click --selector '#tools input[value="computer"]'`, `vd.mjs select --selector "#computer-device" --value <laptop id>`, `vd.mjs click --selector "#bot-submit"`, `vd.mjs wait --text "Saved Alpha."`. `vd.mjs api GET /api/bots/<Alpha id>` shows `"tools": ["computer"]` and `computer.deviceId`.
- **CLI refusal.** Add a provider with `vd.mjs api POST /api/providers '{"name":"Claude","kind":"claude_cli"}'`, reload Settings, edit Alpha and pick it: `vd.mjs count --selector '#tools input[value=computer]:disabled'` is 1 and `#computer-fields` is hidden. `vd.mjs api PATCH /api/bots/<Alpha id> '{"providerId":"<cli id>","model":"sonnet"}'` answers 400. Press Cancel.
- **Run.** `vd.mjs fake reset`, `vd.mjs fake script '[{"tool":[{"name":"computer","arguments":{"action":"screenshot"}}]},{"tool":[{"name":"computer","arguments":{"action":"click","x":806,"y":413}}]},{"text":"Clicked Save."}]'`, then send a message to Alpha in a new chat. `Approve` the screenshot card, `vd.mjs wait --selector ".shot img"`, capture `vd.mjs screenshot --path computer/04-click-card.png`, `Approve` again, `vd.mjs wait --text "Clicked Save."`. The laptop log has a `screenshot` and a `click` at 806, 413. `vd.mjs fake log`: the second and third requests each hold exactly one `image_url`.
- **Stop.** Script `[{"tool":[{"name":"computer","arguments":{"action":"screenshot"}}]},{"tool":[{"name":"computer","arguments":{"action":"key","key":"ctrl+s"}}]},{"text":"should not be reached"}]`, send in a new chat, `Approve` the screenshot, `vd.mjs wait --text "Press ctrl+s on"`, `vd.mjs click --role button --name "Stop everything"`, `vd.mjs wait --text "Stopped: the laptop was stopped"`. The laptop log ends with `stop` and no `key` action, and `vd.mjs fake queue` still holds the unused text entry.
- **Activity.** `vd.mjs click --role button --name "Actions for Alpha"`, `vd.mjs click --role menuitem --name "What Alpha did"`, `vd.mjs wait --text "The screen after it"`.

## Gotchas

- The stand-in laptop answers every action with the same JPEG, so a model that checks its work sees nothing change.
- The first screenshot card has no image: there is no screenshot until the first action ran. Every action but a screenshot or a wait is refused until then, without a card.
- The fake laptop holds its stream until it is killed. `cleanup.sh` does not know its pid, so stop it yourself (`pkill -f fake-laptop.mjs` only if no other run uses one, or kill the pid you started).
