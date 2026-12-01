# Product

Who it is for: one person running their own assistant bots on their own machine, over their own provider keys.

What they are trying to get done: talk with a bot that can actually do things (tools, schedules, handoffs, MCP), keep track of what it did, and stay in control of what it spends and what it is allowed to do next.

This page's one job: let the person pick a bot, follow the conversation, and answer the bot when it asks for something, without the chrome getting between them and the thread.

What they see before and after this page: bots are created and configured in Settings; what a bot spent is on the Usage page. The chat page is where everything else happens.

Words they use for things: bot, chat, message, run, approval, memory, tools, schedule. The UI never says "conversation" where the person says "chat", and never says "agent".

## States the page owns

- No bots yet: the page's job becomes "help create the first bot". This is a first-run state, not an error.
- A bot with no chats yet: offer the first message, not an empty void.
- A bot waiting on the person: the waiting thing (approval, question) is visible without scrolling or hunting.
- A run in progress: the person can tell it is working, and can stop it.
