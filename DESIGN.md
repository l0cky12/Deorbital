# Design

Quiet and flat: the tokens in `src/web/app.css`, system font, one blue accent. The problems here are layout and states, not decoration. The subject is a workshop bench and a flight log: tools where the hand reaches, and a plain record of what happened, in order. Bots are workers the person supervises, not characters.

Tokens, the type scale, radii, shadows, contrast and the vocabulary rule are checked by `test/design-lint.test.ts`. What follows is only what a check cannot see.

## Judgment calls
- The accent colour is for the primary action, a request waiting on the person, and focus. Nothing else.
- The bot colours `--bot-1` to `--bot-8` say which bot, never a state or an action.
- Muted text sits only on `bg` or `surface`. On a `--hover` or `--tint` fill, text is `text`.
- One filled accent button per region, and it rests `--tint` until there is something to do. An idle page shows the accent once. Other buttons are bordered surface buttons. Buttons in a list or toolbar have no border and fill with `--hover`. Destructive actions are text in the error colour, never filled.
- Meta and status lines are 13px, in `--mono` only when the text is machine text (paths, ids, commands, model names, times, keys).
- Spacing: related controls 8px apart, unrelated groups 24px or more, page gutters 16px.
- Empty and first-run states say what is missing and offer the next action as an enabled primary button. A step that cannot be taken yet is shown greyed with the reason.
- Errors are inline, next to the thing that failed, in the error colours. The page never dies into a red box alone.
- Feedback goes where the action was: a change saved from a row reports on that row.
- One form is one card, with its footer under its own rows. Splitting a form's fields across cards hides which Save saved what.
- A state has one name. A switch labelled "Paused" beside notes that say "off" reads as two states.
- "Default" names a real rule. Show what it resolves to.
- Per-bot actions live in that bot's "…" menu, not in a global button row.
- The sidebar lists bots in groups. Unread is a badge. It never lists a bot's chats, shows times or dates, or has tabs or a pinned tile. The person rated a roster with those about -3/10 and asked for a flat list like a messenger's.
- A drawer closes whenever the address changes, not only on a pick.
- Animate only a state change. Use presence, colour and weight otherwise.
- Message actions (Copy, Edit, Regenerate) show on hover, focus or tap, in space that is always reserved.
- Never stack more than 5 controls in one header row.
- Never put a destructive action at the same visual level as navigation.
