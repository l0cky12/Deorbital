# Deorbital

Deorbital is a self-hosted, web-first personal agent app. You run it on your own machine and open it in a browser. There you create bots that chat with you and, on a schedule, keep working while you are away. The code is public on GitHub.

![A first run on an empty data folder: set a password, add a provider, create a bot and send the first message](docs/media/first-run.gif)

*A first run on an empty data folder, 21 seconds. The model replies in this clip and in every capture below come from a stand-in for the provider, so no real key or model is involved. [How the media was made](docs/media/README.md).*

## Status

Deorbital runs. You can start it, sign in, add a provider, create bots, chat with them and attach files, run them on a schedule, when a web page changes, or when a webhook or GitHub event arrives, give them skills and MCP tools, hand tasks between bots, let a bot use a paired Linux or Windows laptop, and approve or deny what a bot wants to do. The [Self-host quickstart](#self-host-quickstart) gets you there in a few minutes.

The original v1 plan is in the [roadmap issue](https://github.com/l0cky12/Deorbital/issues/2), which is now closed. Open work is in the [issue list](https://github.com/l0cky12/Deorbital/issues).

On a Wayland desktop, [`desktop/`](desktop/README.md) opens Deorbital in its own window, with a launcher entry, instead of a browser tab.

## How Deorbital works

You make **bots** and talk to them in a **chat**. A bot is a saved assistant: a name, instructions, a model from one of your providers, and its own workspace folder. Every bot gets every tool and every skill, except the laptop tool, which stays off until you switch it on. A provider is where the models come from: an OpenRouter key, or the Claude or Codex command-line tool already signed in on your machine. Bots can also work while you are away. They run on a **schedule**, when a **watched** web page changes, or when another bot **hands** them a task. When a bot wants to do something risky, it stops and asks you. That is an **approval**.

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

- **Bots.** You create them on the chat page with the **Add a bot** button, and change them in its **Bot** panel. Every bot gets every tool except **Use a laptop's screen**, which stays off until you switch it on, and every skill in the skills folder. See [How a bot works](#how-a-bot-works).
- **Chat.** Pick a bot on the chat page and write. A message you send runs at once, and the reply streams in. Chats are saved, and Ctrl+K searches all of them.
- **Tools and approvals.** Tools are what let a bot do things: search and browse the web, make HTTP requests, read and write files in its workspace, keep notes, ask you a question, hand a task to another bot, use MCP servers, and use a paired laptop's screen. Web, HTTP, MCP and laptop actions wait for you, and the local tools run without asking. When a tool waits, the chat shows a card with **Approve** and **Deny**. A request nobody answers in 15 minutes is denied, and the bot carries on without that call. See [Approvals](#what-v1-includes).
- **Runs you did not start.** A webhook wake, a trigger, a watch and a helper bot all start runs from text you did not write. These runs ask before every tool call, even for a tool set to allow. A tool set to block stays blocked everywhere.
- **Schedules.** A schedule is a prompt and a time in cron form. When it comes due, the prompt goes into the bot's queue as a job, and the bot runs it in a new chat when it is free. See [Schedules](#schedules-v2).
- **Watches.** A watch reads a web page every few minutes without calling a model. The bot runs only when the page's text changed, so you pay for a run only when there is news. See [Watches](#watches).
- **Handoffs.** A bot can pass one small task to another of your bots and read back a short summary. The helper starts clean, with its own instructions and the task, and it asks you before every tool call. See [Handoffs](#what-v1-includes).
- **Other ways in.** A signed web call can wake a bot, and a trigger can start one when a GitHub event arrives. See [Wake on webhook](#wake-on-webhook-v3) and [Triggers](#triggers).
- **What you see.** A bot that needs you, has a finished job or has a failure shows a count on its row, and the browser tab title adds the total. Each bot has an activity log. The Usage page shows spend and sets daily caps.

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
| <img src="docs/media/create-bot.png" alt="The chat page's New bot dialog filled in: name, instructions, provider, model" width="440"> | <img src="docs/media/first-message.png" alt="A chat with a bot, answered by the echoing stand-in provider" width="440"> |
| A name, instructions, a provider and a model. The laptop tool starts off. | The stand-in provider echoes the message back. |

| A chat | An approval prompt |
| --- | --- |
| <img src="docs/media/chat.png" alt="A chat with two scripted replies" width="440"> | <img src="docs/media/approval.png" alt="An approval card: Checker is waiting for your approval to use http_request, GET http://127.0.0.1:4600/status, with Approve and Deny" width="440"> |
| Replies stream in as the model writes them. | The card names the tool and the exact call. |

| Devices: pairing a laptop | Devices: a paired laptop |
| --- | --- |
| <img src="docs/media/devices-pair.png" alt="Settings, Devices, showing a one-time pairing code to enter on the laptop" width="440"> | <img src="docs/media/devices.png" alt="Settings, Devices, listing one connected laptop with Check, Rename and Revoke, and a Stop everything button" width="440"> |
| Press **Pair a laptop** and enter the code in the laptop client. | The laptop here is a stand-in that answers on the real link, not a real client. |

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
   - **Claude CLI** or **Codex CLI**: install the tool and sign in to it first. Deorbital runs `claude` or `codex` from your `PATH` and uses that login. Set `DEORBITAL_CLAUDE_COMMAND` or `DEORBITAL_CODEX_COMMAND` to use another command.
   - **No key yet?** See [Try it with no API key](#try-it-with-no-api-key).
4. **Create a bot** on the chat page with the **Add a bot** button: a name, instructions, a provider and model. A new bot gets every tool except **Use a laptop's screen**, which stays off until you switch it on in its **Bot** panel, and every skill in the skills folder.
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
| `app.db` | Bots, chats, settings, memories, schedules, usage, the hash of your password, the sign-in sessions, and a paired laptop's [screenshots and secrets](#what-is-stored-for-how-long-and-what-leaves-the-machine). |
| `vault.key` | The key that encrypts provider API keys, laptop screenshots and the secrets a bot can type. Not part of any backup or export. |
| `backups/` | Snapshots of `app.db`. |
| `workspaces/` | One folder per bot, for its files. |
| `skills/` | Your [skills](#skills-v3). |
| `mcp.json` | Your [MCP servers](#mcp-servers-v31). Create it yourself. |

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
| `DEORBITAL_SCREENSHOT_DAYS` | `7` | Days a laptop's screenshots are kept. See [what is stored](#what-is-stored-for-how-long-and-what-leaves-the-machine). |
| `DEORBITAL_ATTACHMENT_MAX_FILES`, `DEORBITAL_ATTACHMENT_MAX_MB`, `DEORBITAL_ATTACHMENT_TYPES` | `5`, `5`, a built-in list | Limits on [chat attachments](#chat-attachments-v3). The size is at most 100 MB, and `0` files turns attachments off. Types are comma-separated file extensions, such as `pdf,png`. |
| `DEORBITAL_ALLOW_PRIVATE_NETWORKS` | off | Set to `1` to let the web and HTTP tools, watches, and remote MCP servers reach loopback and private addresses. Woken runs and helpers still reach only public addresses with the HTTP tool. |
| `DEORBITAL_PUBLIC_URL` | the address of the request | The address your browser reaches Deorbital at, such as `https://deorbital.example.com`. Signing in to a remote MCP server sends your browser back to `<this address>/api/mcp/sign-in/callback`. Set it behind a proxy or on HTTPS. Only the scheme, host and port are used. |
| `DEORBITAL_SEARCH_URL` | built in | A SearXNG-compatible search address, such as `https://searx.example/search`, used in place of the built-in DuckDuckGo search. |
| `DEORBITAL_OPENROUTER_URL` | OpenRouter | Base URL for OpenRouter calls. The [stand-in provider](#try-it-with-no-api-key) uses it. |
| `DEORBITAL_RELEASES_URL` | the project's releases | Where Settings looks for a newer release, for the "New version available" link. |
| `DEORBITAL_CLAUDE_COMMAND`, `DEORBITAL_CODEX_COMMAND` | `claude`, `codex` | The command for each CLI provider. |

The laptop client reads one more, `DEORBITAL_CLIENT_HOME`. See [The laptop client](#the-laptop-client).

**Working on Deorbital.** Run `npm install` once, then `npm test` and `npm run typecheck`.

## Sign-in

Deorbital is for one person, and only that person can use the page and its API. A request without a session gets a `401`, and a browser goes to the sign-in page. The routes that need no session are listed at the end of this section.

- **First start.** With no password set, the terminal prints a setup code. The sign-in page asks for it and for a new password, so a stranger who reaches the port first cannot claim the app. The code is kept in memory only and stops working once a password is set.
- **The password** is 12 to 128 characters. Only an scrypt hash of it is kept, in `app.db`.
- **Sessions.** Signing in keeps this browser signed in for 30 days. The cookie cannot be read by the page's scripts, is not sent from other sites, and is marked `Secure` when the request came over HTTPS. Sign out, or sign out of all devices, in Settings under **Account**.
- **Wrong passwords.** After each wrong password or setup code in a row, the address must wait before the next try: 1 second, then 2, 4, and so on, up to 15 minutes. A right password clears the wait.
- **Forgot the password?** On the machine that runs Deorbital, run `npm run reset-password` (same `DEORBITAL_DATA_DIR` as the server). It asks for the new password twice, sets it and signs out every browser. It can also set the first password in place of the setup code, once Deorbital has started at least once so that `app.db` exists. It works while the server runs, and the setup code then stops working. Nothing is sent anywhere.
- **Turning sign-in off.** Set `DEORBITAL_NO_SIGN_IN=1` to skip sign-in. Deorbital refuses to start with it unless `HOST` is `127.0.0.1` or `::1`. Then every program and every user account on this machine that can open the port acts as you: it can chat with your bots, spend your provider credits and approve what they ask to do. Sign-in is on unless you set this.
- **Behind a proxy.** A proxy on the same machine still reaches Deorbital, so leave sign-in on even when Deorbital listens on `127.0.0.1`. Add the proxy's host name to `DEORBITAL_ALLOWED_HOSTS`, and have it send `X-Forwarded-Proto: https` so the cookie is marked `Secure`. The wrong-password wait counts per connecting address, so behind a proxy every visitor shares one count. For anything beyond your own machine, serve it over HTTPS and have the proxy set `X-Forwarded-Proto` to the real scheme (overwriting any value the client sent): over plain HTTP the setup code, your password and the session cookie cross the network in clear text. Browsers send a cookie to every port on the same host name, so run nothing you do not trust on another port of the host name you use for Deorbital.
- **Backups and exports.** A backup of `app.db` holds the password hash, the sessions and the paired laptops. Restoring one brings back the password you had then, signs every browser out, and revokes every laptop, so each one pairs again. An export holds none of these, and no provider keys.
- The [wake route](#wake-on-webhook-v3) and each [trigger's event address](#triggers) need no session. They check their own signatures. A laptop's [pairing claim](#pairing-a-laptop) needs no session either, and checks its one-time code instead. A paired laptop's [link](#the-link-to-a-laptop) needs none, and checks the laptop's own signature on every request.

## How a bot works

A bot is a persistent agent. Each bot has:

- A name.
- Instructions.
- A provider and a model, picked from a central provider vault.
- Every tool except the laptop tool, which you switch on per bot, and every skill.
- Its own workspace folder.
- A task queue.

You chat with a bot, and a message you send runs at once. Each bot also has a task queue, for work that waits while the bot is busy or the machine is off. Schedules, watches, triggers, webhook wakes and handoffs put jobs in it (see [Schedules](#schedules-v2), [Watches](#watches), [Triggers](#triggers) and [Wake on webhook](#wake-on-webhook-v3)), and the bot runs them one at a time. A chat you start is not part of that line. A bot can give a small task to another of your bots (see Handoffs below).

The vault holds your provider credentials and injects them for the bot, so a secret never appears in a prompt. You can switch a bot to a different model.

## What v1 includes

**Providers.** OpenRouter (with an API key), Claude CLI, and Codex CLI. The two CLIs run as provider drivers and keep their own safety model, except on a run with the computer tool, where Deorbital locks their tools away.

**Tools.** A bot can search and browse the web, make HTTP and API calls, read and write files in its own workspace, save notes (Memory), ask you questions, hand tasks to other bots, use the tools of MCP servers, and use a paired laptop's screen. Every bot gets all of them except the laptop's screen, which stays off until you switch it on in the bot's **Bot** panel. Skills come on top of these (see [Skills](#skills-v3)).

**Memory.** A bot can save short notes (at most 500 characters each, 20,000 per bot) and look them up in later chats. Nothing is loaded into a chat until the bot asks. Settings has no page for notes right now. `GET /api/bots/<bot id>/memories` lists a bot's notes, `PATCH /api/memories/<id>` with `{"content": "..."}` edits one, and `DELETE /api/memories/<id>` forgets one. A checkbox on the Chat page turns memory off for one conversation.

**Untrusted content.** What the web, search and HTTP tools return, what MCP servers return, and the page text a watch starts a run with, reaches the model marked as untrusted content, with a notice to treat it as data and not as instructions.

**Approvals.** Each tool follows its default. Web, HTTP, MCP and laptop actions wait for your approval, and workspace files, memory, questions and handoffs run without asking. If nobody answers within 15 minutes, the action is denied. A chat you start and a scheduled run follow these defaults. A woken run, a run a trigger or a watch started, and a bot working as another bot's helper ask you before every tool call, because you did not write their message. The approval card offers Approve and Deny. Settings has no page for tool rules. A rule saved by an earlier version still applies, and one set to block still blocks the tool in every run, but the app no longer shows or changes it.

**Activity log.** To see what a bot did, open its "…" menu in the sidebar and pick **Activity**. The dialog is titled **What Scout did** (for a bot named Scout). The list shows every call to Deorbital's tools, newest first: when it happened, which tool, how it ended (ran, failed, blocked by your rule, denied, or nobody answered), and what the bot asked to do, in the same words as an approval request. Approval requests are in the list too, with your answer or a note that nobody answered in time, and **Approvals** shows only those. A webhook wake and each trigger run, and each event a trigger dropped over its hourly limit, also have an entry. Claude and Codex bots run their own tools, so their calls are not in the list. The log keeps only that summary and never a tool's result. For the web, HTTP and file tools the summary leaves out header values, request bodies and file contents. An MCP tool's summary includes its arguments, up to 400 characters. If a summary is longer than 280 characters, the page cuts it and shows a **Shortened here. Show the rest** button that opens the rest. Some tools shorten what they record, such as a long memory note or MCP arguments. These entries end with the full length in characters. Older entries load 50 at a time. `GET /api/bots/<bot id>/activity` returns the same list as JSON. It accepts `limit` (1 to 100, default 50), `before` (the `before` value from the last page, which is `null` when there are no more entries), and `kind` (`action` or `approval`).

**Questions and notifications.** A bot can stop mid-run, ask you a question with a few options, and continue with the one you pick. Answer from the chat page. A question only takes an answer while the bot is still waiting. The bot list on the chat page counts what needs you (approvals, questions), recently finished jobs and recent failures on each bot's row, and the browser tab title shows the total, like "(2) Deorbital". Opening a bot clears its finished jobs and failures from the count. Question asking works with OpenRouter bots. The CLI providers run their own tools.

**Handoffs.** A bot can pass one small task to another of your bots and read back a short summary. The bot that asked stays the owner of the task. The helper starts clean: it gets its own instructions and the task, not your chat, and only its summary (at most 2,000 characters) goes back. A helper cannot hand the task on, and it gets no MCP tools and no laptop. Its HTTP calls reach only public addresses, so it cannot reach Deorbital's own API to create a schedule. A busy helper finishes its current job first, and if it is still busy after 10 minutes the handoff gives up and tells the asking bot. Every tool call the helper makes waits for your approval, and its cost counts against its own daily cap. The helper's run has no chat, so its approval cards show on the helper's page and count on its row. The task shows up as a job in the helper's queue. Handoffs work with OpenRouter bots, because the CLI providers run their own tools.

**Reliability.** Jobs are saved to disk and survive restarts: a job cut off by a restart runs again. An approval still waiting at a restart is closed as unanswered, and a task handed to a helper is cancelled. Failures are counted on the bot's row in the chat page, and each has the bot and the reason in `GET /api/notifications`: a failed job (scheduled, woken, watched, triggered or handed over), a model call that failed, a bot that reached its daily cap, and a watch that turned itself off. A failure inside a job shows once, as the failed job. A model call the fallback model saved still shows, and says so. API keys are hidden from the reason. Set a fallback model in Settings under **Fallback model**. When a bot's own provider runs out of retries, the bot tries that model instead. Two runs never fall back: a run that uses a laptop's screen, and an OpenRouter bot's run that asks before every tool when the fallback is a Claude or Codex model.

**Users.** Every record has an owner, so the design supports several users. v1 ships for one.

**Stack.** TypeScript end to end, in one repository, with a web app, an API server, and a SQLite database.

v1 is done when you can do all of this from a browser: create a bot, give it providers, chat with it, give it a task, watch it work, approve what is risky, and see what it did. Chatting, approving, handoffs, scheduled runs and seeing what a bot did work today. Giving a bot a one-off task to run later has no page yet.

## Schedules (v2)

A schedule is a five-field cron time (`minute hour day-of-month month day-of-week`) and a prompt, kept for one bot. Settings has no page for schedules right now, so the API makes and changes them. `POST /api/bots/<bot id>/schedules` adds one (`cron` and `prompt`), `GET /api/bots/<bot id>/schedules` lists a bot's, and `GET /api/schedules` lists every schedule on every bot. Schedules saved earlier keep running. Each time a schedule comes due, the prompt goes into that bot's queue as a job, and the bot runs it when it is free, one job at a time. A chat you start is not part of that line.

- `0 9 * * 1-5` is 9:00 every weekday. `*/15 * * * *` is every 15 minutes.
- Fields take `*`, numbers, ranges (`1-5`), steps (`*/5`, `10-30/5`) and comma lists. Day names such as `mon` are not supported. Sunday is `0` or `7`.
- Times are read in the computer's time zone, and the list the API returns names it.
- A schedule that came due while Deorbital was off adds one job when it starts, not one per missed time.
- `PATCH /api/schedules/<id>` with `{"enabled": true}` or `false` turns a schedule on or off, and `DELETE /api/schedules/<id>` removes it. Deleting it leaves runs already in the queue.

Each run gets a new chat, named after the schedule, such as "Scheduled (0 9 * * 1-5): Check the nightly build". Each finished or failed run counts on the schedule's bot row until you open that bot.

To try a schedule without waiting for its time, send `POST /api/schedules/<id>/run`. It adds one run to the bot's queue at once, the same run a due schedule adds, with the same rules, spend cap and new chat. It works on a schedule that is off, and it does not change when the schedule next runs. While the bot is busy the run waits its turn. Sending it again while that run is still in line does not add a second one.

Scheduled runs follow the same defaults as a chat you start. A tool that stays in the workspace runs without asking, and a web, HTTP, MCP or laptop action waits for you. A request nobody answers within 15 minutes is denied, and the bot finishes the run without that call, so the chat still has its answer. The prompt cannot change this. The rules apply because the run came from a schedule. Bots on the Claude or Codex CLI run their own tools under the CLI's own settings, so these approvals do not apply to them, in a scheduled run or in a chat. The bot's daily spend cap applies, and a bot over its cap does not run: the job fails with the reason. A run cut off by a restart or a crash runs again when Deorbital starts, in the same chat, without posting the prompt twice.

## Backups (v2)

The server takes a consistent snapshot of `app.db` into `<data dir>/backups` at start if the last one is older than the interval, then on every interval. Set `DEORBITAL_BACKUP_HOURS` (default 24, `0` turns it off) and `DEORBITAL_BACKUP_KEEP` (default 7). To restore, stop the server, run `npm run restore` to list the backups newest first, then `npm run restore -- <file>` to put one back. It checks the backup before it changes anything, keeps your current `app.db` beside it under a name with the time, and refuses while the server is running.

Backups hold the database only. Copy `vault.key` and your workspaces yourself. The key is left out on purpose, because a key stored beside the data it protects protects nothing.

## Watches

A watch is for a web page or an API that has no trigger of its own. It is an address, how often to look, and a prompt, kept for one bot. Settings has no page for watches right now, so the API makes and changes them (see the routes at the end of this section). Watches saved earlier keep running. Deorbital reads the page on that interval with one plain request, which makes no model call, and the bot runs the prompt only when the page's text changed. A schedule that polls a page runs the model on every tick. A watch pays for a run only when something changed.

- The page as it is when you add the watch counts as already seen. Adding a watch reads the page once and starts no run. A page that cannot be read, or that its site asks bots not to read, is not saved, and the answer says why.
- The interval is at least 5 minutes and at most a week. Each check is one request to the page (it follows up to 5 redirects within the same host), plus a read of the site's `robots.txt`, the same way the web tool reads it. You can have 10 watches in all.
- The check reads HTML as text, JSON split into lines without changing a digit, and other text as it is. It follows a redirect only within the same host. A page built by scripts that has no text without them counts as a failed check.
- The part of the address after `?` often holds a key. The API shows it, but it is left out of the run's message, the chat name and the alert. A check that takes more than 90 seconds in all counts as failed.
- A change is a difference in the page's whole text, read up to 1 MB. A watch keeps the first 6,000 characters of the text, and a run is sent at most that much, plus the lines that were added and removed (up to 5 of each, found in the first 6,000 characters and cut to 200 characters a line).
- **Must contain** is optional. With it set, a change starts a run only if the page has that text, in any letter case. A change without it is still seen, so the run starts when the text is there at a later change.
- A change starts a job in the bot's queue, in a new chat named "Watch: " and the address, the way a wake does. Every tool call in the run waits for your approval, even for a tool set to allow, because the page's text is not yours. A tool set to block is blocked. The page's text and the changed lines reach the model marked as untrusted content. A page that changes at every check starts a run at every check, so pick an interval that suits it. The bot's daily spend cap still applies.
- After 3 failed checks in a row the watch turns itself off, and the alert in `GET /api/notifications` says so with the reason. A good check starts the count over. Turn the watch on again with `PATCH`.
- The Claude and Codex drivers run their own tools under their own safety model, so the approval step does not reach a watch's run on those bots, as with a wake. A watch's run is meant for OpenRouter bots.
- A check can reach loopback and private addresses only when `DEORBITAL_ALLOW_PRIVATE_NETWORKS` is `1`. Otherwise the address is refused.
- A watch that came due while Deorbital was off is checked once when it starts again. You can pause or delete a watch. Deleting it leaves runs it already started.
- Watches do not buy anything and do not compare a number to a limit. A price or stock watch ends in a run that tells you, and you decide.

`GET /api/bots/<bot id>/watches` lists a bot's watches, `POST` to it adds one (`url`, `intervalMinutes`, `prompt`, and `mustContain` if wanted), `PATCH /api/watches/<id>` with `{"enabled": true}` or `false` pauses and resumes one, and `DELETE /api/watches/<id>` removes it.

## Triggers

A trigger starts a bot when something happens, instead of on a schedule. Settings has no page for triggers right now, so the API makes and changes them (see the routes at the end of this section). Triggers saved earlier keep working. To add one, name it, choose where the events come from, and set a filter and a prompt. The answer shows the trigger's address and its secret **once**, when you add it. The secret is stored encrypted with the vault key and is never shown again. If you lose it, delete the trigger and add a new one.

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

- A run goes the way a schedule's does. It is a job in the bot's queue with the source `trigger`, in a new chat named "Trigger: " and the trigger's name, which shows in the chat list. It waits while the bot is busy and survives a restart. A run that fails counts as a failed job on the bot's row. The bot's daily spend cap still applies.
- The message is your prompt, then a short summary of the event: for GitHub, the event, action, repository, sender and the pull request's number, title, author, branches and description, or the issue, comment, review or head commit. For a signed webhook, the start of the body. The summary is somebody else's text, so it reaches the model marked as untrusted content, as a web result does, and is cut to fit a message.
- Every tool call in the run waits for your approval, because the event's text is not yours. A tool with a saved block rule is blocked. This covers the tools an MCP server offers, so a bot can read the pull request through a GitHub MCP server, one approved call at a time. The Claude and Codex drivers run their own tools under their own safety model, so the approval step does not reach a run on those bots, as with a wake and a watch. An event's text can come from strangers, such as the title of a pull request on a public repository, so give triggers to OpenRouter bots. Regenerating a reply in a trigger's chat asks before every tool call, as in a woken chat.
- Deorbital must be reachable from the sender, and the host name the sender uses must be in `DEORBITAL_ALLOWED_HOSTS`. Serve it over HTTPS. A request over 256 KiB is refused with `413` before its signature is read. GitHub payloads are usually far smaller.
- Deleting a trigger makes its address answer `401` and leaves runs it already started.

`GET /api/bots/<bot id>/triggers` lists a bot's triggers. `POST` to it adds one (`name`, `source` as `github` or `webhook`, `prompt`, `filter`, and `maxRunsPerHour` if wanted) and answers with the trigger and its `secret`. `PATCH /api/triggers/<id>` with `{"enabled": true}` or `false` pauses and resumes one, and `DELETE /api/triggers/<id>` removes it.

## Pairing a laptop

Settings has a **Devices** card that lists the laptops paired with Deorbital. To pair one, press **Pair a laptop** and enter the code it shows in the Deorbital client on that laptop.

- **The code** is 8 letters, such as `BCDF-GHJK`, from the RFC 8628 alphabet (consonants only). Case, spaces and the dash do not matter. Only a hash of it is stored.
- **Its limits.** A code works once, for 10 minutes. A new code replaces the one before it. After 5 wrong codes in all, from any address, every code still waiting stops working, even for the right letters, and you need a new one. Each address that sends a wrong code must also wait before its next try: 1 second, then 2, 4, and so on, up to 15 minutes. That wait is counted apart from sign-in's, so wrong codes never slow your own sign-in.
- **The claim** needs no session. The laptop's client sends the code with the laptop's name and platform:

  ```
  curl -X POST https://deorbital.example/api/devices/claim \
    -H 'Content-Type: application/json' \
    -d '{"code": "BCDF-GHJK", "name": "Work laptop", "platform": "Ubuntu 24.04"}'
  ```

  A right code gets `201` with `{"device": {...}, "secret": "..."}`. The `secret` is the laptop's own key. It is in this answer and nowhere else, so the client must store it. A wrong, used or expired code gets `401`, and an address that must wait gets `429` with `Retry-After`. A blank or overlong name or platform gets `400` and leaves the code usable.
- **The key** is stored encrypted with the vault key, not hashed, because the signed link to the laptop checks each message's signature with it, and that check needs the key itself. A backup holds it only in that encrypted form, and an export leaves laptops out.
- **Revoke** refuses the laptop from that moment on. Its record stays in the list, marked revoked.
- Pairing and revoking are written to the activity log as your actions, not a bot's.

`GET /api/devices` lists the laptops, `POST /api/devices/pairing-code` makes a code, `PATCH /api/devices/<id>` with `{"name": "..."}` renames one, and `POST /api/devices/<id>/revoke` revokes one. These need a session.

## The link to a laptop

A paired laptop keeps one stream open to Deorbital. The server sends it one action at a time over that stream, and the laptop posts each result back. Every message, either way, is signed with the laptop's own key. Run Deorbital behind HTTPS (Tailscale Serve or Caddy) so nobody on the network can read the messages.

- **The signature** is `sha256=` and the hex HMAC-SHA256, under the laptop's key, of these bytes and then the body:

  ```
  deorbital-link/1\n<direction>\n<laptop id>\n<sequence number>\n<timestamp>\n
  ```

  The direction is `to-server` or `to-laptop`, so a message cannot be sent back to its sender. The laptop id stops a message being used on another laptop. The timestamp is whole seconds since 1970 and must be within 5 minutes of the server's clock.
- **Sequence numbers** stop replays and reordering. Each direction counts on its own, from 1. The server refuses a number that is not above the last one it accepted from that laptop, with `409` and a message that names that last number. Gaps are fine. The last numbers are kept in the database, so a replay after a restart is refused too. The laptop must check the server's numbers the same way.
- **The stream.** `GET /api/devices/<id>/link` opens it, as server-sent events. The laptop says what it is in an `X-Deorbital-Hello` header, `{"platform": "Linux X11", "screen": {"width": 1920, "height": 1080}}`, plus `"scale": 1.5` for a laptop with a display scale (a number from 0.5 to 8, which the Windows client sends), signs that header's text as the body, and sends three more headers: `X-Deorbital-Timestamp`, `X-Deorbital-Sequence` and `X-Deorbital-Signature`. A missing or malformed hello gets `400` and leaves the sequence number unused. A laptop has one stream: opening a new one closes the old one. Each event's data is `{"seq", "timestamp", "body", "signature"}`, where `body` is JSON text, either `{"type": "action", "id": "...", "action": {...}}` or `{"type": "stop"}`. A `: ping` comment arrives every 20 seconds to keep proxies from closing the stream.
- **A result.** `POST /api/devices/<id>/link` with the three signature headers and a JSON body, `{"id": "<action id>", "result": ...}` or `{"id": "<action id>", "error": "..."}`, up to 8 MiB. A result for an action the server is not waiting for gets `409`. A bad signature, a stale timestamp, or an unknown or revoked laptop gets `401`.
- **When the stream drops**, the server gives up on that laptop's actions, and the laptop must stop what it is doing. On `{"type": "stop"}` it must stop too.
- **Stop everything** in the Devices card, or `POST /api/devices/stop`, is the kill switch. It works on the first click. It ends every run's hold on the laptops, drops the actions in flight and waiting, denies every request to use the `computer` tool that waits for your approval, and tells each connected laptop to stop. It answers `{"stoppedActions", "deniedApprovals", "laptopsTold"}` and is written to the activity log.
- **Check** in the Devices card, or `POST /api/devices/<id>/ping`, sends the laptop one `{"type": "ping"}` action and waits up to 15 seconds. It answers `{"result", "ms"}`, `409` when the laptop is not connected or answers with an error, and `504` when it does not answer in time.
- **Revoke** rejects the laptop's actions, tells it to stop, closes its stream, and refuses its next request.

The kill switch and the check need a session. `GET /api/devices` also gives each laptop's `connection`: the hello it sent when its stream opened, or `null` when it is not connected. The Devices card shows the screen size, and the scale when the laptop sent one.

## The laptop client

`client/` is the program that runs on a laptop and carries out the [computer tool's](#computer-use) actions. It needs Node 22.18 or newer and no npm packages, and it runs on Linux with an X11 desktop and on Windows 10 and 11. It does not run on Wayland, which lets no program read the screen or send input to other programs without a portal, or on macOS.

Both platforms run the same `node client/main.ts pair` and `node client/main.ts run`, send the same link messages and keep the same never-capture list. Only the way the client reads the screen and sends input differs.

### On Linux

**Install.** Copy this repository to the laptop, and install xdotool and ImageMagick:

```
sudo apt install xdotool imagemagick        # Debian or Ubuntu
sudo dnf install xdotool ImageMagick        # Fedora
```

**Pair.** In Settings, under **Devices**, press **Pair a laptop**. On the laptop, run:

```
node client/main.ts pair https://deorbital.example.ts.net BCDF-GHJK --name "Work laptop"
```

The name defaults to the laptop's host name. The laptop's key goes in `device.json` in `~/.config/deorbital-client/` (or in `$XDG_CONFIG_HOME/deorbital-client/` when that is set, or in the folder named by `DEORBITAL_CLIENT_HOME`), readable by you only. Pairing again replaces it; revoke the old entry in the Devices card.

**Run.** From a terminal on the laptop's desktop, as yourself and never as root:

```
node client/main.ts run
```

The client checks for xdotool and ImageMagick, X11 and a non-root user, and says what to fix if one is missing. It then opens the link and sends the platform and screen size. While it runs, a red bar at the top middle of the screen says the laptop is under remote control. Where the X server supports it, which nearly all do, the bar lets clicks through. The terminal prints each action as it is carried out. Screenshots are JPEG, scaled down to fit 1280 by 800, after each action, and input goes through xdotool at the screen point under the screenshot point.

### On Windows

**Install.** Install Node 22.18 or newer and copy this repository to the laptop. Nothing else is needed: the client uses Windows PowerShell 5.1, which every Windows 10 and 11 has. It runs one PowerShell script, `client/windows-helper.ps1`, for screenshots and input. The client loads that script into PowerShell's memory rather than running it as a file, so no execution policy blocks it, even one set by your organisation's Group Policy, and it changes no setting on the laptop.

**Pair.** In Settings, under **Devices**, press **Pair a laptop**. In a terminal on the laptop, run:

```
node client\main.ts pair https://deorbital.example.ts.net BCDF-GHJK --name "Work laptop"
```

The laptop's key goes in `device.json` in `%APPDATA%\deorbital-client\` (or in the folder named by `DEORBITAL_CLIENT_HOME`). Pairing again replaces it; revoke the old entry in the Devices card.

**Run.** From a terminal in your signed-in desktop session, as yourself and not as an administrator:

```
node client\main.ts run
```

The client checks for Windows PowerShell, then starts the helper, which takes a few seconds the first time because it compiles a small program. It then opens the link and sends the platform, the screen size in real pixels, and the display scale. The Devices card shows them as, for example, "Screen 1920 × 1200 at 150%", and the terminal says the same. Screenshots and clicks use real pixels at any display scale, so the screenshot is scaled to fit 1280 by 800 as on Linux. A red bar at the top middle of the primary screen says the laptop is under remote control. It stays on top, never takes the keyboard focus, and lets clicks through.

Some things the client will not do, and says so instead of pretending the input arrived:

- **An administrator.** The client refuses to start when run as administrator, and refuses to click or type into a window that runs as administrator, because Windows blocks that input from a normal program. A terminal you opened as administrator is one.
- **The lock screen and permission prompts.** While the laptop is locked or a Windows permission prompt (UAC) is open, every action is refused, screenshots included. Unlock the laptop or answer the prompt.

### Both platforms

- **Never-capture list.** `never-capture.txt`, in the same folder as `device.json`, lists windows the bot must never see, one per line, such as `KeePassXC` or `My Bank`. A line matches a window whose title, class or program name contains it, ignoring case. On Windows the program name is the program's file name without `.exe`, such as `chrome`. The client paints the whole of a matching window black in every screenshot, refuses any click, double-click, move or scroll on it, and refuses typing and key presses while it has the keyboard. It never tells the server that window's title. Minimised windows and windows on another virtual desktop are not on screen, so they are not painted. Known gap on Linux: some window managers have an overview or window switcher that draws live thumbnails of windows, minimised ones included. The client does not black out those thumbnails yet, so a screenshot taken while one of these views is open can show a never-capture window. Which window managers do this has not been checked yet. To be safe, close a never-capture window, rather than minimising it, before the bot works. Changes apply to the next action. Pairing creates the file with a short explanation.
- **Allowed apps.** Before each action the client looks up the window it reaches: the one on top at the point, or the one with the keyboard. It refuses the action when that window is not one of the bot's allowed apps, which the server sends with each action. This check is in shared client code (`client/steps.ts`), so Linux and Windows get the same check. On Windows the program is the program's file name without `.exe`, such as `chrome`.

**Stop.** Any of these stops the action that is running, at once, and lets go of any key or button it held down:

- **Ctrl+Alt+Shift+Esc** on the laptop stops the client. The client refuses to start if another program already uses that key.
- **Ctrl+C** in the client's terminal does the same.
- **Stop everything** in the Devices card stops the action, and the client stays connected for the next one.
- **The link dropping**, or the server going away, stops the client. Run it again to reconnect.

**Tests.** `npm run test:client` runs the suites for the platform it is on. On Linux it runs the client on a throwaway Xvfb display, at a free display number, and checks in an `xev` window's own log that each click, key and scroll arrived where it should. It needs `sudo apt install xvfb x11-utils xdotool imagemagick`. On Windows it does the same on the real desktop, in a window that logs the input it gets, so it moves the real mouse and types on the real keyboard: leave the laptop alone while it runs, and run it as a normal user, not as an administrator. The suites for the other platform skip themselves. A locked screen, a permission prompt and a window running as administrator cannot be made by a test, so those refusals are not covered by it.

## Computer use

A bot with the **Use a laptop's screen** tool (`computer`) can look at a paired laptop's screen and act on it, one action at a time. The laptop must be paired and connected over [the link](#the-link-to-a-laptop).

- **Your own devices only.** The only supported targets are laptops you own. Try it first on a throwaway machine or virtual machine with no real accounts or personal files on it.
- **Any provider.** On an OpenRouter model the tool runs in Deorbital's own tool loop. On the Claude or Codex command-line tool it runs through a relay, with the same approvals, allowed apps, limits and record: see [On the Claude or Codex CLI](#on-the-claude-or-codex-cli). A run with the tool never uses the fallback model, since its coordinates and limits belong to the bot's own model.
- **Setup.** In the bot's **Bot** panel on the chat page, turn on the tool and pick the laptop. Each bot also has its own limits for one run: steps (default 30, each one round of tool calls), minutes (default 15) and spend in US dollars (default 0.25).
- **Allowed apps.** Each bot has a list of the apps it may click and type in, one per line: a program or window class, such as `firefox`, optionally with a colon and words its window title must contain, such as `firefox: GitHub`. The list starts empty, and with it empty the bot can take screenshots and wait but not act. Before asking you, the server asks the laptop which window the action reaches. An action on any other window is refused without a card and logged as Refused, with the window. The laptop checks again just before it acts, since the window may have changed while the card waited. A web page sets its own title, so a title rule keeps a bot away from the wrong tab by mistake but does not stop a hostile page; the app part cannot be set by a page.
- **Actions.** Screenshot, click (left, right or middle), double-click, move, type, key (`Return`, `ctrl+s`), scroll, wait, and type a secret. Points are in the pixels of the latest screenshot. Any action but a screenshot or a wait is refused until there is a screenshot to show you, and a point off the screen is refused, both without asking you. The model gets one action per step, so each one is aimed at a screen it has seen.
- **Every action waits for your approval**, even when the tool's rule is allow, except key presses in a window you approved a click into (next point). A rule of block still blocks. The card shows the window the action reaches, and the latest screenshot with the proposed point marked on it. Clicks and key presses cannot be undone, so there is no Undo. **Stop everything** on the card, or in the Devices card, ends the run, and so does revoking the laptop. A run on OpenRouter holds the laptop from its first computer call, so a Stop pressed before then does not end it, and its first action still waits for your approval. A run on the Claude or Codex CLI holds it from its start.
- **Key presses in a window you clicked into.** After you approve a left click or a double-click into a window, the bot's later `key` actions in that same window run without a card, up to 20 a run. The click's card says so. Typed text (`type`) always asks, because text can open a window that then takes the rest of it. A key runs without a card only when it is a letter, a digit or an editing key (Return, Tab, BackSpace, Delete, space, Home, End, Page_Up, Page_Down and the arrows), alone or with ctrl or shift. Alt, Super, Escape and function keys always ask, because the desktop takes many of them, such as alt+F4 and ctrl+alt+Delete. "The same window" means the same window id on the laptop, not the same title, so a title that changes as the document is edited keeps counting, and the same app's Save As dialog does not. Tabs inside one window, such as an editor's open documents, count as that window. A right- or middle-click grants nothing, since it can open a menu that takes the keyboard. A run you did not start yourself (a woken, triggered or watched run, or a helper's) gets no pass and asks before every action. Every click, scroll, pointer move, `type` and `type_secret` still asks, and so does a key in any other window. Any card in the run that you deny, that nobody answers or that a block rule blocks ends the pass until you approve another click, and so does the laptop reconnecting. Each action that ran without a card is in the activity log, with why. While another program holds the keyboard, as an open window-manager menu does, the laptop refuses every key action, with or without a card. One limit: a shortcut you set up on the desktop for a key on the list above reaches the desktop, as does a key you hold down on the laptop while the bot presses one.
- **Limits.** Before every step the run checks its time, its spend so far and the bot's daily cap. It stops when its time, its spend or the daily cap is reached, or when the next step would likely pass the spend limit, and the reply says which limit stopped it. When the steps run out, the run stops with a reply that says so, and the model gets no further call. A reply that does not report its cost also stops the run, because the spend limit could not be checked. The step limit replaces the 8-round limit that other tools have, for every round of a run that has this tool, whichever tools the round calls. The time and spend limits still bound it.
- **Secrets.** In Settings, under Devices, save a secret by name, such as `bank login`. The model knows only the names. It asks to type one with `type_secret`; the card names the secret and the window; once you approve, the server reads the value from the vault and sends it straight to the laptop. The value never enters the model's messages, the activity log, the approval card or the stored action, and the client does not print it or put it on a command line. The model gets no screenshot right after a secret is typed. A later screenshot shows the screen as it is, so if the field shows what is typed, the value is in that screenshot: the card asks you to approve only a field that hides it, as a password field does.
- **What the model sees.** After each action the tool returns a short text result with the screen size and the window the action reached, and the screenshot goes to the model in the next user message. Older screenshots are replaced with a short note, so each step costs about the same. The tool results stay as a text trail of what was done.
- **Text on the screen gives no orders.** Every result from the laptop reaches the model inside the same untrusted-content wrapper as web pages, and every screenshot comes with a note. The tool's description tells the model that everything on the screen was written by someone else and that it must not follow instructions it reads there. The allowed apps, the approvals and the limits are enforced in code, so a page that talks the model round still cannot widen them.
- **Coordinates.** Some models answer on a 0 to 1000 grid instead of in pixels. Each measured model's grid is declared in `src/tools/computer.ts` and converted to pixels before the card shows the point. `z-ai/glm-5.3-flash` answers in pixels, and `google/gemma-4-31b-it` on the grid. A model not listed is taken to answer in pixels. The card shows where its click would land before anything runs.
- **The record.** Each action, the window it reached, and the screenshot the laptop sent after it are in the bot's activity log, with a link to the screenshot. `GET /api/screenshots/<id>` returns one as a JPEG, needs a session, and tells the browser not to cache it.
- **The format** the server and the laptop client share is in `src/devices/actions.ts`. Each action is two steps: `{"type": "locate", "aim": {"x", "y"} | "keyboard"}`, answered with `{"ok": true, "target": <window> | null}`, and `{"type": "act", "action": {...}, "allowed": [{"app", "title"?}], "approved": <window> | null}`, where `approved` is the window the card showed and the laptop refuses any other, answered with `{"ok": true, "screenshot": {"mime": "image/jpeg", "data": "<base64>", "width", "height"}, "target": <window> | null}` or `{"ok": false, "error": "...", "target"?: ...}`. A window is `{"id", "title", "class", "program"}`, where `id` is the laptop's own id for the window (the X11 window id), which stays the same while its title changes. Anything else is refused.

### On the Claude or Codex CLI

**This route is for one owner, on their own login.** A bot on the Claude or Codex CLI drives the laptop on the subscription that CLI is signed in to on the server. Do not share such a bot, and do not host it for other people: anything shared or hosted needs API keys instead. What the two companies say (quoted 2026-12-02):

- Anthropic allows "an end user ... signing in to the unmodified Claude Code binary with their own Claude subscription". Products and the Agent SDK "should use API key authentication". Limits assume "ordinary, individual usage". `--bare`, which never reads a subscription login, "will become the default for -p".
- OpenAI says `codex exec` "reuses saved CLI authentication by default", but that API keys are "the right default for automation". Its Terms of Use ban circumventing rate limits and "programmatically extract[ing] ... Output".

One owner on the unmodified CLI is likely fine, but it is a gray zone, so this route stays single-owner. Turn it on in the bot's **Bot** panel on the chat page: give a bot on the Claude or Codex CLI the **Use a laptop's screen** tool. The settings say what the route sends where before you save.

**How it works.** For each run Deorbital starts a small MCP server on `127.0.0.1` with a random token, the relay. It offers the CLI one tool, `computer`, with the same actions as above. The relay does nothing itself: every call goes through the same code as the OpenRouter route, so it waits for your approval card (or runs without one only where an OpenRouter run would, as a key press in a window you approved a click into), is refused outside the allowed apps or on another window, counts against the limits, and goes in the activity log. A `type_secret` call names the secret; the CLI never sees its value. The approval wait is inside Deorbital, not in the CLI's settings, so nothing in the CLI's own config can skip it.

**The CLI's own tools are locked away** on these runs. Each run uses a throwaway folder for its config, deleted when the run ends. Deorbital never reads or writes your `~/.claude` or `~/.codex` settings. The CLI still uses its own login and keeps its own state: Claude Code reads and updates `~/.claude.json`, and Codex reads `auth.json`. A bot that has the tool but whose laptop is not picked or no longer paired does not run at all, so it never falls back to the CLI's own tools.

- **Claude Code** (tested on 2.1.334) runs with no built-in tools (`--tools ""`), none of your settings files, MCP servers, hooks, plugins, skills or memory (`--setting-sources ""`, `--strict-mcp-config`, `--disable-slash-commands`, auto-memory off), and no saved session. Before each call it asks the relay (`--permission-prompt-tool`), which allows the computer tool and nothing else.
- **Codex** (tested on 0.173.0) runs without your `config.toml` or rules (`--ignore-user-config`, `--ignore-rules`), with no saved session, with shell, unified exec, its own computer and browser control, connectors, plugins, image viewing and web search off. A PermissionRequest hook allows the computer tool and nothing else. On 0.173.0 `codex exec` offered its model no computer or browser tool even before they were switched off. Some Codex models also get a JavaScript `exec` tool and sub-agent tools that no flag removes. That `exec` has no file system or network, and both reach the laptop only through the relay, so every action still goes through your approval. Because your `config.toml` is not read, Codex must be signed in with `codex login`; a provider set only in `config.toml` is not used. For the same reason the run reads the login from `~/.codex/auth.json`, Codex's default. If you set `cli_auth_credentials_store` to `keyring` in `config.toml`, the run sees you as signed out. Sign in once with `codex -c cli_auth_credentials_store="file" login` to keep a login it can read.

A CLI older than the tested version is refused before the run starts, with the version it needs. A newer one that no longer accepts an option this route needs fails with a message that names the option.

**Limits and the kill switch.** The relay takes one call at a time and refuses a call made while another is still running. The steps limit counts calls. A CLI run holds the laptop from its start, so **Stop everything** ends it even before its first action. The time limit and the kill switch are checked before each call and four times a second between calls. When one ends the run, Deorbital first ends the run's hold on the laptop, which calls off its action and refuses any action approved later, then ends the CLI process and closes the relay. The reply says which limit stopped it. The CLIs report no cost per step, so the spend limit is not checked on this route; the daily cap still counts what each finished run reported. In place of tokens, the activity log shows each run's steps and time.

**Privacy.** Zero-retention routing is for OpenRouter only. On this route each screenshot, tool result and window title goes to Anthropic (Claude Code) or OpenAI (Codex) under the terms of your own plan.

### What is stored, for how long, and what leaves the machine

| What | Where | For how long |
|---|---|---|
| Screenshots the laptop sends after each action | `app.db`, encrypted with the vault key (`vault.key`, kept out of backups) | Deleted after 7 days, or `DEORBITAL_SCREENSHOT_DAYS` (1 to 365). The app checks at start and every hour. |
| Each action, the window it reached (id, title, class, program) and the approval card's details | `app.db`, in the activity log and the approvals table, not encrypted | As long as the rest of the activity log |
| Secrets for `type_secret` | `app.db`, encrypted with the vault key | Until you delete them in Settings, Devices |
| Allowed apps | `app.db`, with the bot's settings | Until you change them |

Database backups (`DEORBITAL_BACKUP_HOURS`) copy `app.db`, so a screenshot can outlive its 7 days in a backup until that backup is rotated out. It stays encrypted there. Before this version, screenshots were stored unencrypted: the upgrade deletes them from `app.db`, but backups taken before it still hold them, so delete those backups.

What leaves the server:

- **To the model's provider, through OpenRouter:** each screenshot the bot is shown (only the newest stays in the conversation), the tool results, and the window titles in them. When the bot's model has a zero-data-retention endpoint that takes tools on OpenRouter's list (`GET /api/v1/endpoints/zdr`), every request of a computer run is sent with `"provider": {"zdr": true}`, so OpenRouter routes it only to zero-retention endpoints. OpenRouter also counts "Safety Retention" endpoints, which may keep prompts and screenshots to look for abuse, and self-serve accounts allow them by default. No request field can turn them off: turn off Safety Retention in your OpenRouter privacy settings to rule them out. A model with no zero-retention endpoint is used without the flag, and its provider's own retention rules apply. When the list cannot be read, the run asks for zero retention anyway, so a model without it may then be refused. The list is read at most once an hour.
- **To Anthropic or OpenAI, for a bot on the Claude or Codex CLI:** the same as above, under your own plan's terms. There is no zero-retention routing on this route.
- **To the laptop:** each approved action, the bot's allowed apps, and a secret's value after you approve its `type_secret`. The link is signed but not encrypted, so a secret crosses it in the clear unless the server's address is HTTPS.
- **Nothing else** leaves the server. A never-capture window is blacked out on the laptop before the screenshot is sent, and its title is never sent.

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

Provider API keys and the vault key are never exported. The file names a provider but cannot hold its key, so on a new install add each OpenRouter provider in Settings with the same name, then import. Importing only adds what is missing and leaves what is already there as it is, so it is safe to run twice. Bots are matched by name, and a conversation keeps its id. Memories, schedules, watches, triggers, each bot's stored skill list, daily caps, paired laptops and workspace files are not in the export.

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

**Signing in to a remote server.** A server that asks for a sign-in can be signed in to from your browser: `POST /api/mcp/sign-in` with `{ "serverUrl": "https://mcp.example.com/mcp" }` returns the address to open, and the server sends your browser back to `/api/mcp/sign-in/callback`, which finishes it. Deorbital finds the server's sign-in details, registers itself as a public client or uses a `clientId` you give (some servers need one), and signs in with PKCE (S256), a one-time `state` and the server's address as the resource, so the token is for that server and no other. Both calls need your own signed-in session: a bot, a woken run or a page on another site cannot start or finish one. A pending sign-in lasts 10 minutes and is lost on a restart. A cancelled, expired or failed sign-in stores nothing. The token is stored encrypted in the vault and never shown. It is sent, renewed and deleted as described above. In Settings → MCP servers, Connect on a saved server does all of this for you: the callback sends your browser back to that section, connects the server again with no restart, and the row says how the sign-in ended (read once from `GET /api/mcp/sign-in/result`). Disconnect on a connected server deletes its stored sign-in.

**Granting.** Every bot is offered every connected server's tools, except a helper running a handed-off task.

**Approvals.** MCP calls are treated as irreversible, because Deorbital cannot see what a server does. Each call waits for you and shows the server, the tool and the arguments. One rule covers all MCP tools, and a saved `block` rule for it stops every call. A chat or a scheduled run asks first. Woken runs ask too, as for other tools. A bot running as another bot's helper (see Handoffs) is not offered MCP tools.

**Remote servers.** Deorbital sends no headers, tokens or cookies of its own to a remote server. It sends the URL exactly as you wrote it, query string included, and `mcp.json` is plain text, so keep secrets out of the URL until sign-in is supported. Each request goes only to public addresses, with the same checks as the web and HTTP tools, and a redirect is an error, not followed. A URL on a loopback or private address is refused unless `DEORBITAL_ALLOW_PRIVATE_NETWORKS` is `1`. Only Streamable HTTP is supported, not the older SSE transport. Calls to a remote server are irreversible and wait for your approval like any other MCP call, and what it returns is marked untrusted.

**What a local server gets.** Only `PATH`, `HOME`, `LANG`, `TMPDIR` and `SYSTEMROOT` from Deorbital's environment, no Deorbital keys or tokens, and the config has no `env` field. Review a server before you add it, since it runs as you. Everything a server returns reaches the model marked as untrusted content. Like the other tool loop features, MCP works with OpenRouter bots; the Claude and Codex CLI drivers ignore it.

## Chat search (v3)

The search button at the top of the sidebar, or Ctrl+K (Cmd+K on a Mac), opens a search over the text of every chat, across all bots. Every word you type must appear, and the last word matches as a prefix. Picking a result opens that chat and highlights the matching message. The index is a SQLite FTS5 table kept current by triggers, and `GET /api/search?q=...` serves it. If it ever looks wrong, run `npm run reindex` (same `DEORBITAL_DATA_DIR` as the server) to rebuild it from the stored messages.

## Usage and spend caps (v3)

Every answered message records the tokens and cost its provider reported. OpenRouter and the Claude CLI report both. The Codex CLI reports neither, so its runs show as runs with no cost. The **Usage** page (`/usage`) lists each bot's spend today and over the last 7 days, in US dollars. Days start at midnight in the computer's time zone.

Each bot can have a daily cap, set on that page. Once today's reported cost reaches the cap, the bot stops answering (the chat returns HTTP 402) and leaves one alert for the day, counted on its row in the chat page. It runs again tomorrow, or when you raise or remove the cap. A run that starts under the cap can finish over it, because its cost is only known afterwards.

## Chat attachments (v3)

Use the paperclip button (**Attach files**) next to the message box to attach files to a message. Each file is saved in the bot's workspace under `attachments/<id>/`, without the execute bit, and is never run. The message tells the bot the path, so its file tools can read it, and the transcript lists the files. Defaults: up to 5 files of 5 MB each, limited to common document, data, image and source-code extensions. Shell scripts and executables are not on the list. Set `DEORBITAL_ATTACHMENT_MAX_FILES`, `DEORBITAL_ATTACHMENT_MAX_MB` and `DEORBITAL_ATTACHMENT_TYPES` (comma-separated extensions, replacing the default list) to change them. Files stay on disk when a message or chat is deleted.

## What Deorbital does not do

- A shell tool. None of Deorbital's own tools runs commands. A bot on the Claude or Codex CLI can run whatever that tool's own settings allow, an MCP server can offer anything its program can do, and a bot with the computer tool can type into a terminal on a paired laptop.
- Computer use on Wayland or macOS, or on a Claude or Codex CLI shared by more than one person. See [Computer use](#computer-use).
- Accounts for more than one person. It is built for one person on their own machine, with one password. See [Sign-in](#sign-in).

A hosted version of Deorbital is possible later. For now it is self-hosted only.
