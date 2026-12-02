# Design

Grounded in what is already here: the tokens in `src/web/app.css`, system font, one blue accent, flat surfaces, no gradients. The app's problems are layout and states, not decoration, so the design stays quiet and fixes hierarchy instead.

## Subject
A workshop bench and a flight log: tools laid out where the hand reaches, and a plain record of what happened, kept in order. Bots are workers the person supervises, not characters.

## Colours (4 to 6, from `app.css`)
- background: `#f6f6f4` (page), surface `#ffffff` (raised things: cards, inputs, menus)
- text: `#1d1d1b`; muted text: `#6b6b66`
- accent: `#2f5bea` (the primary action, a request that is waiting on the person, focus; nothing else)
- quiet fills: `--hover` and `--tint` are the text colour at 6% and 9% (7% and 11% dark), so they sit on any surface in both schemes. Hover is `--hover`; the person's own message is `--tint`. Sidebar rows use the opaque `--hover-bg` and `--tint-bg` instead (the text colour mixed into `bg`: 3% and 9% light, 2% and 7% dark, so a hovered row never reads as the open one), because a row's "…" button and its badge ring sit on the row and must cover what is under them in the same colour. The dark selected row is 1.17:1 against the sidebar, the same as the reference. `--accent-soft` (`#e9eefd`) is the fill of a waiting question or approval and of a search match.
- status: error `#8a1f17` on `#fdecea`, ok `#1d5e2f` on `#e7f4ea`
- bot identity: `--bot-1` to `--bot-8` (red `#e5484d`, orange `#f76b15`, yellow `#f2c200`, green `#30a46c`, teal `#12a594`, blue `#3e8ce0`, violet `#8e4ec6`, pink `#e93d82`) fill the avatar bodies, with `--bot-eye` (`#1d1d1b`) eyes. They are bright enough for both schemes, so one set serves both. They mark which bot, never state or action: nothing else on the page uses them, and the accent stays the only colour for actions and badges.
- line: `#deded9` for 1px borders where a surface edge is needed
- The dark scheme keeps the same roles with its existing values; every new element must style from the variables, never hard-code a hex.
- Muted text sits only on `bg` or `surface` (4.9:1 and 5.4:1 light, 6.5:1 and 5.9:1 dark). On a `--hover` or `--tint` fill it can drop under 4.5:1 (4.4:1 on a hovered row in light), so text on a fill is `text`. The one exception is a sidebar row's preview, which is muted mixed 85/15 with `text` so it holds 4.5:1 on every row fill (lowest: 4.94:1 on the open row in light).

Changed with the chat rebuild: the person's own messages are no longer filled with the accent. The chat page now has a sidebar with a primary action and a waiting card that has to be seen first; four accent bubbles in a thread beat both. Own messages are a `--tint` bubble on the right, the bot's are plain text on the left.

