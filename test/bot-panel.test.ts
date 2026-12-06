import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");

type Panel = { collapsed: boolean; width: number };
type Model = {
  PANEL_WIDTH: { min: number; max: number; start: number };
  descriptionCount(text: string): string;
  readPanel(raw: string | null): Panel;
  clampPanelWidth(width: number): number;
};
/** The panel's model, run as the page has it: the block between its markers, with no DOM. */
function model(): Model {
  const start = PAGE.indexOf("// bot panel model: start");
  const end = PAGE.indexOf("// bot panel model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot panel model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ PANEL_WIDTH, readPanel, clampPanelWidth, descriptionCount })`) as Model;
}
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

function section(open: string, close: string): string {
  const start = PAGE.indexOf(open);
  assert.ok(start > 0, `the page has ${open}`);
  return PAGE.slice(start, PAGE.indexOf(close, start));
}

test("the bot panel on the chat page asks for a name, a description under it, instructions, provider, model, a backup provider and model, a chat color group (radios, see bot-color.test.ts), and whether its ACP tool may ask", () => {
  const ids = [...section('<aside id="bot-panel"', "</aside>").matchAll(/<(?:input|textarea|select)\b[^>]*\bid="([^"]+)"/g)].map((x) => x[1]).filter((id) => !/^(rt|pm)-/.test(id!)); // the Routines and Memories pages' own fields are in routines-page.test.ts and memories-page.test.ts
  assert.deepEqual(ids, ["panel-name", "panel-description", "panel-instructions", "panel-provider", "panel-model", "panel-backup-provider", "panel-backup-model", "panel-acp"]);
});

test("the panel's switches are the Tools page's alone: no skill switches, and the page never asks for the tool or skill lists", () => {
  const panel = section('<aside id="bot-panel"', "</aside>");
  assert.doesNotMatch(panel, /role="switch"|Tools it may use|Skills it may use/);
  assert.doesNotMatch(PAGE, /\/api\/tools|\/api\/skills/);
});

test("the description field stops at 2,000 characters and shows a live count of them, and the New bot dialog has no such field", () => {
  const field = PAGE.match(/<textarea\b[^>]*\bid="panel-description"[^>]*>/)?.[0];
  assert.ok(field, "the panel has a description field");
  assert.match(field, /maxlength="2000"/);
  const counter = PAGE.match(/<[a-z]+\s[^>]*\bid="panel-description-count"[^>]*>[^<]*</)?.[0];
  assert.ok(counter, "and a counter for it");
  assert.match(field, /aria-describedby="[^"]*panel-description-count/, "the counter is read with the field");
  assert.doesNotMatch(section('<dialog id="bot-dialog"', "</dialog>"), /description/);
});

test("the counter reads n / 2,000, with thousands separated", () => {
  const m = model();
  assert.equal(m.descriptionCount(""), "0 / 2,000");
  assert.equal(m.descriptionCount("hello"), "5 / 2,000");
  assert.equal(m.descriptionCount("x".repeat(1234)), "1,234 / 2,000");
  assert.equal(m.descriptionCount("x".repeat(2000)), "2,000 / 2,000");
});

