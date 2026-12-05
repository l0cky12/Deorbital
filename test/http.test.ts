import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { after, describe, it } from "node:test";
import { createHttpTool, type Failure, type HttpOptions, type Responded } from "../src/tools/http.ts";

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

const servers: http.Server[] = [];
after(() => {
  for (const s of servers) s.closeAllConnections?.();
  for (const s of servers) s.close();
});

/** A local server that records every request it gets. Unrouted paths answer 404. */
async function serve(routes: Record<string, Handler> = {}) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      const route = routes[(req.url ?? "").split("?")[0]];
      if (route) return route(req, res, body);
      res.writeHead(404, { "content-type": "text/plain" }).end("no such path");
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const local = (extra: HttpOptions = {}) => createHttpTool({ allowPrivateNetworks: true, ...extra });

async function call(input: unknown, extra: HttpOptions = {}): Promise<Responded | Failure> {
  const prepared = local(extra).prepare(input);
  if (!prepared.ok) assert.fail(`prepare rejected: ${prepared.message}`);
  return prepared.run();
}
const responded = (r: Responded | Failure): Responded => (r.ok ? r : assert.fail(`expected success, got ${r.reason}: ${r.message}`));
const failure = (r: Responded | Failure): Failure => (r.ok ? assert.fail("expected a failure") : r);

const json = (value: unknown): Handler => (_req, res) => {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
};
const echo: Handler = (req, res, body) => {
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ method: req.method, headers: req.headers, body }));
};

describe("approval contract", () => {
  it("is internet-bound under the name the bot tool list uses", () => {
    const tool = createHttpTool();
    assert.deepEqual([tool.name, tool.risk], ["http_request", "internet"]);
  });

  it("touches no network until the approved call runs, and tells the person what it will do", async () => {
    const site = await serve({ "/items": echo });
    const prepared = local().prepare({
      method: "post",
      url: `${site.origin}/items`,
      headers: { Authorization: "Bearer s3cret", "Content-Type": "application/json" },
      body: '{"a":1}',
    });
    assert.ok(prepared.ok);
    assert.equal(prepared.summary, `POST ${site.origin}/items with a 7-byte body and the headers authorization, content-type`);
    assert.ok(!prepared.summary.includes("s3cret"), "header values stay out of the summary");
    assert.deepEqual(site.seen, []);

    await prepared.run();
    assert.equal(site.seen.length, 1);
  });
});

describe("input checks", () => {
  const tool = createHttpTool();
  const url = "https://api.example.com/items";
  const bad: [string, unknown][] = [
    ["not an object", null],
    ["a bare string", "https://api.example.com"],
    ["no method", { url }],
    ["unknown method", { method: "TRACE", url }],
    ["non-string method", { method: 5, url }],
    ["no url", { method: "GET" }],
    ["relative url", { method: "GET", url: "/items" }],
    ["ftp", { method: "GET", url: "ftp://example.com/x" }],
    ["file", { method: "GET", url: "file:///etc/passwd" }],
    ["credentials in the url", { method: "GET", url: "https://u:pw@example.com/" }],
    ["huge url", { method: "GET", url: `https://example.com/${"a".repeat(2100)}` }],
    ["array headers", { method: "GET", url, headers: [["a", "b"]] }],
    ["non-string header value", { method: "GET", url, headers: { a: 1 } }],
    ["bad header name", { method: "GET", url, headers: { "bad name": "x" } }],
    ["newline in a header value", { method: "GET", url, headers: { a: "x\r\nhost: evil" } }],
    ["duplicate header by case", { method: "GET", url, headers: { A: "1", a: "2" } }],
    ["host header", { method: "GET", url, headers: { Host: "evil.example" } }],
    ["content-length header", { method: "POST", url, headers: { "content-length": "0" } }],
    ["transfer-encoding header", { method: "POST", url, headers: { "Transfer-Encoding": "chunked" } }],
    ["sec-fetch-site header, which marks the app's own page", { method: "POST", url, headers: { "Sec-Fetch-Site": "same-origin" } }],
    ["accept-encoding header", { method: "GET", url, headers: { "accept-encoding": "identity" } }],
    ["too many headers", { method: "GET", url, headers: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`h${i}`, "x"])) }],
    ["oversized headers", { method: "GET", url, headers: { a: "x".repeat(9000) } }],
    ["object body", { method: "POST", url, body: { a: 1 } }],
    ["body on GET", { method: "GET", url, body: "x" }],
    ["body on HEAD", { method: "HEAD", url, body: "x" }],
    ["oversized body", { method: "POST", url, body: "x".repeat(1024 * 1024 + 1) }],
  ];
  for (const [name, input] of bad) {
    it(`rejects ${name} before any approval request exists`, () => {
      const prepared = tool.prepare(input);
      assert.ok(!prepared.ok);
      assert.equal(prepared.reason, "invalid_input");
    });
  }

  it("accepts every supported method in any case", () => {
    for (const method of ["get", "HEAD", "Post", "put", "PATCH", "delete"]) {
      assert.ok(tool.prepare({ method, url }).ok, method);
    }
  });

  it("refuses non-positive limits", () => {
    for (const bad of [{ maxBytes: 0 }, { maxChars: -1 }, { timeoutMs: 1.5 }]) {
      assert.throws(() => createHttpTool(bad), /positive integers/);
    }
  });
});

