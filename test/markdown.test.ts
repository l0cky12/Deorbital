import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { fc } from "./properties/fc.ts";

// The chat page's markdown model, run as the page has it: the block between its markers, with no DOM. The page builds
// these trees with createElement and text nodes, so what matters here is the shape and which addresses become links.
const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");
type Inline = string | { type: string; text?: string; href?: string; kids?: Inline[] };
type Block = { type: string; [key: string]: unknown };
const start = PAGE.indexOf("// message markdown model: start");
const end = PAGE.indexOf("// message markdown model: end");
assert.ok(start > 0 && end > start, "the page marks its markdown model");
const model = runInNewContext(`${PAGE.slice(start, end)}\n({ markdownBlocks, markdownInline })`) as {
  markdownBlocks(text: string): Block[];
  markdownInline(text: string): Inline[];
};
/** The model's values are built in the page's own realm; a copy compares by value here. */
const blocks = (text: string): Block[] => JSON.parse(JSON.stringify(model.markdownBlocks(text)));
const inline = (text: string): Inline[] => JSON.parse(JSON.stringify(model.markdownInline(text)));
const link = (href: string, ...kids: Inline[]) => ({ type: "link", href, kids });

test("headings, paragraphs and rules are blocks, and a heading's hashes are gone", () => {
  assert.deepEqual(blocks("### What I'd build\n\nFirst line\nsecond line\n\n---\n\nAfter"), [
    { type: "h", level: 3, kids: ["What I'd build"] },
    { type: "p", kids: ["First line", { type: "br" }, "second line"] },
    { type: "hr" },
    { type: "p", kids: ["After"] },
  ]);
  assert.deepEqual(blocks("#hashtag and C#"), [{ type: "p", kids: ["#hashtag and C#"] }], "no space after #, no heading");
  assert.deepEqual(blocks("Title\n==="), [{ type: "h", level: 1, kids: ["Title"] }]);
});

test("bold, italic, strikethrough and code spans, while snake_case and sums stay as written", () => {
  assert.deepEqual(inline("**Run now** and *soon* and ~~gone~~ and `a * b`"), [
    { type: "strong", kids: ["Run now"] }, " and ", { type: "em", kids: ["soon"] }, " and ", { type: "del", kids: ["gone"] }, " and ", { type: "code", text: "a * b" },
  ]);
  assert.deepEqual(inline("snake_case_name and 2 * 3 * 4"), ["snake_case_name and 2 * 3 * 4"]);
  assert.deepEqual(inline("\\*not bold\\*"), ["*not bold*"]);
  assert.deepEqual(inline("**unclosed while streaming"), ["**unclosed while streaming"]);
  assert.deepEqual(inline("***both***"), [{ type: "strong", kids: [{ type: "em", kids: ["both"] }] }]);
});

test("links: inline, reference, angle and bare addresses become links, without the punctuation after them", () => {
  assert.deepEqual(inline("[Docs](https://docs.example.com/a_(b)) · [Guide](https://x.example \"Title\")"), [
    link("https://docs.example.com/a_(b)", "Docs"), " · ", link("https://x.example", "Guide"),
  ]);
  assert.deepEqual(inline("See https://example.com/size-check. Or (www.example.com)."), [
    "See ", link("https://example.com/size-check", "https://example.com/size-check"), ". Or (", link("https://www.example.com", "www.example.com"), ").",
  ]);
  assert.deepEqual(inline("<https://a.example/x> and <mailto:me@example.com>"), [link("https://a.example/x", "https://a.example/x"), " and ", link("mailto:me@example.com", "me@example.com")]);
  assert.deepEqual(blocks("Read [the docs][d] or [d].\n\n[d]: https://d.example/docs"), [
    { type: "p", kids: ["Read ", link("https://d.example/docs", "the docs"), " or ", link("https://d.example/docs", "d"), "."] },
  ]);
  assert.deepEqual(inline("[**bold** link](https://b.example)"), [link("https://b.example", { type: "strong", kids: ["bold"] }, " link")]);
  assert.deepEqual(inline("![a chart](https://img.example/c.png)"), [link("https://img.example/c.png", "a chart")], "an image is a link to it: the page loads no outside images");
});

test("a link the page would not open safely stays as its words", () => {
  for (const href of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<b>x</b>", "/settings", "file:///etc/passwd", "vbscript:x"]) {
    assert.deepEqual(inline(`[click](${href})`), ["click"], href);
  }
  assert.deepEqual(inline("<script>alert(1)</script>"), ["<script>alert(1)</script>"], "HTML is text");
  assert.deepEqual(inline("a<br>b"), ["a", { type: "br" }, "b"], "except a line break");
});

test("tables: header, alignment, escaped pipes, pipes in code, and short rows filled out", () => {
  const [table] = blocks("| App | Notes | n |\n|:---|---|--:|\n| Grok | `a | b` and a \\| pipe | 3 |\n| Cue |");
  assert.deepEqual(table, {
    type: "table",
    align: ["left", "", "right"],
    head: [["App"], ["Notes"], ["n"]],
    rows: [
      [["Grok"], [{ type: "code", text: "a | b" }, " and a | pipe"], ["3"]],
      [["Cue"], [], []],
    ],
  });
  assert.deepEqual(blocks("Here it is:\n| a | b |\n|---|---|\n| 1 | 2 |").map((b) => b.type), ["p", "table"], "a table can follow a line of text");
  assert.deepEqual(blocks("a | b\n---").map((b) => b.type), ["h"], "a rule under one cell is not a table");
});

