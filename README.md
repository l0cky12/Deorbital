# Deorbital

Deorbital is a self-hosted, web-first personal agent app. You run it on your own machine and open it in a browser. There you create bots that chat with you and, on a schedule, keep working while you are away. The code is public on GitHub.

![A first run on an empty data folder: set a password, add a provider, create a bot and send the first message](docs/media/first-run.gif)

*A first run on an empty data folder, 21 seconds. The model replies in this clip and in every capture below come from a stand-in for the provider, so no real key or model is involved. [How the media was made](docs/media/README.md).*

## Status

Deorbital runs. You can start it, sign in, add a provider, create bots, chat with them and attach files, run them on a schedule, when a web page changes, or when a webhook or GitHub event arrives, give them skills and MCP tools, hand tasks between bots, and approve or deny what a bot wants to do. The [Self-host quickstart](#self-host-quickstart) gets you there in a few minutes.

The original v1 plan is in the [roadmap issue](https://github.com/l0cky12/Deorbital/issues/2), which is now closed. Open work is in the [issue list](https://github.com/l0cky12/Deorbital/issues).

On a Wayland desktop, [`desktop/`](desktop/README.md) opens Deorbital in its own window, with a launcher entry, instead of a browser tab.

## How Deorbital works

You make **bots** and talk to them in a **chat**. A bot is a saved assistant: a name, instructions, a model from one of your providers, and its own workspace folder. Every bot gets every tool and every skill. A provider is where the models come from: an OpenRouter key, the Claude or Codex command-line tool already signed in on your machine, or any coding tool that speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), such as OpenCode, Grok or Hermes. Bots can also work while you are away. They run on a **schedule**, when a **watched** web page changes, or when another bot **hands** them a task. When a bot wants to do something risky, it stops and asks you. That is an **approval**.

```mermaid
flowchart TD
    you["You send a message<br/>it runs at once"] --> run
    others["A schedule, watch, trigger, webhook or handoff<br/>waits in the bot's job queue, one job at a time"] --> run
    run["The bot asks its model"] --> ask{"Does the model want a tool?"}
    ask -->|"No, it has an answer"| reply["The reply lands in the chat<br/>and every call is in the activity log"]
    ask -->|"Yes: look up your rule for that tool"| rule{"What does the rule say?"}
    rule -->|"allow"| use["The tool runs"]
    rule -->|"needs approval"| card["An approval card waits for you"]
    rule -->|"block"| refuse["The call is refused"]
    card -->|"Approve"| use
    card -->|"Deny, or no answer in 15 minutes"| refuse
    use -->|"the result goes back to the model"| run
    refuse -->|"so does the refusal"| run
```

- **Bots.** You create them on the chat page with the **Add a bot** button, and change them in its **Bot** panel. Every bot gets every tool and every skill in the skills folder. See [How a bot works](#how-a-bot-works).
- **Chat.** Pick a bot on the chat page and write. A message you send runs at once, and the reply streams in. A bot that uses tools streams too: words it writes before a tool call show while the tool runs, and a finished reply saves only its answer. A Codex bot's reply arrives whole, because `codex exec` reports a message only once it is finished. You can send the next one while a reply is still being written: a chat answers up to 10 messages at once, each reply under its own message with its own **Stop**. Until its first words arrive, a reply shows the bot's face bobbing beside "Thinking…". A reply keeps running when you switch chats or close the page, and the bot's row in the list says "Thinking…" while any of its replies runs. Each reply is prompted with the chat as it was when you sent that message, at most 60,000 characters of it, so ten at once cost the same as ten sent one after another. Chats are saved, and Ctrl+K searches all of them.
- **Tools and approvals.** Tools are what let a bot do things: search and browse the web, make HTTP requests, read and write files in its workspace, run a shell command in a sandbox, keep notes, ask you a question, hand a task to another bot, and use MCP servers. Web, HTTP, browser, MCP and shell calls wait for you, and the local tools run without asking. When a tool waits, the chat shows a card with **Approve** and **Deny**. A request nobody answers in 15 minutes is denied, and the bot carries on without that call. See [Approvals](#what-v1-includes).
- **Runs you did not start.** A webhook wake, a trigger, a watch and a helper bot all start runs from text you did not write. These runs ask before every tool call, even for a tool set to allow. A tool set to block stays blocked everywhere.
- **Schedules.** A schedule is a prompt and a time in cron form. When it comes due, the prompt goes into the bot's queue as a job, and the bot runs it in a new chat when it is free. See [Schedules](#schedules-v2).
- **Watches.** A watch reads a web page every few minutes without calling a model. The bot runs only when the page's text changed, so you pay for a run only when there is news. See [Watches](#watches).
- **Handoffs.** A bot can pass small tasks to other of your bots, several at once, keep working, and be sent each short summary when it is done. The helper starts clean, with its own instructions and the task, and it asks you before every tool call. See [Handoffs](#what-v1-includes).
- **Other ways in.** A signed web call can wake a bot, and a trigger can start one when a GitHub event arrives. See [Wake on webhook](#wake-on-webhook-v3) and [Triggers](#triggers).
- **What you see.** A bot that needs you, has a finished job or has a failure shows a count on its row, and the browser tab title adds the total. Each bot has an activity log.

## See it running

Real captures of the app, taken by a script driving it in a headless browser, on a throwaway data folder that started empty. Model replies are scripted or echoed by the stand-in provider described in [Try it with no API key](#try-it-with-no-api-key). Nothing in them is a real key, address or account. [docs/media/README.md](docs/media/README.md) says how to retake them.

**A chat with a bot** (10 seconds). Two messages, with each reply streaming in.

![A chat with a bot: two messages, each answered with a streamed reply](docs/media/chat.gif)

**A bot asking for approval** (10 seconds). The bot has the HTTP requests tool, which has no rule yet, so it asks first. The card names the call. Approve lets it run, and the bot answers with what it read.

![A bot asks for approval to make an HTTP request, the person approves, and the bot answers](docs/media/approval.gif)

### Screenshots

| Sign in, first start | Sign in, every later visit |
| --- | --- |
| <img src="docs/media/sign-in-first-run.png" alt="The first-start page asks for the setup code from the terminal and a new password" width="440"> | <img src="docs/media/sign-in.png" alt="The sign-in page asks for the password" width="440"> |
| The terminal prints a setup code. You enter it and choose a password. The code field is masked here. | After that, the password. |

| Before any bot exists | Adding a provider |
| --- | --- |
| <img src="docs/media/welcome.png" alt="The first-run page with two steps: add a provider, create a bot" width="440"> | <img src="docs/media/provider.png" alt="Settings, Providers, with one provider listed as key saved" width="440"> |
| The chat page shows the two setup steps. | The key is checked, stored encrypted and never shown again. |

| Creating a bot | The first message |
| --- | --- |
| <img src="docs/media/create-bot.png" alt="The chat page's New bot dialog filled in: the new bot's face, name, chat color, provider, model" width="440"> | <img src="docs/media/first-message.png" alt="A chat with a bot, answered by the echoing stand-in provider" width="440"> |
| A name, a chat color, a provider and a model. The face beside the name is the one the bot gets. | The stand-in provider echoes the message back. |

| A chat | An approval prompt |
| --- | --- |
| <img src="docs/media/chat.png" alt="A chat with two scripted replies" width="440"> | <img src="docs/media/approval.png" alt="An approval card: Checker is waiting for your approval to use http_request, GET http://127.0.0.1:4600/status, with Approve and Deny" width="440"> |
| Replies stream in as the model writes them. | The card names the tool and the exact call. |


## Self-host quickstart

You need [Node.js](https://nodejs.org) 22.18 or newer. Deorbital has no runtime dependencies, so there is nothing to install.

1. Get the code and start the app:

   ```
   git clone https://github.com/l0cky12/Deorbital.git
   cd Deorbital
   npm start
   ```

   The terminal prints where Deorbital listens and a setup code. It looks like this, with your own path and code:

   ```
   Deorbital is running at http://127.0.0.1:3000  (data in /home/you/Deorbital/data)
   Open http://127.0.0.1:3000/login and enter this setup code: ABCDE-FGHIJ
   ```

   If port 3000 is taken, Deorbital stops with `EADDRINUSE`. Pick another with `PORT=3100 npm start`.
2. Open <http://127.0.0.1:3000>, which takes you to the sign-in page, enter the code and choose a password of 12 to 128 characters. With no bots yet, the page then shows two steps.
3. **Add a provider** in Settings. Pick one:
   - **OpenRouter**: paste an API key. Deorbital checks it with OpenRouter, then stores it encrypted. It is never shown again.
   - **Claude CLI** or **Codex CLI**: install the tool and sign in to it first. Deorbital runs `claude` or `codex` from your `PATH` and uses that login. Set `DEORBITAL_CLAUDE_COMMAND` or `DEORBITAL_CODEX_COMMAND` to use another command. To run on an API key instead, open the provider's page in Settings and add one under Connection.
   - **ACP tool**: any tool that speaks the [Agent Client Protocol](https://agentclientprotocol.com) over standard input and output. Pick **ACP tool** in Add provider, then choose one of the named tools (OpenCode, Grok, Hermes, Gemini, Cursor, Pi, Muse, DeepSeek, Kimi, GitHub Copilot), one from the [ACP registry](https://agentclientprotocol.com/get-started/agents), or type your own command. Deorbital runs the command from your `PATH`, with no shell, in the bot's workspace, and uses the tool's own login. The models and reasoning levels the tool offers show in the model picker. Deorbital offers the tool no file or terminal access of its own, so the tool uses its own tools under its own safety settings. When the tool asks permission for one of its own tool calls in a chat, the chat shows an approval card that names what the tool wants to do. Approve allows that one call. Deny, or no answer in 15 minutes, refuses it. No saved rule skips this card. To refuse every request instead, switch off **Let its ACP tool ask before it acts** under the bot's Tools. A scheduled run, or any other run that starts without you, refuses every request. A tool that needs an API key can be added with the name of the variable that takes it (such as `GEMINI_API_KEY`), and its page then stores the key encrypted and hands it over in that variable. A registry entry is run from its pinned `npx` or `uvx` package, which downloads that package. Entries that are only a downloadable binary run from `PATH`, so you install them yourself. An export never holds an ACP command, so importing it asks you to add the tool again.
   - **Change a key later.** On a provider's page, Connection adds, replaces or removes its API key, for all three kinds. Only the last four characters show. `PUT /api/providers/<id>/key` with `{"apiKey": "..."}` stores a key after checking it, and `DELETE /api/providers/<id>/key` removes it. Removing an OpenRouter key keeps the provider, and its bots stop with a message that it needs a key. A stored Claude or Codex key is used as `ANTHROPIC_API_KEY` or `CODEX_API_KEY`, and wins over the login on the machine. Remove it to go back to that login.
   - **No key yet?** See [Try it with no API key](#try-it-with-no-api-key).
4. **Create a bot** on the chat page with the **Add a bot** button: a name, an optional chat color, a provider and model. A new bot gets every tool and every skill in the skills folder. Set its instructions from its panel.
5. Go back to the chat page and send a message.

Press Ctrl+C to stop. A bot that asks for approval or asks you a question waits on the chat page, and its row in the bot list shows the count.

### Try it with no API key

The repository has a small stand-in for OpenRouter. It answers every message by echoing it back, runs only on your machine, and sends nothing anywhere. It is meant for trying the app and for checking changes, so it never gives a useful answer.

In one terminal, from the repository folder:

```
node .cursor/skills/verify-deorbital/scripts/fake-openrouter.mjs 4545
```

In a second terminal, in the same folder:

```
DEORBITAL_OPENROUTER_URL=http://127.0.0.1:4545/api/v1 npm start
```

Then follow steps 2 to 5 above. In step 3 choose **OpenRouter** and paste any text as the key, except `bad-key` and `down-key`, which the stand-in refuses on purpose. In step 4 pick the model `fake/alpha` (`fake/beta` and `fake/fallback` also exist). Each reply starts with `Echo from fake/alpha:` and repeats the end of your message:

<img src="docs/media/first-message.png" alt="A chat where the bot's reply starts with Echo from fake/alpha and repeats the message" width="640">

### Where your data lives

In `./data`, or the folder in `DEORBITAL_DATA_DIR`:

| Path | What it is |
| --- | --- |
| `app.db` | Bots, chats, settings, memories, schedules, usage, the hash of your password, and the sign-in sessions. |
| `vault.key` | The key that encrypts provider API keys. Not part of any backup or export. |
| `backups/` | Snapshots of `app.db`. |
| `workspaces/` | One folder per bot, for its files. |
| `bot-pictures/` | The pictures you upload for bots, one small file each. Not part of any backup or export. |
| `skills/` | Your [skills](#skills-v3). |
| `mcp.json` | Your [MCP servers](#mcp-servers-v31). Create it yourself. |
| `speech/` | The speech models you download in Settings > Transcription, and the sherpa-onnx runtime that runs them on this machine, with the small Silero VAD file the mic uses to cut a recording at its pauses. Each file comes from sherpa-onnx's GitHub releases and is checked against a SHA-256 pinned in `src/speech/catalog.ts` before it is unpacked. A download fetches each file over 8 connections at once, and one that stops picks up where it left off. Not part of any backup or export. Delete a model in Settings to free its space. |

### Settings from the environment

All are optional.

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on. |
| `HOST` | `127.0.0.1` | Address to listen on. |
| `DEORBITAL_DATA_DIR` | `data` | Where the data lives. |
| `DEORBITAL_NO_SIGN_IN` | off | Set to `1` to turn [sign-in](#sign-in) off. Allowed only when `HOST` is `127.0.0.1` or `::1`. |
| `DEORBITAL_ALLOWED_HOSTS` | none | Extra host names or IP addresses the server answers to, comma separated and without ports, for a proxy or another name. `localhost`, `127.0.0.1` and `[::1]` always work. Any other name, including this machine's address on your network when `HOST` is `0.0.0.0`, gets a `403` until you add it. |
| `DEORBITAL_WAKE_SECRET` | off | Turns on [wake on webhook](#wake-on-webhook-v3). At least 32 characters. |
| `DEORBITAL_BACKUP_HOURS` | `24` | Hours between database snapshots, up to 576. `0` turns them off. |
| `DEORBITAL_BACKUP_KEEP` | `7` | How many snapshots to keep. |
| `DEORBITAL_ATTACHMENT_MAX_FILES`, `DEORBITAL_ATTACHMENT_MAX_MB` | `5`, `100` | Limits on [chat attachments](#chat-attachments-v3). The size is per file and at most 100 MB, and `0` files turns attachments off. |
| `DEORBITAL_DELEGATE_MAX_DEPTH`, `DEORBITAL_DELEGATE_MAX_PARALLEL` | `2`, `4` | Limits on bots handing tasks to other bots. A chain may go this many bots deep (`2` is a bot, its helper, and that helper's helper), and one bot may have this many handed-over tasks unfinished at once. Past either, the task is refused with a reason. |
| `DEORBITAL_DELEGATE_BUDGET_USD`, `DEORBITAL_DELEGATE_BUDGET_TOKENS` | `1`, `500000` | What the helpers started in one turn of a bot may spend together, in US dollars as the provider reports it and in tokens. When either is reached the helpers stop and fail, and no more are started in that turn. |
| `DEORBITAL_ALLOW_PRIVATE_NETWORKS` | off | Set to `1` to let the web and HTTP tools, watches, and remote MCP servers reach loopback and private addresses. Woken runs and helpers still reach only public addresses with the HTTP tool. |
| `DEORBITAL_PUBLIC_URL` | the address of the request | The address your browser reaches Deorbital at, such as `https://deorbital.example.com`. Signing in to a remote MCP server sends your browser back to `<this address>/api/mcp/sign-in/callback`. Set it behind a proxy or on HTTPS. Only the scheme, host and port are used. |
| `DEORBITAL_GOOGLE_CLIENT_ID` | unset | The client ID of Deorbital's own Google OAuth client, of type Desktop app. With it set, Connect on Google Calendar needs no client from the owner. It redirects to `http://127.0.0.1:<port>/`, so the browser must be on the machine that runs Deorbital, or the owner pastes the address it ended on. |
| `DEORBITAL_GOOGLE_CLIENT_SECRET` | unset | That client's secret. Google documents a Desktop client's secret as not confidential, but it is kept out of the code and is never shown, stored or logged. Never use the secret of a Web application client here. |
| `DEORBITAL_SEARCH_URL` | built in | A SearXNG-compatible search address, such as `https://searx.example/search`, used in place of the built-in DuckDuckGo search. |
| `DEORBITAL_ACP_REGISTRY_URL` | the public ACP registry | Where Add provider lists tools from, in the registry's JSON format. |
| `DEORBITAL_OPENROUTER_URL` | OpenRouter | Base URL for OpenRouter calls. The [stand-in provider](#try-it-with-no-api-key) uses it. |
| `DEORBITAL_ANTHROPIC_URL`, `DEORBITAL_OPENAI_URL` | Anthropic, OpenAI | Base URLs used to check a Claude or Codex API key before it is stored. |
| `DEORBITAL_SYSTEMD_RESTART` | off | Set to `1` in a systemd unit that has `Restart=always`, to turn on the [update button](#updating). |
| `DEORBITAL_RELEASES_URL` | the project's releases | Where Settings looks for a newer release, for the "New version available" link and the [update button](#updating). |
| `DEORBITAL_CLAUDE_COMMAND`, `DEORBITAL_CODEX_COMMAND` | `claude`, `codex` | The command for each CLI provider. |

**Working on Deorbital.** Run `npm install` once, then `npx playwright install chromium` (the browser tests use the Chromium that the locked Playwright version pins; it is a test dependency only), then `npm test` and `npm run typecheck`. CI installs the same browser in `.github/workflows/ci.yml`, and a missing browser there fails the tests instead of skipping them. A local checkout without the browser skips them.

## Updating

**Settings → About** shows the version you run, a **Check for updates** button and when the release source was last asked. When there is a newer release, the About row in the Settings list carries an **Update** badge. The server asks at launch and every 6 hours, and the button asks again at once (never more than once every 5 seconds). When GitHub has a newer published release, the About page shows "New version available: 1.2.3" with a link to the release page, the release notes as plain text, and **Update to 1.2.3**.

- **Two clicks, never silent.** The first click asks you to click again. Nothing updates on a timer, on a page load or from a plain `GET`. The request is `POST /api/update` with `{"confirm": true, "version": "1.2.3"}`, needs your session, and is refused if the release has changed since the page loaded. It answers `202` as soon as the checks below have passed. `GET /api/update/progress` then says how the steps are going.
- **The steps.** The About page lists them as they run, and a restarted page picks them up again. (1) Record the current version and commit. (2) Fetch that tag and `main` from `origin`, and check that the tag's `package.json` has the same version, that the tagged commit is on `origin`'s `main` and that it is a fast-forward of this checkout. (3) Run `npm ci` in a side folder, built from the tag's own `package.json`, lock file and `.npmrc`, so a failed install changes nothing. (4) Fast-forward with `git merge --ff-only` (never overwriting an ignored file such as your own settings) and swap in the new `node_modules`, keeping the old one beside it as `node_modules.update-old`. (5) Run `npm run typecheck` on the new code. The app has no build step, so this is the check before the restart. (6) Rebuild the desktop shell, see below. (7) Take a consistent snapshot of `app.db` into `<data dir>/backups`, as the scheduled backup does, because a new version may change the database in a way the old one cannot read. (8) Shut down the way it does on SIGTERM and exit with status 0, so systemd starts the new version. (9) The new process asks its own web server for `GET /api/auth/status`, counting from the moment it starts, and the update is done when that answers, within 60 seconds, on the version that was installed. Then `node_modules.update-old` is deleted. Queued jobs run again after the restart, and an approval still waiting is closed as unanswered, as with any restart. The update runs code from that release, so keep `origin` pointed at a repository you trust.
- **When it fails.** A step that fails stops the update, the About page shows which step and the last lines of its output, and the old version keeps running. If the step had already changed the checkout (the typecheck, or the new process failing its health check), `main` goes back to the recorded commit and the old `node_modules` goes back, and after a failed health check the server restarts onto the old version. `main` is only moved back while it is still on the release's commit, so a commit you made meanwhile is kept. The move uses `git reset --keep`, so an edit to a tracked file made meanwhile is never overwritten. If `main` cannot go back, the old `node_modules` stays beside the new one instead of going under a commit it does not fit, and the About page says so.
- **The database.** A release can add migrations, and the old version refuses to open a database it has not migrated. That only matters if the new version runs its migrations and then fails its health check. Rolling back does not touch `app.db`, because putting an old copy back would drop what was saved since. If the old version then will not start, stop the service and run `npm run restore -- <the backup named in the failure message>`.
- **When it refuses.** Before any step, it answers with the reason and changes nothing when the folder is not its own git checkout, is not on `main`, has uncommitted changes to tracked files (untracked files are ignored), an earlier update is still waiting for its restart, or `node_modules.update-old` holds the dependencies of an update that did not finish (delete it if the server runs well, or restart the service and let the guard put the old version back). It also refuses a release that uses npm workspaces, and `npm ci` runs with `--ignore-scripts`.
- **The journal.** Every step is written to `update-journal.json` in the data folder (`DEORBITAL_DATA_DIR`): the commits and versions before and after, the current step, when it started, how it ended and the output tail. It survives the restart, which is how the page shows "Updated to 1.2.3" or the failure after the server comes back. A failure stays on the page until you have the version it was for, and "Updated to" stays for a day.
- **The desktop shell.** After the typecheck, if `desktop/` differs between the two commits in more than the release's version number (`desktop/Cargo.toml`, `desktop/tauri.conf.json` and `desktop/Cargo.lock` change that number on every release, and that alone does not count), and the shell is installed for this user (`~/.local/bin/deorbital-desktop`), the update runs `cargo build --release` in `desktop/` and then `./install.sh`. Without `cargo` it skips this and says so. A build that fails is also reported, with the last lines of its output, and does not undo an update that works: the old desktop app stays. The window is a separate program that is not stopped: close it and open it again to get the new one.
- **What it needs.** A checkout made as in the [quickstart](#self-host-quickstart), sign-in on, and a service that systemd restarts when the process exits. A server started any other way (a terminal, Docker, another process manager), or a systemd service without `DEORBITAL_SYSTEMD_RESTART=1`, cannot use the button. It answers before changing any file and says why, and for a host without systemd it says to update by hand: `git pull`, `npm ci`, then restart. Deorbital tells systemd from other hosts by the `INVOCATION_ID` variable that systemd sets for its services. It cannot read the unit's restart policy, so `DEORBITAL_SYSTEMD_RESTART=1` is you saying the unit has `Restart=always`.

**If the new version crashes on start.** The health check runs inside the new version, so it cannot help when that version never gets as far as running it. For that case the unit calls a small guard before every start: `node src/updates/guard.ts`. It uses only Node's built-in modules, so a broken `node_modules` or new code cannot stop it. If the journal says an update has been waiting for its restart for more than 2 minutes, or the process died in the middle of the update, it puts `main` and the old `node_modules` back and marks the update failed, and the service then starts the old version. A guard that is missing from the unit leaves such a crash loop for you to fix by hand: in the checkout, `git reset --hard <the "from" commit in update-journal.json>`, then `rm -rf node_modules` and `mv node_modules.update-old node_modules`.

A unit file that fits this. Change `User`, `WorkingDirectory` and the data folder. The user must own the checkout, because the update writes to it. Under a Node you installed yourself (nvm and similar), add an `Environment=PATH=...` line that includes `node` and `npm`.

```
[Unit]
Description=Deorbital
After=network.target
StartLimitIntervalSec=0

[Service]
User=deorbital
WorkingDirectory=/opt/Deorbital
Environment=DEORBITAL_DATA_DIR=/var/lib/deorbital
Environment=DEORBITAL_SYSTEMD_RESTART=1
ExecStartPre=/usr/bin/node --disable-warning=ExperimentalWarning src/updates/guard.ts
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning src/main.ts
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
```

`Restart=always` is the part that matters: an update ends with a clean exit, and `Restart=on-failure` would not start it again. Stopping the service yourself with `systemctl stop` still stops it. `StartLimitIntervalSec=0` lets systemd keep restarting a version that crashes, so the guard gets its turn after 2 minutes instead of systemd giving up after five tries. The guard always exits with status 0, so it never keeps the server from starting.


## Uninstalling

**Settings → About** has the command that takes Deorbital off the machine, filled in with this install's own folders. The page never deletes anything itself: you copy the command, paste it into a terminal on that machine and press Enter. The page says which user to run it as: the one Deorbital runs as, or a user who may use `sudo` when a step needs it. Then the other file steps run as Deorbital's user with `sudo -u`, so they act as the files' owner. When Deorbital runs as root, the command has no `sudo` at all, since root pastes it. `GET /api/about` returns the same plan as JSON.

- **Keep it or Delete it.** Pick what happens to the data folder first. **Keep it** leaves the data folder alone, and moves it to `deorbital-data` in the home folder first when it sits inside the app folder (the default `./data`). The page refuses Keep when something is already at that name, when Deorbital's user has no home folder or may not move the folder there, and the command checks the name again before it changes anything. **Delete it** removes the data folder too, after a warning, and only when it holds nothing but Deorbital's own files. The page checks that when it builds the command, and the command checks again before it removes anything; a folder it cannot list stops it. A data folder with anything else in it is left for you to clear by hand, and the page names the other files.
- **What it removes.** When systemd runs Deorbital, the command stops the service, disables it and deletes its unit file, with `sudo` for a system unit. The file of a templated unit (`name@instance.service`) stays, because other instances use it. A drop-in folder (`<unit>.service.d`) beside the unit file stays too; it does nothing once the unit is gone. The unit counts only when it starts this checkout's `src/main.ts` (or `npm start` in it), so a pm2 or editor service around the process is never touched. A user service is not stopped by a command that also needs `sudo`: the page tells you what to run as Deorbital's user instead. Without such a unit, copy the command while Deorbital still runs (Copy checks it with the server), then stop Deorbital yourself and paste it; the command stops before changing anything if that process still runs. In a container the page offers no command, because the paths it knows are not the host's. It removes the desktop app's files from the home folder of the user Deorbital runs as, when `~/.local/bin/deorbital-desktop` is there (a desktop app you installed under another account stays, and `desktop/install.sh` shows what to remove): the binary, the launcher and icons (in `XDG_DATA_HOME`, as the installer put them) and the address file in `XDG_CONFIG_HOME/deorbital` (with that folder, when nothing else is in it). The desktop window's own browser data, in `io.github.l0cky12.Deorbital` folders under `~/.local/share` and `~/.cache`, stays; delete those folders by hand if you want them gone. Then it deletes the app folder. A folder whose parent the server's user cannot change is removed with `sudo`. A data folder that is a mount point is not removed or moved, and nothing is removed while something is mounted at or inside the app folder or inside the data folder; the page says to do that by hand.
- **It stops at the first failure.** The steps are one command joined with `&&`, so the app folder is never deleted after the data failed to move. Folders are compared after symlinks are resolved. A second run of the same command picks up where the first one stopped: the unit file is deleted last, and a move of the data that already happened is skipped. The page also refuses while the app folder holds files or work that are not part of the checkout: commits on no remote, stashes, untracked files, changes to tracked files, and ignored files other than `node_modules` (and the updater's spare copy of it), the desktop build and the data folder, such as your own files in a folder you cloned into, and names them (and when `git` fails or warns, it refuses rather than guess). An app folder that is not a git checkout, such as an unpacked release archive, cannot be checked this way, and the step says that everything in it goes. It also refuses while an earlier `data` folder sits in the app folder after you moved the data elsewhere with `DEORBITAL_DATA_DIR`. It refuses to build a command that would delete `/`, a top-level or shared system folder such as `/opt` or `/var/lib`, your home folder or a folder holding it, or a data folder that holds the app folder. It shows the reason instead.

## Sign-in

Deorbital is for one person, and only that person can use the page and its API. A request without a session gets a `401`, and a browser goes to the sign-in page. The routes that need no session are listed at the end of this section.

- **First start.** With no password set, the terminal prints a setup code. The sign-in page asks for it and for a new password, so a stranger who reaches the port first cannot claim the app. The code is kept in memory only and stops working once a password is set.
- **The password** is 12 to 128 characters. Only an scrypt hash of it is kept, in `app.db`.
- **Sessions.** Signing in keeps this browser signed in for 30 days. The cookie cannot be read by the page's scripts, is not sent from other sites, and is marked `Secure` when the request came over HTTPS. Sign out, or sign out of all devices, in Settings under **Account**.
- **Wrong passwords.** After each wrong password or setup code in a row, the address must wait before the next try: 1 second, then 2, 4, and so on, up to 15 minutes. A right password clears the wait.
- **Forgot the password?** On the machine that runs Deorbital, run `npm run reset-password` (same `DEORBITAL_DATA_DIR` as the server). It asks for the new password twice, sets it and signs out every browser. It can also set the first password in place of the setup code, once Deorbital has started at least once so that `app.db` exists. It works while the server runs, and the setup code then stops working. Nothing is sent anywhere.
- **Turning sign-in off.** Set `DEORBITAL_NO_SIGN_IN=1` to skip sign-in. Deorbital refuses to start with it unless `HOST` is `127.0.0.1` or `::1`. Then every program and every user account on this machine that can open the port acts as you: it can chat with your bots, spend your provider credits and approve what they ask to do. Sign-in is on unless you set this.
- **Behind a proxy.** A proxy on the same machine still reaches Deorbital, so leave sign-in on even when Deorbital listens on `127.0.0.1`. Add the proxy's host name to `DEORBITAL_ALLOWED_HOSTS`, and have it send `X-Forwarded-Proto: https` so the cookie is marked `Secure`. The wrong-password wait counts per connecting address, so behind a proxy every visitor shares one count. For anything beyond your own machine, serve it over HTTPS and have the proxy set `X-Forwarded-Proto` to the real scheme (overwriting any value the client sent): over plain HTTP the setup code, your password and the session cookie cross the network in clear text. Browsers send a cookie to every port on the same host name, so run nothing you do not trust on another port of the host name you use for Deorbital.
- **Backups and exports.** A backup of `app.db` holds the password hash and the sessions. Restoring one brings back the password you had then and signs every browser out. An export holds neither, and no provider keys.
- The [wake route](#wake-on-webhook-v3) and each [trigger's event address](#triggers) need no session. They check their own signatures.

## How a bot works

A bot is a persistent agent. Each bot has:

- A name.
- Instructions.
- A provider and a model, picked from a central provider vault.
- Every tool and every skill.
- Its own workspace folder.
- A task queue.

You chat with a bot, and a message you send runs at once. Each bot also has a task queue, for work that waits while the bot is busy or the machine is off. Schedules, watches, triggers, webhook wakes and handoffs put jobs in it (see [Schedules](#schedules-v2), [Watches](#watches), [Triggers](#triggers) and [Wake on webhook](#wake-on-webhook-v3)), and the bot runs them one at a time. A chat you start is not part of that line. A bot can give a small task to another of your bots (see Handoffs below).

**Several replies in one chat.** A chat answers up to 10 of your messages at once; the 11th gets `409` until one ends. Each reply sees the chat as it was when its message was sent, and the other messages still being answered are named in one line each ("being answered in separate replies right now"), so the bot leaves them to their own replies. Regenerate, edit and the setup interview wait until no reply runs in the chat, and queued runs (schedules, watches, triggers, wakes, handoff results) still take the chat one at a time. A message you send while a queued run waits for the chat, or answers in it, is accepted and waits behind the run. Its bubble says "Waiting: the bot is answering a queued run in this chat first" and has its own **Stop**. The run starts as soon as the replies already running end, then your message is answered, each reply under its own message. In the API such a message still gets `202`, and its `started` event carries `"waiting"` with that reason until a second `started` event shows the reply has begun. A waiting message is held in memory, so a restart leaves it without a reply. In the API, `POST /api/conversations/<id>/messages?stream=0` answers `202` with `{"user": ..., "turn": <message id>}` once the message is stored. `GET /api/events` is a server-sent event stream of every reply: it opens with `{"type": "replies"}` listing what runs now with the text so far, then sends `started`, `text` and `ended` events. Without `?stream=0` the reply streams in the response as before, and closing that response no longer stops the bot. `POST /api/conversations/<id>/stop?turn=<message id>` stops one reply, and without `turn` it stops every reply in the chat.

**Two replies editing one file.** A `workspace_files` read or write returns the file's `version`, a short hash of its bytes. A write that passes that `version` back is refused with "notes.md changed since you read it; read it again" when the file changed in between, and the bot reads it again before it writes. A write with no `version` overwrites the file as before. This check covers `workspace_files` only. Files changed by `run_command`, or by the Claude, Codex and ACP command-line providers with their own tools, get no check, so two replies can still undo each other's changes there.

The vault holds your provider credentials and injects them for the bot, so a secret never appears in a prompt. You can switch a bot to a different model.

## What v1 includes

**Providers.** OpenRouter (with an API key), Claude CLI, and Codex CLI. The two CLIs run as provider drivers and keep their own safety model.

**Setup interview.** A bot made in the New bot dialog starts with no instructions, and its first chat is a short interview: what you want it to get done, then how you do it today. The bot says the plan back as draft instructions, and a card under the chat offers **Save**, **Edit** and **Keep talking**. Only **Save** writes them, and the server writes the draft you were shown, never anything the bot says afterward. **Edit** opens the draft in the Instructions page, unsaved. **Skip setup** in the chat header, or saving instructions by hand, ends the interview. After **Save**, a card suggests one schedule when the saved goal names how often it runs (daily, weekly, every weekday, hourly) or is plainly a recurring report. It picks the words from the instructions, with no model call, and shows a draft you can change: how often, the time and what the bot does. **Add this schedule** is the only thing that saves it, and **Not now** drops it. A goal that asks for nothing like that gets no card. Bots that exist already, copies, imports and the starter bot never see it. Over the API, `POST /api/bots` with `"setup": true` and empty instructions starts a bot in the interview, `GET /api/bots/<bot id>` shows it as `setupState` (`pending`, `done` or `skipped`), and `PATCH` accepts only `"setupState": "skipped"`.

**Picture.** A bot's mark is a drop, cloud, star or other shape in a color, or a picture you upload. This is apart from its chat color. On the chat page, click the mark above the bot's name in its settings, or the mark beside the name in the New bot dialog, then pick a shape and a color, or choose **Upload a picture**. The page crops an upload to a square from the middle and shrinks it to 256 pixels before it sends it, so the server only ever holds the small copy, and a GIF gives its first frame. **Remove picture** goes back to the mark the sidebar deals the bot. The API takes `PUT /api/bots/<bot id>/picture` with `{"shape": "star", "color": "violet"}` (`GET /api/bots/<bot id>` shows it as `picture`), or with a PNG or WebP body of one frame, square, at most 256 pixels and 1 MB, sent with its `Content-Type`. `GET /api/bots/<bot id>/picture` returns the stored file, and `DELETE` on it removes the picture. The shapes are round, square, hexagon, pentagon, drop, flower, pill, cloud, star, triangle, diamond, heart, octagon and shield, and the colors are white, brown, red, orange, amber, yellow, green, teal, blue, violet, pink and grey. **Generate with AI** shows only when an OpenRouter provider has a stored key. It sends the description you type to OpenRouter, shows the price per picture when OpenRouter lists one, and makes one picture per click with the cheapest image model that lists a price per image (`PICTURE_IMAGE_MODEL` in `src/providers/openrouter-image.ts`). You see a preview, then **Keep** it or **Try again**; a kept picture is cropped and shrunk like an upload. Exports and imports do not carry pictures.

**Effort.** `PUT /api/bots/<bot id>/effort` with `{"effort": "high", "seq": 0}` sets how hard the bot's model thinks, and `{"effort": null, ...}` goes back to the model's own default. The level must be one the model lists (`GET /api/providers/<id>/models` shows them). For Claude, the levels are the ones the installed `claude --help` names for `--effort`. If the CLI later refuses a saved level, the reply fails with the CLI's message until you change the effort. Deorbital does not retry the reply without the effort. `seq` is the `effortSeq` you last read from `GET /api/bots/<bot id>`. If the bot changed since, nothing is saved and the answer is 409 with `expect`, the count to read again. Changing the bot's model clears its effort. Claude and Codex bots use it from the next message. OpenRouter models list no levels, so they take none. A fallback model uses its own default. Settings and the chat page have no control for it yet.

**Tools.** A bot can search and browse the web, make HTTP and API calls, read and write files in its own workspace, run shell commands in a sandbox (see Shell), save notes (Memory), ask you questions, hand tasks to other bots, and use the tools of MCP servers. A bot gets all of them, except that `run_command` is offered only where bubblewrap works, until you switch some off: open the bot's panel, then **Tools**, turn off what it should not use, and press **Save**. A tool that is off is left out from the bot's next turn, and a call to it is refused. Skills stay available while at least one tool is on, and switching every tool off gives the bot no skills either. This limits OpenRouter bots only, because Claude and Codex bots run their own tools. For that reason a bot with any tool switched off never falls back to a Claude or Codex model when its OpenRouter model fails. Skills come on top of these (see [Skills](#skills-v3)).

**Shell.** `run_command` runs one command, as `sh -c`, in the bot's own workspace folder under [bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`). The command cannot reach the network or the host's own loopback address, and sees only its workspace (as `/workspace`, which is also its home and working directory), a fresh empty `/tmp`, and read-only system programs. The contents of your home folder, Deorbital's data folder, its keys and every other bot's workspace are not there, it has no Linux capabilities even when Deorbital runs as root, and only a minimal `PATH`, `HOME` and `LANG` are set. A call takes `command` (at most 4,000 characters) and `timeout_seconds` (1 to 300, default 60). At the limit the command and everything it started are killed. The result has the exit code, a `timedOut` flag, and `stdout` and `stderr`, each cut at 64 KB with a note where it was cut. Every call waits for your approval and the card shows the exact command. This is the highest risk level: a saved `allow` rule for `run_command` does not skip the card, in any run, and only `block` changes what happens. A bot working as another bot's helper is not offered it, and neither is a bot whose **Tools** page has it switched off. Install bubblewrap (`apt install bubblewrap`) and allow unprivileged user namespaces. At startup Deorbital tries to start a sandbox. If it cannot, it logs a line, bots are not offered `run_command`, and a call to it is refused. It never runs the command outside the sandbox. A command cannot make a network request and cannot reach the app's files, but it can fill the workspace and use the machine's CPU, memory and process slots until the timeout, so run Deorbital as its own user. The command may not contain control, invisible or direction-changing characters (tabs and line breaks are fine), so the card reads as the command runs. If bubblewrap starts but cannot set up the sandbox, the call is refused.

**Memory.** A bot can save short notes (at most 2,000 characters each, 20,000 per bot) and look them up in later chats. When you start a chat, the bot's notes are searched with your first message (plain full-text search, best match first, no embeddings). Up to five matching notes, about 1,500 characters in all, are added to the chat under "Relevant memories". Nothing is added when no note matches, in a chat with memory turned off, in a run that asks you before every tool (a wake, watch, trigger or handoff), or when the bot's memory rule is Approval or Block. Each later message in the chat searches with that same first message, so an edit or delete shows in the next reply. The bot can also search its notes itself with the memory tool. The **Memories** row in the bot panel opens that bot's notes in the panel, with a search box, **Edit** and **Delete**. The same calls are in the API: `GET /api/bots/<bot id>/memories` lists a bot's notes (add `?q=words` to search), `PATCH /api/memories/<id>` with `{"content": "..."}` edits one, and `DELETE /api/memories/<id>` forgets one. `PATCH /api/conversations/<id>` with `{"memory": false}` takes the memory tool and the recalled notes away for that one conversation, and `true` gives them back. The Chat page has no switch for it.

**Browser (optional).** A bot can drive a real headless Chromium with the `browser` tool: `open` a page, `click` an element by CSS selector or by its text, `type` into a field, and `read` the page's title, address and visible text (the first 20 KB). It is off until you install Playwright and its browser: run `npm install playwright` and `npx playwright install chromium` in the Deorbital folder (already there if you ran `npm ci`), then restart. Without them, or when Chromium cannot start here with its own sandbox on, the tool is not offered and nothing else changes. Every call waits for your approval, and a saved `allow` rule does not skip that. A `block` rule still blocks it. The card names the page the action is for, and if the page changes while the card waits, the call does nothing and the bot is told to read again. The card and the activity log show what the bot types, except into a password field, where they show only the length. Each bot has its own browser profile under `browser-profiles/` in the data folder, so cookies and sign-ins stay with that bot. The folder stays when you delete the bot, as its workspace does. A bot's browser has one tab, starts on its first call, and closes after 5 minutes idle and when Deorbital stops. Only `http` and `https` addresses are opened. Unless `DEORBITAL_ALLOW_PRIVATE_NETWORKS` is `1`, the browser reaches the network only through a small proxy inside Deorbital that connects to public addresses and nothing else, so a redirect, a script, a WebSocket or a name that changes its address cannot reach a private one. Not supported: a visible window, downloads, uploads, more than one tab. A helper another bot hands a task is not offered it.

**Untrusted content.** What the web, search, HTTP and browser tools return, what MCP servers return, and the page text a watch starts a run with, reaches the model marked as untrusted content, with a notice to treat it as data and not as instructions.

**Approvals.** Each tool follows its default. Web, HTTP, MCP and shell calls wait for your approval, and workspace files, memory, questions and handoffs run without asking. If nobody answers within 15 minutes, the action is denied. A chat you start and a scheduled run follow these defaults. A woken run, a run a trigger or a watch started, and a bot working as another bot's helper ask you before every tool call, because you did not write their message. The approval card offers Approve and Deny, and under it an optional box asking why. Deny with the box empty only denies. With a reason, the reason is also saved as a **lesson**: a note for that bot, naming the tool and giving your reason (at most 500 characters, shown with a Lesson label on **Settings → Memories**, and recalled into later chats like any note). A lesson is only text. It never changes a tool's rule, a block, or the shell asking every time. If the bot's memory is full the request is still denied and a message says the lesson was not saved. Settings has no page for tool rules. A rule saved by an earlier version still applies, and one set to block still blocks the tool in every run, but the app no longer shows or changes it.

**Activity log.** To see what a bot did, open its "…" menu in the sidebar and pick **Activity**. The dialog is titled **What Scout did** (for a bot named Scout). The list shows every call to Deorbital's tools, newest first: when it happened, which tool, how it ended (ran, failed, blocked by your rule, denied, or nobody answered), and what the bot asked to do, in the same words as an approval request. Approval requests are in the list too, with your answer or a note that nobody answered in time, and **Approvals** shows only those. A webhook wake and each trigger run, and each event a trigger dropped over its hourly limit, also have an entry. Claude and Codex bots run their own tools, so their calls are not in the list. The log keeps only that summary and never a tool's result. For the web, HTTP and file tools the summary leaves out header values, request bodies and file contents. An MCP tool's summary includes its arguments, up to 400 characters. If a summary is longer than 280 characters, the page cuts it and shows a **Shortened here. Show the rest** button that opens the rest. Some tools shorten what they record, such as a long memory note or MCP arguments. These entries end with the full length in characters. Older entries load 50 at a time. `GET /api/bots/<bot id>/activity` returns the same list as JSON. It accepts `limit` (1 to 100, default 50), `before` (the `before` value from the last page, which is `null` when there are no more entries), and `kind` (`action` or `approval`).

**Review my work.** In a bot's panel, **Review my work** asks the bot's own model to look over its recent activity (the last 60 entries), the reasons you gave when you denied requests, and its last 15 finished jobs, and to suggest at most 3 changes. What it reads came from tools, web pages and other people, so it is sent marked as untrusted data, and the model is given no tools. Each suggestion is a card with the reason. One may change the bot's instructions, shown as a diff with `-` and `+` lines, and the others are routine ideas as text only (a routine is made on its own page, so accepting one creates nothing). **Accept** writes the new instructions, unless you changed them some other way since, in which case it is refused. **Edit** lets you rewrite a waiting card first, and **Reject** drops it. Nothing changes without Accept, and the bot has no tool that writes its own instructions or touches these cards. New reviews wait until the cards you have are answered. Cards are saved, so a reload keeps them. It works for OpenRouter bots only, because a Claude or Codex run has its own tools. The calls are `GET /api/bots/<bot id>/proposals`, `POST /api/bots/<bot id>/review`, `PATCH /api/proposals/<id>` with `{"text": "..."}`, and `POST /api/proposals/<id>/accept` or `/reject`. Each review is one model call, and its cost is recorded against the bot like a chat reply.

**Questions and notifications.** A bot can stop mid-run, ask you a question with a few options, and continue with the one you pick. Answer from the chat page. A question only takes an answer while the bot is still waiting. The bot list on the chat page counts what needs you (approvals, questions), recently finished jobs and recent failures on each bot's row, and the browser tab title shows the total, like "(2) Deorbital". Opening a bot clears its finished jobs and failures from the count. Question asking works with OpenRouter bots. The CLI providers run their own tools.

**Handoffs.** A bot can pass a small task to another of your bots. `delegate` starts the helper and returns a job id at once, so the bot keeps working and can start more helpers, which run at the same time when they are different bots. `job_status` shows a job's state and its result or error, and `job_cancel` stops it and anything it handed on. When a job ends, the asking bot's chat gets a message with the result, queued like a woken run, so the bot answers it as soon as it is free. The bot that asked stays the owner of the task. The helper starts clean: it gets its own instructions and the task, not your chat, and only its summary (at most 2,000 characters) goes back. A helper may hand a part on to a helper of its own, and it gets no MCP tools. Chains stop at `DEORBITAL_DELEGATE_MAX_DEPTH` levels, a bot may have `DEORBITAL_DELEGATE_MAX_PARALLEL` tasks unfinished, and the helpers one turn starts stop together when they have spent `DEORBITAL_DELEGATE_BUDGET_USD` or `DEORBITAL_DELEGATE_BUDGET_TOKENS`. A task past a cap is refused with the reason. A helper that is not told in a chat reads its own helper's job with `job_status`. Its HTTP calls reach only public addresses, so it cannot reach Deorbital's own API to create a schedule. A busy helper finishes its current job first, and if it is still busy after 10 minutes the handoff gives up and tells the asking bot. Every tool call the helper makes waits for your approval, and its cost is recorded against the helper. The helper's run has no chat, so its approval cards show on the helper's page and count on its row. The task shows up as a job in the helper's queue. Handoffs work with OpenRouter bots, because the CLI providers run their own tools.

**Reliability.** Jobs are saved to disk and survive restarts: a job cut off by a restart runs again. An approval still waiting at a restart is closed as unanswered, and a task handed to a helper fails as "interrupted by restart", and the bot that asked is sent that. Failures are counted on the bot's row in the chat page, and each has the bot and the reason in `GET /api/notifications`: a failed job (scheduled, woken, watched, triggered or handed over), a model call that failed, and a watch that turned itself off. A failure inside a job shows once, as the failed job. A model call the fallback model saved still shows, and says so. API keys are hidden from the reason. Set a fallback model in Settings under **Fallback model**. When a bot's own provider runs out of retries or refuses its key, the bot tries its backup model and then that model instead, with the whole conversation so far. One kind of run never falls back: an OpenRouter bot's run that asks before every tool, when the fallback is a Claude or Codex model.

**Users.** Every record has an owner, so the design supports several users. v1 ships for one.

**Sidebar width.** On a window 720 pixels wide or more, drag the right edge of the bot list to make it narrower or wider, between 240 and 480 pixels. The edge is also a keyboard control: focus it, then use the left and right arrow keys (16 pixels a press, 64 with Shift), Home and End. The button at the top left of the list, or Enter on the edge, folds it to a narrow strip that shows only each bot's mark. Hover a mark, or Tab to it, to see the bot's name. Search, New bot, Settings and the unread counts stay in the strip, and clicking a mark opens that bot. Press the button again to bring back the last width. The browser remembers the width and whether the list is folded. Under 720 pixels the list is the slide-out drawer, which keeps its own width.

**Stack.** TypeScript end to end, in one repository, with a web app, an API server, and a SQLite database.

v1 is done when you can do all of this from a browser: create a bot, give it providers, chat with it, give it a task, watch it work, approve what is risky, and see what it did. Chatting, approving, handoffs, scheduled runs and seeing what a bot did work today. Giving a bot a one-off task to run later has no page yet.

## Schedules (v2)

A schedule is a five-field cron time (`minute hour day-of-month month day-of-week`) and a prompt, kept for one bot. Open a bot's panel and pick **Routines** in the **Does** group to add, pause, resume and delete schedules, watches and GitHub triggers on one page. The schedule picker offers every day, every weekday, every week on a day, and every few hours, shows the next three runs in your browser's time zone, and keeps the raw cron under **Advanced**. The same calls are in the API. `POST /api/bots/<bot id>/schedules` adds one (`cron` and `prompt`), `GET /api/bots/<bot id>/schedules` lists a bot's, and `GET /api/schedules` lists every schedule on every bot. Schedules saved earlier keep running. Each time a schedule comes due, the prompt goes into that bot's queue as a job, and the bot runs it when it is free, one job at a time. A chat you start is not part of that line.

- `0 9 * * 1-5` is 9:00 every weekday. `*/15 * * * *` is every 15 minutes.
- Fields take `*`, numbers, ranges (`1-5`), steps (`*/5`, `10-30/5`) and comma lists. Day names such as `mon` are not supported. Sunday is `0` or `7`.
- Times are read in the computer's time zone, and the list the API returns names it.
- A schedule that came due while Deorbital was off adds one job when it starts, not one per missed time.
- `PATCH /api/schedules/<id>` with `{"enabled": true}` or `false` turns a schedule on or off, and `DELETE /api/schedules/<id>` removes it. Deleting it leaves runs already in the queue.
- `GET /api/schedules/next?cron=<cron>` answers with the next three times that cron would run, as UTC times, and the computer's time zone. It saves nothing. The Routines page uses it for the picker's preview.
- Making, pausing, resuming and deleting a schedule, a watch or a trigger works only from Deorbital's own page. The server refuses the call with `403` unless the browser marks it `Sec-Fetch-Site: same-origin`, which a bot's HTTP tool cannot send (it refuses `Sec-` and `Proxy-` headers) and a page on another site cannot fake. A script you run yourself has to send that header. Listing, running now and a trigger's signed event are not covered.

Each run gets a new chat, named after the schedule, such as "Scheduled (0 9 * * 1-5): Check the nightly build". Each finished or failed run counts on the schedule's bot row until you open that bot.

To try a schedule without waiting for its time, send `POST /api/schedules/<id>/run`. It adds one run to the bot's queue at once, the same run a due schedule adds, with the same rules and new chat. It works on a schedule that is off, and it does not change when the schedule next runs. While the bot is busy the run waits its turn. Sending it again while that run is still in line does not add a second one.

Scheduled runs follow the same defaults as a chat you start. A tool that stays in the workspace runs without asking, and a web, HTTP or MCP call waits for you. A request nobody answers within 15 minutes is denied, and the bot finishes the run without that call, so the chat still has its answer. The prompt cannot change this. The rules apply because the run came from a schedule. Bots on the Claude or Codex CLI run their own tools under the CLI's own settings, so these approvals do not apply to them, in a scheduled run or in a chat. A run cut off by a restart or a crash runs again when Deorbital starts, in the same chat, without posting the prompt twice.

## Backups (v2)

The server takes a consistent snapshot of `app.db` into `<data dir>/backups` at start if the last one is older than the interval, then on every interval. Set `DEORBITAL_BACKUP_HOURS` (default 24, `0` turns it off) and `DEORBITAL_BACKUP_KEEP` (default 7). To restore, stop the server, run `npm run restore` to list the backups newest first, then `npm run restore -- <file>` to put one back. It checks the backup before it changes anything, keeps your current `app.db` beside it under a name with the time, and refuses while the server is running.

Backups hold the database only. Copy `vault.key` and your workspaces yourself. The key is left out on purpose, because a key stored beside the data it protects protects nothing.

## Watches

A watch is for a web page or an API that has no trigger of its own. It is an address, how often to look, and a prompt, kept for one bot. The bot panel's **Routines** page makes and changes them, and so do the routes at the end of this section. Deorbital reads the page on that interval with one plain request, which makes no model call, and the bot runs the prompt only when the page's text changed. A schedule that polls a page runs the model on every tick. A watch pays for a run only when something changed.

- The page as it is when you add the watch counts as already seen. Adding a watch reads the page once and starts no run. A page that cannot be read, or that its site asks bots not to read, is not saved, and the answer says why.
- The interval is at least 5 minutes and at most a week. Each check is one request to the page (it follows up to 5 redirects within the same host), plus a read of the site's `robots.txt`, the same way the web tool reads it. You can have 10 watches in all.
- The check reads HTML as text, JSON split into lines without changing a digit, and other text as it is. It follows a redirect only within the same host. A page built by scripts that has no text without them counts as a failed check.
- The part of the address after `?` often holds a key. The API shows it, but it is left out of the run's message, the chat name and the alert. A check that takes more than 90 seconds in all counts as failed.
- A change is a difference in the page's whole text, read up to 1 MB. A watch keeps the first 6,000 characters of the text, and a run is sent at most that much, plus the lines that were added and removed (up to 5 of each, found in the first 6,000 characters and cut to 200 characters a line).
- **Must contain** is optional. With it set, a change starts a run only if the page has that text, in any letter case. A change without it is still seen, so the run starts when the text is there at a later change.
- A change starts a job in the bot's queue, in a new chat named "Watch: " and the address, the way a wake does. Every tool call in the run waits for your approval, even for a tool set to allow, because the page's text is not yours. A tool set to block is blocked. The page's text and the changed lines reach the model marked as untrusted content. A page that changes at every check starts a run at every check, so pick an interval that suits it.
- After 3 failed checks in a row the watch turns itself off, and the alert in `GET /api/notifications` says so with the reason. A good check starts the count over. Turn the watch on again with `PATCH`.
- The Claude and Codex drivers run their own tools under their own safety model, so the approval step does not reach a watch's run on those bots, as with a wake. A watch's run is meant for OpenRouter bots.
- A check can reach loopback and private addresses only when `DEORBITAL_ALLOW_PRIVATE_NETWORKS` is `1`. Otherwise the address is refused.
- A watch that came due while Deorbital was off is checked once when it starts again. You can pause or delete a watch. Deleting it leaves runs it already started.
- Watches do not buy anything and do not compare a number to a limit. A price or stock watch ends in a run that tells you, and you decide.

`GET /api/bots/<bot id>/watches` lists a bot's watches, `POST` to it adds one (`url`, `intervalMinutes`, `prompt`, and `mustContain` if wanted), `PATCH /api/watches/<id>` with `{"enabled": true}` or `false` pauses and resumes one, and `DELETE /api/watches/<id>` removes it.

## Triggers

A trigger starts a bot when something happens, instead of on a schedule. The bot panel's **Routines** page makes GitHub triggers (the event, actions, repository and pull request filters) and pauses and deletes any trigger, and so do the routes at the end of this section. To add one, name it, choose where the events come from, and set a filter and a prompt. The answer shows the trigger's address and its secret **once**, when you add it. The secret is stored encrypted with the vault key and is never shown again. If you lose it, delete the trigger and add a new one.

Each trigger has its own address, `POST /api/triggers/<trigger id>/event`. Deorbital checks the call in this order, and nothing before the signature check says anything about whether a trigger exists:

1. **The signature.** A call without a valid one gets `401`, as does a call to an address with no trigger.
2. **The GitHub headers.** A signed GitHub call without a valid `X-GitHub-Event` or `X-GitHub-Delivery`, or whose body is not a JSON object, gets `400`.
3. **A repeat.** On a GitHub trigger, a delivery id or an exact body that the trigger has seen before gets `409`. GitHub signs only the body, and the delivery id travels unsigned, so both are remembered for as long as the trigger exists. A signed-webhook call that repeats an earlier one gets `401` from the wake route's replay check.
4. **Paused or no match.** A paused trigger, or an event that does not match the filter, gets `204`. No run starts and no model is called.
5. **The limit.** A trigger starts at most the number of runs per hour you set (20 by default). A matching event over it gets `429` and is dropped. The drop shows in the bot's activity log.
6. **A run.** A match gets `202` and adds a job to the bot's queue.

**Sources**

- **GitHub webhook.** Add a webhook in the repository or organization settings. Use the trigger's address as the payload URL, `application/json` as the content type, and the secret as the secret. Deorbital verifies `X-Hub-Signature-256`, the HMAC-SHA256 of the raw body under the secret, with a constant-time comparison. The filter names an `X-GitHub-Event` type (such as `pull_request`), optionally some actions (such as `opened`, `synchronize`), one repository, and one pull request number. With no actions listed, every action matches. GitHub's `ping`, which it sends when you add a webhook, matches only a trigger whose event is `ping`, so adding the webhook to a pull request trigger starts no run. The filter's fields are `event`, `actions`, `repository` and `pullRequest`, and a field Deorbital does not know is refused instead of ignored.
- **Signed webhook.** For any other service. Sign each call exactly as for [wake on webhook](#wake-on-webhook-v3), with the trigger's secret instead of `DEORBITAL_WAKE_SECRET` and the trigger's path as the path. The timestamp and replay checks are the wake route's own. The filter has one optional field, `contains`: text the body must contain, in any letter case.

**Runs**

- A run goes the way a schedule's does. It is a job in the bot's queue with the source `trigger`, in a new chat named "Trigger: " and the trigger's name, which shows in the chat list. It waits while the bot is busy and survives a restart. A run that fails counts as a failed job on the bot's row.
- The message is your prompt, then a short summary of the event: for GitHub, the event, action, repository, sender and the pull request's number, title, author, branches and description, or the issue, comment, review or head commit. For a signed webhook, the start of the body. The summary is somebody else's text, so it reaches the model marked as untrusted content, as a web result does, and is cut to fit a message.
- Every tool call in the run waits for your approval, because the event's text is not yours. A tool with a saved block rule is blocked. This covers the tools an MCP server offers, so a bot can read the pull request through a GitHub MCP server, one approved call at a time. The Claude and Codex drivers run their own tools under their own safety model, so the approval step does not reach a run on those bots, as with a wake and a watch. An event's text can come from strangers, such as the title of a pull request on a public repository, so give triggers to OpenRouter bots. Regenerating a reply in a trigger's chat asks before every tool call, as in a woken chat.
- Deorbital must be reachable from the sender, and the host name the sender uses must be in `DEORBITAL_ALLOWED_HOSTS`. Serve it over HTTPS. A request over 256 KiB is refused with `413` before its signature is read. GitHub payloads are usually far smaller.
- Deleting a trigger makes its address answer `401` and leaves runs it already started.

`GET /api/bots/<bot id>/triggers` lists a bot's triggers. `POST` to it adds one (`name`, `source` as `github` or `webhook`, `prompt`, `filter`, and `maxRunsPerHour` if wanted) and answers with the trigger and its `secret`. `PATCH /api/triggers/<id>` with `{"enabled": true}` or `false` pauses and resumes one, and `DELETE /api/triggers/<id>` removes it.

## What is stored, for how long, and what leaves the machine

| What | Where | For how long |
|---|---|---|
| Each action a bot took on a laptop in earlier versions, the window it reached (id, title, class, program) and the approval card's details | `app.db`, in the activity log and the approvals table, not encrypted | As long as the rest of the activity log |

Laptops are gone. **Upgrading from a version that still had them permanently deletes the paired laptops, the typeable secrets and the stored screenshots from `app.db`, and this cannot be undone. Take a database backup first**: stop the server, then copy `app.db`, with any `app.db-wal` and `app.db-shm` beside it, to a safe place. The automatic snapshots may be taken after the upgrade has already run, so do not count on them. A backup taken before the upgrade still holds that data until it is rotated out, and restoring it brings the data back until the next start, which deletes it again. In versions before screenshots were encrypted they were stored unencrypted, so delete the backups taken before that.

What leaves the server: nothing about laptops. Bots no longer act on a laptop's screen and Deorbital no longer talks to laptops. Old laptop actions stay in a bot's activity, so your signed-in browser still shows their summaries, which can name a typeable secret but never its value.

## Wake on webhook (v3)

An outside system can start a bot with a signed HTTP call. It is off until you set `DEORBITAL_WAKE_SECRET` to a secret of at least 32 characters. Without it every call is refused with 503.

```
POST /api/bots/<bot id>/wake
x-deorbital-timestamp: <whole seconds since 1970>
x-deorbital-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<request path>.<raw body>" under the secret>

{"message": "what the bot should do"}
```

The server answers `202` with `{"conversationId": "..."}` at once and adds the message to the bot's queue as a job in that conversation. The bot runs it when it is free, so a woken run waits while its bot is busy with another job, and a run cut off by a restart runs again. Read the result from the conversation. A run that fails counts as a failed job on the bot's row and appears in `GET /api/notifications` with the reason.

- Every call must be signed. An unsigned, wrongly signed or misdirected call gets `401` and starts nothing. A timestamp more than five minutes off, or a signature already used since the server started, also gets `401`.
- The path is part of what is signed, so a call signed for one bot cannot be replayed against another.
- The message comes from outside, not from you, so every tool call in a woken run waits for your approval, even for a tool whose rule is `allow`. A rule of `block` still blocks. A request nobody answers in time is denied.
- While `DEORBITAL_ALLOW_PRIVATE_NETWORKS` is on, a woken run's HTTP calls still reach only public addresses. Deorbital listens on `127.0.0.1` by default, and one approved call to it could create a schedule or change a tool rule. Helpers work the same way.
- The Claude and Codex drivers run their own tools under their own safety model, so this approval step does not reach them.
- Behind a proxy or on another host name, add that name to `DEORBITAL_ALLOWED_HOSTS`.

## Export and import (v3)

There is no Settings page for this. Two routes do the work, and they need the same sign-in as the rest of the app. `GET /api/export?format=json` saves your providers (name and type only), bots, tool rules, fallback model and conversations. `GET /api/export?format=markdown` saves the same data to read. `POST /api/import` takes the JSON file.

Provider API keys and the vault key are never exported. The file names a provider but cannot hold its key, so on a new install add each OpenRouter provider in Settings with the same name, then import. Importing only adds what is missing and leaves what is already there as it is, so it is safe to run twice. Bots are matched by name, and a conversation keeps its id. Memories, schedules, watches, triggers, each bot's stored skill list and workspace files are not in the export.

The file is versioned (`"version": 1`). A newer kind of data is added as a new optional section or field without a new version. An older Deorbital ignores sections it does not know and lists them after the import, and refuses a file with a newer version.

## Skills (v3)

A skill is a reusable set of instructions a bot can load when a task calls for it. Skills live in one shared folder, `<data dir>/skills`, one folder per skill:

```
skills/
  release-notes/
    SKILL.md
```

`SKILL.md` starts with a header, then the instructions:

```
---
name: release-notes
description: Write release notes from a list of merged pull requests.
---
Group the changes by area. Lead each item with what a user can now do...
```

The `name` must match the folder name (lowercase letters, digits and hyphens, up to 64). The `description` is required, at most 500 characters. A folder that does not follow these rules, a symlink, or a `SKILL.md` over 64 KB is skipped. Changes on disk apply on the next message, with no restart.

**Load on demand.** A bot sees only the name and description of each skill in the folder. When it decides a skill fits, it calls the `use_skill` tool and gets the instructions. Nothing else from the skill is in its prompt. Skills reach bots the way tools do, so they work with OpenRouter bots. The Claude and Codex CLI drivers ignore them.

**Every bot.** The folder is shared, and every bot gets every skill in it. There is no per-bot switch.

**Review every skill before you install it.** A skill is instructions your bot will follow, and a bot with tools can act on them: a skill can tell it to fetch pages, call APIs or write files. Every bot gets every skill in the folder, so one skill reaches all your bots. Deorbital does not check what a skill says. Read the whole `SKILL.md` yourself before you put it in the folder, and do not install skills from a source you have not reviewed. Calls a skill leads a bot to make still go through your tool rules and approvals.

## MCP servers (v3.1)

A bot can use the tools of MCP (Model Context Protocol) servers. A server is either a local program that runs on this machine over stdio, or a remote server reached over Streamable HTTP. Remote servers that need a sign-in or a token are not supported yet: a remote entry has a URL and nothing else.

List the servers in `<data dir>/mcp.json`:

```json
{
  "servers": [
    { "name": "notes", "command": "node", "args": ["/path/to/server.js"] },
    { "name": "docs", "url": "https://mcp.example.com/mcp" }
  ]
}
```

`name` is 1 to 24 lowercase letters, digits or hyphens. A local entry has `command` and optional `args`. A remote entry has `url`, which must start with `http://` or `https://` and carry no username or password. Deorbital starts each local server when it starts and stops it on exit, and connects to each remote server at start. A server that fails to start or connect is logged and skipped. A malformed `mcp.json`, or a local entry with any field besides `name`, `command` and `args`, or a remote entry with any field besides `name` and `url`, stops Deorbital from starting. Tools are listed once at start, so restart to pick up changes. Each tool reaches the model as `mcp_<server>_<tool>`.

**Servers you add while Deorbital runs.** A remote server can also be added without a restart, and without editing `mcp.json`: `POST /api/mcp-servers` with `{ "name": "docs", "url": "https://mcp.example.com/mcp" }` saves it and connects it at once. `GET /api/mcp-servers` lists yours with their state (`connected`, `needs-sign-in` when the server answers HTTP 401, or `failed` with the reason), and `DELETE /api/mcp-servers/<id>` removes one and takes its tools away at once. These servers belong to you: only your bots are offered their tools, and they connect again when Deorbital starts. A server that is down is saved and reported, and the others carry on. The name cannot be one in `mcp.json`. When you hold a sign-in for one of your servers, its access token goes only with requests for that server's own URL, never to a server in `mcp.json` or any other address. A token that runs out is renewed at the server's own token endpoint; if the server refuses the renewal, the stored sign-in is deleted and the server shows `needs-sign-in`, and the bot's call fails with a short message that holds no token. If the sign-in server is down, the stored sign-in stays as it was and a later call tries again. `POST /api/mcp-servers/<id>/disconnect` deletes your stored sign-in for a server (its tokens and client id) and connects it again without one; removing a server deletes its sign-in too. Signing in to a server that needs it is below; a Settings page for this list comes in a later change.

**Signing in to a remote server.** A server that asks for a sign-in can be signed in to from your browser: `POST /api/mcp/sign-in` with `{ "serverUrl": "https://mcp.example.com/mcp" }` returns the address to open, and the server sends your browser back to `/api/mcp/sign-in/callback`, which finishes it. Deorbital finds the server's sign-in details, registers itself as a public client or uses a `clientId` you give (some servers need one), with a `clientSecret` beside it when the server gave you one, and signs in with PKCE (S256), a one-time `state` and the server's address as the resource, so the token is for that server and no other. Both calls need your own signed-in session: a bot, a woken run or a page on another site cannot start or finish one. A pending sign-in lasts 10 minutes and is lost on a restart. A cancelled, expired or failed sign-in stores nothing. The token is stored encrypted in the vault and never shown. So is a client secret you type: it is sealed to you and that server, sent only to the server's own token endpoint when a sign-in finishes or renews, and no page or call returns it. It is sent, renewed and deleted as described above. In Settings → MCP servers, Connect on a saved server does all of this for you: the callback sends your browser back to that section, connects the server again with no restart, and the row says how the sign-in ended (read once from `GET /api/mcp/sign-in/result`). Disconnect on a connected server deletes its stored sign-in.

**Marketplace.** The store button beside **Deorbital** at the bottom of the bot list opens `/marketplace`. One search box finds apps, the skills in your skills folder and your bots. Google Calendar is the one app that connects today: **Connect** saves Google's server (`https://calendarmcp.googleapis.com/mcp/v1`) as one of yours and starts the sign-in above, and opens Google's sign-in in your own browser (in the desktop window, in your default browser through `xdg-open`, never inside the window). The Marketplace page stays where it is and waits up to ten minutes, with Cancel, a button to open the sign-in page again, and Retry. Google cannot register Deorbital, so Deorbital signs in with its own OAuth client of type Desktop app, which the operator sets with `DEORBITAL_GOOGLE_CLIENT_ID` and `DEORBITAL_GOOGLE_CLIENT_SECRET` (a Desktop client's "secret" is not confidential, by Google's own rules; it is read from the environment and never stored). Google then sends your browser back to a one-shot listener on `127.0.0.1` on the machine that runs Deorbital, which lasts until the sign-in ends or ten minutes pass. If your browser is on another computer, it shows a page that cannot be reached; copy its address and paste it into the box under "The browser is on another computer" on the app's page. With those two variables unset, Connect says no sign-in app is set up and opens **Advanced**, where you can use the client ID and client secret of an OAuth client of type Web application from your own Google Cloud project, with the redirect address the page shows. Google's sign-in is asked for offline access, so it comes with a refresh token and lasts past its first hour. App logos are in `src/web/logos/`, with where each came from. Google lists its tools to anyone and asks for a sign-in only when one is called, so `GET /api/mcp-servers` says `signedIn` for each server, and the Marketplace calls Google Calendar connected only once a sign-in is stored. The other apps are placeholders marked Soon. **Add custom** saves any remote server by name and address, as `POST /api/mcp-servers` does. `GET /api/skills` lists the skills folder by name and description.

**Granting.** Every bot is offered every connected server's tools, except a helper running a handed-off task, and a bot whose **Tools** page has MCP servers switched off.

**Approvals.** MCP calls are treated as irreversible, because Deorbital cannot see what a server does. Each call waits for you and shows the server, the tool and the arguments. One rule covers all MCP tools, and a saved `block` rule for it stops every call. A chat or a scheduled run asks first. Woken runs ask too, as for other tools. A bot running as another bot's helper (see Handoffs) is not offered MCP tools.

**Remote servers.** Deorbital sends no headers, tokens or cookies of its own to a remote server. It sends the URL exactly as you wrote it, query string included, and `mcp.json` is plain text, so keep secrets out of the URL until sign-in is supported. Each request goes only to public addresses, with the same checks as the web and HTTP tools, and a redirect is an error, not followed. A URL on a loopback or private address is refused unless `DEORBITAL_ALLOW_PRIVATE_NETWORKS` is `1`. Only Streamable HTTP is supported, not the older SSE transport. Calls to a remote server are irreversible and wait for your approval like any other MCP call, and what it returns is marked untrusted.

**What a local server gets.** Only `PATH`, `HOME`, `LANG`, `TMPDIR` and `SYSTEMROOT` from Deorbital's environment, no Deorbital keys or tokens, and the config has no `env` field. Review a server before you add it, since it runs as you. Everything a server returns reaches the model marked as untrusted content. Like the other tool loop features, MCP works with OpenRouter bots; the Claude and Codex CLI drivers ignore it.

## Chat search (v3)

The search button at the top of the sidebar, or Ctrl+K (Cmd+K on a Mac), opens a search over the text of every chat, across all bots. Every word you type must appear, and the last word matches as a prefix. Picking a result opens that chat and highlights the matching message. The index is a SQLite FTS5 table kept current by triggers, and `GET /api/search?q=...` serves it. If it ever looks wrong, run `npm run reindex` (same `DEORBITAL_DATA_DIR` as the server) to rebuild it from the stored messages.

## Usage records (v3)

Every answered message records the tokens and cost its provider reported, in the `usage` table of `app.db`. OpenRouter and the Claude CLI report both. The Codex CLI reports neither, so its runs are recorded with no cost. No page shows these records yet, and there is no daily spend cap.

## Chat attachments (v3)

Use the paperclip button (**Attach files**) next to the message box to attach files to a message. You can also paste into the message box: a screenshot attaches as `image.png`, and a file copied in your file manager attaches as itself. Cells copied from a spreadsheet or a word processor still paste as text. The desktop shell's webview attaches a pasted screenshot but not a file copied in the file manager; use the paperclip for those. Each file is saved in the bot's workspace under `attachments/<id>/`, without the execute bit, and is never run. The message tells the bot the path, so its file tools can read it, and the transcript lists the files. Any type of file works. Each file uploads on its own as it is picked, with progress on its chip, and is written to disk as it arrives, so a large file is never held in memory. Defaults: up to 5 files of 100 MB each. A file over the size limit is refused before it uploads. Set `DEORBITAL_ATTACHMENT_MAX_FILES` and `DEORBITAL_ATTACHMENT_MAX_MB` to change them. Files stay on disk when a message or chat is deleted.

## Speak a message

Download a speech model in **Settings > Transcription**, then click the microphone beside the message box and talk. A small bar shows the time and a waveform, with an X (or **Esc**) to throw the recording away and a check (or **Enter**) to finish. Press the check and the words are added after what you typed, in the message box. Nothing is sent until you press Send.

The page records from your microphone and keeps it in memory only, 30 minutes at most, and sends it to your own Deorbital server as one 16 kHz mono WAV (`POST /api/transcribe`, behind the same sign-in and origin checks as every other `/api` call). The server cuts it at pauses with Silero VAD, writes out each piece with the model you picked using the speech runtime on this machine, and answers with the text. One recording runs at a time and a run has a time limit. The audio sits in a private temporary file only while the runtime reads it, and the file is deleted whether the run works or fails. Audio is never stored and never leaves the machine.

A browser only lets a page use the microphone on `localhost` or over https, so on a phone reaching Deorbital over plain `http://` the button is turned off. With no model downloaded, the button opens a note that leads to Settings. The desktop window does not allow the microphone yet.

## What Deorbital does not do

- A shell tool. None of Deorbital's own tools runs commands. A bot on the Claude or Codex CLI can run whatever that tool's own settings allow, and an MCP server can offer anything its program can do.
- Accounts for more than one person. It is built for one person on their own machine, with one password. See [Sign-in](#sign-in).

A hosted version of Deorbital is possible later. For now it is self-hosted only.
