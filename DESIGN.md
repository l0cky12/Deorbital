# Design

Grounded in what is already here: the tokens in `src/web/app.css`, system font, one blue accent, flat surfaces, no gradients. The app's problems are layout and states, not decoration, so the design stays quiet and fixes hierarchy instead.

## Subject
A workshop bench and a flight log: tools laid out where the hand reaches, and a plain record of what happened, kept in order. Bots are workers the person supervises, not characters.

## Colours (4 to 6, from `app.css`)
- background: `#f6f6f4` (page), surface `#ffffff` (raised things: cards, inputs, menus)
- text: `#1d1d1b`; muted text: `#6b6b66`
- accent: `#2f5bea` (the user's own words in the thread, the one primary action per view, live/focus states; nothing else)
- status: error `#8a1f17` on `#fdecea`, ok `#1d5e2f` on `#e7f4ea`
- line: `#deded9` for 1px borders where a surface edge is needed
- The dark scheme keeps the same roles with its existing values; every new element must style from the variables, never hard-code a hex.

## Type (one family)
- body and display: system UI stack (`system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`), 16px, line height 1.5, max 65ch for reading text
- meta and status lines: the same stack at 13px, or `ui-monospace` only where the thing shown is machine text (paths, ids, commands)

## Type scale
13 (meta) / 16 (body, controls) / 18 (page section) / 24 (page title). Nothing between or above without a reason.

## Spacing
4 / 8 / 12 / 16 / 24 / 32. Related controls sit 8px apart; unrelated groups sit 24px or more apart; page gutters are 16px.

## Radius
8px controls and inputs, 12px panels and menus, 14px message bubbles, 999px only for true pills (the bell count, file chips).

## Components
- buttons: one filled accent button per view (the primary action); everything else is a bordered surface button that darkens its border on hover; destructive actions are text in the error colour, never filled
- forms: every select shows the currently chosen value as its text; a select with nothing to choose is hidden, not shown empty
- empty states: say what is missing and offer the next action as an enabled primary button; never a row of disabled buttons as the only content
- loading: the pending message shows a pulsing "…"; nothing else animates; all motion stops under `prefers-reduced-motion`
- errors: inline, in the error colours, next to the thing that failed; the page never dies into a red box alone
- menus: per-chat actions (rename, archive, delete) live in a menu on the chat they apply to, not in a global button row

## Never (each with the alternative)
- never stack more than 5 controls in one header row; instead, move navigation into a sidebar or drawer, and per-item actions into that item's menu
- never show an empty select or a row of disabled buttons as a page's only content; instead show the first-run state with an enabled primary action
- never restate a page's shared tokens as inline CSS; instead put colours, spacing and control looks in `app.css`
- never put a destructive action at the same visual level as navigation; instead bury it in the item's menu, in error colour
- never animate anything that is not a state change; instead use presence, colour and weight

## Learned from edits
(empty; rules land here after the user hand-edits a shipped screen)
