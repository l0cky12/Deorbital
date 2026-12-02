# Settings redesign: council record

Three members, one fresh run each per round, on the screenshots at 390, 768 and 1440 px, DESIGN.md and the brief's shape section. Members: Codex `gpt-6.2-astra` at high effort, Claude `claude-fable-5-2` at xhigh effort, Grok `grok-4.6` at xhigh effort. No member gave 10/10 in any round, so there is no 10/10 quote to record.

| Round | Commit rated | Codex | Fable | Grok |
|---|---|---|---|---|
| 1 | `a2c101a` | 8 | 7 | 7 |
| 2 | `04219ab` | 8 | 8 | 7 |
| 3 | `ef9c801` | 8 | 7 | 8 |
| 4 | `91a1fa7` | 9 | 8 | 8 |
| 5 | `4ac0759` | 9 | 8 | 8 |
| 6 | `d61617e` | 9 | 8 | 8 |
| 7 | `8268b61` | 9 | 8 | 8 |
| 8 | `d7a558d` | 9 | 8 | 8 |

## Round 1 (`a2c101a`)

### codex

SCORE: 8/10  
VERDICT: The grouped navigation and consistent cards make all eight sections easy to scan, but the About me form gives conflicting save feedback and narrower layouts lose some clarity.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Clear the green “Saved. Every bot sees this from its next reply.” message as soon as About me is edited again. In the leave-warning state, it directly contradicts “Your changes to About me are not saved.”
2. In Tool permissions, make each rule selector full width beneath its label when the card is narrower than 520px. At both 390px and 768px, the selector drops to a new line but stays 192px wide against the right edge, visually separating it from its tool.
3. Replace “Settings” in the sticky mobile bar with the current section name. Update it on initial load and section changes so someone halfway down the Bots or Schedules form can still see where they are.
4. Shorten the empty Skills card on Bots. Lead with “No skills found,” then give the local action: “To add a skill, put a folder containing `SKILL.md` in [skills path].” Render the actual path in wrapping monospace and keep the OpenRouter requirement and instruction-review guidance in one short line.

### fable

SCORE: 7/10
VERDICT: A quiet, well-ordered settings screen that follows the contract at 1440 px, but narrow-width row layout, a few contradictory or unexplained states and some copy slips keep it short of shippable polish.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Tool permissions rows at 768 and 390 px: each select drops under its tool name but stays 12rem wide and right-aligned, so all eight rows are double height with a ragged gap. In `.rows`, give the permission rows' `.row-main` a flex-basis of about 9rem (not 16rem) and narrow the select to 10rem inside the under-520px container, so name and select share one line at both widths.
2. Stray 1px vertical line down the left edge of every 390 px screenshot: `#pane { border-left }` is never reset under 720px. Move the line to `#side { border-right: 1px solid var(--line) }`, which is what DESIGN.md specifies and which the drawer rule already zeroes.
3. Stale success text beside an unsaved edit (`state-leave-bar.png`): the footer still says "Saved. Every bot sees this from its next reply." in green under a changed textarea, directly below a bar saying the changes are not saved. In the `mark` handler, clear that form's status line on first edit, or replace it with muted "Not saved yet."
4. Providers list: the in-use provider's "Remove" is error-red at 50% opacity with no reason given, in both schemes. Replace the faded button with 13px muted text on the row, for example "In use. Move its bots to another provider to remove it."
5. Bots form: "Create bot", Cancel and the status line sit loose on the page background under the Skills card (`.form-foot`), unlike every other form. Put them in a `.card-foot` with a 1px top line inside the last card of the form, so the button and status sit on `surface` in the same place as elsewhere.
6. Validation error (`state-providers-error.png`): the message is in the footer and the API key field that failed is unmarked. Give `#provider-key` a 1px `--error-text` border and `aria-invalid`, move focus to it, and clear both on the next edit.
7. Drawer at 390 px: opening it focuses "Search settings" (`setNav`), which raises the phone keyboard over the eight rows. Focus the current section's row instead; leave search for a tap.
8. The 56px mobile bar reads "Settings" on every section; DESIGN.md says it holds the open section's name. Set `.bar-title` to the open section's label, so a person scrolled deep into the 2,000 px Bots page still sees where they are.
9. Fallback status row at 1440 px wraps after "from My" beside empty space, because the row reserves an 18rem control column for a 90px "Turn off" button. Set that row to `grid-template-columns: minmax(0, 1fr) auto`. Split the sentence into a name ("Fallback is on") with the model and provider as a 13px line under it. Rename the card label "Fallback", which repeats the title, to "Current fallback".
10. Copy: "conversations" in the Your data intro and the import result line becomes "chats" (PRODUCT.md word rule). "137 of 20000 characters" becomes "20,000", matching "5,000" on About me. "Show memories of" becomes "Show memories for", matching "Show schedules for". On About me, drop the visible field label "About me", which is the third repeat after the nav row and title; keep it for screen readers.
11. Schedule rows: "Delete" sits between "Run now" and the on/off switch, about 30px from the switch at 390 px. Order the actions Run now, switch, Delete, with 16px before Delete, so the destructive action is last as it is on Bots and Memories.
12. Nav footer: Usage is an unlabelled chart icon in a permanently filled circle; DESIGN.md asks for "a quiet Usage link". Make it icon plus the word "Usage" with no fill at rest and `--hover` on hover.
13. New bot card: "Workspace folder" is a note laid out as a setting row with an empty control column. Move the sentence to a `.card-note` under the card, shown as a mono path when editing. Set the skills folder path and `SKILL.md` in the Skills hint in `<code>`, as DESIGN.md requires for machine text.
14. The nav search clear "×" is the browser's own glyph, heavier and bluer than the 2px stroke icon set. Hide `::-webkit-search-cancel-button` and use a sprite "×" in `muted` at 16px.