describe("allowlist hook", () => {
  it("refuses a blocked host at prepare, so no approval request is made and nothing is sent", async () => {
    const site = await serve({ "/": json({}) });
    const prepared = local({ allowHost: (h) => h === "api.example.com" }).prepare({ method: "GET", url: `${site.origin}/` });
    assert.ok(!prepared.ok);
    assert.equal(prepared.reason, "host_not_allowed");
    assert.deepEqual(site.seen, []);
  });

  it("sees the lowercase hostname and lets an allowed host through", async () => {
    const seen: string[] = [];
    const site = await serve({ "/": json({ ok: 1 }) });
    const result = await call({ method: "GET", url: `${site.origin}/` }, {
      allowHost: (h) => (seen.push(h), true),
    });
    assert.equal(responded(result).status, 200);
    assert.deepEqual(seen, ["127.0.0.1"]);
    assert.ok(createHttpTool({ allowHost: (h) => h === "api.example.com" }).prepare({ method: "GET", url: "https://API.Example.com/x" }).ok);
  });

  it("allows any public host by default", () => {
    assert.ok(createHttpTool().prepare({ method: "GET", url: "https://anything.example/x" }).ok);
  });
});

describe("the request on the wire", () => {
  it("sends method, path, query, headers and body, and gives the answer back", async () => {
    const site = await serve({ "/items": echo });
    const r = responded(await call({
      method: "PUT",
      url: `${site.origin}/items?page=2`,
      headers: { "X-Token": "abc", "Content-Type": "application/json" },
      body: '{"name":"é"}',
    }));
    const got = site.seen[0];
    assert.equal(got.method, "PUT");
    assert.equal(got.url, "/items?page=2");
    assert.equal(got.headers["x-token"], "abc");
    assert.equal(got.headers["content-type"], "application/json");
    assert.equal(got.headers["content-length"], String(Buffer.byteLength('{"name":"é"}')));
    assert.equal(got.headers["user-agent"], "Deorbital/1");
    assert.equal(got.body, '{"name":"é"}');
    assert.equal(r.status, 200);
    assert.equal(r.headers["content-type"], "application/json");
    assert.equal(JSON.parse(r.body ?? "").method, "PUT");
  });

  it("lets the caller replace the user agent", async () => {
    const site = await serve({ "/": echo });
    await call({ method: "GET", url: `${site.origin}/`, headers: { "User-Agent": "my-bot/2" } });
    assert.equal(site.seen[0].headers["user-agent"], "my-bot/2");
  });

  it("sends a POST with no body as content-length 0, and a GET with none at all", async () => {
    const site = await serve({ "/": echo });
    await call({ method: "POST", url: `${site.origin}/` });
    await call({ method: "GET", url: `${site.origin}/` });
    assert.equal(site.seen[0].headers["content-length"], "0");
    assert.equal(site.seen[0].headers["transfer-encoding"], undefined);
    assert.equal(site.seen[1].headers["content-length"], undefined);
  });

  it("sends a DELETE body when given one", async () => {
    const site = await serve({ "/": echo });
    await call({ method: "DELETE", url: `${site.origin}/`, body: "ids=1,2" });
    assert.equal(site.seen[0].body, "ids=1,2");
  });

  it("returns an error status as an answer, because the bot needs the error body", async () => {
    const site = await serve({
      "/limit": (_q, res) => res.writeHead(429, { "content-type": "application/json", "retry-after": "7" }).end('{"error":"slow down"}'),
    });
    const r = responded(await call({ method: "GET", url: `${site.origin}/limit` }));
    assert.equal(r.status, 429);
    assert.equal(r.headers["retry-after"], "7");
    assert.equal(r.body, '{"error":"slow down"}');
  });

  it("answers HEAD with headers and an empty body", async () => {
    const site = await serve({ "/": (_q, res) => res.writeHead(200, { "content-type": "text/plain", "x-n": "1" }).end() });
    const r = responded(await call({ method: "HEAD", url: `${site.origin}/` }));
    assert.deepEqual([r.status, r.headers["x-n"], r.body], [200, "1", ""]);
  });

  it("joins repeated response headers", async () => {
    const site = await serve({ "/": (_q, res) => res.writeHead(200, { "set-cookie": ["a=1", "b=2"] }).end("x") });
    assert.equal(responded(await call({ method: "GET", url: `${site.origin}/` })).headers["set-cookie"], "a=1, b=2");
  });

  it("does not follow a redirect, so headers and body never reach another host", async () => {
    const target = await serve({ "/landing": json({}) });
    const site = await serve({
      "/old": (_q, res) => res.writeHead(307, { location: `${target.origin}/landing` }).end(),
    });
    const r = responded(await call({
      method: "POST",
      url: `${site.origin}/old`,
      headers: { authorization: "Bearer s3cret" },
      body: "payload",
    }));
    assert.equal(r.status, 307);
    assert.equal(r.headers.location, `${target.origin}/landing`);
    assert.deepEqual(target.seen, []);
  });

  it("decodes the charset the server names, and decompresses gzip, deflate and brotli", async () => {
    const site = await serve({
      "/latin": (_q, res) => res.writeHead(200, { "content-type": "text/plain; charset=iso-8859-1" }).end(Buffer.from([0x63, 0x61, 0x66, 0xe9])),
      "/gzip": (_q, res) => res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }).end(zlib.gzipSync("zipped")),
      "/deflate": (_q, res) => res.writeHead(200, { "content-type": "text/plain", "content-encoding": "deflate" }).end(zlib.deflateSync("deflated")),
      "/br": (_q, res) => res.writeHead(200, { "content-type": "text/plain", "content-encoding": "br" }).end(zlib.brotliCompressSync("brotli")),
    });
    const body = async (p: string) => responded(await call({ method: "GET", url: `${site.origin}${p}` })).body;
    assert.equal(await body("/latin"), "café");
    assert.equal(await body("/gzip"), "zipped");
    assert.equal(await body("/deflate"), "deflated");
    assert.equal(await body("/br"), "brotli");
  });

  it("returns null for a body that is not text, and still reports the status", async () => {
    const site = await serve({ "/img": (_q, res) => res.writeHead(201, { "content-type": "image/png" }).end(Buffer.from([0x89, 0x50, 0x4e, 0x47])) });
    const r = responded(await call({ method: "GET", url: `${site.origin}/img` }));
    assert.deepEqual([r.status, r.body, r.headers["content-type"]], [201, null, "image/png"]);
  });

  it("treats an answer with no content type as text", async () => {
    const site = await serve({ "/": (_q, res) => res.writeHead(200, { "content-type": "" }).end("plain") });
    assert.equal(responded(await call({ method: "GET", url: `${site.origin}/` })).body, "plain");
  });
});

