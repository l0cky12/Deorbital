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
type Piece = string | { kind: string; text: string };
const model = runInNewContext(`${PAGE.slice(start, end)}\n({ markdownBlocks, markdownInline, codeTokens, CODE_ALIASES })`) as {
  markdownBlocks(text: string): Block[];
  markdownInline(text: string): Inline[];
  codeTokens(text: string, lang: string): Piece[];
  CODE_ALIASES: Record<string, string | null>;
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

// From the review of #425.
test("a list of sources that nothing points to still shows, and a used definition still leaves", () => {
  assert.deepEqual(blocks("Sources\n[1]: https://docs.example.com/guide"), [
    { type: "p", kids: ["Sources", { type: "br" }, "[1]: ", link("https://docs.example.com/guide", "https://docs.example.com/guide")] },
  ]);
  assert.deepEqual(blocks("See [the guide][g].\n\n[g]: https://g.example"), [{ type: "p", kids: ["See ", link("https://g.example", "the guide"), "."] }]);
});

test("a link goes where its words say: no user name before the host and no invisible characters", () => {
  for (const href of ["https://paypal.com@evil.example", "www.paypal.com@evil.example", "https://exa\u200bmple.com", "https://a.example/\u202eexe.txt"]) {
    assert.deepEqual(inline(`[click](${href})`), ["click"], JSON.stringify(href));
  }
  assert.deepEqual(inline("[ok](https://a.example/x@y)"), [link("https://a.example/x@y", "ok")], "an @ in the path is fine");
});

test("a table whose delimiter row miscounts its cells is still a table, and a wrapped quote line stays in the quote", () => {
  const [table] = blocks("| Feature | Status | Notes |\n| --- | --- |\n| Login | done |") as unknown as [{ type: string; head: unknown[]; rows: unknown[][] }];
  assert.equal(table.type, "table");
  assert.equal(table.head.length, 3);
  assert.deepEqual(table.rows, [[["Login"], ["done"], []]]);
  assert.deepEqual(blocks("> a long citation that\nwraps onto the next line.\n\nafter"), [
    { type: "quote", blocks: [{ type: "p", kids: ["a long citation that", { type: "br" }, "wraps onto the next line."] }] },
    { type: "p", kids: ["after"] },
  ]);
});

test("a bare address ending in thousands of brackets trims in one pass", () => {
  const t = performance.now();
  assert.deepEqual(inline("https://example.com/" + ")".repeat(30000)).slice(0, 1), [link("https://example.com/", "https://example.com/")]);
  assert.ok(performance.now() - t < 1000, `took ${Math.round(performance.now() - t)} ms`);
});

const colour = (text: string, lang: string): Piece[] => JSON.parse(JSON.stringify(model.codeTokens(text, lang)));
const kinds = (text: string, lang: string, kind: string): string[] => colour(text, lang).flatMap((p) => (typeof p !== "string" && p.kind === kind ? [p.text] : []));

test("code colours: keywords, strings, comments, numbers, functions and types in the common languages", () => {
  assert.deepEqual(colour('def greet(name):\n    # hi\n    return "Hi" if name else None', "python"), [
    { kind: "keyword", text: "def" }, " ", { kind: "function", text: "greet" }, "(name):\n    ", { kind: "comment", text: "# hi" }, "\n    ",
    { kind: "keyword", text: "return" }, " ", { kind: "string", text: '"Hi"' }, " ", { kind: "keyword", text: "if" }, " name ", { kind: "keyword", text: "else" }, " ", { kind: "number", text: "None" },
  ]);
  assert.deepEqual(kinds("const x = await fetch(`/a/${id}`); // go\nclass Foo extends Bar {}", "ts", "keyword"), ["const", "await", "class", "extends"]);
  assert.deepEqual(kinds("class Foo extends Bar {}", "javascript", "type"), ["Foo", "Bar"]);
  assert.deepEqual(kinds('curl -s https://example.com/a # fetch\necho "$HOME" ${PATH}', "bash", "comment"), ["# fetch"], "a URL's // is not a comment");
  assert.deepEqual(kinds('echo "$HOME" ${PATH} $1', "sh", "type"), ["${PATH}", "$1"]);
  assert.deepEqual(kinds('{"name": "x", "n": 1.5}', "json", "type"), ['"name"', '"n"'], "JSON keys");
  assert.deepEqual(kinds("select id FROM users -- all", "sql", "keyword"), ["select", "FROM"]);
  assert.deepEqual(kinds("a:hover { color: #fff; margin: 0 4px; }", "css", "type"), ["color", "margin"]);
  assert.deepEqual(colour('<a href="/x" id=y>', "html"), ["<", { kind: "keyword", text: "a" }, " ", { kind: "function", text: "href" }, "=", { kind: "string", text: '"/x"' }, " ", { kind: "function", text: "id" }, "=", { kind: "string", text: "y" }, ">"]);
  assert.deepEqual(kinds("name: app\n  - port: 80 # c", "yaml", "type"), ["name", "port"]);
  assert.deepEqual(kinds('let s = "it\'s"; // rust', "rust", "string"), ['"it\'s"']);
  assert.deepEqual(colour("+ a\n- b\n c", "diff"), [{ kind: "add", text: "+ a\n" }, { kind: "del", text: "- b\n" }, " c"]);
});

test("a block with no language, or plain text and logs, gets no colour; an unknown language gets strings, numbers and comments", () => {
  for (const lang of ["", "text", "txt", "output", "log"]) assert.deepEqual(colour('if x == "y": 1 # c', lang), ['if x == "y": 1 # c'], lang || "no language");
  assert.deepEqual(colour('if x == "y" // c', "brainfuck2"), ["if x == ", { kind: "string", text: '"y"' }, " ", { kind: "comment", text: "// c" }]);
  assert.equal(model.CODE_ALIASES["Python".toLowerCase()], "python", "a fence's language is read without case");
  assert.deepEqual(kinds("DEF x", "PYTHON", "keyword"), [], "keywords keep their case in a language that has it");
});

test("the coloured pieces join back to the exact text, for any text in any language", () => {
  const piece = fc.constantFrom('"', "'", "`", '"""', "#", "//", "/*", "*/", "--", "<", ">", "<!--", "-->", "$", "${", "}", "{", "=", ":", "\\", "\n", " ", "a", "Foo", "def", "1.5e3", "0x1F", "@x", "+", "-", "(", "@@", "true");
  const lang = fc.constantFrom(...Object.keys(model.CODE_ALIASES), "", "unknown");
  fc.assert(
    fc.property(fc.array(piece, { maxLength: 60 }), lang, (parts, l) => {
      const text = parts.join("");
      assert.equal(colour(text, l).map((p) => (typeof p === "string" ? p : p.text)).join(""), text);
    }),
  );
});

test("code built to be slow still colours in one pass", () => {
  for (const [text, lang] of [['"\n'.repeat(20000), "js"], ["`".repeat(20000), "js"], ["'a".repeat(20000), "python"], ["<a ".repeat(20000), "html"], ["/*".repeat(20000), "c"]]) {
    const t = performance.now();
    model.codeTokens(text!, lang!);
    assert.ok(performance.now() - t < 1000, `${lang} took ${Math.round(performance.now() - t)} ms`);
  }
});
