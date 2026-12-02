import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

// The chat page's sidebar model, run as the page has it: the block between its markers, with no DOM.
const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");
type Bot = { id: string };
type Prefs = { pinned: string[]; muted: string[]; hidden: string[]; unread: string[]; sections: string[]; sectionOf: Record<string, string> };
type Group = { label: string | null; bots: Bot[] };
type Model = {
  readPrefs(raw: string | null): Prefs;
  keepBots(prefs: Prefs, keep: (id: string) => boolean): Prefs;
  withFlag(prefs: Prefs, flag: string, id: string, on: boolean): Prefs;
  inSection(prefs: Prefs, id: string, section: string | null): Prefs;
  badgeCount(prefs: Prefs, id: string, waiting: number): number;
  botGroups(q: { bots: Bot[]; prefs: Prefs; waiting(id: string): number; lastAt(id: string): string; showHidden?: boolean }): Group[];
  keepOrder(shown: { label: string | null; ids: string[] }[], fresh: Group[]): Group[];
  copyName(name: string, taken: Set<string>, max: number): string;
  plain(text: string): string;
  previewLine(m: { role: string; content: string }): string;
};
function model(): Model {
  const start = PAGE.indexOf("// sidebar model: start");
  const end = PAGE.indexOf("// sidebar model: end");
  assert.ok(start > 0 && end > start, "the page marks its sidebar model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ readPrefs, keepBots, withFlag, inSection, badgeCount, botGroups, keepOrder, copyName, plain, previewLine })`) as Model;
}
const m = model();
/** The model's values are built in the page's own realm; a copy compares by value here. */
const local = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** Six bots, `a` newest. Each test says what waits on which bot and what the person chose. */
const BOTS = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id }));
const AT: Record<string, string> = { a: "2026-12-02T06", b: "2026-12-02T05", c: "2026-12-02T04", d: "2026-12-02T03", e: "2026-12-02T02", f: "2026-12-02T01" };
function layout(prefs: Prefs, waiting: Record<string, number> = {}, showHidden = false): (string | null)[][] {
  const groups = m.botGroups({ bots: BOTS, prefs, waiting: (id) => waiting[id] ?? 0, lastAt: (id) => AT[id] ?? "", showHidden });
  return local(groups.map((g) => [g.label, ...g.bots.map((b) => b.id)]));
}
const none = () => m.readPrefs(null);
const NONE = local(none());

test("with nothing chosen and nothing waiting, the list is one unlabelled group, newest first", () => {
  assert.deepEqual(layout(none()), [[null, "a", "b", "c", "d", "e", "f"]]);
});

test("a bot with something waiting comes first, under Unread, and the rest are Bots", () => {
  assert.deepEqual(layout(none(), { d: 2, f: 1 }), [["Unread", "d", "f"], ["Bots", "a", "b", "c", "e"]]);
});

test("a muted bot shows no badge and stays out of Unread, even when marked unread", () => {
  const prefs = m.withFlag(m.withFlag(none(), "muted", "d", true), "unread", "d", true);
  assert.equal(m.badgeCount(prefs, "d", 5), 0);
  assert.deepEqual(layout(prefs, { d: 5, f: 1 }), [["Unread", "f"], ["Bots", "a", "b", "c", "d", "e"]]);
});

test("a bot marked unread counts one until something real waits on it", () => {
  const prefs = m.withFlag(none(), "unread", "e", true);
  assert.equal(m.badgeCount(prefs, "e", 0), 1);
  assert.equal(m.badgeCount(prefs, "e", 3), 3);
  assert.deepEqual(layout(prefs)[0], ["Unread", "e"]);
});

test("sections show in the order they were made, then the rest under Unassigned", () => {
  let prefs = m.inSection(none(), "f", "Work"); // Work made first, holding the oldest bot
  prefs = m.inSection(prefs, "a", "Home");
  prefs = m.inSection(prefs, "e", "Work");
  assert.deepEqual(local(prefs.sections), ["Work", "Home"]);
  assert.deepEqual(layout(prefs), [["Work", "e", "f"], ["Home", "a"], ["Unassigned", "b", "c", "d"]]);
  assert.deepEqual(layout(prefs, { f: 1 }), [["Unread", "f"], ["Work", "e"], ["Home", "a"], ["Unassigned", "b", "c", "d"]]);
});

test("pinned bots come first in their group, then the newest", () => {
  let prefs = m.withFlag(none(), "pinned", "e", true);
  prefs = m.withFlag(prefs, "pinned", "c", true);
  assert.deepEqual(layout(prefs), [[null, "c", "e", "a", "b", "d", "f"]]);
  assert.deepEqual(layout(m.withFlag(prefs, "pinned", "c", false)), [[null, "e", "a", "b", "c", "d", "f"]]);
});

