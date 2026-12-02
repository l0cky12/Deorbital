# Chat

A person picks a bot, sends a message, sees the reply stream in, and can start new chats, search every chat, stop a run, edit a sent message, regenerate a reply, switch memory off for one chat, and attach files.

## Sub-features

- `chat-send` sends a message and shows the bot's reply under `Messages`.
- `chat-new` starts another chat with the same bot from `New chat`.
- `chat-stored` keeps the transcript, newest chat first.
- `chat-regenerate` replaces the last reply with a new one.
- `chat-edit` edits a sent message and resends it.
- `chat-stop` stops a run mid-reply and marks it `Stopped`.
- `chat-search` finds text in any chat with Ctrl+K.
- `chat-memory-switch` turns the bot's memory off for one chat.
- `chat-attach` saves attached files in the bot's workspace and tells the bot where they are.

## How to get to it (user POV)

- Open `/`, choose a bot in the sidebar, type in the `Message` box, choose `Send`.
- Choose `New chat` (the plus button) for another chat with the selected bot.
- Press Ctrl+K or choose `Search` to search every chat.
- Click a message to show its `Copy`, `Edit` and `Regenerate` buttons (on a device with hover they show on hover).
- While a reply is streaming, choose `Stop`. Choose `Attach files` to add files.

## Driving it with vd.mjs

Preconditions:

- A seeded run (`vd.mjs seed`): bots `Alpha` and `Tooly`, plus `Milo`, the starter bot the provider makes. `vd.mjs fake reset` has run so the queue is empty.

- **Send.** Run `vd.mjs goto /`, `vd.mjs click --role button --name "Alpha. "`, `vd.mjs fill --role textbox --name "Message" --value "first question"`, `vd.mjs click --role button --name "Send"`, `vd.mjs wait --text "Echo from fake/alpha"`. `vd.mjs text --selector "#log"` shows `first question` and `Echo from fake/alpha: You are Alpha. first question`.
- **Regenerate.** Run `vd.mjs fake script '[{"text":"Regenerated answer."}]'`, `vd.mjs click --selector "#log .msg.assistant .body"` (the buttons appear after this click), `vd.mjs click --role button --name "Regenerate"`, `vd.mjs wait --text "Regenerated answer."`. The old reply is replaced, not appended.
- **Edit.** Run `vd.mjs fake script '[{"text":"Answer to the edit."}]'`, `vd.mjs click --selector "#log .msg.user .body"`, `vd.mjs click --role button --name "Edit"`. A textbox named `Edit your message` appears with `Cancel` and `Save and resend`. Run `vd.mjs fill --role textbox --name "Edit your message" --value "edited question"`, `vd.mjs click --role button --name "Save and resend"`, `vd.mjs wait --text "Answer to the edit."`. `#log` shows `edited question` and the new answer.
- **Search.** Run `vd.mjs press Control+k`, `vd.mjs wait --role dialog --name "Search chats"`, `vd.mjs fill --role combobox --name "Search chats" --value "edited"`, `vd.mjs wait --role option`. The listbox `Search results` shows an option `edited question You, to Alpha · <time>` with `edited` marked. `vd.mjs press Enter` opens that chat. Capture `vd.mjs screenshot --path chat/02-search.png`.
- **New chat.** Run `vd.mjs click --role button --name "New chat" --exact`. The `Messages` log is empty. Send `second chat`. `vd.mjs api GET /api/bots/<Alpha id>/conversations` lists the chats, newest first, the newest with preview `second chat`.
- **Stored.** Run `vd.mjs api GET /api/conversations/<chat id>/messages`. It returns the user messages and replies in order.
- **Memory switch.** Run `vd.mjs uncheck --role switch --name "Memory"`. `vd.mjs api GET /api/bots/<Alpha id>/conversations` shows `"memory": false` for that chat.
- **Stop.** Run `vd.mjs fake reset`, then `vd.mjs fake script '[{"text":"This is a deliberately long answer that streams slowly so the Stop button has time to work on it.","chunkDelayMs":400}]'`, send a message, `vd.mjs wait --role button --name "Stop"`, `vd.mjs click --role button --name "Stop"`. The reply ends partway (`This is a deliberately l`) with the note `Stopped`, and `Send` is back.
- **Attach.** Run `printf 'attachment body\n' > /tmp/vd-note.txt`, `vd.mjs upload --selector 'input[type=file]' /tmp/vd-note.txt`. `#files` lists `vd-note.txt` and `16 B`. Send `see file`. The transcript lists the file, the provider's prompt names `<id>/vd-note.txt (16 bytes, uploaded as "vd-note.txt")` (see `vd.mjs fake log`), and `data/workspaces/<Alpha id>/attachments/<id>/vd-note.txt` exists.
- **Proof.** Run `vd.mjs snapshot --selector "#log" --path chat/01-log.aria.txt` and `vd.mjs screenshot --path chat/01-log.png`.

## Gotchas

- The headless browser reports no hover, so the message buttons never appear on their own. Click the message body first, or the `Copy`, `Edit` and `Regenerate` clicks time out.
- The provider receives `<About me text>\n\n<instructions>\n\n<message>` for the first turn and `...Conversation so far:\n...` after that. A scripted entry is taken by the next provider call of any bot, so `fake reset` and script right before the send. Leftover entries answer the wrong message.
- Two buttons match `New chat` by substring when a bot has no chats yet. Use `--exact`. Likewise `--name "Alpha. "` (trailing space) avoids `Actions for Alpha`.
- Sending to a bot over its daily cap returns HTTP 402 and no reply; see `usage-caps.md`.
- Every sent message creates an empty `attachments/<id>/` folder in the workspace, with or without files. Assert on the folder that holds `vd-note.txt`, not on the folder count.
