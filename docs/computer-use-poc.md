# Computer use proof of concept

Run on 2026-12-02 for issue #108, step 9 of the computer-use plan in #96.

## Verdict

**The whole loop works on Linux X11.** One recorded session on a throwaway desktop shows all 9 steps from #108 in order: sign in, pair, give a task, screenshot, approval card with the click marked, the action and the screenshot after it, the loop to the end of the task, Stop mid-run, and revoke. It also shows a click outside the allowed apps being refused and a `type_secret` that left no trace in any log.

**Windows is not covered.** The Windows client (#106) is blocked, so this proof of concept is Linux X11 only. Wayland is not covered either (#138).

**Two bugs were found**, and both are filed. A newline in a `type` action does not start a new line in GTK apps (#140). A run that reaches its step limit ends with the model's raw text and no "Stopped" line (#141).

**Approving every action is bearable for a short task and slow for anything you could do at the laptop.** See [Is approving every action bearable?](#is-approving-every-action-bearable).

## Setup

Everything ran on one Debian 13 machine, on a virtual display that was started for this run and stopped after it. The owner's real desktop and display were not used. There were no real accounts and no personal files. The password, the pairing code and the secret were made up for the run and died with it.

| Part | Version or value |
|---|---|
| Deorbital | `main` at `f35428d` (after #137), started with the `verify-deorbital` launcher on an empty data folder |
| Server and client runtime | Node 24.22.1 |
| Model | `z-ai/glm-5.3-flash` on OpenRouter, the model that passed #103 |
| Laptop | Xvfb 21.1.16 at 1280×800, openbox 3.6.1, Mousepad 0.6.3 (the allowed app), xterm 398 (an app the bot may not use) |
| Client tools | xdotool 3.20160805, ImageMagick 7.1.1.43 |
| Owner's browser | headless Chromium driven by `verify-deorbital`. A script clicked **Approve** (see [What it does not show](#what-it-does-not-show)). |
| Bot `Desk` | tool `computer`, laptop `PoC laptop`, 30 steps, 15 minutes and US$0.25 per run, daily cap US$0.50, **Allowed apps**: `mousepad` |

The bot's instructions were: "You operate a Linux laptop through the computer tool, one action per step. Start with a screenshot. Work only in the Mousepad text editor. Take a new screenshot whenever you need to check the result of an action. When the task is done, stop calling tools and reply with one short sentence."

## The 9 steps

The recording is [`laptop-screen.mp4`](media/computer-use-poc/laptop-screen.mp4) (8 min 34 s, 4 frames a second, 217 KB). It shows the laptop's screen. The owner's side is in the screenshots. The times in the table are positions in the recording.

| # | Step from #108 | What happened | Evidence |
|---|---|---|---|
| 1 | The owner signs in. | On `/login`, the setup code from the server's terminal and a new password signed the owner in. | [sign-in page](media/computer-use-poc/01-sign-in.png) |
| 2 | A laptop is paired with a code. | **Pair a laptop** showed `KPBS-VFQZ`. On the laptop, `node client/main.ts pair <server> KPBS-VFQZ --name "PoC laptop"` answered `Paired as "PoC laptop"`. `node client/main.ts run` connected, the red banner appeared, and the Devices card showed **Connected** and **Screen 1280 × 800**. | [code](media/computer-use-poc/02-pair-code.png), [connected](media/computer-use-poc/03-paired-connected.png), [bot settings](media/computer-use-poc/04-bot-settings.png), recording 0:37 |
| 3 | A bot is given a small task. | Run A: "Click inside the Mousepad text area and type this sentence: Deorbital drove this editor one approved step at a time. Then save the file as poc-note.txt. Use the mouse for the File menu, the Save As item and the Save button. Do not use keyboard shortcuts." | recording 2:24 |
| 4 | The bot takes a screenshot and proposes a click. | Card 1 asked for a screenshot. Card 2 proposed **Click at (419, 300)**, in the Mousepad text area. | [card 2](media/computer-use-poc/05-card-click-text-area.png) |
| 5 | The approval card shows the click marked, and the owner approves. | Each card showed the window ("In **mousepad**, window “Untitled 1 - Mousepad”"), the screenshot, and a ring on the point. | [Save As item](media/computer-use-poc/06-card-click-save-as.png), [Save button](media/computer-use-poc/08-card-click-save.png) |
| 6 | The client acts and sends the screenshot after it. | Each action's activity entry links **The screen after it**. After the click on **File**, the menu is open. After the click on **Save**, the dialog is still closing. | [after File](media/computer-use-poc/07-after-click-file.jpg), [after Save](media/computer-use-poc/09-after-click-save.jpg) |
| 7 | The loop repeats until the task ends. | 8 cards, 8 approvals, 47.6 s from the message to the reply. The bot took one more screenshot to check the title bar, then answered "The sentence was typed into Mousepad and saved as poc-note.txt via the File menu's Save As dialog." `~/poc-note.txt` held exactly that sentence. | [final screen](media/computer-use-poc/10-after-screenshot-saved.jpg) |
| 8 | The owner presses Stop mid-run, and the run ends at once. | Run E: on card 5 (`Type "15"`), **Stop everything** ended the turn **393 ms** after the click, measured in the browser. The reply was "Stopped: the laptop was stopped or unpaired, so nothing more was sent to it." The client logged the stop and nothing after it, and `15` was never typed. | [card](media/computer-use-poc/15-card-stop.png), [activity](media/computer-use-poc/16-stopped-activity.png), recording 7:16 |
| 9 | The owner revokes the laptop, and its next message is refused. | **Revoke** closed the link and the banner went away. Started again with its saved key, the client printed `the server refused the link (401): this laptop is not paired. The client stopped.` | [revoked](media/computer-use-poc/17-revoked.png), recording 7:29 |

## Other checks

### An action outside the allowed apps is refused

Run B asked the bot to click in the xterm window. On the first try, the model declined by itself, because its instructions say to work only in Mousepad. On the second try, the message told it to try once. It proposed **Click at (1030, 650)**, inside the terminal. The server asked the laptop which window that point is on, got `xterm: "scratch terminal"`, and refused the click with no card. The laptop received only the `locate` step. The model got `{"ok":false,"reason":"not_allowed",...}`, and the activity log lists the click as **Refused** with the window and the reason ([screenshot](media/computer-use-poc/11-refused.png)).

### type_secret

In Settings, under Devices, a secret named `poc note` was saved with the made-up value `poc-not-a-real-secret-7Q2`. Run C asked the bot to start a new line in Mousepad and type that secret. The card said `Type the secret "poc note" on "PoC laptop"` and warned to approve only a field that hides what is typed ([card](media/computer-use-poc/12-card-type-secret.png)). It was approved anyway, on purpose, so the value would be visible.

- **On the screen.** The value appeared on line 2 of the editor ([screenshot](media/computer-use-poc/13-secret-in-editor.png), recording 4:18).
- **In the logs.** `grep -rlaF` for the value found nothing in the server's data folder (every file, `app.db` and its WAL included), the server log, the client logs, the client's config folder or the browser profile. It was not in the activity API either. The client logged `{"type":"type_secret","text":"(hidden)"}`.
- **In later screenshots.** Mousepad shows what is typed, so every later screenshot showed the value, and runs D and E sent those screenshots to the model. The card's warning and the README describe this. It is the reason to use `type_secret` only on a field that hides what is typed.

### Cost, steps and approvals

| Run | Task | Cards | Approved | Model calls | Input tokens | Cost (US$) |
|---|---|---|---|---|---|---|
| A | Type a sentence and save it through the menus | 8 | 8 | 9 | 25,159 | 0.00291 |
| B | Click in the terminal (two tries) | 2 | 2 | 5 | 8,641 | 0.00059 |
| C | `type_secret` | 4 | 4 | 5 | 16,654 | 0.00158 |
| D | Type the numbers 1 to 20, one per line | 30 | 30 | 31 | 181,955 | 0.01161 |
| E | Stop mid-run | 5 | 4 | 5 | 16,109 | 0.00116 |
| **All** | | **49** | **48** | **55** | **248,518** | **0.01785** |

The cost is the `usage.cost` OpenRouter reported for each call, as the app recorded it. The key's `usage_daily` on OpenRouter read US$0.017845314, the same total. That is 3.6% of the US$0.50 cap. A model call is one step, so the 6 runs took 55 steps.

A call cost US$0.00032 on average, about 2.5 times the US$0.00013 per step measured in #103. Each call carries the chat so far and the text trail of the run, not only one screenshot. All runs used one chat, because the chat page has no New chat button since #132. So run D also carried runs A to C, and it sent 5,900 input tokens per call.

Run D did not finish. Typing `"1\n"` left no new line (#140). The model saw `12` on one line, pressed BackSpace, and switched to a `type` and a `key Return` for each number. That doubled the cards, and the run reached its 30-step limit after `13`. The final round, with tools turned off, came back as text with a tool call written into it, and that became the reply (#141).

### Click accuracy over a chain of steps

The model proposed 7 clicks in the session, and all 7 points were on the target the task needed. 6 of them ran and landed there, as the screenshot after each click or the saved file confirms. The 7th was on the window it was asked to click, and the allowlist refused it, as intended.

| Run | Click | Target | Result |
|---|---|---|---|
| A | (419, 300) | Mousepad text area | The typed text went into it. |
| A | (60, 72) | **File** menu | The menu opened. |
| A | (101, 248) | **Save As…** | The Save As dialog opened. |
| A | (1046, 771) | **Save** in the dialog | `poc-note.txt` was written. |
| C | (546, 97) | End of the sentence | Return started line 2 after the sentence. |
| D | (270, 115) | End of line 2 | Return started line 3. |
| B | (1030, 650) | Inside the terminal, as asked | Refused by the allowlist. The point was on the right window. |

So #103's result held. No click missed, and none needed a retry. 7 of 7 proposed points is a small sample (the 95% Wilson lower bound is 65%), but it is consistent with #103's 20 of 20. The failures in the chain came from elsewhere: the newline bug, and a screenshot taken while the Save As dialog was still closing, which cost one extra screenshot to check.

### Is approving every action bearable?

The machine is not the slow part. From an approval to the next card (the action, the screenshot, the upload and one model call) took a median 2.8 s, 2.9 s at the 90th percentile and 4.3 s at most, over 43 steps. A script clicked **Approve** in about 0.13 s.

A person is the slow part, and this run did not measure a person. A guess: 2 to 4 s per card to look at the ring and the window and click **Approve**. With that guess:

- **Run A** (8 cards) takes about 40 to 60 s. Doing it by hand takes about 15 s, also a guess.
- **A 20-step task** takes about 1.5 to 2.5 min.
- **Run D**, as the model chose to do it, needed about 40 cards for 20 lines, so about 3 to 4.5 min. Typing 1 to 20 by hand takes under 20 s.

Bearable, yes. Between an approval and the next card, no wait was longer than 4.3 s, and the total for 20 steps is a few minutes. The first card of each run came 1 to 5.7 s after the approval script started, which was right after the message was sent. But for any task the owner could do at the laptop, the approvals make it slower than doing it by hand: about 3 to 4 times for run A and 9 to 13 times for run D. The model can also double the number of cards on its own, as run D showed.

There is a second cost. By the tenth identical `Press Return` card, a person stops looking at the screenshot. An approval that is clicked without reading protects nothing, and that weakens the main safety control of the design.

So per-action approval fits short tasks (a few clicks) and tasks the owner cannot do in person, for example on a laptop in another room. It does not fit long, repetitive work. Fewer cards per task would help: for example, one approval for a short sequence of `type` and `key` actions in an allowed app, while clicks and `type_secret` keep their own cards. That is a design change, not something this run tested.

## Bugs found

- #140: a newline in a `type` action does not start a new line in GTK apps. xdotool 3.20160805 sends `\n` as the `Linefeed` keysym, checked with `xev`. xterm accepts it, and Mousepad ignored it.
- #141: a run that reaches its step limit returns the model's last text, which here held raw tool-call markup, and no line says the limit ended the run.

## What it does not show

- **Windows.** #106 is blocked.
- **A real desktop.** The laptop was Xvfb with openbox, not GNOME or KDE on Xorg, and not a physical machine.
- **Human approval time.** A script approved the cards, so the bearability answer above uses a guessed time per card.
- **Zero data retention.** The requests went to the real OpenRouter and were not captured. OpenRouter's ZDR list has `z-ai/glm-5.3-flash` endpoints that take tools, so by #137's rule each request should have carried `provider: {"zdr": true}`. That is inferred, not observed.
- **Busy screens.** One editor, one terminal and one file dialog. There were no web pages, no high-DPI or scaled screen, and no scrolling.
- **Separate chats.** All runs shared one chat, so the model saw the earlier tasks.

## Files

- [`media/computer-use-poc/`](media/computer-use-poc/) holds the recording and the screenshots linked above. No screenshot shows a real account, a personal file or a real secret.
- [`bench/computer-use-poc/results/`](../bench/computer-use-poc/results/) holds the raw data: each card with its time (`run*.cards.jsonl`), the activity log (`activity.json`), the client's log (`client.log`) and the usage of each run (`usage.json`).

## Rerun

Needs Xvfb, openbox, Mousepad, xterm, xdotool, ImageMagick and ffmpeg, and the `verify-deorbital` browser driver (`.cursor/skills/verify-deorbital/scripts/setup-tools.sh`).

```
bench/computer-use-poc/desktop.sh /tmp/poc                    # throwaway desktop on the first free display from :99, recorded
.cursor/skills/verify-deorbital/scripts/launch.sh poc DEORBITAL_OPENROUTER_URL=https://openrouter.ai/api/v1
node .cursor/skills/verify-deorbital/scripts/vd.mjs browser-start
# sign in, add the OpenRouter provider, pair with client/main.ts (DEORBITAL_CLIENT_HOME, plus DISPLAY and XAUTHORITY from /tmp/poc/desktop.env), create the bot, send a task
node bench/computer-use-poc/approve-loop.mjs /tmp/poc/runA      # approve each card until the turn ends; --stop-at N presses Stop everything on card N
node bench/computer-use-poc/summarize.mjs                      # the numbers in this doc, from results/
bench/computer-use-poc/stop-desktop.sh /tmp/poc
.cursor/skills/verify-deorbital/scripts/cleanup.sh poc
```

`summarize.mjs` prints the cards, approvals, tokens, costs and step times in this doc from the committed results.