### grok

SCORE: 7/10
VERDICT: A quiet, on-token settings bench with clear sectioning, whose dirty, disabled, and New-bot states still need a pass to ship.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. About me leave-bar state (`state-leave-bar.png`): the card footer still shows green “Saved. Every bot sees this from its next reply.” while the textarea holds an unsaved draft and the leave bar says the opposite. Clear that status (empty the footer line) on the first `input`/`change` that marks the form dirty.
2. Bots, all widths: “Create bot” (and “Cancel” when editing) sits in the page gutter under the Skills card via `.form-foot`. Put status + those buttons in a `.card-foot` on the last New bot card, the same footer pattern as About me / Add a provider / Add schedule.
3. Providers list: a provider that is in use renders a 50%-opacity “Remove” (`button:disabled` in `app.css`) next to a full-color one, so the two rows look broken. Drop the button when `usedBy` is non-empty and leave the existing “Used by …” meta (tooltip copy can stay as a `title` on that meta if you want it).
4. Tool permissions at 768 and 390: each rule’s `<select>` stays `width: 12rem; margin-left: auto` (`.rows select`), so it tucks to the right under the name. Under the 520px card query, make those selects `width: 100%; margin-left: 0` so the control fills the row under the label.
5. Your data → Import: replace the native “Choose File / No file chosen” file input with a `.btn` “Choose file” plus the filename in 13px muted text, matching “Download JSON”.
6. 390px top bar: `.bar-title` is hardcoded “Settings”. Set it to the open section’s name (About me, Providers, Fallback model, …) so the 56px bar matches DESIGN.md.

## Round 2 (`04219ab`)

### codex

SCORE: 8/10
VERDICT: The navigation, cards and inline feedback work well across screen sizes, but creating a bot takes too much scrolling and some controls are harder to interpret than they need to be.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. On Bots, “Create bot” sits inside the Skills card, more than two phone screens below Name. Put the optional tools and skills in expandable groups with selected counts, and move the submit button and status into a footer shared by the whole form. When no skills are installed, show the folder instructions only when Skills is expanded.
2. On Tool permissions, move the policy explanations out of the seven-line mobile intro. Use “Choose what this bot can do with each tool” above the bot picker, then show each tool’s built-in behavior beside its label when “Default” is selected. That lets the owner see whether a specific tool will run or ask.
3. In the Tool permissions Rules card, apply the specified 520px card breakpoint to each select. At 390px, the fixed-width select forces even “Ask me questions” onto two lines. Place each select full-width beneath its tool name on narrow cards and keep it right-aligned on wide cards.
4. On Schedules, label each switch “Enabled” or “Paused” beside the control. The bare switch between “Run now” and “Delete” leaves the owner to infer whether it governs future runs or the run they can start now.

### fable

SCORE: 8/10
VERDICT: A quiet, consistent screen that keeps to the style contract at every width and in both schemes; what holds it at 8 is the Bots form's structure, list rows that break at tablet width, and a few small type and copy slips.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. **Bots, "New bot" form footer.** Create bot, Cancel and the form's status line sit inside the "Skills it may use" card, so the submit for a three-card form reads as a skills action. Move that `.card-foot` out of the Skills card into its own unlabelled closing card 16px below it.
2. **Bots, empty Skills card.** When no skills exist, show only the "No skills found…" line and hide the second paragraph ("A bot sees each skill's name…"). Give both paragraphs (`.switches > p`, `#skills-hint`) `max-width: 65ch`; at 1440 they run about 110 characters a line while every other helper wraps at 65ch.
3. **List rows at 768.** In Bots and Memories, Edit/Delete/Forget drop to their own line; Bots misses fitting by about 6px, so each bot row is 108px instead of 68px.
   - Change `.row-main` from `flex: 1 1 16rem` to `1 1 12rem`.
   - Use `9rem` for `#bots` and `#providers`, so those also stay on one line at 390.
   - Keep `16rem` for `#sched-list`, whose prompts need the width.
4. **Tool permissions, "Default".** Seven of eight selects say "Default", which does not say what the bot will do; the person has to classify each tool from the four-line intro. Add a 13px muted helper under each tool name with its built-in rule ("Built in: asks you first" or "Built in: runs on its own"). Then cut the intro's last sentence to "“Default” follows the rule shown under each tool."
5. **Schedules, "When" helper.** The cron examples break mid-expression: at 1440 `*/15 * * *` ends one line and the last `*` starts the next; at 768 `0` is split from `9 * * 1-5`. Add `.help code { white-space: nowrap; }`.
6. **Schedules, "When" input.** `#sched-cron` inherits 13px from `.mono`, so it is the only control not at 16px. Set it to 16px mono.
7. **Under 720px, doubled title.** The 56px bar says "Providers" and the 24px h1 repeats it 30px below. Hide `.sec h1` visually there (keep it for screen readers) so the intro follows the bar.
8. **390, card footers.** On Providers, Fallback model and Bots the empty status line wraps onto its own row and adds 8px above the button (21px against 13px on About me, Schedules and Your data). Add `.card-foot .status:empty { flex-basis: 0; }`.
9. **About me, helper copy.** "It is added before…" has no visible antecedent, because the field's label is screen-reader only. Change it to "Added before each bot's own instructions, so you never have to repeat it in a chat. Up to 5,000 characters."
10. **Drawer under 720px.** Nav rows are 36px tall on a touch screen. Set `.nav-row { min-height: 44px; }` inside the 720px media query.
11. **Out of scope (not scored).** The "Your bots" rows show no avatar, though the avatar is how a bot is recognised on the chat page.

### grok