describe("caps", () => {
  it("stops reading at the byte cap and says so", async () => {
    const site = await serve({ "/big": (_q, res) => res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(10_000)) });
    const r = responded(await call({ method: "GET", url: `${site.origin}/big` }, { maxBytes: 1000 }));
    assert.equal(r.body?.length, 1000);
    assert.equal(r.truncated, true);
  });

  it("cuts the text at the character cap and says so", async () => {
    const site = await serve({ "/big": (_q, res) => res.writeHead(200, { "content-type": "text/plain" }).end("y".repeat(500)) });
    const r = responded(await call({ method: "GET", url: `${site.origin}/big` }, { maxChars: 100 }));
    assert.equal(r.body?.length, 100);
    assert.equal(r.truncated, true);
  });

  it("does not flag an answer that fits", async () => {
    const site = await serve({ "/": json({ a: 1 }) });
    assert.equal(responded(await call({ method: "GET", url: `${site.origin}/` })).truncated, false);
  });

  it("counts bytes after decompression, so a compression bomb is cut at the cap", async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(50 * 1024 * 1024));
    assert.ok(bomb.length < 100_000, "the bomb is small on the wire");
    const site = await serve({ "/bomb": (_q, res) => res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }).end(bomb) });
    const r = responded(await call({ method: "GET", url: `${site.origin}/bomb` }, { maxBytes: 4096 }));
    assert.equal(r.body?.length, 4096);
    assert.equal(r.truncated, true);
  });

  it("reports a corrupt compressed body as a network failure", async () => {
    const site = await serve({ "/bad": (_q, res) => res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }).end("not gzip") });
    assert.equal(failure(await call({ method: "GET", url: `${site.origin}/bad` })).reason, "network_error");
  });

  it("times out a server that never answers", async () => {
    const site = await serve({ "/hang": () => {} });
    const started = Date.now();
    const f = failure(await call({ method: "GET", url: `${site.origin}/hang` }, { timeoutMs: 200 }));
    assert.equal(f.reason, "network_error");
    assert.match(f.message, /timed out/);
    assert.ok(Date.now() - started < 2000);
  });

  it("times out a server that stalls mid-answer", async () => {
    const site = await serve({ "/stall": (_q, res) => { res.writeHead(200, { "content-type": "text/plain" }); res.write("part"); } });
    const f = failure(await call({ method: "GET", url: `${site.origin}/stall` }, { timeoutMs: 200 }));
    assert.match(f.message, /timed out/);
  });
});