## Type (one family)
- body and display: system UI stack (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`), 16px, line height 1.5, max 65ch for reading text
- meta and status lines: the same stack at 13px, or `--mono` only where the thing shown is machine text (paths, ids, commands, model names, times, keys)
- the sidebar's meta (group labels, previews) is 13px; bot names are 16px regular, so a name reads first without bolding a whole list
- weights: regular and semibold only

## Type scale
13 (meta) / 16 (body, controls) / 18 (page section) / 24 (page title). Nothing between or above without a reason.

## Spacing
4 / 8 / 12 / 16 / 24 / 32. Related controls sit 8px apart; unrelated groups sit 24px or more apart; page gutters are 16px.

## Radius
8px controls, inputs and list rows, 12px panels, menus and bot rows, 14px message bubbles, 4px small marks (key caps, search matches, loading bars), 999px only for true pills (the bell count, file chips, the switch, unread badges, the round search, add and footer buttons).

## Depth
Flat, with 1px `line` borders where an edge is needed. The one shadow (`--shadow`) is for things that float over the page: menus, the search palette, the drawer, dialogs. Behind a dialog or the drawer the page dims with `--scrim`.

## Components
- buttons: one filled accent button per region (the primary action): Send in the thread, Approve on an approval, the current step on first run. A filled button that cannot be pressed turns `--tint`, so an idle page shows the accent once. Other buttons are bordered surface buttons whose border takes the accent on hover; controls that sit in a list or a toolbar (rows, icon buttons, menu items) have no border and fill with `--hover`; destructive actions are text in the error colour, never filled. The sidebar has no filled button: search and add-a-bot are quiet round icons.
- sidebar: a quiet list of bots, one row per bot, and nothing else (no chat list, no tabs, no tile, no search field). Top: two small round icon buttons on the right, search (opens the Ctrl+K palette) and add a bot (goes to Settings' new-bot form). Then the rows: avatar with a count badge when something waits on you (past 99, a plain dot, because "99+" covered the bot's face), the bot's name, and its last message as one muted line with markdown stripped (yours prefixed "You:"; headings, tables and code blocks left out when the message has prose). No times or dates, no chips. The open bot's row is `--tint-bg`, not a border. Rows sit under small muted 13px labels: Unread first (bots with something waiting, unless muted), then the sections the person made in the order made, then the rest (Bots, or Unassigned when sections exist). Within a group pinned bots come first, then the newest. A bot's "…" menu shows on hover or focus; on a touch screen every row shows it, because a hidden button would still take the tap. Pin and mute marks sit on the row's centre line in the "…" slot, on the column the top and bottom icons share: hover swaps them for the "…" in place, and on touch they sit 8px left of it. Whenever the "…" shows, the text ends 8px short of it. The "…" rests in `--muted` and takes `--text` on hover, focus, press or while its menu is open; a row's menu lines up with the row's right edge. The menu: Pin, Mark as unread or read, Mute, New window, Move to (a section, or a new one), Edit (Settings), Activity, Duplicate, Hide (a quiet "Show n hidden bots" link at the end brings them back), Delete (error colour, after a confirm that says its chats go too). Pin, mute, hide, marked-unread and sections are remembered in this browser and follow changes made in another tab. At the bottom, the Deorbital mark and round Usage and Settings buttons in `--muted`. A 1px `--line` shows under the top buttons or over the footer only while rows run on past that edge. Changed again from a roster with a pinned tile, All / Unread tabs, a search field and a New chat button: the person rated that about -3/10 and asked for a flat list like a messenger's.
- sidebar geometry, measured against the references (1x pixels): rows are 52px fills 4px apart, so 56px from row to row (the reference: 52 and 57); 8px inside the sidebar edge; radius 12. Avatar 36px (the blob is drawn at 44 with a -4 margin, so its shape fills the box like the reference's 34px). 8px from the avatar box to the text (10px from its shape, the reference: 11). Name 16px on a 20px line, preview 13px on a 20px line, straight under it. Badge 20px including a 2px ring in the row's fill, on the avatar's bottom-right corner; past 99 the badge is a 14px dot, ring included, centred where the count's pill is. Group labels 13px on a 20px line, 16px below the row above and 8px above their first row. Under `(pointer: coarse)` every control in the sidebar and its menu is at least 44px; elsewhere 32px.
- sidebar behaviour: the rows keep their order while the pointer is over the list, and take the new order when it leaves, so a row never moves under a click. A bot deleted elsewhere (Settings, another tab) leaves the list on the next poll; if it was open, its reply stops, the next bot opens and a note says why.
- avatars: a flat blob body with two dark eyes, one of seven shapes and eight colours, dealt in the order bots were made (colour steps by 3, shape by 2), so neighbours differ and the first 56 bots never repeat. No uploads, no gradients, no outlines.
- thread header: the bot's name and model. A bot has one chat on this page, its newest; there is no chat switcher, New chat or Manage chats. Search still opens an older chat's message.
- thread: 65ch of text in a 44rem column that the message box and waiting cards share. Copy, edit and regenerate show on hover, on keyboard focus, and after a tap on a touch screen; the space they take is always there, so nothing moves.
- waiting question or approval: above the message box, `--accent-soft` with an accent border, always in view
- forms: every select shows the currently chosen value as its text; a select with nothing to choose is hidden, not shown empty
- empty states: say what is missing and offer the next action as an enabled primary button; never a row of disabled buttons as the only content
- loading: the served page already holds the layout with loading bars where the bot, the chats and the messages will be, so nothing moves when they arrive. The bars and the pending message's "…" pulse; the drawer slides; nothing else animates; all motion stops under `prefers-reduced-motion`
- first run: one line on what Deorbital is, then the two steps (add a provider, create a bot), each with its state and its own action. A step that cannot be taken yet is shown, greyed, with the reason
- errors: inline, in the error colours, next to the thing that failed; the page never dies into a red box alone
- menus: per-bot actions live in the "…" menu on the bot they apply to, not in a global button row
- icons: inline SVG from one hand-drawn set, 24px grid, 2px round stroke, drawn at 16px. No emoji, no icon fonts

## Never (each with the alternative)
- never stack more than 5 controls in one header row; instead, move navigation into a sidebar or drawer, and per-item actions into that item's menu
- never show an empty select or a row of disabled buttons as a page's only content; instead show the first-run state with an enabled primary action
- never restate a page's shared tokens as inline CSS; instead put colours, spacing and control looks in `app.css`
- never put a destructive action at the same visual level as navigation; instead bury it in the item's menu, in error colour
- never animate anything that is not a state change; instead use presence, colour and weight
- never leave message actions visible at rest; instead show them on hover, focus or tap
- never list a bot's chats, show times or dates, or add tabs or a pinned tile to the sidebar; instead it lists bots in groups, and unread is a badge

## Learned from edits
(empty; rules land here after the user hand-edits a shipped screen)