SCORE: 7/10
VERDICT: The page is a quiet, on-token settings bench with real states and a working drawer, and it still misgroups the Bots submit and leaves several name-plus-control rows side-by-side at 390px.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. On Bots, lift `#bot-status`, `#bot-cancel`, and `#bot-submit` out of the Skills card and render that `.card-foot` as a sibling after the Name and model, Tools, and Skills cards, so “Create bot” submits the whole New bot form instead of sitting on the “No skills found” empty state.
2. At card width under 520px, stack every name-plus-control row: include `.set.status-row` in the existing `@container` single-column rule so Fallback’s Turn off drops under the model line, and set `.rows > li.rule` to column layout with the select at `width: 100%` so Tool permissions labels at 390px stop wrapping beside the 11rem dropdowns.
3. Under 720px, visually hide each section `h1` (clip it, keep it in the tab order for the existing focus target) and let `.bar-title` be the only visible section name, so the 56px bar and the page title stop repeating “About me” / “Providers” / the rest 24px apart.
4. For `[aria-invalid="true"]:focus-visible`, set the outline to `var(--error-text)` (keep the error border), so the API key field in the providers error state reads as the failed control while it is focused.

## Round 3 (`ef9c801`)

### codex

SCORE: 8/10  
VERDICT: The grouped navigation, card layout and mobile drawer make settings easy to scan across all three widths, but some consequential actions leave the user guessing about what will happen.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. In **Your bots**, explain the scope of Delete before the second click. The user learns that deletion also removes the bot’s chats only after confirming, in a status line below the editor. Show “Deleting Research desk also deletes its chats. Its workspace folder stays.” in the armed row, and show the result directly below the bot list.
2. Reuse the inline **Keep editing / Discard changes** prompt when an action within a section would replace a draft. Clicking another bot’s Edit button overwrites the current bot form, and switching bots in Memories replaces the open note. Keep the original bot selected and the draft intact until the user confirms.
3. In **Tool permissions**, show what each inherited rule does. Seven of the eight rows say only “Default,” and at 390 px the explanation sits below the entire list. Use selected labels such as “Default · Ask me first” and “Default · Allow,” based on each tool’s actual rule.
4. Shorten the **New bot** form. At 390 px, the empty Instructions field alone takes 192 px, and the workspace-folder explanation appears twice. Start Instructions at four visible lines, keep vertical resizing, and keep the workspace note only beneath the form fields.

### fable

SCORE: 7/10
VERDICT: A disciplined settings screen that keeps to the contract across nav, cards, drawer, dark scheme and leave bar, held back by idle accent buttons that hide the unsaved state, a ragged end to the Bots form, opaque "Default" permissions and several narrow-width and control-polish gaps.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. **Idle primary buttons (About me, Fallback model, Your data).** "Save", "Save fallback" and "Import" are filled accent when there is nothing to save or import (clean form, same model already current, "No file chosen"). A form with unsaved edits also looks identical to a clean one until you try to leave. Disable each until its form is dirty or a file is chosen, so it takes the existing `.primary:disabled` `--tint` look and turns accent on the first edit. Leave "Add provider", "Create bot" and "Add schedule" as they are.
2. **Bots, lone "Create bot" card.** `.card.card-end` is an empty white box holding one button. Drop the card chrome: make it a plain row on `bg`, 24px under the Skills card, with `#bot-status` on the left and Cancel and Create bot on the right.
3. **Bots, "No skills found".** It is a fold with a chevron whose only content repeats the heading and hides how to add a skill. When there are no skills, render a plain row with no chevron: name "No skills found", 13px helper "To add one, make a folder in `<skills dir>` with a `SKILL.md` file in it."
4. **Bots, fold summaries and card label.** "None on" and "0 of 8" say the same thing twice. Make the left side the names of what is on (or "None") and keep only the "n of 8" count on the right. Rename the "Name and model" label to "Name, instructions and model", since the card also holds Instructions and Provider.
5. **Tool permissions, "Default".** Seven of eight selects read "Default", which does not say what the bot will do without decoding a four-line footnote. Change the option text to the effective rule, "Default (ask me first)" or "Default (allow)" per tool, and widen `.rows select` from 11rem to 14rem. Cut the footnote to "Ask me first holds the bot until you answer on the Chat page. Block refuses at once."
6. **Schedules, status line and target bot.** The "New schedule" form writes "Schedule added." and its errors to `#sched-status`, which sits above the card label, far from the button. Add a status `<p>` on the left of that card's footer and send the form's messages there; keep `#sched-status` for row actions. Label the card "New schedule for <bot name>" so it is clear which bot gets it. Use one order under every list card: status first, then note (Permissions currently differs from Schedules and Memories).
7. **Over-eager stacking under 520px card width.** At 768 and 390, single-button rows ("Turn off", "Download JSON", "Download Markdown") drop under their text, left-aligned. Keep those rows as `minmax(0,1fr) auto` with the button right-aligned at every width. At 768 all eight rule rows also stack, though label and select fit on one line in the 446px card. Stack `li.rule` only when the card is under 420px.
8. **Touch targets under 720px.** Only `.nav-row` grows to 44px. Edit, Delete, Forget, Run now, the On switch's `.hit`, Turn off, Choose file and the footer buttons stay 32px, and inputs and selects 36px. Inside the `max-width: 719.98px` block set `button, .btn, .hit, input, select` to `min-height: 44px`.
9. **Select carets.** Every select shows the browser's native arrow, while the folds on the same screen use the sprite's 2px round-stroke `i-down`. Set `appearance: none` on selects, add 36px right padding, and paint the `i-down` chevron at 16px, 12px from the right, in `--muted` (a wrapper `::after` mask, so it follows both schemes).
10. **390px row wraps.** In "Your bots" the model id breaks mid-token ("anthropic/claude-" / "sonnet-5.5"). In "Your providers" the chip and "Not used by any bot" split onto two lines. Raise `:is(#bots, #providers) .row-main` from `flex-basis: 9rem` to 14rem so the meta line stays whole and the actions wrap to their own right-aligned line, as memory and schedule rows already do.
11. **Helper text measure and copy.** In `.set.wide` rows, let `.help` run the card's full width; About me currently breaks at about 520px and orphans "chat. Up to 5,000 characters." above a 688px textarea. Rewrite the Fallback "Provider" helper to "Tasks one bot hands to another only fall back to OpenRouter models. The Claude and Codex command-line tools cannot be held to the helper bot's tools."
12. **Out of scope (not scored).** A "Save and continue" action on the leave bar; bot avatars beside names in "Your bots" and the bot pickers.

