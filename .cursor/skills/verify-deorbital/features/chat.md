# Chat

A person picks a bot in the sidebar, sends a message, sees the reply stream in, and can search every chat, stop a run, edit a sent message, regenerate a reply, switch memory off for one chat, and attach files. The page shows one chat per bot: a bot opens its newest chat, and older ones are reached through search. A panel on the right shows and edits the open bot's four fields.

## Sub-features

- `chat-send` sends a message and shows the bot's reply under `Messages`.
- `chat-regenerate` replaces the last reply with a new one.
- `chat-edit` edits a sent message and resends it.
- `chat-stop` stops a run mid-reply and marks it `Stopped`.
- `chat-search` finds text in any chat with Ctrl+K and opens that chat.
- `chat-memory-switch` turns the bot's memory off for one chat.
- `chat-attach` saves attached files in the bot's workspace and tells the bot where they are.
- `chat-bot-panel` shows the open bot's Name, Instructions, Provider and Model, saves edits, and collapses or resizes.
- `chat-new-bot` creates a bot from `Add a bot` in the New bot dialog.
- `chat-bot-menu` duplicates, hides or deletes a bot from its `Actions for <Bot>` menu.

## How to get to it (user POV)

- Open `/`, choose a bot in the sidebar (it opens its newest chat), type in the `Message` box, choose `Send`.
- Press Ctrl+K or choose `Search every chat` to search every chat.
- Click a message to show its `Copy`, `Edit` and `Regenerate` buttons (on a device with hover they show on hover).
- While a reply is streaming, choose `Stop`. Choose `Attach files` to add files.
- The `Bot panel` button in the header collapses or expands the panel; its left edge resizes it.
- `Add a bot` at the top of the sidebar opens the New bot dialog. Each row's `Actions for <Bot>` button opens that bot's menu.
- There is no `New chat` button: a bot opens one chat, its newest. A new conversation starts on a bot's first message, or from a wake, a trigger or a schedule, and is named after its source.

## Driving it with vd.mjs

Preconditions:

- A seeded run (`vd.mjs seed`): bots `Alpha` and `Tooly`. `vd.mjs fake reset` has run so the queue is empty.

