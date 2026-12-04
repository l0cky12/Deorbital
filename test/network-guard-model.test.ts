import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, mock, test } from "node:test";
import { createHttpTool } from "../src/tools/http.ts";
import { exchange, isBlockedAddress, isNonPublicAddress, type Exchange } from "../src/tools/public-net.ts";
import { createWebTools } from "../src/tools/web.ts";
import { eachCase, type Rng } from "./fixtures/seeded.ts";

// Random addresses and hostnames thrown at the network guard in src/tools/public-net.ts. The oracle below is
// written from the rule ("private, loopback, link-local, metadata, unroutable"), not copied from the guard's list.
// Nothing here connects to a public address: every case that must be allowed points at a local server.

const hits: string[] = [];
const server = http.createServer((req, res) => {
  hits.push(req.url ?? "");
  res.writeHead(200, { "content-type": "text/html" }).end("<p>ok</p>");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const PORT = (server.address() as AddressInfo).port;
after(() => {
  server.closeAllConnections();
  server.close();
});

const v4NonPublic = (a: number, b: number, c: number): boolean =>
  a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
  (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 0 && c === 0) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));

const v6NonPublic = (g: number[]): boolean => {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  if (g.every((x) => x === 0) || (g.slice(0, 7).every((x) => x === 0) && g7 === 1)) return true;
  if ((g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 || (g0 & 0xff00) === 0xff00) return true;
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return v4NonPublic(g6 >> 8, g6 & 255, g7 >> 8);
  return false;
};

const hex = (n: number): string => n.toString(16);

type Candidate = { text: string; nonPublic: boolean; host: string };

/** A random IPv4 address, biased toward the edges of the non-public ranges. */
function randomV4(r: Rng): Candidate {
  const edge = [0, 10, 100, 127, 169, 172, 192, 198, 223, 224, 240, 255];
  const o = [r.chance(0.6) ? r.pick(edge) : r.int(256), r.chance(0.5) ? r.pick([0, 18, 19, 63, 64, 127, 128, 168, 254, 15, 16, 31, 32]) : r.int(256), r.int(256), r.int(256)];
  const text = o.join(".");
  return { text, nonPublic: v4NonPublic(o[0]!, o[1]!, o[2]!), host: text };
}

/** A random IPv6 address in one of several shapes, including IPv4-mapped. */
function randomV6(r: Rng): Candidate {
  const g = Array.from({ length: 8 }, () => (r.chance(0.5) ? 0 : r.int(65536)));
  switch (r.int(8)) {
    case 0: g[0] = 0xfc00 | r.int(0x200); break;
    case 1: g[0] = 0xfe80 | r.int(0x40); break;
    case 2: g[0] = 0xfec0 | r.int(0x40); break;
    case 3: g[0] = 0xff00 | r.int(0x100); break;
    case 4: Object.assign(g, [0x64, 0xff9b, 1]); break;
    case 5: {
      const v4 = randomV4(r);
      const [a, b, c, d] = v4.text.split(".").map(Number) as [number, number, number, number];
      Object.assign(g, [0, 0, 0, 0, 0, 0xffff, (a << 8) | b, (c << 8) | d]);
      if (r.chance(0.5)) return { text: `::ffff:${v4.text}`, nonPublic: v6NonPublic(g), host: `[::ffff:${v4.text}]` };
      break;
    }
    case 6: g.fill(0, 0, r.chance(0.5) ? 8 : 7); if (r.chance(0.5)) g[7] = 1; break;
    default: g[0] = r.pick([0x2001, 0x2606, 0x2a00, 0x2400]); break;
  }
  const text = g.map(hex).join(":");
  return { text, nonPublic: v6NonPublic(g), host: `[${text}]` };
}

const randomAddress = (r: Rng): Candidate => (r.chance(0.5) ? randomV4(r) : randomV6(r));

test("the guard calls an address non-public exactly when the rule says so, for random IPv4, IPv6 and mapped IPv6", async () => {
  await eachCase(1, (r) => {
    let nonPublic = 0;
    for (let i = 0; i < 20_000; i++) {
      const c = randomAddress(r);
      assert.equal(isNonPublicAddress(c.text), c.nonPublic, c.text);
      if (c.nonPublic) nonPublic++;
    }
    assert.ok(nonPublic > 3000, `the generator reached ${nonPublic} non-public addresses, too few to mean much`);
  });
});

const exchangeOptions = (allowPrivate: boolean): Exchange => ({ method: "GET", headers: {}, allowPrivate, maxBytes: 10_000, timeoutMs: 2000 });

test("every non-public address is refused by all three entry points before anything is sent, and none reaches the server", async () => {
  hits.length = 0;
  const strictHttp = createHttpTool();
  const strictWeb = createWebTools();
  await eachCase(1, async (r) => {
    let refused = 0;
    for (let i = 0; i < 400 && refused < 60; i++) {
      const c = randomAddress(r);
      if (!c.nonPublic) continue;
      refused++;
      const url = `http://${c.host}:${PORT}/x`;
      await assert.rejects(exchange(new URL(url), exchangeOptions(false)), (e) => isBlockedAddress(e), `exchange ${url}`);
      const viaHttp = strictHttp.prepare({ method: "GET", url });
      assert.ok(viaHttp.ok);
      const h = await viaHttp.run();
      assert.ok(!h.ok && h.reason === "blocked_address", `http_request ${url}`);
      const viaWeb = strictWeb.browse.prepare({ url });
      assert.ok(viaWeb.ok);
      const w = await viaWeb.run();
      assert.ok(!w.ok && w.reason === "blocked_address", `web_browse ${url}`);
    }
    assert.ok(refused >= 60);
  });
  assert.deepEqual(hits, []);
});

test("the integer, hex, octal and short spellings of a non-public IPv4 address are refused", async () => {
  hits.length = 0;
  await eachCase(1, async (r) => {
    for (let i = 0; i < 40; i++) {
      const [a, b, c, d] = [r.pick([10, 127, 169, 192, 172, 0]), r.int(256), r.int(256), r.int(256)];
      const [b2, c2] = a === 169 ? [254, c] : a === 192 ? [168, c] : a === 172 ? [16 + r.int(16), c] : [b, c];
      const n = ((a * 256 + b2) * 256 + c2) * 256 + d;
      const spelling = r.pick([String(n), `0x${hex(n)}`, `0${n.toString(8)}`, `${a}.${(b2 << 16) + (c2 << 8) + d}`]);
      await assert.rejects(exchange(new URL(`http://${spelling}:${PORT}/`), exchangeOptions(false)), (e) => isBlockedAddress(e), spelling);
    }
  });
  assert.deepEqual(hits, []);
});

type Lookup = (hostname: string, options: dns.LookupOptions, cb: (...args: unknown[]) => void) => void;

/** `dns.lookup` answers `addresses` for any name, and counts the calls, as the connect asks for them. */
function answer(addresses: { address: string; family: 4 | 6 }[]): { calls: () => number } {
  const lookup: Lookup = (_name, options, cb) => (options.all ? cb(null, addresses) : cb(null, addresses[0]!.address, addresses[0]!.family));
  mock.method(dns, "lookup", lookup);
  return { calls: () => (dns.lookup as unknown as ReturnType<typeof mock.fn>).mock.callCount() };
}

test("a DNS name that resolves to any non-public address is refused, and the address checked is the one connected to", async () => {
  await eachCase(1, async (r) => {
    for (let i = 0; i < 40; i++) {
      hits.length = 0;
      const answers = Array.from({ length: r.between(1, 3) }, () => {
        const c = r.chance(0.3) ? { text: "127.0.0.1", nonPublic: true } : randomAddress(r);
        return { c, record: { address: c.text, family: (c.text.includes(":") ? 6 : 4) as 4 | 6 } };
      });
      const anyNonPublic = answers.some((a) => a.c.nonPublic);
      const lookups = answer(answers.map((a) => a.record));
      try {
        const name = `host${r.int(1000)}.example.test`;
        if (anyNonPublic) {
          await assert.rejects(exchange(new URL(`http://${name}:${PORT}/`), exchangeOptions(false)), (e) => isBlockedAddress(e), JSON.stringify(answers.map((a) => a.c.text)));
          assert.deepEqual(hits, [], "nothing reached the server");
        }
        assert.ok(lookups.calls() <= 1, "one lookup per request: the answer that was checked is the answer that is used");
      } finally {
        mock.restoreAll();
      }
    }
  });
});

test("a name that resolves to loopback reaches the server only when private networks are allowed, through the one lookup", async () => {
  hits.length = 0;
  const lookups = answer([{ address: "127.0.0.1", family: 4 }]);
  try {
    await assert.rejects(exchange(new URL(`http://rebind.example.test:${PORT}/a`), exchangeOptions(false)), (e) => isBlockedAddress(e));
    assert.deepEqual(hits, []);
    const got = await exchange(new URL(`http://rebind.example.test:${PORT}/b`), exchangeOptions(true));
    assert.equal(got.status, 200);
    assert.deepEqual(hits, ["/b"]);
    assert.equal(lookups.calls(), 2, "one lookup for each request");
  } finally {
    mock.restoreAll();
  }
});

test("local names never reach a local server unless private networks are allowed, however they are spelled", async () => {
  hits.length = 0;
  await eachCase(1, async (r) => {
    for (let i = 0; i < 12; i++) {
      const name = r.pick(["localhost", "LOCALHOST", "LocalHost"]);
      try {
        await exchange(new URL(`http://${name}:${PORT}/`), exchangeOptions(false));
        assert.fail(`${name} was allowed`);
      } catch (e) {
        assert.ok(isBlockedAddress(e) || (e as { code?: string }).code === "ENOTFOUND", `${name}: ${String(e)}`);
      }
    }
  });
  assert.deepEqual(hits, []);
});

test("a redirect to a private address is never followed by the tools that call servers the bot names", async () => {
  const targets: http.Server[] = [];
  const seen: string[] = [];
  const target = http.createServer((req, res) => {
    seen.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/html" }).end("<p>secret</p>");
  });
  targets.push(target);
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const targetPort = (target.address() as AddressInfo).port;
  let location = "";
  let status = 302;
  const redirector = http.createServer((_req, res) => res.writeHead(status, { location }).end());
  targets.push(redirector);
  await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
  const origin = `http://localhost:${(redirector.address() as AddressInfo).port}`;
  try {
    const httpTool = createHttpTool({ allowPrivateNetworks: true });
    const webTool = createWebTools({ allowPrivateNetworks: true });
    await eachCase(1, async (r) => {
      for (let i = 0; i < 30; i++) {
        status = r.pick([301, 302, 303, 307, 308]);
        location = r.pick([`http://127.0.0.1:${targetPort}/s`, `http://localhost:${targetPort}/s`, `http://[::1]:${targetPort}/s`, `http://[::ffff:127.0.0.1]:${targetPort}/s`, "http://169.254.169.254/latest/meta-data/", `http://10.0.0.${r.int(255)}/`]);
        const viaHttp = httpTool.prepare({ method: "GET", url: `${origin}/start` });
        assert.ok(viaHttp.ok);
        await viaHttp.run();
        if (new URL(location).hostname === new URL(origin).hostname) continue;
        const viaWeb = webTool.browse.prepare({ url: `${origin}/start` });
        assert.ok(viaWeb.ok);
        const w = await viaWeb.run();
        assert.ok(!w.ok, "the redirect did not produce a page");
      }
    });
    assert.deepEqual(seen, []);
  } finally {
    for (const s of targets) {
      s.closeAllConnections();
      s.close();
    }
  }
});