### grok

SCORE: 8/10
VERDICT: The architecture, tokens, and states are in place; the remaining misses are row composition and how the leave prompt marks the nav.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Bots, the blank card under Skills that holds only Create bot: put that `.card-foot` (status line + Create bot) as the last child of the Skills `details.card`, and delete the extra `.card.card-end` wrapper.
2. Leave-unsaved state (`state-leave-bar.png`): keep `--tint` only on the section still on screen; put `data-pending` on the destination row and style it with a 2px inset accent edge and no fill; while `#leave` is visible, nav hover uses no fill.
3. Schedules list rows: move the timetable switch into `.row-meta` beside the next-run text, remove the On/Off word, leave Run now and Delete as the only `.row-actions`, and `align-items: flex-start` so a wrapping prompt does not float the actions in the middle of the row.
4. Bots list at 390: on `.row-meta code`, set `white-space: nowrap; overflow: hidden; text-overflow: ellipsis` so `anthropic/claude-sonnet-5.5` stays one line.
5. Closed Tools fold on New bot: change the summary “None on” to “No tools on”.

## Round 4 (`91a1fa7`)

### codex

SCORE: 9/10
VERDICT: The section navigation, restrained colour and clear provider error make Settings easy to use, but the Tool permissions page loses clarity on narrow screens.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Show permission-save feedback directly beneath the select that changed. The shared status line sits below all eight rules, so at 390px someone changing “Search the web” can miss a failure and leave believing the new rule took effect.
2. Give permission rows the same 520px card breakpoint as other settings. Below it, left-align each tool name and stretch its select to the card’s inner width. At 768px the select currently drops to the right of the next line, and at 390px each label is centred above a left-aligned value.
3. Include the visible tool names in the settings search index. It currently indexes Tool permissions before the rules load, so typing “HTTP requests” misses the section containing that exact setting.
4. Style “New bot” and its edit-state heading with the same 13px semibold muted label and 8px card gap as “Add a provider” and “New schedule.” Its current 18px heading gives bot creation more prominence than the existing bots.

### fable

SCORE: 8/10
VERDICT: A quiet, contract-faithful settings screen whose nav, cards, states and dark scheme all hold together, held back by one broken row layout on Tool permissions, a glitchy mark in the unsaved-changes state, and a few alignment and copy inconsistencies.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Tool permissions rule rows break the "name left, control right" pattern at both narrow widths. At 390 px the tool names are centred over their selects, because `.rows > li.rule { align-items: center }` at `src/web/settings.html:93` overrides the stacked rule at line 66. At 768 px the name sits on one line and a 14rem select sits right-aligned on the next, doubling the card's height. Change: move the line-93 rule above the `@container` block (or add `align-self: stretch` to `.rule > .row-main` inside it) so names are left-aligned at 390, and drop `.rule > .row-main` to `flex-basis: 8rem` so name and select share one line in the 447 px card at 768.
2. In the unsaved-changes state the section you clicked gets `box-shadow: inset 2px 0 0 var(--accent)` (`settings.html:144`), which the 8px radius bends into a blue bracket on the nav row. It reads as a rendering glitch and DESIGN.md says nav rows get no bar. Change: delete that rule and name the destination in the bar's sentence instead, e.g. "Your changes to About me are not saved. Discard them to open Bots.", keeping the two button labels.
3. "New bot" is an 18px `.sub` heading while its sibling forms ("Add a provider", "New schedule for Research desk") and the "Your bots" list above it use the 13px muted card label, so the list looks subordinate to the form. Change: give `#bot-form-title` the `card-label` class (24px above, 8px below); the "Edit …" title text and the Cancel button still signal edit mode.
4. List-row actions sit 4px below the row title wherever buttons are 32px tall (Bots, Providers, Schedules, Memories at 768 and 1440): the title's 24px line centres at 24px from the row top, the buttons at 28px. Change: add `margin-block: -4px` to `.row-actions` at 720 px and up so Edit / Delete / Forget / Run now centre on the title's first line.
5. The schedule on/off switch is unlabelled and sits at the left start of the 13px meta line, ahead of the cron text, while every other control is on the right. Change: move the switch into `.row-actions` as the first item before "Run now", and leave the meta line as cron plus "Next run …" or "Paused".
6. Two copy slips. In Your data, the Import card's setting is named "Export file (JSON)"; rename it "File to import" and open the helper with "A JSON export from Deorbital." In the Bots form, the Tools row says the same thing twice ("None on" under the name, "0 of 8" on the right); when nothing is on, leave the helper line empty and keep only the count.

### grok

