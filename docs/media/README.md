# Media for the README

Everything here is used by the [README](../../README.md). The files are small on purpose: 2.6 MB in all.

| File | What it shows |
| --- | --- |
| `first-run.gif` | First run on an empty data folder: set a password, add a provider, create a bot, send the first message. |
| `chat.gif` | A chat with a bot, with streamed replies. |
| `approval.gif` | A bot asks for approval to make an HTTP request, the person approves, and the bot answers. |
| `sign-in-first-run.png`, `sign-in.png` | The first-start page (setup code and new password) and the page every later visit sees. |
| `welcome.png`, `provider.png`, `create-bot.png`, `first-message.png` | The first-run steps, one by one. |
| `chat.png`, `approval.png` | A chat, and an approval card. |
| `devices-pair.png`, `devices.png` | The Devices card: a pairing code, and a connected laptop. |
| `capture.mjs` | The script that took every picture and raw video. |

GIFs play inline on GitHub, so the README uses them in place of video files.

`approval.png` and `approval.gif` were retaken on 2 December 2026 from the branch that removed Settings' Tool permissions page and the Always allow button, so the card shows Approve and Deny only. Only the `approval` phase of `capture.mjs` was rerun.

`create-bot.png` was retaken in #239, which removed Settings' Bots section, so it shows the chat page's New bot dialog. `first-run.gif`, `provider.png` and `first-message.png` were retaken on 3 December 2026 from the `setup` phase as it is after #239, so they show the starter bot Milo and a Settings page with no Bots section too. `sign-in-first-run.png` and `welcome.png` came out the same and were kept. The other media is as first taken.

## Where the media came from

A script, `capture.mjs`, drove the real app in headless Chromium (Playwright) on 2 December 2026, from a fresh clone at commit `ac8a2ce`, with an empty data folder and a throwaway password. Nothing in the app was changed.

Three things are stand-ins, and the README says so:

- **The model.** The repository's own fake OpenRouter (`.cursor/skills/verify-deorbital/scripts/fake-openrouter.mjs`) answered every call. The first-run clip and `first-message.png` show its default echo. The chat and approval captures use replies the script queued. No real key, model or credit was involved.
- **The laptop.** `devices.png` shows `.cursor/skills/verify-deorbital/scripts/fake-laptop.mjs`, a program that speaks the real signed link, in place of the Linux client. It names itself "Test laptop".
- **The status page.** The bot in `approval.png` fetches a one-line page that `capture.mjs` serves on `127.0.0.1:4600`. The app ran with `DEORBITAL_ALLOW_PRIVATE_NETWORKS=1` for the chat, approval and devices captures, so that call could reach it.

The setup code field in `sign-in-first-run.png` and `first-run.gif` is masked in the browser before capture. The code is one-time and died with the throwaway data folder, and so did the pairing code in `devices-pair.png`.

## Retake it

From the repository folder, with Node 22.18 or newer, ffmpeg and ImageMagick:

```
.cursor/skills/verify-deorbital/scripts/setup-tools.sh      # once: installs playwright-core outside the repo
node .cursor/skills/verify-deorbital/scripts/fake-openrouter.mjs 4545 &
DEORBITAL_OPENROUTER_URL=http://127.0.0.1:4545/api/v1 DEORBITAL_DATA_DIR=/tmp/shots-data PORT=3100 npm start > /tmp/app.log &
export APP_URL=http://127.0.0.1:3100 APP_LOG=/tmp/app.log OUT=/tmp/shots RAW=/tmp/raw
mkdir -p $RAW && magick -size 1280x800 gradient:'#dfe7f2-#b9c6da' $RAW/desktop.jpg
node docs/media/capture.mjs setup && node docs/media/capture.mjs signin
# restart the app with DEORBITAL_ALLOW_PRIVATE_NETWORKS=1 in front, then:
node docs/media/capture.mjs chat && node docs/media/capture.mjs approval && node docs/media/capture.mjs devices
```

Each phase writes PNGs to `$OUT` and, for `setup`, `chat` and `approval`, a `.webm` to `$RAW`. A GIF is made from each one like this:

```
ffmpeg -ss 0.5 -i $RAW/chat.webm -vf "fps=8,scale=880:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle" chat.gif
```

## The checked quickstart run

The README's quickstart was run exactly as written, on a fresh clone with no `data` folder, with two differences. Ports 3000 and 3456 were already in use on that machine, so the app ran on the free port 44567. It also ran with `DEORBITAL_OPENROUTER_URL` set to the stand-in provider, as in [Try it with no API key](../../README.md#try-it-with-no-api-key). This is the terminal output, with only the setup code masked:

```
$ git clone https://github.com/l0cky12/Deorbital.git
Cloning into 'Deorbital'...
$ cd Deorbital
$ ls data
ls: cannot access 'data': No such file or directory
$ git log --oneline -1
ac8a2ce fix(web): sidebar is a flat list of bots, with lined-up marks and a dot past 99 (#132)
```

```
$ DEORBITAL_OPENROUTER_URL=http://127.0.0.1:4545/api/v1 PORT=44567 npm start
npm notice run start
npm notice run node --disable-warning=ExperimentalWarning src/main.ts
Deorbital is running at http://127.0.0.1:44567  (data in /tmp/deorbital-readme/Deorbital/data)
Open http://127.0.0.1:44567/login and enter this setup code: XXXXX-XXXXX
```

`capture.mjs setup` then did steps 2 to 5 in a browser: entered the code and a password, added a provider, created a bot named Scout, and sent "Hello Scout, are you there?". Afterwards the API showed the stored state. Maple and Checker were added later, by the chat and approval captures:

```
$ curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:44567/api/bots      # no session
401
$ curl -s <session cookie> http://127.0.0.1:44567/api/bots
[{"name":"Scout","model":"fake/alpha"},{"name":"Maple","model":"fake/alpha"},{"name":"Checker","model":"fake/alpha"}]
$ curl -s <session cookie> http://127.0.0.1:44567/api/bots/<Scout id>/conversations
[{"preview":"Hello Scout, are you there?","archived":false}]
```
