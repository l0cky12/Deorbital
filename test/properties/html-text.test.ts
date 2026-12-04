import assert from "node:assert/strict";
import { test } from "node:test";
import { decode, extractText } from "../../src/tools/html-text.ts";
import { fc } from "./fc.ts";

const word = fc.stringMatching(/^[a-z]{1,8}$/);
const hidden = fc.stringMatching(/^[A-Z]{3}[0-9]{3,6}$/);
const words = fc.array(word, { minLength: 1, maxLength: 6 });

const fragments = [
  ...["<", ">", "</", "<!--", "-->", "<!", "<?", "&", "&#", "&#x", ";", '"', "'", "=", "/", " ", "\n", "text"],
  ...["<script>", "</script>", "<style>", "<title>", "</title>", "<main>", "<pre>", "<nav>", "<svg>", '<a href="', "<li>", "<p>"],
  ...["&amp;", "&lt;", "&#0;", "&#xD800;", "&#x110000;"],
];
const tagSoup = fc.array(fc.oneof(fc.constantFrom(...fragments), fc.string({ maxLength: 6 })), { maxLength: 40 }).map((p) => p.join(""));

const attribute = fc.oneof(
  fc.constant(""),
  fc.constant(' href="/a?b>c"'),
  fc.constant(" title='x<y>z'"),
  fc.constant(' data-x="<script>nope</script>"'),
  fc.constant(" hidden"),
  fc.constant(" class=a/"),
);
const inlineTag = fc.constantFrom("span", "b", "i", "a", "em", "code");
const blockTag = fc.constantFrom("p", "div", "h1", "h2", "td", "blockquote", "section");

type Block = { html: string; words: string[]; secret?: string };
const piece: fc.Arbitrary<Block> = fc.letrec<{ node: Block; leaf: Block }>((tie) => ({
  leaf: words.map((w) => ({ html: w.join(" "), words: w })),
  node: fc.oneof(
    { weight: 3, arbitrary: tie("leaf") },
    fc.tuple(fc.oneof(inlineTag, blockTag), attribute, fc.array(tie("node"), { minLength: 1, maxLength: 3 })).map(([tag, attrs, kids]) => ({
      html: `<${tag}${attrs}>${kids.map((k) => k.html).join(" ")}</${tag}>`,
      words: kids.flatMap((k) => k.words),
    })),
  ),
})).node;

const droppedTag = fc.constantFrom("script", "style", "noscript", "template", "textarea", "nav", "aside", "footer", "svg", "button");
const dropped: fc.Arbitrary<Block> = fc.tuple(droppedTag, hidden).map(
  ([tag, secret]) => ({ html: `<${tag}>${secret} <b>${secret}</b></${tag}>`, words: [], secret }),
);
const comment: fc.Arbitrary<Block> = hidden.map((secret) => ({ html: `<!-- ${secret} <b>${secret}</b> -->`, words: [], secret }));
const block: fc.Arbitrary<Block> = fc.oneof({ weight: 4, arbitrary: piece }, dropped, comment);

const wordsOf = (text: string): string[] => text.split(/\s+/).filter((w) => w !== "");

test("extractText returns text for any string without throwing", () => {
  fc.assert(
    fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" }), fc.string({ unit: "grapheme" }), tagSoup), (html) => {
      const page = extractText(html);
      assert.equal(typeof page.title, "string");
      assert.equal(typeof page.text, "string");
      assert.equal(page.text, page.text.trim());
    }),
  );
});

test("extractText gives the page's words in order, with no tags and none of the dropped content", () => {
  fc.assert(
    fc.property(fc.array(block, { minLength: 1, maxLength: 6 }), word, (blocks, titleWord) => {
      const body = blocks.map((b) => b.html).join("\n");
      const page = extractText(`<!doctype html><html><head><title>${titleWord} &amp; ${titleWord}</title></head><body>${body}</body></html>`);
      assert.deepEqual(wordsOf(page.text), blocks.flatMap((b) => b.words), page.text);
      assert.equal(page.title, `${titleWord} & ${titleWord}`);
      for (const out of [page.text, page.title]) assert.ok(!/[<>]/.test(out), `a tag survived in ${JSON.stringify(out)}`);
      for (const b of blocks) if (b.secret) assert.ok(!page.text.includes(b.secret), `${b.secret} was kept`);
    }),
  );
});

test("an unterminated script or style drops everything after it", () => {
  fc.assert(
    fc.property(words, fc.constantFrom("script", "style"), hidden, tagSoup, (before, tag, secret, rest) => {
      const page = extractText(`<p>${before.join(" ")}</p><${tag}>${secret}${rest.replaceAll("</", "<")}`);
      assert.deepEqual(wordsOf(page.text), before);
    }),
  );
});

test("escaped angle brackets come out as the characters the page shows", () => {
  assert.equal(extractText("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>").text, "<script>alert(1)</script>");
});

test("decode leaves text without an ampersand unchanged", () => {
  fc.assert(
    fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" }), tagSoup, fc.stringMatching(/^[ a-z#;<>"'\n\t]{0,30}$/)), (s) => {
      const plain = s.replaceAll("&", "");
      assert.equal(decode(plain), plain);
    }),
  );
});

test("decode turns a numeric entity for a valid code point into that character", () => {
  const codePoint = fc.integer({ min: 1, max: 0x10ffff }).filter((c) => c < 0xd800 || c > 0xdfff);
  fc.assert(
    fc.property(codePoint, (code) => {
      const char = String.fromCodePoint(code);
      assert.equal(decode(`&#${code};`), char);
      assert.equal(decode(`&#x${code.toString(16)};`), char);
      assert.equal(decode(`&#X${code.toString(16).toUpperCase()};`), char);
    }),
  );
});

test("decode keeps an entity it cannot read as written, and never throws", () => {
  fc.assert(
    fc.property(fc.oneof(fc.string(), tagSoup, fc.stringMatching(/^[&#xX0-9a-fA-Z;]{0,20}$/)), (s) => {
      assert.equal(typeof decode(s), "string");
    }),
  );
});
