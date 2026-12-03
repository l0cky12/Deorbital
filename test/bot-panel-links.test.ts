import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const web = (file: string) => readFileSync(join(import.meta.dirname, "..", "src", "web", file), "utf8");
const CHAT = web("chat.html");
const SETTINGS = web("settings.html");

/** The code between a page's `// <name>: start` and `// <name>: end` markers, run with no DOM, as the page has it. */
function block<T>(page: string, name: string, exports: string, sandbox: object = {}): T {
  const start = page.indexOf(`// ${name}: start`);
  const end = page.indexOf(`// ${name}: end`);
  assert.ok(start > 0 && end > start, `the page marks its ${name}`);
  return runInNewContext(`${page.slice(start, end)}\n({ ${exports} })`, sandbox) as T;
}

type PanelLinks = {
  botLink(section: string, botId: string): string;
  memoriesState(count: number): string;
  routinesState(count: number): string;
};
const panel = () => block<PanelLinks>(CHAT, "bot panel model", "botLink, memoriesState, routinesState");

const asideOf = () => CHAT.slice(CHAT.indexOf('<aside id="bot-panel"'), CHAT.indexOf("</aside>", CHAT.indexOf('<aside id="bot-panel"')));

test("each row's link names the Settings section and the bot, and Settings has that section", () => {
  const m = panel();
  assert.equal(m.botLink("memories", "b1"), "/settings?bot=b1#/settings/memories");
  assert.equal(m.botLink("schedules", "a b/c"), "/settings?bot=a%20b%2Fc#/settings/schedules", "an id is encoded, never trusted as address text");
  const rows = [...asideOf().matchAll(/<a\b[^>]*\bdata-section="([a-z]+)"/g)].map((x) => x[1]);
  assert.deepEqual(rows, ["memories", "schedules"], "the panel links to Memories and Schedules, and to no other section");
  for (const slug of rows) assert.match(SETTINGS, new RegExp(`<section\\b[^>]*\\bdata-slug="${slug}"`), `Settings has a ${slug} section`);
});

test("the panel has Memories, Routines and Folder rows, and no Permissions row", () => {
  const aside = asideOf();
  for (const id of ["panel-memories", "panel-routines", "panel-folder"]) assert.match(aside, new RegExp(`id="${id}"`), `${id} is in the panel`);
  assert.doesNotMatch(aside, /permission/i, "Tool permissions left Settings with #169, so the panel has no row for them");
});

test("a row's state says how many are saved or set, in plain words", () => {
  const m = panel();
  assert.equal(m.memoriesState(0), "None saved");
  assert.equal(m.memoriesState(1), "1 saved");
  assert.equal(m.memoriesState(12), "12 saved");
  assert.equal(m.routinesState(0), "None set");
  assert.equal(m.routinesState(1), "1 schedule");
  assert.equal(m.routinesState(3), "3 schedules");
});

/** A stand-in for a <select> and the card around it: the page's own fill code runs on it. */
class FakePicker {
  options: { value: string }[] = [];
  chosen: string | undefined;
  disabled = false;
  card = { hidden: false, previousElementSibling: { hidden: false } };
  id: string;
  constructor(id: string) { this.id = id; }
  get value(): string { return this.chosen ?? this.options[0]?.value ?? ""; }
  set value(v: string) { this.chosen = v; }
  replaceChildren(...options: { value: string }[]) {
    this.options = options;
    if (!options.some((o) => o.value === this.chosen)) this.chosen = undefined;
  }
  closest() { return this.card; }
}
type Fill = (select: FakePicker, bots: { id: string; name: string }[], takesAsked?: boolean) => void;
class Option {
  text: string;
  value: string;
  constructor(text: string, value: string) { this.text = text; this.value = value; }
}
const settingsFill = (search: string) =>
  block<{ fillBotPicker: Fill }>(SETTINGS, "bot picker model", "fillBotPicker", { location: { search }, URLSearchParams, Option }).fillBotPicker;

test("Settings opens the schedule and memory pickers on the bot in ?bot=, once, and ignores an id it does not know", () => {
  const bots = ["a", "b", "c"].map((id) => ({ id, name: id.toUpperCase() }));
  const fillBotPicker = settingsFill("?bot=c");
  const sched = new FakePicker("sched-bot");
  const mem = new FakePicker("mem-bot");
  const watch = new FakePicker("watch-bot");
  fillBotPicker(sched, bots, true);
  fillBotPicker(mem, bots, true);
  fillBotPicker(watch, bots);
  assert.equal(sched.value, "c", "the schedule picker opens on the asked bot");
  assert.equal(mem.value, "c", "and so does the memory picker");
  assert.equal(watch.value, "a", "a picker that does not ask keeps its first bot");
  sched.value = "a";
  fillBotPicker(sched, bots, true);
  assert.equal(sched.value, "a", "a refresh keeps the person's own pick, the asked bot is not applied again");
  const nobody = new FakePicker("sched-bot");
  const early = settingsFill("?bot=c");
  early(nobody, [], true);
  early(nobody, bots, true);
  assert.equal(nobody.value, "c", "a fill with no bots does not use up the ask");
  const other = new FakePicker("mem-bot");
  settingsFill("?bot=gone")(other, bots, true);
  assert.equal(other.value, "a", "an unknown id is ignored");
  assert.match(SETTINGS, /fillBotPicker\(\$\("sched-bot"\), bots, true\)/, "the schedule picker takes the asked bot");
  assert.match(SETTINGS, /fillBotPicker\(\$\("mem-bot"\), bots, true\)/, "and so does the memory picker");
});
