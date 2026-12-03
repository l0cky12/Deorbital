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
- errors: inline, in the error colours, next to the thing that failed; the page never dies into a red box alone. A row's failure is its own error line; the facts around it (when it was checked) stay muted
- menus: per-bot actions live in the "…" menu on the bot they apply to, not in a global button row
- icons: inline SVG from one hand-drawn set, 24px grid, 2px round stroke, drawn at 16px. No emoji, no icon fonts

## Settings page
A settings screen, not a long form: a section list on the left and one section on the right. Same tokens, same icon set, same 720px drawer breakpoint as the chat page.
- sections: eleven, each with a slug and a `#/settings/<slug>` hash: About me (`about`), Account (`account`), Devices (`devices`), Providers (`providers`), Fallback model (`fallback`), Bots (`bots`), Schedules (`schedules`, with the All schedules card at its end), Watches (`watches`), Triggers (`triggers`), Memories (`memories`), Tool permissions (`permissions`). Account exists only when the install asks for a sign-in; otherwise its row, its search words and its address are gone. Plain `/settings` opens About me. An unknown hash opens About me, so `#/settings/data` from the removed Your data page does too; an old `#<element-id>` link opens the section that holds that element.
- nav (256px, `bg`, a 1px `line` on its right edge): a back link to Chat, the "Search settings" field, then the rows under four muted group labels: You (About me, Account, Devices), Models (Providers, Fallback model), Bots (Bots, Schedules, Watches, Triggers), Memory and tools (Memories, Tool permissions). A row is a 16px icon and a 16px label, 36px tall, 8px radius; hover is `--hover`, the open section is `--tint` with `text`-coloured label and semibold weight. No border, no bar, no glow. The footer is the Deorbital mark and a quiet Usage link.
- nav search: matches a section's label and every word in it (field names, hints), so "cron" finds Schedules and "key" finds Providers. Group labels with no matching row hide. No match says so in one line. Enter opens the first match, Escape clears.
- content pane: up to 45rem wide, centred in the space beside the nav, 32px top padding (24px under 720px). The section title is 24px semibold; its intro is 16px `muted`, 65ch. Then cards, 24px apart.
- cards: `surface`, 1px `line`, 12px radius, with a 13px semibold `muted` label 8px above. Inside, one row per setting, 12px 16px padding, rows split by 1px `line`. A row is the setting name (16px) with any helper text under it (13px `muted`) on the left, and the control on the right, up to 18rem wide. A control that needs the full width (a textarea, a list of switches) sits under the name. When the card is narrower than 520px every row's control drops under its name at full width, buttons included (a text-only destructive action keeps its own width, on the right); only a fold's summary keeps its count on the line.
- card footer: the form's status line on the left, its buttons on the right, split from the rows by 1px `line`. One form is one card, with its footer under its own rows. One filled accent button per card at most, and it stays `--tint` until there is something to save: a form until its first edit (an edit typed and taken back does not count), Import until a file is picked, Save fallback while the pick equals the current fallback. It turns on with the first edit, not when every field is valid, so a missing field still gets its message. An idle section shows no accent. Destructive actions (Remove, Delete, Forget) are text in `error-text` with no border or fill; armed for the second click they turn semibold and say "Click again to …".
- card notes: a sentence that explains a whole card (what the rule choices mean, when the fallback is used) sits under the card, 13px `muted`, 8px below it, not inside a row.
- lists (providers, bots, schedules, memories, rules, import notes): rows inside a card. Row actions are quiet buttons (no border, `--hover` on hover), right-aligned. A list that is loading says "Loading…", an empty one says what is missing and where to add it, and a failed load says so in the error colours in every list still waiting. A change saved from a row (a tool rule) reports on that row, under its name, not in a footer far from it.
- a one-time value (a new trigger's secret) is a card in the waiting look, `--accent-soft` with an accent border, brought into view with its copy button focused; its one filled button says the person saved it, and pressing it clears the value from the page.
- settings that save at once (a tool rule, a schedule's or watch's switch) say so in the card note, since there is no Save beside them.
- long on/off lists (a bot's tools and skills) fold: a row with the list's name, the names that are on, and a count, that opens to the switches. A fold with nothing on shows only the count.
- tool rules: each row is the tool's name and a select whose first choice is "Default", the rule that follows from the tool's declared risk, shown in brackets. Under 520px the name sits left-aligned over a full-width select.
- on/off settings (a bot's tools and skills, a schedule, a watch) are the chat page's switch: 28 x 16px pill, `text` when on, a `muted` outline when off. In a list the switch carries its state as a word, "On" or "Off", and the same word is used in its status lines; never a second name like "Paused" for the same state.
- field errors: when the server's message names a field, it shows under that field (13px, `error-text`), the field gets `aria-invalid` and `aria-describedby`, and the footer status stays empty. Typing in the field clears both. A message that names no field goes in the footer.
- unsaved edits: a form with edits not yet saved is dirty. Picking another section while it is dirty shows a bar at the top of the content pane, `--accent-soft` with an accent border (it is waiting on the person): "Your changes to <form> are not saved. Discard them to open <section>." with Keep editing (filled) and Discard changes (error text). The address stays on the open section until the person discards. An action inside a section that would replace an edit (Edit on another bot) asks through the same bar. Leaving the page asks through the browser.
- under 720px: the nav is the drawer from the chat page (left, `--shadow`, `--scrim` behind, slides 200ms, still under reduced motion). It opens with the open section's row focused, and closes on a pick, Escape, the scrim, or any change of address. A 56px bar on top holds the drawer button and the open section's name, so the section's own 24px title is hidden and not said twice. Nav rows, buttons and inputs are 44px tall. Nothing scrolls sideways.

## Never (each with the alternative)
- never stack more than 5 controls in one header row; instead, move navigation into a sidebar or drawer, and per-item actions into that item's menu
- never show an empty select or a row of disabled buttons as a page's only content; instead show the first-run state with an enabled primary action
- never restate a page's shared tokens as inline CSS; instead put colours, spacing and control looks in `app.css`
- never put a destructive action at the same visual level as navigation; instead bury it in the item's menu, in error colour
- never animate anything that is not a state change; instead use presence, colour and weight
- never leave message actions visible at rest; instead show them on hover, focus or tap
- never list a bot's chats, show times or dates, or add tabs or a pinned tile to the sidebar; instead it lists bots in groups, and unread is a badge

## Learned from edits
Rules from the settings redesign's review rounds (no hand edits to a shipped screen yet):
- An accent button over an empty form asks for work that has not started. Add forms rest `--tint` like Save does.
- One form, one card. Splitting a form's fields across cards hid which Save saved what; a long form folds its long lists instead.
- A filled button that has nothing to do is `--tint`. Three idle accent buttons on one screen read as three things to do.
- Feedback goes where the action was. A rule saved from row 6 that reports in a footer is missed.
- "Default" names a real rule. A select that says only "Default" makes the person guess; show what it resolves to.
- A state has one name. A switch labelled "Paused" beside notes that say "off" reads as two states.
- A drawer closes whenever the address changes, not only on a pick, or Back leaves it covering the section it opened.