SCORE: 8/10
VERDICT: A quiet, contract-faithful settings bench with a misplaced Fallback helper and stacked-row layouts that come apart on Tool permissions, Import, and narrow list actions.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. On Fallback model, replace `#fallback-provider-label .help` (“Tasks one bot hands to another only fall back to OpenRouter models…”) with one short line about this picker: “Any of your providers. Used when a bot’s own provider is out of retries.” (Dropping the helper is also fine; the section intro already covers retries.)
2. In `settings.html` CSS, move `.rows > li.rule, .rows > li.empty-note { align-items: center }` above the `@container` blocks so `align-items: stretch` wins, and raise the rule-row query from `419.98px` to `519.98px` to match `.set`: tool names left-align at 390, and at 768 the select goes full width under the name.
3. On Your data Import, add `wide` to the `.set` that wraps `#import-file` so “Choose file” sits under the helper at every width; the 1440 side-by-side row currently drops the picker into the middle of the four-line policy paragraph.
4. Add a `@container (max-width: 519.98px)` rule on `.rows > li` that sets `.row-actions { margin-left: 0; width: 100%; justify-content: flex-start }` so wrapped Edit / Forget / Delete / Run now sit under the row text on the left at 390 (Memories, Bots, Schedules, and Remove on Providers).

## Round 5 (`4ac0759`)

### codex

SCORE: 9/10  
VERDICT: The grouped navigation and consistent cards make all eight sections easy to scan across widths, but a misleading unsaved-change warning and a few unclear controls still add friction.  
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Fix the unsaved-change check. In About me, typing a character and deleting it leaves Save active and triggers the discard prompt. Compare each guarded form with its loaded or last-saved values so restoring those values also clears the warning.
2. On Schedules, give each switch a visible “On” or “Paused” label inside its tap target. At 390 px the bare switch sits beside “Run now,” making it hard to tell at a glance which control governs future runs.
3. On Bots, give the Model field a dropdown chevron that opens the available suggestions while preserving free typing. The helper promises three choices, but the field looks like an ordinary text box.
4. On Memories, show the capacity warning only when space is actually exhausted or a save would exceed the limit. At 137 of 20,000 characters, “it has to forget before it saves more” contradicts the usage count.

### fable

SCORE: 8/10
VERDICT: A calm, consistent settings screen that keeps to the contract at every width and in both schemes, held back from a 9 by loose list rows on a phone and a few alignment and copy slips.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. **Phone list rows, Providers and Bots (`390-light-providers.png`, `390-light-bots.png`).** The actions wrap to a line of their own, so "Remove" sits alone under "Claude on this machine" and each bot row is about 120px tall. In the `@container (max-width: 519.98px)` block of `src/web/settings.html`, lay out `#providers > li` and `#bots > li` as a two-column grid (`minmax(0,1fr) auto`). Put the name and `.row-actions` on the first line, and let `.row-meta` and `.row-warn` span both columns beneath (`.row-main { display: contents }`). Leave Memories and Schedules as they are, since their text needs the full width.
2. **One-line list rows sit high (`1440-light-memories.png`).** Each memory has about 11px above its text and 21px below. The cause is `min-height: 56px` with `align-items: flex-start` on `.rows > li` (`src/web/settings.html:81`). Change the min-height to 48px so a one-line row is 12/12; rows with a meta line are already taller and do not change.
3. **Two control widths on Tool permissions (`1440-light-permissions.png`).** The "Set rules for" select is 18rem and the eight rule selects are 14rem, so their left edges miss by 64px. Change `.rows .select { width: 14rem }` (`src/web/settings.html:94`) to `18rem`.
4. **"Skills it may use" empty row (`1440-light-bots.png`, `1440-dark-bots.png`).** The help text wraps to three lines in the left half of the card beside an empty control column. Add `wide` to `<div class="set" id="skills-none">` (`src/web/settings.html:390`) so the text runs to 65ch.
5. **Drawer tap targets at 390.** "Back to chat" and "Usage" stay 32px tall while the nav rows are 44px. Add `.back, .usage` to the `min-height: 44px` rule in the `max-width: 719.98px` block (`src/web/settings.html:193`).
6. **Error copy (`state-providers-error.png`).** "OpenRouter did not accept this key (401)." shows a raw status code in an otherwise plain-language page. Drop `(${res.status})` from the message at `src/providers/openrouter.ts:122`, so it reads "OpenRouter did not accept this key. Check the key and try again. Nothing was saved."
7. **Schedules intro is too long (`src/web/settings.html:404`).** It runs three lines at 1440 and five at 390 before the first control; every other section manages one or two. Cut it to "Give a bot a prompt to run on a timetable. Each result goes in a new chat named after the schedule." Move "Scheduled runs use the bot's tool rules, the same as a chat you start." into a `.card-note` under the New schedule card.
8. **Out of scope (not scored).** The "Your bots" rows carry no avatar, so the colour and shape that identify a bot on the chat page are missing here; a 24px avatar before each name would tie the two pages together.

### grok

SCORE: 8/10
VERDICT: A complete, on-contract settings screen; the next point is the 390/768 list-row layout, the unsaved-leave nav hover, and the fallback status row at phone width.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Schedule rows in `.rows` at card width under 520px (`390-light-schedules.png`, `768-light-schedules.png`): put the 28px on/off switch in `.row-main` on the prompt’s first line; when `.row-actions` wraps, set `margin-left: 0; align-self: flex-start` so Run now / Delete sit under the meta line at the start edge. Apply the same wrap rule to memories Edit / Forget at 390 (`390-light-memories.png`).
2. Unsaved-leave nav (`state-leave-bar.png`): while `#leave` is visible, set `.nav-row:hover` and `:active` background to transparent so the only filled row is `[aria-current="page"]`. The destination is already named in the bar; the click’s `--hover` fill currently reads as a second current section.
3. Fallback “Current fallback” `.status-row` under 520px (`390-light-fallback.png`, `768-light-fallback.png`): stack it like the other `.set` rows so `mistralai/mistral-large-3 from My OpenRouter (OpenRouter)` uses the full card width and Turn off sits under it.
4. New bot tools row (`1440-light-bots.png`, `390-light-bots.png`): when the fold count is `0 of 8`, write that into `#tools-names` as helper text (“None on. Open to choose.”) so the chevron row reads as a disclosure.

