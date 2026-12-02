# Design

Grounded in what is already here: the tokens in `src/web/app.css`, system font, one blue accent, flat surfaces, no gradients. The app's problems are layout and states, not decoration, so the design stays quiet and fixes hierarchy instead.

## Subject
A workshop bench and a flight log: tools laid out where the hand reaches, and a plain record of what happened, kept in order. Bots are workers the person supervises, not characters.

## Colours (4 to 6, from `app.css`)
- background: `#f6f6f4` (page), surface `#ffffff` (raised things: cards, inputs, menus)
- text: `#1d1d1b`; muted text: `#6b6b66`
- accent: `#2f5bea` (the primary action, a request that is waiting on the person, the dot that marks a bot with something new for them, focus; nothing else)
- quiet fills: `--hover` and `--tint` are the text colour at 6% and 9%, so they sit on any surface in both schemes. Hover is `--hover`; the selected chat and the person's own message are `--tint`. `--accent-soft` (`#e9eefd`) is the fill of a waiting question or approval and of a search match.
- status: error `#8a1f17` on `#fdecea`, ok `#1d5e2f` on `#e7f4ea`
- bot identity: `--bot-1` to `--bot-8` (red `#e5484d`, orange `#f76b15`, yellow `#f2c200`, green `#30a46c`, teal `#12a594`, blue `#3e8ce0`, violet `#8e4ec6`, pink `#e93d82`) fill the avatar bodies, with `--bot-eye` (`#1d1d1b`) eyes. They are bright enough for both schemes, so one set serves both. They mark which bot, never state or action: nothing else on the page uses them, and the accent stays the only colour for actions and badges.
- line: `#deded9` for 1px borders where a surface edge is needed
- The dark scheme keeps the same roles with its existing values; every new element must style from the variables, never hard-code a hex.
- Muted text sits only on `bg` or `surface` (4.9:1 and 5.4:1 light, 6.5:1 and 5.9:1 dark). On a `--hover` or `--tint` fill it can drop under 4.5:1 (4.4:1 on a hovered row in light), so text on a fill is `text`.

Changed with the chat rebuild: the person's own messages are no longer filled with the accent. The chat page now has a sidebar with a primary action and a waiting card that has to be seen first; four accent bubbles in a thread beat both. Own messages are a `--tint` bubble on the right, the bot's are plain text on the left.