test("lists: ordered with a start, nested two spaces under 1., loose, and task items", () => {
  assert.deepEqual(blocks("3. Restore\n4. Show\n  - nested\n  - again\n5. Turn"), [
    {
      type: "list", ordered: true, start: 3, loose: false,
      items: [
        { checked: null, blocks: [{ type: "p", kids: ["Restore"] }] },
        { checked: null, blocks: [{ type: "p", kids: ["Show"] }, { type: "list", ordered: false, start: 1, loose: false, items: [
          { checked: null, blocks: [{ type: "p", kids: ["nested"] }] },
          { checked: null, blocks: [{ type: "p", kids: ["again"] }] },
        ] }] },
        { checked: null, blocks: [{ type: "p", kids: ["Turn"] }] },
      ],
    },
  ]);
  const [loose] = blocks("- one\n\n- two") as unknown as [{ loose: boolean; items: unknown[] }];
  assert.equal(loose.loose, true);
  assert.equal(loose.items.length, 2);
  const [tasks] = blocks("- [x] done\n- [ ] to do") as unknown as [{ items: { checked: boolean }[] }];
  assert.deepEqual(tasks.items.map((i) => i.checked), [true, false]);
  assert.deepEqual(blocks("* * *"), [{ type: "hr" }]);
});

test("code blocks keep their text as written, and an unclosed fence runs to the end while a reply streams", () => {
  assert.deepEqual(blocks("```bash\nnpm test  # **not bold**\n\n| not | a table |\n```\nafter"), [
    { type: "code", lang: "bash", text: "npm test  # **not bold**\n\n| not | a table |" },
    { type: "p", kids: ["after"] },
  ]);
  assert.deepEqual(blocks("```js\nconst a = 1;"), [{ type: "code", lang: "js", text: "const a = 1;" }]);
  assert.deepEqual(blocks("1. Run\n   ```\n   npm test\n   ```"), [
    { type: "list", ordered: true, start: 1, loose: false, items: [{ checked: null, blocks: [{ type: "p", kids: ["Run"] }, { type: "code", lang: "", text: "npm test" }] }] },
  ]);
});

test("quotes hold blocks", () => {
  assert.deepEqual(blocks("> **Note**\n> second"), [{ type: "quote", blocks: [{ type: "p", kids: [{ type: "strong", kids: ["Note"] }, { type: "br" }, "second"] }] }]);
});

test("any text parses, and every link it makes opens http, https or mailto", () => {
  const hrefs = (nodes: unknown): string[] => {
    const out: string[] = [];
    JSON.stringify(nodes, (key, value) => (key === "href" && out.push(value), value));
    return out;
  };
  const piece = fc.constantFrom("[", "]", "(", ")", "<", ">", "*", "_", "`", "~", "|", "-", "#", ">", "\n", " ", "\\", ":", "javascript:", "https://", "www.", "data:", "a", "1.", "x");
  fc.assert(
    fc.property(fc.array(piece, { maxLength: 40 }), (parts) => {
      for (const href of hrefs(model.markdownBlocks(parts.join("")))) assert.match(href, /^(?:https?:\/\/|mailto:)\S+$/i);
    }),
  );
});

// A streamed reply is parsed again every frame. These take a few ms alone; the limits leave room for a loaded test run
// and still catch a parse that rescans the text for every delimiter, which took seconds on the same inputs.
test("text built to be slow or deep still parses in one pass, and deep nesting stays as text", () => {
  const reply = Array.from({ length: 400 }, (_, i) => `Line ${i} with **bold**, \`code\`, [a link](https://x.example/${i}) and snake_case.`).join("\n");
  const json = "{" + Array.from({ length: 8000 }, (_, i) => `"_id${i}":"a_b"`).join(",") + "}";
  for (const text of [reply, "*a ".repeat(20000), "[a ".repeat(20000), "``a `".repeat(10000), "~~a ".repeat(20000), json, ">".repeat(20000) + " x", "- ".repeat(20000) + "x"]) {
    const t = performance.now();
    model.markdownBlocks(text);
    assert.ok(performance.now() - t < 1000, `${text.slice(0, 12)}… took ${Math.round(performance.now() - t)} ms`);
  }
  const deep = JSON.stringify(blocks(">".repeat(40) + " x"));
  assert.equal(deep.match(/"quote"/g)?.length, 17, "quotes nest 17 deep, and the rest is text");
  assert.match(deep, /"kids":\[">{23} x"\]/);
  assert.deepEqual(blocks("[note]: remember\n[js]: javascript:alert(1)\n\n[js]"), [
    { type: "p", kids: ["[note]: remember", { type: "br" }, "[js]: javascript:alert(1)"] },
    { type: "p", kids: ["[js]"] },
  ], "a line that only looks like a link definition stays as text");
});
