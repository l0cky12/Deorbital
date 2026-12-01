import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractText } from "../src/tools/html-text.ts";

describe("readable text", () => {
  it("reads the title and body, and drops scripts, styles and comments", () => {
    const page = extractText(`<!doctype html><html><head><title>My &amp; page</title>
      <style>p{color:red}</style><script>var x = "<p>not text</p>";</script></head>
      <body><!-- hidden --><h1>Heading</h1><p>First <b>bold</b> and <a href="/x">link</a>.</p>
      <noscript>enable js</noscript><p>Second&nbsp;paragraph &#8212; &#x2014; &copy; &unknown;</p></body></html>`);
    assert.equal(page.title, "My & page");
    assert.equal(page.text, "Heading\n\nFirst bold and link.\n\nSecond paragraph — — © &unknown;");
  });

  it("reads from <main> alone and leaves menus and footers out", () => {
    const page = extractText(`<body><nav>Home | About</nav><div>sidebar junk</div>
      <main><h1>Story</h1><p>Body text.</p><aside>related links</aside><footer>copyright</footer></main>
      <footer>site footer</footer></body>`);
    assert.equal(page.text, "Story\n\nBody text.");
  });

  it("reads every <article> when there is no <main>", () => {
    const page = extractText("<body><div>junk</div><article><p>one</p></article><article><p>two</p></article></body>");
    assert.equal(page.text, "one\n\ntwo");
  });

  it("falls back to the whole body when <main> holds no text", () => {
    const page = extractText("<body><p>real content</p><main><img src=x></main></body>");
    assert.equal(page.text, "real content");
  });

  it("drops page chrome from a page with no <main>, nested tags of the same name included", () => {
    const page = extractText("<body><nav>menu<nav>sub</nav>more menu</nav><p>content</p><button>Click</button></body>");
    assert.equal(page.text, "content");
  });

  it("formats lists one item per line and keeps line breaks in <pre>", () => {
    const page = extractText("<ul><li>one</li><li>two <i>x</i></li></ul><pre>a\n  b\nc</pre><p>a<br>b</p>");
    assert.equal(page.text, "- one\n- two x\n\na\nb\nc\n\na\nb");
  });

  it("does not end a tag at a > inside a quoted attribute", () => {
    assert.equal(extractText('<p title="a > b" data-x=\'>\'>visible</p>').text, "visible");
  });

  it("keeps a lone < as text and ignores an unterminated tag at the end", () => {
    assert.equal(extractText("<p>1 < 2 and 3 <3</p><p>tail</p><div class=").text, "1 < 2 and 3 <3\n\ntail");
  });

  it("returns empty text for a page built by scripts", () => {
    const page = extractText('<html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>');
    assert.deepEqual(page, { title: "App", text: "" });
  });

  it("ignores a <title> inside an svg", () => {
    assert.equal(extractText("<svg><title>icon</title></svg><p>x</p>").title, "");
  });

  it("stays fast on input built to make a regex parser go quadratic", () => {
    for (const hostile of ["<script>".repeat(150_000), '<a href="'.repeat(150_000), "<!--".repeat(150_000), "<".repeat(300_000), "<p ".repeat(150_000)]) {
      const t0 = performance.now();
      extractText(hostile);
      assert.ok(performance.now() - t0 < 1_000, `took ${performance.now() - t0}ms on ${hostile.slice(0, 12)}`);
    }
  });
});