- **Send.** Run `vd.mjs goto /`, `vd.mjs click --role button --name "Alpha. "`, `vd.mjs fill --role textbox --name "Message" --value "first question"`, `vd.mjs click --role button --name "Send"`, `vd.mjs wait --text "Echo from fake/alpha"`. `vd.mjs text --selector "#log"` shows `first question` and `Echo from fake/alpha: You are Alpha. first question`.
- **Regenerate.** Run `vd.mjs fake script '[{"text":"Regenerated answer."}]'`, `vd.mjs click --selector "#log .msg.assistant .body"` (the buttons appear after this click), `vd.mjs click --role button --name "Regenerate"`, `vd.mjs wait --text "Regenerated answer."`. The old reply is replaced, not appended.
- **Edit.** Run `vd.mjs fake script '[{"text":"Answer to the edit."}]'`, `vd.mjs click --selector "#log .msg.user .body"`, `vd.mjs click --role button --name "Edit"`. A textbox named `Edit your message` appears with `Cancel` and `Save and resend`. Run `vd.mjs fill --role textbox --name "Edit your message" --value "edited question"`, `vd.mjs click --role button --name "Save and resend"`, `vd.mjs wait --text "Answer to the edit."`. `#log` shows `edited question` and the new answer.
- **Search.** Run `vd.mjs press Control+k`, `vd.mjs wait --role dialog --name "Search chats"`, `vd.mjs fill --role combobox --name "Search chats" --value "edited"`, `vd.mjs wait --role option`. The listbox `Search results` shows an option `edited question You, to Alpha · <time>` with `edited` marked. `vd.mjs press Enter` opens that chat. Capture `vd.mjs screenshot --path chat/02-search.png`.
- **Memory switch.** Run `vd.mjs uncheck --role switch --name "Memory"`. `vd.mjs api GET /api/bots/<Alpha id>/conversations` shows `"memory": false` for the open chat.
- **Stop.** Run `vd.mjs fake reset`, then `vd.mjs fake script '[{"text":"This is a deliberately long answer that streams slowly so the Stop button has time to work on it.","chunkDelayMs":400}]'`, send a message, `vd.mjs wait --role button --name "Stop"`, `vd.mjs click --role button --name "Stop"`. The reply ends partway (`This is a deliberately l`) with the note `Stopped`, and `Send` is back.
- **Attach.** Run `printf 'attachment body\n' > /tmp/vd-note.txt`, `vd.mjs upload --selector 'input[type=file]' /tmp/vd-note.txt`. `#files` lists `vd-note.txt` and `16 B`. Send `see file`. The transcript lists the file, the provider's prompt names `<id>/vd-note.txt (16 bytes, uploaded as "vd-note.txt")` (see `vd.mjs fake log`), and `data/workspaces/<Alpha id>/attachments/<id>/vd-note.txt` exists.
- **Bot panel.** The open bot's fields are in the `Bot` panel: `vd.mjs fill --role textbox --name "Name" --value "Alpha"` edits the name, `vd.mjs click --role button --name "Save"` sends only the fields that changed, and the heading in `main` reads the new name. Run `vd.mjs click --role button --name "Collapse the bot panel"`: `#panel-toggle` reads `aria-expanded="false"` and the `Bot` panel is gone from the snapshot; `vd.mjs click --role button --name "Bot panel"` brings it back. With focus on the panel edge (`--selector "#panel-edge"`), `vd.mjs press ArrowLeft` widens it 16 pixels.
- **New bot.** Run `vd.mjs click --role button --name "Add a bot"`, `vd.mjs wait --role dialog --name "New bot"`. Fill `Name` (`Scout`), `Instructions` (`You are Scout.`), and the `Model` combobox (type `fake/alpha` into it; it is an input, not a select), then `vd.mjs click --role button --name "Create bot"`. The chat opens on Scout and `vd.mjs api GET /api/bots` lists it. Close the run cleanly afterwards: delete Scout from its own `Actions for Scout` menu if the rest of the recipe expects only the seed bots.
- **Duplicate and hide.** Run `vd.mjs click --role button --name "Actions for Alpha"`, `vd.mjs click --role menuitem --name "Duplicate"`: `vd.mjs api GET /api/bots` lists `Alpha copy` with the same instructions, model and tools. Then `vd.mjs click --role button --name "Actions for Alpha copy"`, `vd.mjs click --role menuitem --name "Hide"`: the row leaves the list, `#bots` shows `Show 1 hidden bot`, and choosing it brings the row back.
- **Delete.** Run `vd.mjs click --role button --name "Actions for Alpha copy"`, `vd.mjs click --role menuitem --name "Delete"`. The dialog `Delete Alpha copy?` warns that chats go with it and cannot be undone. `vd.mjs click --role button --name "Delete Alpha copy"` removes it and `vd.mjs api GET /api/bots` no longer lists it.
- **Proof.** Run `vd.mjs snapshot --selector "#log" --path chat/01-log.aria.txt` and `vd.mjs screenshot --path chat/01-log.png`.

## Gotchas

- The headless browser reports no hover, so the message buttons never appear on their own. Click the message body first, or the `Copy`, `Edit` and `Regenerate` clicks time out.
- The provider receives `<About me text>\n\n<instructions>\n\n<message>` for the first turn and `...Conversation so far:\n...` after that. A scripted entry is taken by the next provider call of any bot, so `fake reset` and script right before the send. Leftover entries answer the wrong message.
- A sidebar row's accessible name is `<Name>. <preview>`, or `<Name>, <n> unread. <preview>` when unread. Use `--name "Alpha. "` (trailing space) to avoid also matching `Actions for Alpha`. The sidebar groups rows under headings (`Unread`, `Bots`, the person's own sections), so a bot may sit under `Unread`.
- The bot panel's `Model` field is an input with a datalist, not a `select`: `fill` it, do not `select` it. `Save` is disabled until a field changes, and an edit wakes the run so the first `Save` can take a few seconds.
- Leaving a Settings section with unsaved changes asks `Keep editing` or `Discard changes`; the guard also appears when a form holds an invalid value.
- Sending to a bot over its daily cap returns HTTP 402 and no reply; see `usage-caps.md`.
- Every sent message creates an empty `attachments/<id>/` folder in the workspace, with or without files. Assert on the folder that holds `vd-note.txt`, not on the folder count.