test("hidden bots leave the list, and come back last under Hidden when shown", () => {
  const prefs = m.withFlag(m.withFlag(none(), "hidden", "b", true), "hidden", "d", true);
  assert.deepEqual(layout(prefs, { d: 1 }), [[null, "a", "c", "e", "f"]], "a hidden bot is not in Unread either");
  assert.deepEqual(layout(prefs, {}, true), [[null, "a", "c", "e", "f"], ["Hidden", "b", "d"]]);
});

test("a section with no bot left in it vanishes, and a section made again goes last", () => {
  let prefs = m.inSection(m.inSection(none(), "a", "Work"), "b", "Home");
  prefs = m.inSection(prefs, "a", null);
  assert.deepEqual(local(prefs.sections), ["Home"]);
  assert.deepEqual(layout(prefs), [["Home", "b"], ["Unassigned", "a", "c", "d", "e", "f"]]);
  prefs = m.inSection(prefs, "c", "Work");
  assert.deepEqual(local(prefs.sections), ["Home", "Work"]);
});

test("choices about bots that no longer exist are ignored, and dropped when the list is known", () => {
  const stored = JSON.stringify({
    pinned: ["gone", "c"], muted: ["gone"], hidden: ["gone"], unread: ["gone"],
    sections: ["Old", "Work"], sectionOf: { gone: "Old", d: "Work" },
  });
  const prefs = m.readPrefs(stored);
  assert.deepEqual(layout(prefs), [["Work", "d"], ["Unassigned", "c", "a", "b", "e", "f"]]);
  const kept = m.keepBots(prefs, (id) => BOTS.some((b) => b.id === id));
  assert.deepEqual(local(kept), { pinned: ["c"], muted: [], hidden: [], unread: [], sections: ["Work"], sectionOf: { d: "Work" } });
});

test("stored choices of the wrong shape are read as nothing chosen, not as an error", () => {
  for (const raw of [null, "", "not json", "null", "42", '"text"', "[]", '{"pinned":"a"}', '{"pinned":[1,null,{}]}', '{"sectionOf":[]}']) {
    assert.deepEqual(local(m.readPrefs(raw)), NONE, raw ?? "null");
  }
  assert.deepEqual(local(m.readPrefs('{"pinned":["a","a",3],"sectionOf":{"b":"Nowhere"}}').pinned), ["a"]);
  assert.deepEqual(local(m.readPrefs('{"sectionOf":{"b":"Nowhere"}}').sectionOf), {}, "a section that was never made is not one");
});

test("while the pointer is on the list, a badge arriving keeps every row where it was", () => {
  const before = m.botGroups({ bots: BOTS, prefs: none(), waiting: () => 0, lastAt: (id) => AT[id]!, showHidden: false });
  const shown = before.map((g) => ({ label: g.label, ids: g.bots.map((b) => b.id) }));
  const fresh = m.botGroups({ bots: BOTS, prefs: none(), waiting: (id) => (id === "e" ? 1 : 0), lastAt: (id) => AT[id]!, showHidden: false });
  assert.deepEqual(local(fresh.map((g) => g.label)), ["Unread", "Bots"], "without holding, e would jump to the top");
  const held = m.keepOrder(shown, fresh);
  assert.deepEqual(local(held.map((g) => [g.label, ...g.bots.map((b) => b.id)])), [[null, "a", "b", "c", "d", "e", "f"]]);
  assert.equal(held[0]!.bots[4], fresh[0]!.bots[0], "the held row carries the fresh bot, badge and all");
  const gone = m.keepOrder(shown, [{ label: null, bots: BOTS.filter((b) => b.id !== "c").concat({ id: "g" }) }]);
  assert.deepEqual(local(gone.map((g) => g.bots.map((b) => b.id))), [["a", "b", "d", "e", "f", "g"]], "a deleted bot leaves, a new one joins the end");
});

test("a copy takes the first free name, cut between characters to fit the limit", () => {
  assert.equal(m.copyName("Emu", new Set(["Emu"]), 80), "Emu copy");
  assert.equal(m.copyName("Emu", new Set(["Emu", "Emu copy", "Emu copy 2"]), 80), "Emu copy 3");
  const long = "x".repeat(78);
  assert.equal(m.copyName(long, new Set([long]), 80), "x".repeat(75) + " copy");
  assert.equal(m.copyName(long, new Set([long, "x".repeat(75) + " copy"]), 80), "x".repeat(73) + " copy 2");
  const family = "👩‍👩‍👧";
  const name = "a".repeat(70) + family;
  assert.equal(m.copyName(name, new Set(), 80), "a".repeat(70) + " copy", "an emoji is kept whole or dropped whole");
});

/** Markdown left showing as symbols: `*`, `_` outside a word, a heading `#`, a backtick, or a link's `](`. */
const leftovers = (s: string) =>
  [
    s.includes("*") && "*",
    /(^|[^\p{L}\p{N}])_|_($|[^\p{L}\p{N}])/u.test(s) && "_",
    /(^|\s)#{1,6}(\s|$)/.test(s) && "#",
    s.includes("`") && "`",
    s.includes("](") && "](",
  ].filter(Boolean);