test("Edit in a bot's menu opens the panel for that bot, not the dialog, and never links to Settings", () => {
  assert.doesNotMatch(PAGE, /\/settings\?edit=/, "nothing on the page sends you to Settings to change a bot");
  const menu = section("function showBotMenu", "function showSectionMenu");
  assert.doesNotMatch(menu, /el\("a",/, "no entry of the bot menu is a link");
  assert.match(menu, /menuItem\(\["Edit"\], \(\) => openBotPanel\(b\)\)/, "Edit opens the panel with this bot");
  assert.doesNotMatch(menu, /openBotForm/, "and the New bot dialog is for new bots only");
});

test("a button collapses and expands the panel, and a drag handle on its left edge resizes it", () => {
  const toggle = PAGE.match(/<button\b[^>]*\bid="panel-toggle"[^>]*>/)?.[0];
  assert.ok(toggle, "the header has a button for the panel");
  assert.match(toggle, /aria-controls="bot-panel"/);
  assert.match(toggle, /aria-expanded=/);
  const edge = PAGE.match(/<[a-z]+\s[^>]*\bid="panel-edge"[^>]*>/)?.[0];
  assert.ok(edge, "the panel has an edge to drag");
  assert.match(edge, /role="separator"/);
  assert.match(edge, /tabindex="0"/, "and the keyboard can resize it too");
});

test("the panel opens wide enough to read and starts expanded; a stored width and collapsed state come back", () => {
  const m = model();
  assert.deepEqual(plain(m.readPanel(null)), { collapsed: false, width: m.PANEL_WIDTH.start });
  assert.deepEqual(plain(m.readPanel(JSON.stringify({ collapsed: true, width: 420 }))), { collapsed: true, width: 420 });
});

test("a stored panel that is damaged or out of range falls back or is pulled into range, never breaking the page", () => {
  const m = model();
  const start = m.PANEL_WIDTH.start;
  assert.deepEqual(plain(m.readPanel("not json")), { collapsed: false, width: start });
  assert.deepEqual(plain(m.readPanel(JSON.stringify({ collapsed: "yes", width: "wide" }))), { collapsed: false, width: start });
  assert.equal(m.readPanel(JSON.stringify({ width: 5 })).width, m.PANEL_WIDTH.min);
  assert.equal(m.readPanel(JSON.stringify({ width: 99999 })).width, m.PANEL_WIDTH.max);
  assert.equal(m.clampPanelWidth(Number.NaN), start);
  assert.ok(m.PANEL_WIDTH.min < m.PANEL_WIDTH.start && m.PANEL_WIDTH.start < m.PANEL_WIDTH.max);
});

test("the CSS drawer breakpoint and the script's agree, so the panel is never a drawer to one and a column to the other", () => {
  const breakpoint = PAGE.match(/#bot-panel \{ position: fixed;/) && PAGE.slice(0, PAGE.indexOf("#bot-panel { position: fixed;")).match(/@media \(max-width: ([\d.]+px)\) \{\s*$/)?.[1];
  assert.ok(breakpoint, "the panel becomes a fixed drawer under a max-width media query");
  assert.ok(PAGE.includes(`matchMedia("(max-width: ${breakpoint})")`), "and the script asks the same question");
});

/** A row for something not built yet: its opening tag, its tooltip (the title of its list item) and its text as read out. */
function soonRow(name: string): { tag: string; title: string; text: string; html: string } {
  const panel = section('<aside id="bot-panel"', "</aside>");
  const match = panel.match(new RegExp(`<li title="([^"]+)">(<button\\b[^>]*>)((?:(?!</button>)[\\s\\S])*?<span class="prow-name">${name}</span>[\\s\\S]*?)</button></li>`));
  assert.ok(match, `the panel has a ${name} row`);
  return { title: match[1]!, tag: match[2]!, html: match[3]!, text: match[3]!.replace(/<span class="soon"[^>]*>[^<]*<\/span>/, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() };
}

for (const [name, id] of [["Files", "panel-files"], ["Tables", "panel-tables"], ["Apps", null], ["Publish agent", "panel-publish"], ["Notify me", "panel-notify"]] as const) {
  test(`the panel lists ${name} as one greyed row marked Soon, with its reason as the tooltip and in what a screen reader hears`, () => {
    const row = soonRow(name);
    assert.match(row.tag, /\baria-disabled="true"/, "greyed and said to be unavailable, yet still reachable by Tab and touch, so its reason can be had");
    assert.doesNotMatch(row.tag, /\sdisabled\b/);
    assert.match(row.tag, /type="button"/, "it can never submit the bot form");
    assert.doesNotMatch(row.tag + row.html, /(?<!<use )\bhref=|\bonclick=|\bformaction=|<(?:a|input|select|textarea)\b/, "it goes nowhere and holds no field");
    assert.match(row.html, /<span class="soon" aria-hidden="true">Soon<\/span>/, "it shows Soon, which is not read out twice");
    assert.match(row.text, new RegExp(`^${name} Not (?:available )?yet\\b`), "it is read as its name and then why it cannot be used yet");
    assert.ok(row.text.split(/\s+/).length >= 5, "the reason is a reason, not only the state");
    assert.equal(row.title, row.text.slice(name.length + 1), "and the tooltip gives the same reason");
    if (id) assert.equal(PAGE.split(id).length - 1, 1, "only its markup mentions it: no style or script reads, stores or sends anything for it");
    assert.match(PAGE, /for \(const row of \$\("panel-form"\)\.querySelectorAll\('\.prow\[aria-disabled="true"\]'\)\) \{\n  row\.addEventListener\("click", \(\) => row\.classList\.toggle\("asked"\)\);\n\}/, "pressing it only shows the reason under its name");
  });
}

test("the unbuilt rows sit in the list under the fields, and Save stays last", () => {
  const panel = section('<aside id="bot-panel"', "</aside>");
  assert.ok(panel.indexOf('id="panel-publish"') > panel.indexOf('id="panel-fields"'));
  assert.ok(panel.indexOf('id="panel-notify"') < panel.indexOf('id="panel-save"'));
});

test("each setting on the list opens its own page in the panel, Back and Escape return to the list, and every page is in the markup", () => {
  const panel = section('<aside id="bot-panel"', "</aside>");
  const opens = [...panel.matchAll(/data-open="([a-z]+)"/g)].map((m) => m[1]);
  const pages = [...panel.matchAll(/class="pv[^"]*" data-pv="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(pages, ["home", "description", "instructions", "memories", "model", "backup", "tools", "routines", "review", "picture", "color"]);
  assert.deepEqual([...opens].sort(), pages.filter((p) => p !== "home").sort(), "every page has a row, or the bot's mark, that opens it");
  assert.match(PAGE, /const PANEL_PAGES = \{ description: "Description", instructions: "Instructions", model: "Model", backup: "Backup model", color: "Chat color", picture: "Picture", tools: "Tools", routines: "Routines", memories: "Memories", review: "Review my work" \};/);
  assert.match(PAGE, /e\.key === "Escape" && !e\.isComposing && panelPage\(\) !== "home"/, "Escape goes back to the list before it closes the drawer, unless it is ending a composition");
});

test("Save cannot send a second request while one is on its way", () => {
  assert.match(PAGE, /\$\("panel-save"\)\.disabled = !changed \|\| !!panelSave;/);
  assert.match(PAGE, /e\.preventDefault\(\);\n  if \(panelSave\) return;/);
});

test("Save shows only once a field differs from the bot, beside one status line, and a field the browser would flag on a hidden page is shown first", () => {
  assert.match(section('<aside id="bot-panel"', "</aside>"), /<div id="panel-actions" class="panel-actions idle">\s*<p id="panel-status" role="status"><\/p>\s*<button id="panel-save" class="primary" type="submit" disabled hidden>Save<\/button>/);
  assert.match(PAGE, /\$\("panel-save"\)\.hidden = !changed && !panelSave;/);
  assert.match(PAGE, /const text = panelNote\.text \|\| \(changed \? "Unsaved changes" : ""\);/, "with nothing else to say the bar says there are unsaved changes");
  assert.match(PAGE, /if \(text === "Saved\."\) panelNoteTimer = setTimeout/, "Saved. goes away by itself");
  assert.match(PAGE, /const bad = \$\("panel-fields"\)\.querySelector\("input:invalid, select:invalid, textarea:invalid"\);/);
  assert.match(PAGE, /panelSay\("Fill in " \+ bad\.labels\[0\]\.textContent \+ " to save\.", "error"\);/, "the bar names the empty field, not the browser's bubble");
  assert.match(PAGE, /for \(const field of \$\("panel-form"\)\.querySelectorAll\("\[aria-invalid\]"\)\) field\.removeAttribute\("aria-invalid"\);/, "another bot starts with no field flagged");
  assert.match(PAGE, /if \(!b\.provider\.value\) b\.model\.removeAttribute\("aria-invalid"\);/, "a backup set to None drops the flag on its model");
});

type Fields = { name: string; description: string; instructions: string; providerId: string; model: string; color: string | null; backupProviderId?: string | null; backupModel?: string | null };
/** The form block as the page has it, so the panel's change logic runs with no DOM. */
function changes(): (stored: Fields, now: Fields) => Record<string, unknown> {
  const start = PAGE.indexOf("// bot form model: start");
  const end = PAGE.indexOf("// bot form model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot form model");
  return runInNewContext(`${PAGE.slice(start, end)}\nbotChanges`) as (stored: Fields, now: Fields) => Record<string, unknown>;
}

const BOT: Fields = { name: "Scout", description: "", instructions: "", providerId: "p1", model: "sonnet", color: null, backupProviderId: null, backupModel: null };

test("the panel offers a backup provider with None, then a backup model that waits until a provider is picked", () => {
  const panel = section('<aside id="bot-panel"', "</aside>");
  const provider = panel.match(/<select\b[^>]*\bid="panel-backup-provider"[^>]*>/)?.[0];
  assert.ok(provider, "the panel has a backup provider select");
  assert.doesNotMatch(provider, /\brequired\b/, "None is a valid choice");
  const model = panel.match(/<input\b[^>]*\bid="panel-backup-model"[^>]*>/)?.[0];
  assert.ok(model, "and a backup model field");
  assert.match(model, /\bdisabled\b/, "off until a provider is picked");
  assert.ok(panel.indexOf('id="panel-backup-provider"') > panel.indexOf('id="panel-model"'), "both sit under Model");
  const backupPage = panel.slice(panel.indexOf('data-pv="backup"'), panel.indexOf('data-pv="color"'));
  assert.ok(backupPage.includes('id="panel-backup-provider"') && backupPage.includes('id="panel-backup-model"'), "and they have their own page, opened from a Backup model row");
  assert.match(PAGE, /new Option\("None", ""\)/, "the select starts with None, whose value is empty");
});

test("changing only the backup sends both backup fields, and leaves every other field out", () => {
  const botChanges = changes();
  assert.deepEqual(plain(botChanges(BOT, BOT)), {}, "a backup that is not touched is no edit");
  assert.deepEqual(plain(botChanges(BOT, { ...BOT, backupProviderId: "p2", backupModel: " opus " })), { backupProviderId: "p2", backupModel: "opus" });
  const stored = { ...BOT, backupProviderId: "p2", backupModel: "opus" };
  assert.deepEqual(plain(botChanges(stored, { ...stored, backupModel: "haiku" })), { backupProviderId: "p2", backupModel: "haiku" }, "a new model alone still sends the pair");
  assert.deepEqual(plain(botChanges(stored, { ...stored, backupProviderId: "p3" })), { backupProviderId: "p3", backupModel: "opus" });
});

test("choosing None and saving sends both backup fields as null, and None on a bot with no backup is no edit", () => {
  const botChanges = changes();
  const stored = { ...BOT, backupProviderId: "p2", backupModel: "opus" };
  assert.deepEqual(plain(botChanges(stored, { ...stored, backupProviderId: null, backupModel: null })), { backupProviderId: null, backupModel: null });
  assert.deepEqual(plain(botChanges(BOT, { ...BOT, backupProviderId: null, backupModel: null })), {});
  const { backupProviderId: _p, backupModel: _m, ...noBackup } = BOT;
  assert.deepEqual(plain(botChanges(BOT, noBackup)), {}, "the New bot dialog has no backup fields, so they never reach a request");
});

test("the panel reads the backup from the bot, shows it after Save, and a changed backup counts for Save like any field", () => {
  const script = PAGE.slice(PAGE.lastIndexOf("<script"));
  assert.match(script, /fillBackup\(backupForm, providers, stored\)/, "opening the panel fills the backup from the bot");
  assert.match(script, /backupForm\.provider\.value = backupId;\s*\n\s*backupForm\.model\.value = bot\.backupModel \?\? ""/, "Save shows the backup the server answered with");
  assert.match(script, /backupForm\.provider\.addEventListener\("change"[\s\S]*?syncPanelSave\(\)/, "picking a backup provider wakes Save");
  assert.match(script, /\$\("panel-form"\)\.addEventListener\("input", \(\) => \([^\n]*syncPanelSave\(\)\)\)/, "typing a backup model does too");
  assert.match(script, /backupProviderId: f\.backup\.provider\.value \|\| null/, "None reads as null");
});