## Round 6 (`d61617e`)

### codex

SCORE: 9/10  
VERDICT: The grouped navigation, consistent cards and explicit unsaved-edit prompt make the screen easy to use at all three widths, but three blank forms still signal that they’re ready to submit.  
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Give “Add provider,” “Create bot” and “Add schedule” the same idle treatment as “Save” on About me. Keep each disabled with `--tint` until its required fields are filled, accounting for the selected provider type.
2. On Fallback model, replace “cannot be held to the helper bot’s tools” with “When one bot hands a task to another, only OpenRouter can serve as the fallback. Deorbital can’t enforce the receiving bot’s tool permissions through the Claude or Codex CLI.” This puts the restriction and its reason in terms the owner can act on.
3. In the Bots card’s empty Tools fold, remove “None on. Open to choose.” Keep “Tools it may use,” the “0 of 8” count and the chevron on one line. Show tool names underneath only when some are selected.

### fable

SCORE: 8/10
VERDICT: A quiet, consistent settings screen that holds to the contract at all three widths and in both schemes, held back by an accent rule applied to only half the forms, one row-spacing bug on narrow cards, and a few misplaced or missing lines of copy.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. **Idle accent on the add forms.** Providers, Bots and Schedules each open with a filled accent button over an empty form, while Save, Save fallback and Import are `--tint` at rest. DESIGN.md says "an idle section shows no accent". Disable `#provider-add`, `#bot-submit` and `#sched-add` (`src/web/settings.html:331`, `:411`, `:444`) until their form is dirty, the way `about-save` follows `dirty.has("about-form")` at `:734`. Enable them on the first edit, not on validity, so a missing field still gets its message. Apply the same to the bot form when it is editing an existing bot.
2. **Uneven line spacing in the providers list on narrow cards.** In `768-light-providers.png` and `390-light-providers.png`, "My OpenRouter" sits about 30px above its badge line and "Claude on this machine" sits 22px above its own. The grid rule at `src/web/settings.html:109` applies only to rows with `.row-actions`, so a provider that is in use and has no Remove button gets the flex 8px row gap. Remove `:has(> .row-actions)` from that selector so every provider and bot row gets `gap: 0 16px`.
3. **No cue that a tool rule saves at once.** Tool permissions has eight editable selects and no Save button, while the form cards on the other sections end in one. Start the Rules card note (`:477`) with "A rule is saved as soon as you pick it." Add "The switch saves at once." to the schedules card note (`:430`).
4. **Time zone note is on the wrong control.** "Times are in the server's time zone: America/Chicago." is the helper under "Show schedules for" (`:423`), but it qualifies the "Next run" times and the cron field, not the bot picker. Move it to the front of the card note under "This bot's schedules" (`:430`), which sits between the list and the "When" field. Leave the picker row with no helper, as "Set rules for" has.
5. **Fold copy at zero.** "None on. Open to choose." beside "0 of 8" is clipped phrasing, and DESIGN.md says a fold with nothing on shows only the count. Set the string at `:1037` to empty, so the row reads "Tools it may use" with "0 of 8" and the chevron.
6. **Cron placeholder repeats the help.** The placeholder `0 9 * * 1-5` in `#sched-cron` (`:438`) is the same example the help gives beside it and matches the first saved schedule, so in mono it reads as a filled value. Remove the placeholder, as the bot Name field has none.
7. **Out of scope, not scored:** the unsaved-changes bar offers only Keep editing and Discard changes, so saving and then going to the picked section takes three clicks. A "Save and open <section>" action would close that gap.

### grok

SCORE: 8/10
VERDICT: A quiet, token-true settings screen with real dirty, error, search, and drawer states; wrapping list rows and always-on create accents are what block a 9.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. `#sched-list` rows at card width ≥520px (`1440-light-schedules.png`): lay out each `li` as a two-column grid (prompt + cron/next-run in column 1, On / Run now / Delete in column 2 aligned to the cron line) or put the action cluster on a second full-width row, matching the existing `<520px` schedule layout. Apply the same to `#mem-list` at 768 (`768-light-memories.png`, Edit/Forget sitting in the first line of the note) and at 390 (`390-light-memories.png`); under 520px reuse the `#bots`/`#providers` name+actions first-line grid so Edit/Forget sit on the opening line of the note.
2. Schedules “When” row (`1440-light-schedules.png`): add class `wide` to that `.set` so `#sched-cron` sits under the five-field help at full width, the same treatment Prompt already has.
3. `#provider-add`, `#bot-submit`, and `#sched-add`: in `idle()`, disable them (so they take `--tint`) until the required fields are filled (Name + API key, Name + Model, cron + prompt), matching `#about-save` / `#import-go` / `#fallback-save`, so an idle Providers, Bots, or Schedules section shows no accent.
4. Fallback “Current fallback” card under 520px (`768-light-fallback.png`, `390-light-fallback.png`): keep `.set.status-row:has(#fallback-current)` as `minmax(0,1fr) auto` so Turn off stays on the “Fallback is on” line.

## Round 7 (`8268b61`)

### codex

SCORE: 9/10  
VERDICT: The grouped navigation, consistent cards and clear unsaved-edit prompt work across all three widths, but a few important details arrive after the controls they explain.  
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. On Tool permissions, move “Changes save immediately” into the section intro, before the first rule. At 390 px, someone can change a permission several screens before reaching that instruction. On Watches, add “Pausing or resuming a watch saves immediately” to the note under the list.
2. On Schedules, show the recurrence in plain language beside the prompt, such as “Weekdays at 9:00 AM.” Keep the exact cron expression as secondary machine text and put the time zone beside the run times. The current layout makes the reader decode `0 9 * * 1-5` and look below the list for its time zone.
3. On Your data, stack each download button beneath its format description and make it full width when the card is narrower than 520 px. At 390 px, “Download Markdown” occupies more than half the row, while the JSON description wraps in a narrow left column.
4. On Bots, remove the idle blue accent from the “About me” link in the Instructions helper. Keep the underline, use the surrounding text colour at rest and retain the accent focus ring for keyboard navigation.