test("a row's preview is plain words, with no markdown symbols", () => {
  assert.equal(m.plain("**Done.** I wrote the report"), "Done. I wrote the report");
  assert.equal(m.plain("## Summary\n\n- see [the sources](https://example.com/a) and `notes.md`"), "Summary see the sources and notes.md");
  assert.equal(m.plain("*one* and _two_ and ~~three~~"), "one and two and three");
  assert.equal(m.plain("```js\nlet x = 1\n```"), "let x = 1");
  assert.equal(m.plain("keep snake_case_names and 2 * 3"), "keep snake_case_names and 2 3");
  assert.equal(m.plain("*This is **bold inside** italics*"), "This is bold inside italics");
  assert.equal(m.plain("- one\n  - two\n    - three\n      - four"), "one two three four");
  assert.equal(m.plain("| A | B |\n|:---|---:|\n| 1 | **2** |"), "A B 1 2");
  assert.equal(m.plain("> quoted\n>> nested"), "quoted nested");
  assert.equal(m.plain("- [ ] open\n- [x] done"), "open done");
  assert.equal(m.plain("see [docs](https://e.com/x_(y)) and ![pic](a.png)"), "see docs and pic");
  assert.equal(m.plain("Auto <https://e.com/p> and a note[^1].\n\n[^1]: The note."), "Auto https://e.com/p and a note.");
  assert.equal(m.plain("Title\n===\nBody\n\n---\nMore"), "Title Body More");
  assert.equal(m.plain("<details><summary>More</summary>Hidden</details>"), "More Hidden");
  assert.equal(m.plain("#hashtag, C# and issue #42"), "#hashtag, C# and issue #42");
  assert.equal(m.plain("Escaped \\*stars\\* stay"), "Escaped *stars* stay");
  assert.equal(m.plain("***both*** and ___both___"), "both and both");
});

test("every markdown shape a model writes leaves no symbols in the preview", () => {
  const shapes = [
    "# Heading one\nThen the first paragraph.",
    "### A third-level heading with `inline code`",
    "- item one\n  - nested two\n    - nested three\n1. numbered\n2) also numbered",
    "| Column A | Column B |\n|:---|---:|\n| 1 | 2 |\n| **bold** | `code` |",
    "```python\nprint('hi')\n```\nAfter the code block.",
    "~~~\nfenced with tildes\n~~~\nand then words",
    "See [the docs](https://example.com/x_(y)) and ![a picture](https://example.com/a.png) and [a ref][1].\n\n[1]: https://example.com",
    "*This is **bold inside** italics*, then _more **bold** in underscores_.",
    "***Bold italic*** and ___also bold italic___ here.",
    "> A quoted line\n> and a second one\n>> nested quote",
    "- [ ] an open task\n- [x] a done task\n* star bullet\n+ plus bullet",
    "~~struck~~ and `inline` and ``double `tick` code`` too.",
    "---\nAfter a rule\n\n***\n\n___\nAfter more rules",
    "**Done.**\n\n## Summary\n1. one\n2. two",
    "🚀 Shipped **v2** 🎉 with _love_",
    "## 概要\n**完了**しました。[資料](https://example.com)を見てください。",
    "**ملخص:** تم *الانتهاء* من التقرير.",
    "Use `snake_case_names` in `config_file.py`; the __init__ method runs first.",
    "1. **First**: do *this*\n   ```bash\n   npm test\n   ```\n2. **Second**: [link](https://e.com)",
  ];
  for (const shape of shapes) assert.deepEqual(local(leftovers(m.plain(shape))), [], `${JSON.stringify(shape)} -> ${JSON.stringify(m.plain(shape))}`);
});

test("the preview marks your own message and stops at 200 characters", () => {
  assert.equal(m.previewLine({ role: "user", content: "Can you **check** it?" }), "You: Can you check it?");
  const said = (content: string) => m.previewLine({ role: "assistant", content });
  assert.equal(said("## Summary\n**Done.** I wrote the report."), "Done. I wrote the report.");
  assert.equal(said("# Heading one\nThen the first paragraph."), "Then the first paragraph.");
  assert.equal(said("Setext heading\n===\nBody."), "Body.");
  assert.equal(said("| A | B |\n|---|---|\n| 1 | 2 |\n\nTotals above."), "Totals above.");
  assert.equal(said("```py\nprint('hi')\n```\nAfter the code block."), "After the code block.");
  assert.equal(said("## Only a heading"), "Only a heading", "a message with no prose still shows its words");
  assert.equal(said("| A | B |\n|---|---|\n| 1 | 2 |"), "A B 1 2");
  assert.equal(m.previewLine({ role: "assistant", content: "Done." }), "Done.");
  const long = m.previewLine({ role: "assistant", content: "🚀".repeat(500) });
  assert.equal([...long].length, 200);
  assert.ok(!/[\uD800-\uDBFF]$/.test(long), "no half of an emoji at the end");
});
