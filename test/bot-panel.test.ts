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

test("the bot panel on the chat page asks for a name, a description under it, instructions, provider, model and a chat color group (radios, see bot-color.test.ts)", () => {
  const ids = [...section('<aside id="bot-panel"', "</aside>").matchAll(/<(?:input|textarea|select)\b[^>]*\bid="([^"]+)"/g)].map((x) => x[1]);
  assert.deepEqual(ids, ["panel-name", "panel-description", "panel-instructions", "panel-provider", "panel-model"]);
});

test("the panel has no tool or skill switches, and the page never asks for the tool or skill lists", () => {
  const panel = section('<aside id="bot-panel"', "</aside>");
  assert.doesNotMatch(panel, /type="checkbox"|role="switch"|Tools it may use|Skills it may use/);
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

test("the panel lists a Files row that is disabled, says why in one line, and nothing in the page acts on it", () => {
  const panel = section('<aside id="bot-panel"', "</aside>");
  const row = panel.match(/<button\b[^>]*\bid="panel-files"[^>]*>([\s\S]*?)<\/button>/);
  assert.ok(row, "the panel has a Files row");
  assert.match(row[0], /<button\b[^>]*\bdisabled\b/, "greyed and not pressable, so a click does nothing");
  assert.match(row[0], /type="button"/, "and it never submits the bot's form");
  const text = row[1].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  assert.match(text, /^Files\b/);
  assert.match(text, /not available yet/i, "the row says why it cannot be used");
  assert.doesNotMatch(row[1], /<a\b/, "it goes nowhere");
  assert.equal(PAGE.split("panel-files").length - 1, 2, "only its markup and its style mention it: no script reads or listens to it");
});

test("the panel shows a greyed Publish agent row with its reason, under the fields, and it does nothing", () => {
  const panel = section('<aside id="bot-panel"', "</aside>");
  const row = panel.match(/<button\b[^>]*\bid="panel-publish"[^>]*>[\s\S]*?<\/button>/)?.[0];
  assert.ok(row, "the panel has a Publish agent row");
  assert.match(row, /Publish agent/);
  assert.match(row, /\bdisabled\b/, "greyed, and the browser sends it no click");
  assert.match(row, /type="button"/, "it can never submit the bot form");
  assert.match(row, /<small[^>]*>[^<]*\S[^<]*<\/small>/, "it says why it cannot be used yet");
  assert.ok(panel.indexOf('id="panel-publish"') > panel.indexOf('id="panel-fields"'), "it sits under the fields");
  assert.ok(panel.indexOf('id="panel-publish"') < panel.indexOf('id="panel-save"'), "above Save, which stays last");
  const script = PAGE.slice(PAGE.indexOf("<script", PAGE.indexOf(`<aside id="bot-panel"`)));
  assert.doesNotMatch(script, /panel-publish/, "no script after the markup touches it, so it stores nothing, sends nothing and goes nowhere");
});

test("the panel shows a greyed Tables row that says why it cannot be used yet, and clicking it does nothing", () => {
  const panel = section('<aside id="bot-panel"', "</aside>");
  const row = panel.match(/<button\b[^>]*\bid="panel-tables"[^>]*>[\s\S]*?<\/button>/)?.[0];
  assert.ok(row, "the panel has a Tables row");
  assert.match(row, /type="button"/, "it never submits the bot form");
  assert.match(row, /\bdisabled\b/, "it is greyed and cannot be pressed");
  assert.match(row, />Tables</, "it is named Tables");
  assert.match(row, /Not available yet/, "and says in a line why it cannot be used");
  assert.doesNotMatch(row, /\bhref=|\bonclick=/, "it goes nowhere");
  assert.doesNotMatch(PAGE.slice(PAGE.lastIndexOf("<script")), /panel-tables/, "and no script listens to it or stores anything for it");
});

test("the panel has a greyed Notify me row that says why it cannot be used yet, and nothing on the page acts on it", () => {
  const panel = section('<aside id="bot-panel"', "</aside>");
  const row = panel.match(/<button\b[^>]*\bid="panel-notify"[^>]*>([\s\S]*?)<\/button>/);
  assert.ok(row, "the panel has a Notify me row");
  const tag = row[0].slice(0, row[0].indexOf(">"));
  assert.match(tag, /\bdisabled\b/, "a disabled button cannot be pressed, so the row is greyed and inert");
  assert.doesNotMatch(tag, /\btype="submit"|\bhref=|\bformaction=/, "it neither saves the form nor goes anywhere");
  assert.match(row[1], /Notify me/);
  const reason = row[1].match(/<[a-z]+\b[^>]*\bclass="bf-help"[^>]*>([^<]+)</)?.[1] ?? "";
  assert.match(reason, /\S/, "and it gives its reason in one line of help text");
  const scripts = [...PAGE.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((x) => x[1]).join("\n");
  assert.ok(scripts.length > 10_000, "the page's script was found");
  assert.doesNotMatch(scripts, /panel-notify|panelNotify/, "no script reads, stores or sends anything for it");
});