### fable

SCORE: 8/10
VERDICT: A calm, consistent settings screen that keeps to its contract in both schemes and at all three widths, held back by control-sizing, alignment and wording slips that are mostly in the Schedules and Watches sections.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. **Watch address field is too narrow, cron field too wide.** In the New watch card at 1440, "Page or API address" sits in the 18rem right-hand slot, which shows about 27 mono characters, so the seeded 44-character URL would be clipped. Make that row `.set wide` (input full width under its name). In the New schedule card, do the reverse for "When": make it a plain `.set` row with the 18rem input on the right and add `placeholder="0 9 * * 1-5"`.
2. **Switches do not line up in the list cards.** In `1440-light-watches.png` the "On" switch starts about 34px to the right of the "Paused" switch, because the label width sets the switch position. Give the label span inside `.hit` a fixed width sized to the longest label, in both `#sched-list` and `#watch-list`, so the switches form one column.
3. **Account buttons drop to their own line when the other sections keep theirs inline.** At 768 and 390, "Sign out" and "Sign out of all devices" fall under their names, right-aligned, while "Turn off" (Fallback) and "Download JSON" (Your data) stay on the row at the same card width. Add `status-row` to the two Account `.set` rows so they behave the same.
4. **One state has two names, and it is said twice.** The switch label reads "On / Paused", but the card notes say "off" and "turns itself off", and the paused watch row also prints "Every 30 minutes. Paused." beside a switch labelled "Paused". Use "Off" for the switch label and the status lines ("Schedule is off…", "Watch is off…"), and drop the "Paused." fragment from the watch meta line.
5. **The Watches card note never says the switch saves at once.** `DESIGN.md` requires that sentence for a watch's switch, and the Schedules note has it. Start the note under "This bot's watches" with "The switch saves at once."
6. **Dates are formatted differently in sibling sections.** Schedules show "Dec 3, 2026, 9:00 AM" and Watches show "Dec 3, 11:51 AM". Use the watches `when()` formatter (no year) for the schedule "Next run" too.
7. **The Password card is a setting row with no control.** The command to type is buried in 13px helper text. Make it a normal `.set` row: name "Change your password", helper "Run this in the Deorbital folder.", and `npm run reset-password` in the right-hand slot as a mono chip in the style of the provider type chips.
8. **"Check every" hides its unit.** A two-digit number sits in an 18rem input and "minutes" appears only in the helper. Narrow the input to about 6rem, right-aligned, with "minutes" as 16px text after it, and shorten the helper to "At least 5."
9. **The Your data intro describes only export.** The section also imports. Change the intro to: "Export your providers (names only), bots, tool rules, fallback model and chats, or import them from another install. API keys and other secrets are never included."

### grok

SCORE: 8/10
VERDICT: A complete, contract-faithful settings screen with clear hierarchy, quiet idle forms, and designed empty, error, and leave states.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Cards under 520px (390 and 768): Your data JSON/Markdown and Fallback “Turn off” stay on the same row as wrapping copy because those rows use `.status-row`, which skips the stack; Account Sign out does drop under but stays a small right-aligned chip. Stack every `.set` control under its name at full width, the way Tool permissions and Add a provider already do.
2. Account → Sessions: “Sign out of all devices” is a bordered surface button at the same weight as “Sign out”. Make it error-colored text with no fill or border, same as Delete / Remove / Forget. Account → Password is a setting row with no control: move `npm run reset-password` to a card note under Sessions (or a copyable control on the right) and drop the empty Password card.
3. Providers error (`state-providers-error.png`): the 401 copy is a two-line pink chip squeezed left of Add provider. Put that message under the API key field (the invalid input), full card width, in the error colours; leave Add provider alone in the footer.
4. Watches → failed row: the whole line “Last checked Dec 2, 10:51 AM. The check failed: the site answered 503” is error-red, so the timestamp reads as the failure. Keep “Last checked …” in muted meta; put “The check failed: the site answered 503” on its own error-colored line.

## Round 8 (`d7a558d`)

### codex

SCORE: 9/10
VERDICT: All ten sections are easy to navigate at each width, and the provider error and unsaved-edit bar give clear next steps, but changing bots can silently redirect an unfinished schedule or watch.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Guard the bot picker on Schedules and Watches when the new-item form has edits. “Show schedules for” reads like a list filter, yet switching from Research desk to Inbox helper also changes which bot receives the draft. Reuse the inline leave bar, name both bots, and keep the original selection and draft until the user confirms the switch.
2. Put a failed tool-permission save directly under the affected tool. The failure currently goes below all eight rules, offscreen when editing the first rule at 390 px. Restore the saved selection and keep the error in that row’s existing status line.
3. Shorten the Watches note between the list and the new-watch form. At 390 px, the automatic shutoff is buried at the end of seven lines. Lead with “Switches save immediately. After three failed checks, the watch turns off and you get a notification.” Put the token-cost sentence beside “Check every” and the chat and approval details beside “Prompt.”
4. In Schedules, rename “When” to “When (cron)” and keep the example expression and its translation together on one line of help. Use “Weekdays at 9 AM” as the lead, followed by `0 9 * * 1-5`, so someone entering a schedule can start from a recognizable time.

### fable

