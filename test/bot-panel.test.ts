import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");

type Panel = { collapsed: boolean; width: number };
type Model = {
  PANEL_WIDTH: { min: number; max: number; start: number };
  readPanel(raw: string | null): Panel;
  clampPanelWidth(width: number): number;
};
/** The panel's model, run as the page has it: the block between its markers, with no DOM. */
function model(): Model {
  const start = PAGE.indexOf("// bot panel model: start");
  const end = PAGE.indexOf("// bot panel model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot panel model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ PANEL_WIDTH, readPanel, clampPanelWidth })`) as Model;
}
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

function section(open: string, close: string): string {
  const start = PAGE.indexOf(open);
  assert.ok(start > 0, `the page has ${open}`);
  return PAGE.slice(start, PAGE.indexOf(close, start));
}

test("the bot panel on the chat page asks for a name, instructions, provider and model, then the tools and skills it may use", () => {
  const aside = section('<aside id="bot-panel"', "</aside>");
  const ids = [...aside.matchAll(/<(?:input|textarea|select)\b[^>]*\bid="([^"]+)"/g)].map((x) => x[1]);
  assert.deepEqual(ids, ["panel-name", "panel-instructions", "panel-provider", "panel-model"]);
  const groups = [...aside.matchAll(/<div\b[^>]*\bid="([^"]+)"[^>]*\brole="group"[^>]*\baria-labelledby="([^"]+)"/g)].map(([, id, label]) => ({
    id,
    label: aside.match(new RegExp(`\\bid="${label}"[^>]*>([^<]+)<`))?.[1],
  }));
  assert.deepEqual(groups, [{ id: "panel-tools", label: "Tools it may use" }, { id: "panel-skills", label: "Skills it may use" }], "two groups of switches, under the four fields");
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
