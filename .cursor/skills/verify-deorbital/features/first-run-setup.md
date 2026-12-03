# First-run setup

A person who opens an empty Deorbital sees two setup steps, adds a provider (a bad key is refused, a good one is stored and the app makes Milo, a starter bot, on it), creates a bot of their own, and sends the first message.

## Sub-features

- `setup-welcome` shows the two steps with `0 of 2 steps done` on an app with no providers and no bots.
- `setup-provider-bad` refuses a key the provider rejects and saves nothing.
- `setup-provider-good` stores a key the provider accepts and lists the provider in the On group, as the default.
- `setup-starter-bot` makes Milo with the first provider that is added, once: not for a bad key, not again after Milo is deleted.
- `setup-bot` creates a second bot from the welcome step's New bot dialog and opens it in chat.
- `setup-first-message` sends the first message from the chat page and shows the reply.

## How to get to it (user POV)

- Open `/` on an empty app and choose the `Add a provider` link, which opens `/settings#provider-form`. That form is gone (#179) until #176 brings an Add button back, so the link opens the Providers section and a provider is added through the API.
- Open `/settings` from the `Settings` link at the bottom of the chat sidebar.
- After a bot exists, open `/` and message it.

## Driving it with vd.mjs

Preconditions:

- A fresh run from `launch.sh`, not seeded. `doctor.sh` passes. `vd.mjs browser-start` has run, then `vd.mjs signin` (it only sets the password, so the app still has no providers and no bots). Without it `goto /` shows the sign-in page and the `.welcome-main` step times out. To drive the sign-in page itself, skip `signin` and open `/login`.

- **Welcome.** Run `vd.mjs goto /` then `vd.mjs text --selector ".welcome-main"`. The text contains `0 of 2 steps done`, `Not added yet` and `Needs a provider first`, and the `Create a bot` link is disabled until a provider exists.
- **Open settings.** Run `vd.mjs click --role link --name "Add a provider" --exact` and `vd.mjs wait --url /settings`. The Settings page opens on Providers, which says `No providers yet.` and has no Add form.
- **Bad key.** Run `vd.mjs api POST /api/providers '{"name":"My OpenRouter","kind":"openrouter","apiKey":"bad-key"}'`. It answers 400 with `OpenRouter did not accept this key (401). Check the key and try again. Nothing was saved.`
- **Good key.** Run the same call with `"apiKey":"good-key"`: it answers 201 with `starterBot` `Milo`. Reload `/settings#/settings/providers`: `#providers` has an `On` group that lists `My OpenRouter` with the OpenRouter icon, a `Default` chip and `Used by Milo`.
- **Milo.** After the good key, `vd.mjs api GET /api/bots` lists one bot, `Milo` on `z-ai/glm-5.3-flash`. After the bad key it listed none.
- **Create bot.** Run `vd.mjs goto /`, `vd.mjs click --role link --name "Create a bot"`: the New bot dialog opens (`Name`, `Instructions`, `Provider`, `Model`, `Create bot`). Run `vd.mjs fill --role textbox --name "Name" --value "Scout"`, `vd.mjs fill --role textbox --name "Instructions" --value "You are Scout."`, `vd.mjs fill --role combobox --name "Model" --value "fake/alpha"`, `vd.mjs click --role button --name "Create bot"`. The dialog closes and the chat page opens on Scout. `vd.mjs api GET /api/bots` lists `Scout` on `fake/alpha`. Settings has no Bots section: bots are made, edited and deleted on the chat page.
- **First message.** Chat opens on Milo, the oldest bot. Run `vd.mjs goto /`, `vd.mjs click --role button --name "Scout. "` (with the trailing space) to choose Scout, then `vd.mjs fill --role textbox --name "Message" --value "hello there"`, `vd.mjs click --role button --name "Send"`, `vd.mjs wait --text "Echo from fake/alpha"`. `#log` shows `hello there` and `Echo from fake/alpha: You are Scout. hello there`.
- **Proof.** Run `vd.mjs snapshot --selector "#log" --path first-run-setup/01-chat-reply.aria.txt` and `vd.mjs screenshot --path first-run-setup/01-chat-reply.png`. Then `vd.mjs api GET /api/bots/<Scout id>/conversations` lists one chat with preview `hello there`, and `vd.mjs fake log` shows one request to `fake/alpha` whose last message starts `You are Scout.`
- **Milo stays deleted.** Last, so the steps above still see him. Run `vd.mjs goto /`, `vd.mjs click --role button --name "Actions for Milo"`, `vd.mjs click --role menuitem --name "Delete"`. The dialog `Delete Milo?` says his chats go with him and his workspace folder stays, and `vd.mjs api GET /api/bots` still lists him. Run `vd.mjs click --role button --name "Delete Milo"`: the row leaves the sidebar and `vd.mjs api GET /api/bots` lists only Scout. Delete Scout the same way (`Actions for Scout`, `Delete`, `Delete Scout`), so no bots are left. Then add a provider named `Second` with key `good-key` (`vd.mjs api POST /api/providers '{"name":"Second","kind":"openrouter","apiKey":"good-key"}'`), and `vd.mjs api GET /api/bots` still lists `[]`. A list that is not empty means Milo came back. Scout is deleted first so that a missing mark cannot hide behind a bot that is still there.

## Gotchas

- `--label Name` matches two fields on `/settings` (provider and secret). Use the ids above.
- The model list comes from the fake (`fake/alpha`, `fake/beta`, `fake/fallback`); `#model-hint` reads `4 models available. Pick one or type a name.` The fourth, `z-ai/glm-5.3-flash`, is the model Milo prefers on OpenRouter; without it in the list Milo is skipped.
- A duplicate provider name or bot name is refused; start from a fresh run to repeat the journey.
- Seeding first (`vd.mjs seed`) hides the welcome state. Run this feature before seeding, or relaunch.
