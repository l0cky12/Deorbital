import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { after, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { createWebTools, type Browsed, type Failure, type Result, type WebOptions } from "../src/tools/web.ts";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const servers: http.Server[] = [];
after(() => {
  for (const s of servers) s.closeAllConnections?.();
  for (const s of servers) s.close();
});

/** A local web server that records every path it is asked for. */
async function serve(routes: Record<string, Handler | string>) {
  const hits: string[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    headers.push(req.headers);
    const route = routes[(req.url ?? "").split("?")[0]];
    if (typeof route === "function") return route(req, res);
    if (route === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(route);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { origin: `http://127.0.0.1:${port}`, port, hits, headers, pages: () => hits.filter((h) => h !== "/robots.txt") };
}

const ARTICLE = "<html><head><title>Tides</title></head><body><nav>menu</nav><main><h1>Tides</h1><p>The moon pulls the sea.</p></main></body></html>";
const local = (extra: WebOptions = {}) => createWebTools({ allowPrivateNetworks: true, ...extra });

async function browse(url: string, extra: WebOptions = {}): Promise<Browsed | Failure> {
  const prepared = local(extra).browse.prepare({ url });
  if (!prepared.ok) assert.fail(`prepare rejected: ${prepared.message}`);
  return prepared.run();
}

const reason = (r: Result) => (r.ok ? "ok" : r.reason);
const failure = (r: Result): Failure => (r.ok ? assert.fail("expected a failure") : r);

describe("approval contract", () => {
  it("declares both tools internet-bound under the names the bot tool list uses", () => {
    const { browse, search } = createWebTools();
    assert.deepEqual([browse.name, browse.risk, search.name, search.risk], ["web_browse", "internet", "web_search", "internet"]);
  });

  it("touches no network until the approved call runs, and tells the person what it will do", async () => {
    const site = await serve({ "/page": ARTICLE });
    const search = await serve({ "/search": JSON.stringify({ results: [] }) });
    const tools = local({ searchEndpoint: `${search.origin}/search` });

    const page = tools.browse.prepare({ url: `${site.origin}/page` });
    const query = tools.search.prepare({ query: "tide tables" });
    assert.ok(page.ok && query.ok);
    assert.equal(page.summary, `read the page ${site.origin}/page`);
    assert.equal(query.summary, 'search the web for "tide tables"');
    assert.deepEqual([...site.hits, ...search.hits], []);

    await page.run();
    await query.run();
    assert.ok(site.hits.includes("/page"));
    assert.equal(search.hits.length, 1);
  });
});

describe("input checks", () => {
  const { browse, search } = createWebTools({ searchEndpoint: "https://search.example/search" });

  it("rejects bad browse input before any approval request exists", () => {
    for (const input of [
      null, "https://example.com", {}, { url: 5 }, { url: "example.com" }, { url: "ftp://example.com/x" },
      { url: "file:///etc/passwd" }, { url: "javascript:alert(1)" }, { url: "https://user:pw@example.com/" },
      { url: "https://example.com/" + "a".repeat(2100) },
    ]) {
      const r = browse.prepare(input);
      assert.equal(r.ok, false, JSON.stringify(input));
      assert.equal((r as Failure).reason, "invalid_input");
    }
  });

  it("rejects bad search input", () => {
    for (const input of [
      null, {}, { query: "" }, { query: "   " }, { query: 7 }, { query: "a".repeat(401) }, { query: "x\ny" },
      { query: "x", limit: 0 }, { query: "x", limit: 11 }, { query: "x", limit: "3" }, { query: "x", limit: 2.5 },
    ]) {
      const r = search.prepare(input);
      assert.equal(r.ok, false, JSON.stringify(input));
      assert.equal((r as Failure).reason, "invalid_input");
    }
  });

  it("accepts a search with no endpoint configured, because the built-in search takes over", () => {
    const r = createWebTools().search.prepare({ query: "x" });
    assert.equal(r.ok, true);
  });

  it("refuses to build with a nonsense limit or search endpoint", () => {
    assert.throws(() => createWebTools({ maxBytes: 0 }), /positive integers/);
    assert.throws(() => createWebTools({ searchEndpoint: "not a url" }));
  });
});

describe("host allowlist hook", () => {
  it("stops a host at prepare, with the lowercase hostname, and never reaches the network", async () => {
    const seen: string[] = [];
    const site = await serve({ "/": ARTICLE });
    const tools = createWebTools({
      allowPrivateNetworks: true,
      allowHost: (h) => (seen.push(h), h === "ok.example"),
    });
    const refused = tools.browse.prepare({ url: "https://Docs.Example.COM/x" });
    assert.equal(reason(refused as Result), "host_not_allowed");
    assert.deepEqual(seen, ["docs.example.com"]);
    assert.equal(reason(tools.browse.prepare({ url: `${site.origin}/` }) as Result), "host_not_allowed");
    assert.deepEqual(site.hits, []);
    assert.equal(tools.browse.prepare({ url: "https://ok.example/" }).ok, true);
  });
});

describe("web_browse", () => {
  it("returns the title and readable text of a page, saying who is asking", async () => {
    const site = await serve({ "/page": ARTICLE });
    const r = await browse(`${site.origin}/page?q=1`);
    assert.deepEqual(r, { ok: true, op: "browse", url: `${site.origin}/page?q=1`, title: "Tides", text: "Tides\n\nThe moon pulls the sea.", truncated: false });
    assert.match(String(site.headers.at(-1)?.["user-agent"]), /^Deorbital\//);
  });

  it("reads plain text and JSON as they are and refuses binary content", async () => {
    const site = await serve({
      "/note.txt": (_q, res) => res.writeHead(200, { "content-type": "text/plain" }).end("  just text\n"),
      "/data.json": (_q, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"a":1}'),
      "/pic.png": (_q, res) => res.writeHead(200, { "content-type": "image/png" }).end(Buffer.from([137, 80, 78, 71])),
    });
    assert.equal((await browse(`${site.origin}/note.txt`) as Browsed).text, "just text");
    assert.equal((await browse(`${site.origin}/data.json`) as Browsed).text, '{"a":1}');
    assert.equal(reason(await browse(`${site.origin}/pic.png`)), "unsupported_content");
  });

  it("reports an HTTP error and a script-built empty page instead of empty text", async () => {
    const site = await serve({
      "/shell": '<html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script></body></html>',
      "/boom": (_q, res) => res.writeHead(503).end("down"),
    });
    assert.equal(reason(await browse(`${site.origin}/missing`)), "http_error");
    assert.equal(reason(await browse(`${site.origin}/boom`)), "http_error");
    assert.equal(reason(await browse(`${site.origin}/shell`)), "no_readable_text");
  });

  it("decodes gzip, brotli and a declared charset", async () => {
    const body = Buffer.from("<main><p>café über</p></main>", "latin1");
    const site = await serve({
      "/gz": (_q, res) => res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" }).end(zlib.gzipSync(ARTICLE)),
      "/br": (_q, res) => res.writeHead(200, { "content-type": "text/html", "content-encoding": "br" }).end(zlib.brotliCompressSync(ARTICLE)),
      "/latin": (_q, res) => res.writeHead(200, { "content-type": "text/html; charset=iso-8859-1" }).end(body),
    });
    assert.equal((await browse(`${site.origin}/gz`) as Browsed).title, "Tides");
    assert.equal((await browse(`${site.origin}/br`) as Browsed).title, "Tides");
    assert.equal((await browse(`${site.origin}/latin`) as Browsed).text, "café über");
  });

  it("caps the download, the text, and a compression bomb, and says it truncated", async () => {
    const big = `<main><p>${"word ".repeat(5_000)}</p></main>`;
    const bomb = zlib.gzipSync(Buffer.alloc(200 * 1024 * 1024, "a"));
    const site = await serve({
      "/big": big,
      "/bomb": (_q, res) => res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }).end(bomb),
    });
    const byBytes = await browse(`${site.origin}/big`, { maxBytes: 1_000 });
    assert.ok(byBytes.ok && byBytes.truncated && byBytes.text.length < 1_000);
    const byChars = await browse(`${site.origin}/big`, { maxChars: 50 });
    assert.ok(byChars.ok && byChars.truncated && byChars.text.length === 50);
    const bombed = await browse(`${site.origin}/bomb`, { maxBytes: 4_096 });
    assert.ok(bombed.ok && bombed.truncated && bombed.text.length === 4_096);
  });

  it("gives up on a server that never answers", async () => {
    const site = await serve({ "/hang": () => {} });
    const r = await browse(`${site.origin}/hang`, { timeoutMs: 150 });
    assert.deepEqual([reason(r), failure(r).message], ["network_error", "the request timed out"]);
  });

  it("reports a refused connection as a network error", async () => {
    const site = await serve({});
    const dead = site.origin;
    servers.pop()?.close();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(reason(await browse(`${dead}/`)), "network_error");
  });
});

describe("robots.txt", () => {
  it("never requests a path robots.txt disallows", async () => {
    const site = await serve({
      "/robots.txt": (_q, res) => res.writeHead(200, { "content-type": "text/plain" }).end("User-agent: *\nDisallow: /private\n"),
      "/private/a": ARTICLE,
      "/public/a": ARTICLE,
    });
    const refused = await browse(`${site.origin}/private/a`);
    assert.equal(reason(refused), "robots_disallowed");
    assert.deepEqual(site.pages(), []);
    assert.equal(reason(await browse(`${site.origin}/public/a`)), "ok");
    assert.deepEqual(site.pages(), ["/public/a"]);
  });

  it("lets a rule that names Deorbital override the * rule", async () => {
    const site = await serve({
      "/robots.txt": "User-agent: *\nDisallow: /\n\nUser-agent: Deorbital\nDisallow: /secret\n",
      "/open": ARTICLE,
      "/secret": ARTICLE,
    });
    assert.equal(reason(await browse(`${site.origin}/open`)), "ok");
    assert.equal(reason(await browse(`${site.origin}/secret`)), "robots_disallowed");
  });

  it("reads a missing robots.txt as allow, and an unreadable one as deny", async () => {
    const none = await serve({ "/page": ARTICLE });
    assert.equal(reason(await browse(`${none.origin}/page`)), "ok");
    const broken = await serve({ "/robots.txt": (_q, res) => res.writeHead(500).end(), "/page": ARTICLE });
    assert.equal(reason(await browse(`${broken.origin}/page`)), "robots_disallowed");
    assert.deepEqual(broken.pages(), []);
    const forbidden = await serve({ "/robots.txt": (_q, res) => res.writeHead(403).end(), "/page": ARTICLE });
    assert.equal(reason(await browse(`${forbidden.origin}/page`)), "ok");
  });
});

describe("redirects", () => {
  it("follows a redirect inside the host and checks robots.txt for where it lands", async () => {
    const site = await serve({
      "/robots.txt": "User-agent: *\nDisallow: /closed\n",
      "/old": (_q, res) => res.writeHead(301, { location: "/new" }).end(),
      "/new": ARTICLE,
      "/sneaky": (_q, res) => res.writeHead(302, { location: "/closed/page" }).end(),
      "/closed/page": ARTICLE,
    });
    const r = await browse(`${site.origin}/old`);
    assert.ok(r.ok && r.url === `${site.origin}/new`);
    assert.equal(reason(await browse(`${site.origin}/sneaky`)), "robots_disallowed");
    assert.ok(!site.hits.includes("/closed/page"));
  });

  it("hands back a redirect to another host without visiting it", async () => {
    const other = await serve({ "/": ARTICLE });
    const site = await serve({ "/away": (_q, res) => res.writeHead(302, { location: `http://localhost:${other.port}/` }).end() });
    const r = failure(await browse(`${site.origin}/away`));
    assert.equal(r.reason, "redirected");
    assert.equal(r.location, `http://localhost:${other.port}/`);
    assert.deepEqual(other.hits, []);
  });

  it("stops a redirect loop", async () => {
    const site = await serve({ "/loop": (_q, res) => res.writeHead(302, { location: "/loop" }).end() });
    assert.equal(reason(await browse(`${site.origin}/loop`)), "redirected");
    assert.ok(site.pages().length <= 6);
  });
});

describe("private addresses", () => {
  it("refuses loopback by default and sends no request", async () => {
    const site = await serve({ "/page": ARTICLE });
    const tools = createWebTools();
    for (const host of [site.origin, `http://localhost:${site.port}`]) {
      const prepared = tools.browse.prepare({ url: `${host}/page` });
      assert.ok(prepared.ok);
      assert.equal(reason(await prepared.run()), "blocked_address");
    }
    assert.deepEqual(site.hits, []);
  });

  it("refuses every spelling of a non-public address", async () => {
    const tools = createWebTools();
    for (const url of [
      "http://127.0.0.1/", "http://127.1/", "http://2130706433/", "http://0x7f000001/", "http://[::1]/",
      "http://[::ffff:127.0.0.1]/", "http://10.1.2.3/", "http://172.16.0.1/", "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/", "http://100.64.0.1/", "http://0.0.0.0/", "http://[fe80::1]/",
      "http://[fd00::1]/", "http://localhost/",
    ]) {
      const prepared = tools.browse.prepare({ url });
      assert.ok(prepared.ok, url);
      assert.equal(reason(await prepared.run()), "blocked_address", url);
    }
  });
});

describe("web_search", () => {
  const rows = [
    { title: "Tides", url: "https://a.example/tides", content: "How tides work" },
    { title: "bad scheme", url: "javascript:alert(1)", content: "x" },
    { url: "https://b.example/", content: 5 },
    { title: "Moon", url: "https://c.example/moon", content: "The moon" },
    { title: "Sea", url: "https://d.example/sea", content: "The sea" },
  ];

  it("asks the endpoint for JSON and returns title, url and snippet, skipping rows it cannot use", async () => {
    const search = await serve({ "/search": JSON.stringify({ results: rows }) });
    const prepared = createWebTools({ searchEndpoint: `${search.origin}/search` }).search.prepare({ query: "  how do tides work?  " });
    assert.ok(prepared.ok);
    const r = await prepared.run();
    assert.deepEqual(r, {
      ok: true,
      op: "search",
      results: [
        { title: "Tides", url: "https://a.example/tides", snippet: "How tides work" },
        { title: "https://b.example/", url: "https://b.example/", snippet: "" },
        { title: "Moon", url: "https://c.example/moon", snippet: "The moon" },
        { title: "Sea", url: "https://d.example/sea", snippet: "The sea" },
      ],
    });
    const asked = new URL(search.hits[0], "http://x");
    assert.deepEqual([asked.searchParams.get("q"), asked.searchParams.get("format")], ["how do tides work?", "json"]);
  });

  it("honors the limit", async () => {
    const search = await serve({ "/search": JSON.stringify({ results: rows }) });
    const prepared = createWebTools({ searchEndpoint: `${search.origin}/search` }).search.prepare({ query: "x", limit: 2 });
    assert.ok(prepared.ok);
    assert.equal(((await prepared.run()) as { results: unknown[] }).results.length, 2);
  });

  it("does not run robots.txt checks against the operator's search service", async () => {
    const search = await serve({ "/robots.txt": "User-agent: *\nDisallow: /\n", "/search": JSON.stringify({ results: [] }) });
    const prepared = createWebTools({ searchEndpoint: `${search.origin}/search` }).search.prepare({ query: "x" });
    assert.ok(prepared.ok);
    assert.equal(reason(await prepared.run()), "ok");
    assert.deepEqual(search.hits.length, 1);
  });

  it("reports a failing or malformed search service", async () => {
    const search = await serve({
      "/down": (_q, res) => res.writeHead(500).end(),
      "/html": "<html>captcha</html>",
      "/shape": JSON.stringify({ results: "none" }),
    });
    for (const [path, expected] of [["/down", "http_error"], ["/html", "bad_response"], ["/shape", "bad_response"]] as const) {
      const prepared = createWebTools({ searchEndpoint: `${search.origin}${path}` }).search.prepare({ query: "x" });
      assert.ok(prepared.ok);
      assert.equal(reason(await prepared.run()), expected, path);
    }
  });
});

describe("built-in web search", () => {
  const FIXTURE = readFileSync(new URL("./fixtures/duckduckgo-results.html", import.meta.url), "utf8");
  const page = (html: string) => (_req: http.IncomingMessage, res: http.ServerResponse) =>
    void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);

  async function run(opts: WebOptions, input: Record<string, unknown> = { query: "tides moon" }) {
    const prepared = createWebTools({ allowPrivateNetworks: true, ...opts }).search.prepare(input);
    assert.ok(prepared.ok);
    return prepared.run();
  }

  it("returns results from a recorded DuckDuckGo page with no search service configured", async () => {
    const ddg = await serve({ "/html/": page(FIXTURE) });
    const r = await run({ defaultSearchEndpoint: `${ddg.origin}/html/` }, { query: "tides moon", limit: 10 });
    assert.ok(r.ok && r.op === "search");
    assert.equal(r.results.length, 10);
    assert.deepEqual(r.results[0], {
      title: "Tides - NASA Science",
      url: "https://science.nasa.gov/moon/tides/",
      snippet: "The Moon's gravitational pull plays a huge role in the formation of tides. Tides are a cycle of small changes in the distribution of Earth's oceans.",
    });
    for (const hit of r.results) assert.match(hit.url, /^https:\/\/(?!duckduckgo\.com)/);
    assert.equal(new URL(ddg.hits[1], "http://x").searchParams.get("q"), "tides moon");
  });

  it("honors the limit", async () => {
    const ddg = await serve({ "/html/": page(FIXTURE) });
    const r = await run({ defaultSearchEndpoint: `${ddg.origin}/html/` }, { query: "x", limit: 3 });
    assert.ok(r.ok && r.op === "search");
    assert.equal(r.results.length, 3);
  });

  it("lets DEORBITAL_SEARCH_URL's endpoint win, and never calls the built-in one", async () => {
    const ddg = await serve({ "/html/": page(FIXTURE) });
    const searx = await serve({ "/search": JSON.stringify({ results: [{ title: "T", url: "https://x.example/", content: "c" }] }) });
    const r = await run({ searchEndpoint: `${searx.origin}/search`, defaultSearchEndpoint: `${ddg.origin}/html/` });
    assert.deepEqual(r, { ok: true, op: "search", results: [{ title: "T", url: "https://x.example/", snippet: "c" }] });
    assert.deepEqual(ddg.hits, []);
  });

  it("answers an empty list for a page that says there were no results", async () => {
    const ddg = await serve({ "/html/": page('<html><body><div class="no-results">No results.</div></body></html>') });
    assert.deepEqual(await run({ defaultSearchEndpoint: `${ddg.origin}/html/` }), { ok: true, op: "search", results: [] });
  });

  it("does not call a page with no results list an empty answer", async () => {
    const ddg = await serve({ "/html/": page("<html><body>Unusual traffic from your network</body></html>") });
    assert.equal(reason(await run({ defaultSearchEndpoint: `${ddg.origin}/html/` })), "bad_response");
  });

  it("reports a failing search site", async () => {
    const ddg = await serve({ "/html/": (_q, res) => void res.writeHead(202).end("challenge") });
    assert.equal(reason(await run({ defaultSearchEndpoint: `${ddg.origin}/html/` })), "http_error");
  });

  it("reads robots.txt first and stops if the site closes itself to bots", async () => {
    const ddg = await serve({ "/robots.txt": "User-agent: *\nDisallow: /\n", "/html/": page(FIXTURE) });
    assert.equal(reason(await run({ defaultSearchEndpoint: `${ddg.origin}/html/` })), "robots_disallowed");
    assert.deepEqual(ddg.hits, ["/robots.txt"]);
  });

  it("stays on the browse network path: a private address is refused unless private networks are allowed", async () => {
    const ddg = await serve({ "/html/": page(FIXTURE) });
    const r = await run({ allowPrivateNetworks: false, defaultSearchEndpoint: `${ddg.origin}/html/` });
    assert.equal(reason(r), "blocked_address");
    assert.deepEqual(ddg.hits, []);
  });

  it("skips ad redirects and keeps titles when a result has no snippet", async () => {
    const html = `<a class="result__a" href="//duckduckgo.com/y.js?ad_domain=shop.example">Ad</a>
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fa.example%2F&amp;rut=1">A &amp; <b>B</b></a>`;
    const ddg = await serve({ "/html/": page(html) });
    const r = await run({ defaultSearchEndpoint: `${ddg.origin}/html/` });
    assert.deepEqual(r, { ok: true, op: "search", results: [{ title: "A & B", url: "https://a.example/", snippet: "" }] });
  });
});
