import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { createBots } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");

type Fields = { name: string; description?: string; instructions: string; providerId: string; model: string; color?: string | null };
type Model = { botBody(fields: Omit<Fields, "instructions">): Record<string, unknown>; botChanges(stored: Fields & { tools?: string[]; skills?: string[] }, fields: Fields & { tools?: string[]; skills?: string[] }): Record<string, unknown> };
/** The bot form's model, run as the page has it: the block between its markers, with no DOM. */
function model(): Model {
  const start = PAGE.indexOf("// bot form model: start");
  const end = PAGE.indexOf("// bot form model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot form model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ botBody, botChanges })`) as Model;
}
const m = model();
const local = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

test("the plus button in the sidebar opens the form on this page and never links to Settings", () => {
  const plus = PAGE.match(/<[a-z]+\s[^>]*\bid="new"[^>]*>/)?.[0];
  assert.ok(plus, "the sidebar has an Add a bot control");
  assert.doesNotMatch(plus, /\bhref=/, "the control is not a link");
  assert.match(plus, /aria-label="Add a bot"/);
  assert.doesNotMatch(PAGE, /\/settings\?new=1/, "nothing on the page sends you to Settings to make a bot");
  assert.doesNotMatch(PAGE, /\/settings#bot-form/, "the first-run step does not either");
});

test("no two elements on the page share an id, so the form's status line is the one the script writes to", () => {
  const ids = [...PAGE.slice(0, PAGE.indexOf("<script>\n\"use strict\"")).matchAll(/\sid="([^"]+)"/g)].map((x) => x[1]);
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual(twice, []);
});

const FIELDS = { name: "Helper", instructions: "Be brief.", providerId: "p1", model: "sonnet" };
const DIALOG = { name: "Helper", providerId: "p1", model: "sonnet" };
const WITH_LISTS = { ...FIELDS, tools: [], skills: [] };

test("the form asks for a name, a chat color, provider and model, and nothing else", () => {
  const dialog = PAGE.slice(PAGE.indexOf('<dialog id="bot-dialog"'), PAGE.indexOf("</dialog>", PAGE.indexOf('<dialog id="bot-dialog"')));
  const fields = [...dialog.matchAll(/<(?:input|textarea|select)\b[^>]*\b(?:id|name)="([^"]+)"/g)].map((x) => x[1]);
  assert.deepEqual([...new Set(fields)], ["bot-name", "bot-color", "bot-provider", "bot-model"]);
});

test("the dialog grows to the window and scrolls only its middle, with no bordered box inside it", () => {
  assert.match(PAGE, /#bot-dialog \{[^}]*max-height: calc\(100dvh - 32px - 2 \* var\(--window-controls-h, 0px\)\)/);
  const scroll = PAGE.match(/(^|\n)\s*([^{}\n]*#bot-scroll[^{}\n]*)\{([^}]*)\}/);
  assert.ok(scroll, "the dialog has a scroll area");
  assert.doesNotMatch(scroll[2]!, /#panel-scroll/, "the panel's bordered box is its own rule");
  assert.doesNotMatch(scroll[3]!, /border/);
  assert.match(scroll[3]!, /overflow-y: auto/);
  assert.match(scroll[3]!, /padding: 24px; scroll-padding-block: 24px;/, "scrolling an error or a field into view keeps the gap from the head and the buttons");
  assert.match(PAGE, /#bot-scroll \{ padding: 16px; scroll-padding-block: 16px; \}/, "on a phone too");
  // A fieldset does not hand a flexed height on to what it holds, so around the scroll area it let the fields run under the buttons.
  assert.match(PAGE, /<div id="bot-scroll">\s*<p id="bot-form-earlier" role="status"><\/p>\s*<p id="bot-form-status" role="status" tabindex="-1"><\/p>\s*<fieldset id="bot-fields">/, "the fields' fieldset sits inside the scroll area, not around it, under the status lines, so a long error scrolls instead of pushing the dialog past the window");
  assert.match(PAGE, /#bot-form :is\(#bot-form-status, #bot-form-earlier\) \{[^}]*overflow-wrap: anywhere/, "a long error wraps inside the dialog");
  const phone = PAGE.match(/@media \(max-width: 479\.98px\) \{[^@]*?#bot-fields \{ gap: (\d+px);[^@]*?\.nb-pair \{ row-gap: (\d+px); \}/);
  assert.ok(phone, "on a phone the stacked Provider and Model have their own row gap");
  assert.equal(phone[2], phone[1], "Provider to Model is the same space as between any other two fields");
});

test("the preview is the face the sidebar will deal the new bot: the same drawing, at the list's length, read fresh", () => {
  const open = PAGE.slice(PAGE.indexOf("async function openBotForm"), PAGE.indexOf("\n}\n", PAGE.indexOf("async function openBotForm")));
  assert.match(PAGE, /function avatar\(botId\) \{[^}]*return face\(/, "the sidebar draws with face()");
  assert.match(PAGE, /const placeNewFace = \(n\) => \{\s*newBotAt = n;\s*showNewFace\(\);\s*\};/, "placing the preview draws it");
  assert.match(PAGE, /function showNewFace\(\) \{\s*\$\("bot-face"\)\.replaceChildren\([^;]*face\(newBotAt, pickedColor\(\) \|\| null, newPick\)\);/, "the preview draws with face() at newBotAt, in the picked color, or with the picture picked");
  assert.match(PAGE, /\$\("bot-color"\)\.addEventListener\("change", showNewFace\);/, "and redraws as you pick a chat color, with the token the sidebar will use");
  assert.match(open, /readBots\(\)/, "opening reads the list fresh");
  assert.match(open, /\$\("bot-scroll"\)\.scrollTop = 0;/, "it opens at the top, whatever scroll Cancel left");
  assert.match(PAGE, /const readBots = newestWins\(async \(\) => \(await api\("\/api\/bots"\)\)\.json\(\), \(bots\) => \{\s*newestBots = bots;\s*if \(\$\("bot-dialog"\)\.open && !\$\("bot-fields"\)\.disabled\) placeNewFace\(newestBots\.length\);/, "a read of the list is kept, and moves an open preview");
  assert.deepEqual([...PAGE.matchAll(/placeNewFace\(([^)]*)\)/g)].map((m) => m[1]), ["newestBots.length", "newestBots.length", "newestBots.length"], "the preview is only ever placed from the newest list read, so reopening after Cancel cannot go back to an older one");
  const reads = [...PAGE.matchAll(/(.{0,12})"\/api\/bots"/g)].map((m) => m[1]!).filter((before) => !/POST", $|postJson\($/.test(before));
  assert.equal(reads.length, 1, "the list is read only in readBots, so the first-run check, the tab return, a copy and the dialog all go through it");
  assert.match(PAGE, /Promise\.all\(\[[^\]]*readBots\(\)\]\)/, "the first-run check reads through readBots");
  assert.match(PAGE, /async function reloadBots\(\) \{\s*state\.bots = await readBots\(\);/, "the tab return reads through readBots");
});

test("of two reads of the bot list, the one started last decides the preview, whichever comes back first", async () => {
  const start = PAGE.indexOf("// bot list reads: start");
  const end = PAGE.indexOf("// bot list reads: end");
  assert.ok(start > 0 && end > start, "the page marks its bot list reads");
  type Read = () => Promise<number>;
  const newestWins = runInNewContext(`${PAGE.slice(start, end)}\nnewestWins`) as (read: () => Promise<number>, use: (n: number) => void) => Read;
  for (const order of [["older", "newer"], ["newer", "older"]] as const) {
    const pending: Record<string, (n: number) => void> = {};
    const answers = ["older", "newer"];
    const used: number[] = [];
    const read = newestWins(() => new Promise((resolve) => { pending[answers.shift()!] = resolve; }), (n) => used.push(n));
    const older = read(); // the tab return, started before the dialog opened: one bot
    const newer = read(); // the dialog's own read: another tab has made a second
    for (const which of order) {
      pending[which]!(which === "older" ? 1 : 2);
      await (which === "older" ? older : newer);
    }
    assert.equal(used.at(-1), 2, `${order.join(" then ")}: the preview ends on the newer list`);
    assert.equal(await older, order[0] === "older" ? 1 : 2, "an older read that answers last gets the newer list, so its caller cannot put the older one back");
  }
  const used: number[] = [];
  const answers = [Promise.resolve(2), Promise.reject(new Error("offline"))];
  const read = newestWins(() => answers.shift()!, (n) => used.push(n));
  assert.equal(await read(), 2); // the dialog's read, then Cancel
  await assert.rejects(read()); // reopening reads again, and that read fails
  assert.deepEqual(used, [2], "a failed read leaves the newest list that did come back");
});

test("of two start() runs, the one begun last decides what shows, whichever reads come back first", async () => {
  const start = PAGE.indexOf("// start runs: start");
  const end = PAGE.indexOf("// start runs: end");
  assert.ok(start > 0 && end > start, "the page marks its start() runs");
  type Bot = { id: string };
  const later = <T,>() => { let settle!: (v: T) => void; let fail!: (e: Error) => void; const p = new Promise<T>((s, f) => { settle = s; fail = f; }); return { p, settle, fail }; };
  const run = (reads: { limits: Promise<unknown>; bots: Promise<Bot[]> }[]) => {
    const seen = { views: [] as string[], selected: [] as string[], problems: [] as string[], welcome: [] as (() => boolean)[] };
    const state = { botId: null as string | null, conversationId: null, limits: null, bots: [] as Bot[] };
    const queue = [...reads];
    const answers: (typeof reads)[number][] = [];
    const order = { started: 0, used: 0 };
    const ctx = {
      newestBots: [] as Bot[],
      state, polling: 1, listReady: false, prefs: {}, location: { search: "" }, URLSearchParams,
      setBusy() {}, changePrefs() {}, renderBots() {}, renderHead() {}, remembered: () => null, keepBots: (p: unknown) => p,
      $: () => ({ replaceChildren() {} }),
      api: async () => { const next = queue.shift()!; answers.push(next); return { json: () => next.limits }; },
      readBots: () => { // as the page's reader: the newest-started answer is kept as newestBots
        const mine = ++order.started;
        return answers.at(-1)!.bots.then((b) => { if (mine > order.used) { order.used = mine; ctx.newestBots = b; } return b; });
      },
      botOf: (id: string) => state.bots.find((b) => b.id === id),
      selectBot: async (id: string) => { seen.selected.push(id); },
      refreshNotifications: async () => {}, refreshSummaries: async () => {},
      showWelcome: async (current: () => boolean) => { seen.welcome.push(current); if (current()) seen.views.push("welcome"); },
      setView: (v: string) => seen.views.push(v),
      showProblem: (m: string) => seen.problems.push(m),
      selectSeq: 0,
    };
    const startFn = runInNewContext(`${PAGE.slice(start, end)}\nstart`, ctx) as () => Promise<Error | undefined>;
    return { start: startFn, seen, state, ctx };
  };
  { // the welcome screen's start() is slow; a create since starts again and finds the new bot
    const older = later<unknown>();
    const page = run([{ limits: older.p, bots: Promise.resolve([]) }, { limits: Promise.resolve({}), bots: Promise.resolve([{ id: "scout" }]) }]);
    const first = page.start();
    await page.start();
    assert.deepEqual(page.seen.selected, ["scout"]);
    older.settle({});
    await first;
    assert.deepEqual(page.seen.views, ["chat"], "the older run does not put the welcome screen back");
    assert.deepEqual(page.state.bots, [{ id: "scout" }], "nor its empty list");
  }
  { // the older run reached the welcome screen's own read before the newer one began
    const page = run([{ limits: Promise.resolve({}), bots: Promise.resolve([]) }, { limits: Promise.resolve({}), bots: Promise.resolve([{ id: "scout" }]) }]);
    await page.start();
    assert.equal(page.seen.welcome.length, 1);
    await page.start();
    assert.equal(page.seen.welcome[0]!(), false, "an older welcome screen is no longer current once a newer run begins");
  }
  { // failures: an older one is dropped, the current one is shown and returned
    const older = later<unknown>();
    const page = run([{ limits: older.p, bots: Promise.resolve([]) }, { limits: Promise.reject(new Error("offline")), bots: Promise.resolve([]) }]);
    const first = page.start();
    const failed = await page.start();
    assert.equal(failed?.message, "offline", "a caller with its own message to give gets the error");
    older.fail(new Error("late"));
    assert.equal(await first, undefined);
    assert.deepEqual(page.seen.problems, ["Could not load: offline"], "the older failure does not show over the newer one");
  }
  { // a create lands while start() waits on its limits: the list read again since, with the new bot, is the one kept
    const limits = later<unknown>();
    const page = run([{ limits: limits.p, bots: Promise.resolve([{ id: "milo" }]) }]);
    const starting = page.start();
    await new Promise((s) => setImmediate(s));
    page.ctx.newestBots = [{ id: "milo" }, { id: "scout" }]; // the create's own read of the list
    limits.settle({});
    await starting;
    assert.deepEqual(page.state.bots, [{ id: "milo" }, { id: "scout" }], "start() does not put back the list it read before the bot was made");
  }
  assert.match(PAGE, /async function showWelcome\(current\) \{[\s\S]*?catch \(err\) \{\s*problem = err\.message;\s*\}\s*if \(!current\(\)\) return;/, "the welcome screen checks it is still current after its own read");
});

test("of two bots opened in turn, the one opened last owns the chat list, the composer and focus, whichever chats answer first", async () => {
  const start = PAGE.indexOf("// bot selection: start");
  const end = PAGE.indexOf("// bot selection: end");
  assert.ok(start > 0 && end > start, "the page marks its bot selection");
  const chats: Record<string, { settle: (list: { id: string }[]) => void; p: Promise<{ id: string }[]> }> = {};
  for (const bot of ["milo", "scout"]) { let settle!: (list: { id: string }[]) => void; chats[bot] = { p: new Promise((s) => { settle = s; }), settle: (l) => settle(l) }; }
  const seen = { filled: [] as string[], busy: [] as boolean[], focused: 0, seenBots: [] as string[] };
  const state = { botId: null as string | null };
  const messages: Record<string, Promise<void>> = {};
  const ctx = {
    state, document: { visibilityState: "visible" }, shownWaiting: null, waitingNote: null, answerSeq: 0, panelReady: null,
    setNav() {}, remember() {}, flagged: () => false, changePrefs() {}, withFlag() {}, renderHead() {}, loadPanel: () => null, renderBots() {},
    markBotSeen: (id: string) => { seen.seenBots.push(id); return false; },
    $: () => ({ checked: false, hidden: false }),
    setBusy: (b: boolean) => seen.busy.push(b),
    api: async (path: string) => ({ json: () => chats[path.split("/")[3]!]!.p }),
    fillConversations: (list: { id: string }[]) => seen.filled.push(list[0]!.id),
    loadMessages: () => messages[state.botId!] ?? Promise.resolve(), refreshWaiting: async () => {},
    focusInput: () => seen.focused++,
  };
  const selectBot = runInNewContext(`${PAGE.slice(start, end)}\nselectBot`, ctx) as (id: string) => Promise<void>;
  const older = selectBot("milo"); // the page's first opening, its chats slow
  const newer = selectBot("scout"); // a bot created meanwhile opens
  chats.scout!.settle([{ id: "scout-chat" }]);
  await newer;
  assert.deepEqual(seen.busy, [true, true, false], "the new bot's chats unlock the composer");
  chats.milo!.settle([{ id: "milo-chat" }]);
  await older;
  assert.deepEqual(seen.filled, ["scout-chat"], "the older bot's chats, answering last, are not put under the new bot's header");
  assert.deepEqual(seen.busy, [true, true, false], "nor does the older opening unlock or lock anything");
  assert.equal(seen.focused, 1, "nor move focus");
  assert.equal(state.botId, "scout");
  // The older bot's chats answered in time, but its messages answer after the newer bot opened.
  Object.assign(seen, { filled: [], busy: [], focused: 0, seenBots: [] });
  chats.milo = { p: Promise.resolve([{ id: "milo-chat" }]), settle() {} };
  let releaseMilo!: () => void;
  messages.milo = new Promise((s) => { releaseMilo = s; });
  const slow = selectBot("milo");
  await new Promise((s) => setImmediate(s));
  assert.deepEqual(seen.filled, ["milo-chat"], "the older bot's chats did answer before the newer one opened");
  await selectBot("scout");
  releaseMilo();
  await slow;
  assert.deepEqual(seen.seenBots, ["scout"], "the older bot is not marked seen while you are on another");
  assert.equal(seen.focused, 1, "and focus moves once");
  assert.deepEqual(seen.busy, [true, true, false], "and only the newer opening unlocks");
});

test("a start() begun while a bot is still opening drops that opening, so its late chats cannot unlock the composer", async () => {
  const slice = (from: string, to: string) => PAGE.slice(PAGE.indexOf(from), PAGE.indexOf(to));
  const code = slice("// bot selection: start", "// bot selection: end") + slice("// start runs: start", "// start runs: end");
  const held = <T,>() => { let settle!: (v: T) => void; const p = new Promise<T>((s) => { settle = s; }); return { p, settle }; };
  const miloChats = held<{ id: string }[]>();
  const limits = held<unknown>();
  const seen = { filled: [] as string[], busy: [] as boolean[] };
  const state = { botId: null as string | null, conversationId: null, limits: null, bots: [] as { id: string }[] };
  const ctx = {
    state, document: { visibilityState: "visible" }, shownWaiting: null, waitingNote: null, answerSeq: 0, panelReady: null, polling: 1, listReady: false,
    prefs: {}, location: { search: "" }, URLSearchParams,
    setNav() {}, remember() {}, flagged: () => false, changePrefs() {}, withFlag() {}, renderHead() {}, loadPanel: () => null, renderBots() {},
    markBotSeen: () => false, focusInput() {}, setView() {}, showProblem() {}, showWelcome: async () => {}, remembered: () => null, keepBots: (p: unknown) => p,
    refreshNotifications: async () => {}, refreshSummaries: async () => {}, loadMessages: async () => {}, refreshWaiting: async () => {},
    $: () => ({ checked: false, hidden: false, replaceChildren() {} }),
    setBusy: (b: boolean) => seen.busy.push(b),
    api: async (path: string) => ({ json: () => (path === "/api/attachment-limits" ? limits.p : path.includes("/milo/") ? miloChats.p : Promise.resolve([{ id: "scout-chat" }])) }),
    newestBots: [{ id: "milo" }, { id: "scout" }],
    readBots: async () => [{ id: "milo" }, { id: "scout" }],
    botOf: (id: string) => state.bots.find((b) => b.id === id),
    fillConversations: (list: { id: string }[]) => seen.filled.push(list[0]!.id),
  };
  const { selectBot, start } = runInNewContext(`${code}\n({ selectBot, start })`, ctx) as { selectBot: (id: string) => Promise<void>; start: () => Promise<unknown> };
  const opening = selectBot("milo"); // the page's earlier start(), its chats slow
  state.botId = "scout"; // Scout is created, and the app starts again on it
  const starting = start();
  miloChats.settle([{ id: "milo-chat" }]); // Milo's chats answer before this start() reaches selectBot()
  await opening;
  assert.deepEqual(seen.filled, [], "Milo's chats are not filled");
  assert.deepEqual(seen.busy, [true, true], "and the composer stays locked while Scout opens");
  limits.settle({});
  await starting;
  assert.deepEqual(seen.filled, ["scout-chat"]);
  assert.equal(seen.busy.at(-1), false, "Scout's chats unlock it");
  assert.equal(state.botId, "scout");
});

test("while a bot is being created its fields are locked, as the panel's are while it saves, so the preview cannot show a color the bot will not get", () => {
  assert.match(PAGE, /if \(\$\("bot-dialog"\)\.open && !\$\("bot-fields"\)\.disabled\) placeNewFace/, "a list read that lands while it creates, with the new bot in it, does not move the preview to the next face");
  assert.match(PAGE, /\$\("bot-fields"\)\.disabled = false;\s*placeNewFace\(newestBots\.length\);/, "a failed create redraws the preview from the newest list");
  assert.match(PAGE, /<form id="bot-form"[^>]*>[\s\S]*?<div id="bot-scroll">[\s\S]*?<fieldset id="bot-fields">[\s\S]*?id="bot-color"[\s\S]*?id="bot-model"[\s\S]*?<\/fieldset>\s*<\/div>\s*<p id="bot-form-busy" class="sr"/, "every field sits in one fieldset, inside the scroll area; the buttons do not");
  const submit = PAGE.slice(PAGE.indexOf('$("bot-form").addEventListener("submit"'), PAGE.indexOf("\n});\n", PAGE.indexOf('$("bot-form").addEventListener("submit"')));
  assert.match(submit, /const fields = fieldsOf\(dialogForm\);[\s\S]*\$\("bot-fields"\)\.disabled = true;[\s\S]*await createBot\(fields, opening, pick\);/, "the fields are read, then locked, then sent");
  assert.match(submit, /catch \(err\) \{[\s\S]*\$\("bot-fields"\)\.disabled = false;/, "a failed create gives them back");
  assert.match(submit, /catch \(err\) \{[\s\S]*const focusError = document\.activeElement === document\.body;\s*if \(focusError\) dialogForm\.status\.setAttribute\("aria-live", "off"\);\s*setStatus\(dialogForm, err\.message, "error"\);[\s\S]*if \(focusError\) dialogForm\.status\.focus\(\{ preventScroll: true \}\);\s*dialogForm\.status\.scrollIntoView\(\{ block: "start" \}\);/, "locking the fields dropped focus, so it goes to the error (the next Tab is Name), unless it has moved on, to Cancel say");
  assert.match(PAGE, /\$\("bot-form-status"\)\.addEventListener\("blur", \(\) => \$\("bot-form-status"\)\.removeAttribute\("aria-live"\)\);/, "a focused error is read once, by its focus, and is a live region again once focus leaves it");
  assert.match(PAGE, /<p id="bot-form-status" role="status" tabindex="-1"><\/p>/, "the error can take focus");
  assert.match(submit, /\$\("bot-form-busy"\)\.textContent = "Creating " \+ fields\.name \+ "…";/, "focus has gone and the button is disabled, so the wait is said to screen readers");
  assert.match(PAGE, /<p id="bot-form-busy" class="sr" role="status"><\/p>/, "inside the dialog, since the page's own live region is inert behind it");
  assert.match(submit, /catch \(err\) \{[\s\S]*dialogForm\.status\.scrollIntoView\(\{ block: "start" \}\);/, "and the error is scrolled into view");
  const open = PAGE.slice(PAGE.indexOf("async function openBotForm"), PAGE.indexOf("\n}\n", PAGE.indexOf("async function openBotForm")));
  assert.match(open, /\$\("bot-fields"\)\.disabled = false;/, "the next opening starts unlocked, after a create that worked");
  assert.match(PAGE, /#bot-fields \{[^}]*margin: 0; padding: 0; border: 0;/, "the fieldset adds no box of its own");
});

test("a create answers only the opening of the dialog that sent it, so a late answer cannot close or mark a new draft", () => {
  const open = PAGE.slice(PAGE.indexOf("async function openBotForm"), PAGE.indexOf("\n}\n", PAGE.indexOf("async function openBotForm")));
  assert.match(open, /^async function openBotForm\(\) \{\s*const opening = \+\+botFormOpening;/, "each opening is counted");
  assert.match(open, /const all = await [^\n]*\n\s*if \(opening !== botFormOpening\) return;/, "a providers read from an opening since closed does not fill the new one");
  assert.match(open, /catch \(err\) \{\s*if \(opening !== botFormOpening\) return;/, "nor put its error in it");
  assert.match(open, /dialogForm\.asked\+\+;[^\n]*\n\s*fillForm\(dialogForm, \[\]\);\s*dialogForm\.models\.replaceChildren\(\);/, "nor does a model list read, and the last opening's providers and models are cleared");
  const create = PAGE.slice(PAGE.indexOf("async function createBot"), PAGE.indexOf("\n}\n", PAGE.indexOf("async function createBot")));
  assert.match(create, /const here = opening === botFormOpening && \$\("bot-dialog"\)\.open;\s*if \(here\) \$\("bot-dialog"\)\.close\(\);\s*if \(here && !state\.turn\) \{\s*state\.botId = bot\.id;[^\n]*\n\s*await start\(\);\s*\} else \{\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*const failed = await reloadBots\(\)\.then\(\(\) => \(document\.body\.dataset\.view === "welcome" \? start\(\) : null\), \(err\) => err\);\s*if \(failed\) made \+= " The bot list did not refresh: " \+ failed\.message;/, "only the same opening, still open, closes, and with no reply being written moves to the new bot; after Cancel, or during a reply, the chat on screen stays, so only the list is read again, unless there was no bot to be in");
  const submit = PAGE.slice(PAGE.indexOf('$("bot-form").addEventListener("submit"'), PAGE.indexOf("\n});\n", PAGE.indexOf('$("bot-form").addEventListener("submit"')));
  assert.match(submit, /const opening = botFormOpening;[\s\S]*await createBot\(fields, opening, pick\);/);
  assert.match(submit, /catch \(err\) \{\s*if \(opening !== botFormOpening \|\| !\$\("bot-dialog"\)\.open\) return tellCreate\("Could not create " \+ fields\.name/, "a failure for a draft that is gone names the bot it was for");
  assert.match(create, /let made = "Created " \+ bot\.name[^\n]*[\s\S]*tellCreate\(made, "Created " \+ bot\.name \+ "\."\);/, "so does a success, which still says the bot is made if the list read after it fails");
  assert.match(PAGE, /function tellCreate\(text, short, kind\) \{\s*if \(!\$\("bot-dialog"\)\.open\) return toast\(text\);\s*setStatus\(\{ status: \$\("bot-form-earlier"\) \}, text, kind\);\s*setStatus\(\{ status: \$\("bot-form-note"\) \}, short, kind\);\s*if \(\$\("bot-scroll"\)\.contains\(document\.activeElement\)\) document\.activeElement\.scrollIntoView\(\{ block: "nearest" \}\);/, "the field you are in stays in view when the note's row shortens the middle; while a draft is open the dialog covers the toast, so the message goes in the dialog, on a line of its own, and a short copy by the buttons");
  assert.match(PAGE, /<div class="dialog-actions">\s*<span id="bot-form-note" aria-hidden="true"><\/span>\s*<button id="bot-cancel"/, "the short copy sits by the buttons, which never scroll; screen readers have the full line");
  assert.match(open, /setStatus\(\{ status: \$\("bot-form-note"\) \}, ""\);/, "and each opening starts without it");
  assert.match(PAGE, /<p id="bot-form-earlier" role="status"><\/p>\s*<p id="bot-form-status" role="status" tabindex="-1"><\/p>/, "that line is a live region beside the draft's own status, so it never overwrites Creating or the add-a-provider link");
  assert.match(PAGE, /\.sr, :is\(#bot-form-earlier, #bot-form-status\):empty \{ position: absolute;/, "both status lines take no room when empty, but stay in the accessibility tree, so the first words put in them are said");
  assert.doesNotMatch(PAGE, /#bot-form-status:empty[^{]*\{ display: none/, "display: none would take the draft's own status out");
  assert.doesNotMatch(PAGE, /#bot-form-earlier:empty[^{]*\{ display: none/, "display: none would take it out");
  assert.match(PAGE, /@media \(max-width: 479\.98px\) \{[^@]*#bot-form-note \{ flex-basis: 100%; \}/, "on a phone the short copy has its own row over the buttons, so it can be read");
  assert.match(open, /setStatus\(\{ status: \$\("bot-form-earlier"\) \}, ""\);/, "each opening starts it empty");
});

test("opening says Loading in the model hint, not the status line, so the centred dialog does not grow and shrink on every opening", () => {
  const open = PAGE.slice(PAGE.indexOf("async function openBotForm"), PAGE.indexOf("\n}\n", PAGE.indexOf("async function openBotForm")));
  assert.match(open, /setStatus\(dialogForm, ""\);[\s\S]*?dialogForm\.hint\.textContent = "Loading…";[\s\S]*showModal\(\)/);
  assert.doesNotMatch(open, /setStatus\(dialogForm, "Loading…"\)/);
  assert.match(open, /if \(all\.length === 0\) setStatus\(dialogForm, \["Add a provider first/, "the status line is only written when there is something to act on, so a late create result that landed meanwhile stays");
});

test("Creating shows on the button, not the status line, so clicking Create does not move the centred dialog under the pointer", () => {
  const create = PAGE.slice(PAGE.indexOf("async function createBot"), PAGE.indexOf("\n}\n", PAGE.indexOf("async function createBot")));
  assert.doesNotMatch(create, /Creating/);
  const submit = PAGE.slice(PAGE.indexOf('$("bot-form").addEventListener("submit"'), PAGE.indexOf("\n});\n", PAGE.indexOf('$("bot-form").addEventListener("submit"')));
  assert.match(submit, /setStatus\(dialogForm, ""\);\s*\$\("bot-submit"\)\.textContent = "Creating…";/, "a retry also clears the last error");
  assert.match(submit, /catch \(err\) \{[\s\S]*\$\("bot-submit"\)\.textContent = "Create bot";/, "a failure puts the label back");
  const open = PAGE.slice(PAGE.indexOf("async function openBotForm"), PAGE.indexOf("\n}\n", PAGE.indexOf("async function openBotForm")));
  assert.match(open, /\$\("bot-submit"\)\.textContent = "Create bot";/, "so does the next opening, after a create that worked");
  assert.match(PAGE, /<button id="bot-submit" class="primary" type="submit">Create bot<\/button>/);
});

test("the model hint keeps two lines of room, so the dialog does not move when the model list arrives", () => {
  assert.match(PAGE, /\n  #bot-model-hint \{ min-height: 2lh; \}/);
  assert.match(PAGE, /@media \(max-width: 479\.98px\) \{[^@]*?#bot-model-hint \{ min-height: 0; \}/, "on a phone, where the dialog fills the window, it takes only the line it needs");
});

test("the dialog's field rule leaves padding alone, so Provider and Model keep the room their chevron needs", () => {
  const rule = PAGE.match(/\.nb-field :is\(input, select\) \{([^}]*)\}/)?.[1];
  assert.ok(rule, "the dialog sizes its fields");
  assert.doesNotMatch(rule, /padding/);
});

test("a new bot is sent with those fields and starts with empty instructions, no tools and no skills", () => {
  assert.deepEqual(local(m.botBody(DIALOG)), { ...DIALOG, instructions: "", setup: true, tools: [], skills: [] });
});

test("a picked color goes with a new bot, and None sends no color, so the bot keeps the one dealt by its place", () => {
  assert.deepEqual(local(m.botBody({ ...DIALOG, color: "teal" })), { ...DIALOG, instructions: "", setup: true, color: "teal", tools: [], skills: [] });
  assert.equal("color" in m.botBody({ ...DIALOG, color: null }), false);
});

test("what the form sends is what the server stores: the bot is created with no tools", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-bot-form-"));
  const db = openDb(join(tmp, "app.db"));
  try {
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
    const unused = (): never => {
      throw new Error("not used by this test");
    };
    const settings = createSettingsApi({ vault, bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } });
    const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
    const made = await settings.createBot(LOCAL_OWNER, m.botBody({ ...DIALOG, providerId: provider.id }));
    const stored = settings.getBot(LOCAL_OWNER, made.id);
    assert.equal(stored.name, "Helper");
    assert.equal(stored.instructions, "");
    assert.equal(stored.setupState, "pending", "a bot made in the dialog lands in the setup interview");
    assert.equal(stored.model, "sonnet");
    assert.equal(stored.providerId, provider.id);
    assert.deepEqual([...stored.tools], []);
    assert.deepEqual([...stored.skills], []);
    assert.equal(stored.color, null);
    const teal = await settings.createBot(LOCAL_OWNER, m.botBody({ ...DIALOG, name: "Teal", providerId: provider.id, color: "teal" }));
    assert.equal(settings.getBot(LOCAL_OWNER, teal.id).color, "teal");
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("an edit sends only what changed, and nothing when nothing did", () => {
  assert.deepEqual(local(m.botChanges(WITH_LISTS, WITH_LISTS)), {});
  assert.deepEqual(local(m.botChanges(WITH_LISTS, { ...WITH_LISTS, name: "  Helper  " })), {}, "the server trims a name, so a padded copy of the same name is no change");
  assert.deepEqual(local(m.botChanges(WITH_LISTS, { ...WITH_LISTS, name: "Scout" })), { name: "Scout" });
  assert.deepEqual(local(m.botChanges(WITH_LISTS, { ...WITH_LISTS, providerId: "p2", model: "opus" })), { providerId: "p2", model: "opus" });
  assert.deepEqual(local(m.botChanges(WITH_LISTS, { ...WITH_LISTS, tools: ["memory"], skills: ["triage"] })), {}, "an edit never sends tools or skills");
});

test("renaming a bot with tools and a skill, through the form's own request, changes the name and nothing else", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-bot-edit-"));
  const db = openDb(join(tmp, "app.db"));
  try {
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
    const unused = (): never => {
      throw new Error("not used by this test");
    };
    const skills = { dir: join(tmp, "skills"), list: () => [{ name: "triage", description: "Sort incoming mail" }] };
    const settings = createSettingsApi({ vault, bots, skills, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } });
    const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
    const made = await settings.createBot(LOCAL_OWNER, {
      name: "Driver",
      instructions: "Handle the mail.",
      providerId: provider.id,
      model: "sonnet",
      tools: ["http_request", "memory"],
      skills: ["triage"],
    });
    const before = local(settings.getBot(LOCAL_OWNER, made.id));
    assert.deepEqual(before.tools, ["http_request", "memory"], "the bot starts with the tools the test checks for");

    const stored = { name: before.name, instructions: before.instructions, providerId: before.providerId, model: before.model, tools: before.tools, skills: before.skills };
    const changes = m.botChanges(stored, { ...stored, name: "Renamed" });
    assert.deepEqual(local(changes), { name: "Renamed" });
    const after = local(await settings.updateBot(LOCAL_OWNER, made.id, changes));

    assert.equal(after.name, "Renamed");
    assert.deepEqual(after.tools, before.tools);
    assert.deepEqual(after.skills, before.skills);
    assert.deepEqual({ ...after, name: before.name }, before, "every other field of the bot, as the API shows it, is the same");
    assert.deepEqual(local(settings.getBot(LOCAL_OWNER, made.id)), after, "and it is what is stored");
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("an edit sends the description when it changed, including when it is cleared, and leaves it out when it did not", () => {
  const stored = { ...FIELDS, description: "What it does." };
  assert.deepEqual(local(m.botChanges(stored, stored)), {});
  assert.deepEqual(local(m.botChanges(stored, { ...stored, description: "Something else." })), { description: "Something else." });
  assert.deepEqual(local(m.botChanges(stored, { ...stored, description: "" })), { description: "" });
  assert.deepEqual(local(m.botChanges(stored, { ...stored, name: "Scout" })), { name: "Scout" });
});

test("instructions stored with Windows line breaks are no edit when the panel shows them, so renaming does not resend them", () => {
  const stored = { ...FIELDS, instructions: "one\r\ntwo\rthree" };
  assert.deepEqual(local(m.botChanges(stored, { ...stored, instructions: "one\ntwo\nthree" })), {});
  assert.deepEqual(local(m.botChanges(stored, { ...stored, instructions: "one\ntwo\nthree", name: "Scout" })), { name: "Scout" });
  assert.deepEqual(local(m.botChanges(stored, { ...stored, instructions: "one\ntwo" })), { instructions: "one\ntwo" });
});

test("a description stored with Windows line breaks is no edit when the panel shows it, so renaming does not resend it", () => {
  const stored = { ...FIELDS, description: "one\r\ntwo\rthree" };
  assert.deepEqual(local(m.botChanges(stored, { ...stored, description: "one\ntwo\nthree" })), {});
  assert.deepEqual(local(m.botChanges(stored, { ...stored, description: "one\ntwo\nthree", name: "Scout" })), { name: "Scout" });
  assert.deepEqual(local(m.botChanges(stored, { ...stored, description: "one\ntwo" })), { description: "one\ntwo" });
});

type Provider = { id: string; name: string; kind: string; enabled: boolean; isDefault: boolean };
type ModelRow = { id: string; name: string };
/** The dialog's own opening and model loading, run as the page has them against a fake page: selects that keep their options, and a catalog the test answers by hand. */
function dialog(providers: Provider[], catalogs: Record<string, Promise<ModelRow[]>>) {
  const slice = (head: string) => PAGE.slice(PAGE.indexOf(head), PAGE.indexOf("\n}\n", PAGE.indexOf(head)) + 3);
  const els: Record<string, any> = {};
  const fake = (id: string) => (els[id] ??= { textContent: "", children: [] as unknown[], disabled: false, hidden: false, className: "", scrollTop: 0, reset() {}, setAttribute() {}, showModal() {}, focus() {}, replaceChildren(...c: unknown[]) { this.children = c; } });
  const select = {
    options: [] as { text: string; value: string }[], _value: "", disabled: false,
    replaceChildren(...o: { text: string; value: string }[]) { this.options = o; this._value = o[0]?.value ?? ""; },
    get value() { return this._value; },
    set value(v: string) { this._value = this.options.some((o) => o.value === v) ? v : ""; },
  };
  const models = { children: [] as { value: string }[], replaceChildren(...c: { value: string }[]) { this.children = c; } };
  const form = { name: fake("bot-name"), provider: select, model: fake("bot-model"), models, hint: fake("bot-model-hint"), status: fake("bot-form-status"), asked: 0 };
  const asked: string[] = [];
  const ctx = {
    botFormOpening: 0, newestBots: [], newPick: null, newPicker: { say() {}, reset() {} }, PROVIDER_LABEL: { openrouter: "OpenRouter" }, dialogForm: form,
    $: fake, Option: class { text: string; value: string; constructor(text: string, value: string) { this.text = text; this.value = value; } },
    el: (tag: string, props: Record<string, string>) => ({ tag, ...props }),
    api: async (path: string) => {
      if (path === "/api/providers") return { json: async () => providers };
      const id = path.split("/")[3]!;
      asked.push(id);
      return { json: () => catalogs[id]! };
    },
    readBots: () => Promise.resolve([]), placeNewFace() {},
  };
  const api = runInNewContext(`${PAGE.match(/^const providerOption = .*$/m)![0]}\n${slice("function setStatus")}\n${slice("async function loadBotModels")}\n${slice("function fillForm")}\n${slice("async function openBotForm")}\n({ openBotForm, loadBotModels })`, ctx) as { openBotForm(): Promise<void>; loadBotModels(f: typeof form): Promise<void> };
  return { ...api, form, els, asked, shownModels: () => models.children.map((o) => o.value) };
}
const P = (id: string, over: Partial<Provider> = {}): Provider => ({ id, name: id.toUpperCase(), kind: "openrouter", enabled: true, isDefault: false, ...over });
const flush = () => new Promise((r) => setImmediate(r));

test("the dialog offers only providers that are turned on and starts on the default", async () => {
  const d = dialog([P("a"), P("b", { enabled: false }), P("c", { isDefault: true })], { a: Promise.resolve([]), c: Promise.resolve([]) });
  await d.openBotForm();
  assert.deepEqual(d.form.provider.options.map((o) => o.value), ["a", "c"], "b is off");
  assert.equal(d.form.provider.value, "c", "the default is selected, not the first");
  assert.deepEqual(d.asked, ["c"], "and its models are the ones read");
  assert.equal(d.els["bot-submit"].disabled, false);
});

test("a default provider that is turned off is not offered, and the first one that is on is selected", async () => {
  const d = dialog([P("a", { isDefault: true, enabled: false }), P("b")], { b: Promise.resolve([]) });
  await d.openBotForm();
  assert.deepEqual(d.form.provider.options.map((o) => o.value), ["b"]);
  assert.equal(d.form.provider.value, "b");
});

test("with every provider turned off the dialog says so and cannot create, and with none it says to add one", async () => {
  const off = dialog([P("a", { enabled: false })], {});
  await off.openBotForm();
  assert.match(off.form.status.children.join(""), /Every provider is turned off/);
  assert.equal(off.els["bot-submit"].disabled, true);
  assert.equal(off.form.provider.disabled, true);
  const none = dialog([], {});
  await none.openBotForm();
  assert.match(String((none.form.status.children[0])), /Add a provider first/);
  assert.equal(none.els["bot-submit"].disabled, true);
});

test("the model list is what the server returns, which leaves out hidden models, and the hint counts those", async () => {
  const d = dialog([P("a", { isDefault: true })], { a: Promise.resolve([{ id: "m/one", name: "One" }, { id: "m/two", name: "Two" }]) });
  await d.openBotForm();
  await flush();
  assert.deepEqual(d.shownModels(), ["m/one", "m/two"]);
  assert.equal(d.form.hint.textContent, "2 models show. Pick one or type a name.");
  const one = dialog([P("a")], { a: Promise.resolve([{ id: "m/one", name: "One" }]) });
  await one.openBotForm();
  await flush();
  assert.equal(one.form.hint.textContent, "1 model shows. Pick one or type a name.");
});

test("a provider that shows no models, and a list that fails to load, both still say a name can be typed", async () => {
  const empty = dialog([P("a")], { a: Promise.resolve([]) });
  await empty.openBotForm();
  await flush();
  assert.equal(empty.form.hint.textContent, "This provider shows no models. Type a model name, or turn some on in Settings.");
  const failed = dialog([P("a")], { a: Promise.reject(new Error("offline")) });
  await failed.openBotForm();
  await flush();
  assert.equal(failed.form.hint.textContent, "Could not load the model list (offline). You can still type a model name.");
  assert.deepEqual(failed.shownModels(), []);
});

test("a late model list for the previous provider does not replace the one for the provider now chosen", async () => {
  const later = <T,>() => { let settle!: (v: T) => void; const p = new Promise<T>((s) => { settle = s; }); return { p, settle }; };
  const slow = later<ModelRow[]>();
  const fast = later<ModelRow[]>();
  const d = dialog([P("a", { isDefault: true }), P("b")], { a: slow.p, b: fast.p });
  await d.openBotForm(); // starts on a, whose list is slow
  d.form.provider.value = "b";
  const second = d.loadBotModels(d.form); // the person changes the provider
  fast.settle([{ id: "b/only", name: "B" }]);
  await second;
  slow.settle([{ id: "a/old", name: "A" }, { id: "a/older", name: "A2" }]);
  await flush();
  assert.deepEqual(d.shownModels(), ["b/only"], "a's answer arrived last and was dropped");
  assert.equal(d.form.hint.textContent, "1 model shows. Pick one or type a name.");
});

test("what the field holds goes with the bot as typed, whether it is listed, hidden or in no list", () => {
  for (const typed of ["m/listed", "m/hidden-in-settings", "not/in-any-list"]) assert.equal(m.botBody({ ...DIALOG, model: typed }).model, typed);
});