describe("non-public addresses", () => {
  const strict = createHttpTool();
  it("refuses loopback, private, link-local and encoded-integer addresses without sending anything", async () => {
    const site = await serve({ "/": json({}) });
    const port = new URL(site.origin).port;
    for (const host of ["127.0.0.1", "[::1]", "10.0.0.1", "192.168.1.1", "169.254.169.254", "2130706433", "[::ffff:127.0.0.1]", "[64:ff9b:1::7f00:1]", "[fec0::1]", "0.0.0.0"]) {
      const prepared = strict.prepare({ method: "GET", url: `http://${host}:${port}/` });
      assert.ok(prepared.ok, `${host} passes input checks, because blocking is the network edge's job`);
      const f = failure(await prepared.run());
      assert.equal(f.reason, "blocked_address", host);
    }
    assert.deepEqual(site.seen, []);
  });

  it("refuses a name that resolves to a loopback address", async () => {
    const site = await serve({ "/": json({}) });
    const prepared = strict.prepare({ method: "GET", url: `http://localhost:${new URL(site.origin).port}/` });
    assert.ok(prepared.ok);
    assert.equal(failure(await prepared.run()).reason, "blocked_address");
    assert.deepEqual(site.seen, []);
  });

  it("reaches them only when the operator opts in", async () => {
    const site = await serve({ "/": json({}) });
    assert.equal(responded(await call({ method: "GET", url: `${site.origin}/` })).status, 200);
  });

  it("reports a refused connection as itself", async () => {
    const f = failure(await call({ method: "GET", url: "http://127.0.0.1:1/" }));
    assert.equal(f.reason, "network_error");
    assert.match(f.message, /ECONNREFUSED/);
  });
});