SCORE: 8/10
VERDICT: A calm, disciplined settings screen that meets the brief at every width and in both schemes, held back by overlong grey notes in its densest sections and a handful of small alignment and consistency slips.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Cut the card notes on Schedules and Watches, which run 49 and 62 words of 13px muted text and bury the sentence the contract requires ("The switch saves at once").
   - Schedules: change the note to "The switch saves at once. Run now adds one extra run and leaves the next run where it is. A run missed while Deorbital was off runs once when it starts again."
   - Schedules: move the time zone into the "When" help, where a cron line is typed: "Times are in the server's time zone, America/Chicago." Each row already shows "CST".
   - Watches: change the list note to "The switch saves at once. Each change starts a new chat, and every tool call in it waits for your approval. After 3 failed checks in a row a watch turns itself off and the bell says so."
   - Watches: drop "one plain request, which costs no model tokens", or move it into the intro.
2. Give 13px running text one measure. Delete `.set.wide .help { max-width: none; }` so the help in About me, Bots Instructions, Schedules When and Your data Import wraps at 65ch like the card notes. Today that help runs about 100 characters a line at 1440 (the contract says 65ch), while the notes under the same cards stop at about 530px, so each section has three or four different right edges.
3. Line up the text-only actions with the control column. Remove, Delete, Forget, Edit, Run now and "Sign out of all devices" end 12px short of the edge that inputs, bordered buttons, chevrons and footer buttons share (1179 against 1191 at 1440, plainest in the Account card). Pull the last quiet or danger button in a row right by its own inline padding (`margin-inline-end: -12px`, or 8px padding with -8px) so the label ends on the 16px inset.
4. Fix the 4px Delete offset on Watches when the card is narrower than 520px. In the stacked layout its Delete sits 4px left of the Schedules one (703 against 707 at 768, 341 against 345 at 390), because the three-column action grid has an empty third column and a gap. Give `#watch-list .row-actions` `grid-template-columns: minmax(0, 1fr) auto`.
5. Name the bot in the list labels the way the form labels already do. Change "This bot's schedules" to "Schedules for Research desk", "This bot's watches" to "Watches for Research desk", "What it remembers" to "What Research desk remembers", and "Rules" to "Rules for Research desk". At 390 the picker card has scrolled away by the time the list is read, and four sections currently use three label patterns.
6. Show the fallback model under one name. "Current fallback" shows `mistralai/mistral-large-3` and the Model select right below shows "Mistral: Mistral Large 3". Make the current row read "Mistral: Mistral Large 3" with the id after it in mono, so the two cards visibly agree.
7. Fill the two empty inputs and right-size the cron field.
   - Bots, Name: add the placeholder "For example: Research desk", as Providers does. The empty field is a 1px `line` box on `surface` and nearly vanishes in the dark scheme.
   - Schedules, When: add the placeholder `0 9 * * 1-5` in mono, and drop `.wide` so the 11-character field sits in the right-hand 18rem column like every other short control. The contract keeps full width for controls that need it.
8. Centre the search icon in the drawer. Under 720px the field grows to 44px but the icon keeps `top: 12px`, so it sits 2px high in `390-light-drawer-open.png`. Use `top: 50%; translate: 0 -50%` on `.find > .i`, and the same on `#nav-clear`.

### grok

SCORE: 8/10
VERDICT: The page matches the contract on tokens, hierarchy, idle accent, destructive text, drawer, and copy, and the two specified failure states still fight the layout.
FIXES (worst first; each one concrete enough to implement: what, where, change to what):
1. Providers API key error (any `.set` with `.field-error` when the card is ≥520px): put the 13px error-text on a full-width row under the name and control, left-aligned, so “OpenRouter did not accept this key (401). Check the key and try again. Nothing was saved.” reads across the card in one or two lines.
2. Unsaved-changes bar (`state-leave-bar.png`): while `#leave` is open, Keep editing is the only filled accent; the card’s Save stays `--tint`. If the form becomes clean (Save succeeds), hide the bar, because the warning is then false.
3. Memories rows when the card is under 520px (768 and 390): the note takes the full width, then Edit and Forget sit on the next line, right-aligned, the same stack schedules already use for the switch row.
4. Schedules “When” row: use a normal name-left / control-right `.set` with the mono input capped at 18rem; keep a one-line helper under the label; move the two cron examples into the card note under This bot’s schedules so the field is no longer a full-width empty bar.


## Decisions on the findings

Every round fixed the union of findings, worst first, except these.

Out of scope (each adds a feature the brief does not ask for):
- Bot avatars in the Bots list (Fable, rounds 3 and 5).
- "Save and open <section>" on the unsaved-edit bar (Fable, rounds 3 and 6).
- A plain-language reading of cron times, such as "Weekdays at 9 AM" (Codex, rounds 7 and 8).
- Dropping the status code from the OpenRouter key error (Fable, round 5). The text comes from `src/providers/openrouter.ts`, outside the page, and an existing test asserts it.

Declined because members asked for opposite things:
- Wrapped list actions on the left (Grok, rounds 4 to 6) against on the right (Fable, round 3, and the brief's controls-right rule). Kept on the right.
- The When field: full width (Grok, round 6) against an 18rem field with a placeholder (Fable, round 7; Fable asked to remove that placeholder in round 6). Kept full width.
- Stacking rows on narrow cards (Codex and Grok, round 7) against keeping buttons inline (Fable, round 7). Majority: every row stacks.
- The empty Tools fold text: Grok (round 5) asked for "None on. Open to choose."; Codex and Fable (round 6) asked to drop it. Majority: dropped.

Not applied after round 8, the last round the brief allows: the copy, alignment and layout findings of round 8. Two round-8 findings were behaviour bugs, not design, and were fixed in `d576d40`: a schedule or watch draft moved to another bot when the picker changed (Codex), and the unsaved-edit bar stayed up after its form was saved (Grok).

Added after round 8 from main, and never rated: the All schedules card and the Triggers section (#119, #121), ported into the same cards and rows.