## Type (one family)
- body and display: system UI stack (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`), 16px, line height 1.5, max 65ch for reading text
- meta and status lines: the same stack at 13px, or `--mono` only where the thing shown is machine text (paths, ids, commands, model names, times, keys)
- the sidebar's meta (previews, times, group labels, the wordmark) is 13px; chat names are 16px regular, so a name reads first without bolding a whole list, and the switcher's bot name is 16px semibold. The Today / Yesterday / Earlier labels are 13px semibold uppercase with .04em tracking. A row's time is in the UI face with tabular digits, since it can say "Sat" or "Nov 3"
- weights: regular and semibold only

## Type scale
13 (meta) / 16 (body, controls) / 18 (page section) / 24 (page title). Nothing between or above without a reason.

## Spacing
4 / 8 / 12 / 16 / 24 / 32. Related controls sit 8px apart; unrelated groups sit 24px or more apart; page gutters are 16px.

## Radius
8px controls, inputs, list rows and the New chat button, 12px panels and menus, 14px message bubbles, 4px small marks (key caps, search matches, loading bars), 999px only for true pills (the bell count, file chips, the memory switch, the bot switcher, unread dots).

## Depth
Flat, with 1px `line` borders where an edge is needed. The one shadow (`--shadow`) is for things that float over the page: menus, the search palette, the drawer, dialogs. Behind a dialog or the drawer the page dims with `--scrim`.

## Components
- buttons: one filled accent button per region (the primary action): New chat in the sidebar, Send in the thread, Approve on an approval, the current step on first run. A filled button that cannot be pressed turns `--tint`, so an idle page shows the accent once. Other buttons are bordered surface buttons whose border takes the accent on hover; controls that sit in a list or a toolbar (rows, icon buttons, menu items) have no border and fill with `--hover`; destructive actions are text in the error colour, never filled. Changed from "one per view": a sidebar and a thread are on screen together and each has its own primary action.
- sidebar: the open bot's chats, kept quiet. Top: the bot switcher, a pill with the bot's avatar, its name and a chevron, which opens the bot list (in the order the bots were made, a dot on any with something new); at the right of the same row, a search icon that opens the Ctrl+K palette. Under it, New chat: a full-width filled accent button with a + and its label. Then the chats under Today / Yesterday / Earlier, by when each was last written to, newest first: one 60px row per chat, its name and time on the first line, and under them the bot's last reply as one muted line of plain text, with Markdown marks stripped (no `**`, ever). A chat that a job wrote to moves to the top with its new reply; which bot has something new is the switcher's dot. Opening a bot opens its top chat. Rename, archive and delete sit behind a "…" that takes the time's place on hover or focus. At the bottom, over a 1px line, the small Deorbital wordmark and muted Usage and Settings icons. Changed from a roster of bots: the person rated the bot list under a big search field about -3/10 ("putting the bots list at the top, plus the big search field, just looks terrible") and asked for a list of chats with one clear primary action.
- avatars: a flat blob body with two dark eyes, one of seven shapes and eight colours, dealt in the order bots were made (colour steps by 3, shape by 2), so neighbours differ and the first 56 bots never repeat. No uploads, no gradients, no outlines.
- chat title: the open chat's title in the thread header is a button that lists the bot's chats grouped as the sidebar groups them, with New chat at the top and Manage chats at the bottom.
- thread: 65ch of text in a 44rem column that the message box and waiting cards share. Copy, edit and regenerate show on hover, on keyboard focus, and after a tap on a touch screen; the space they take is always there, so nothing moves.
- waiting question or approval: above the message box, `--accent-soft` with an accent border, always in view
- forms: every select shows the currently chosen value as its text; a select with nothing to choose is hidden, not shown empty
- empty states: say what is missing and offer the next action as an enabled primary button; never a row of disabled buttons as the only content
- loading: the served page already holds the layout with loading bars where the bot, the chats and the messages will be, so nothing moves when they arrive. The bars and the pending message's "…" pulse; the drawer slides; nothing else animates; all motion stops under `prefers-reduced-motion`
- first run: one line on what Deorbital is, then the two steps (add a provider, create a bot), each with its state and its own action. A step that cannot be taken yet is shown, greyed, with the reason
- errors: inline, in the error colours, next to the thing that failed; the page never dies into a red box alone
- menus: per-chat actions (rename, archive, delete) live in a menu on the chat they apply to, not in a global button row
- icons: inline SVG from one hand-drawn set, 24px grid, 2px round stroke, drawn at 16px. No emoji, no icon fonts

## Never (each with the alternative)
- never stack more than 5 controls in one header row; instead, move navigation into a sidebar or drawer, and per-item actions into that item's menu
- never show an empty select or a row of disabled buttons as a page's only content; instead show the first-run state with an enabled primary action
- never restate a page's shared tokens as inline CSS; instead put colours, spacing and control looks in `app.css`
- never put a destructive action at the same visual level as navigation; instead bury it in the item's menu, in error colour
- never animate anything that is not a state change; instead use presence, colour and weight
- never leave message actions visible at rest; instead show them on hover, focus or tap
- never list bots as rows in the sidebar; instead the switcher at its top opens the bot list, and the sidebar lists the open bot's chats
- never filter the sidebar with a tab bar; instead a dot on the switcher says another bot has something new, and the bell lists it
- never show raw Markdown in a preview; instead strip the marks and keep the words

## Learned from edits
(empty; rules land here after the user hand-edits a shipped screen)
