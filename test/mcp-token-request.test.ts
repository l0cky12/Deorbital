import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createTokenRequests } from "../src/mcp/token-request.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import type { Exchange, Received } from "../src/tools/public-net.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createMcpTokens } from "../src/vault/mcp-tokens.ts";

const TOKEN = "FIXTURE-ACCESS-TOKEN-0123456789";

type Seen = { url: string; authorization: string | undefined };
type Fixture = { server: Server; seen: Seen[]; origin: string; port: number };

/** A real HTTP server on loopback that records each request's path and `Authorization` header. `redirectTo` answers 302. */
async function fixture(redirectTo?: () => string): Promise<Fixture> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    req.resume();
    seen.push({ url: req.url ?? "", authorization: req.headers.authorization });
    if (redirectTo) res.writeHead(302, { location: redirectTo() });
    else res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { server, seen, origin: `http://127.0.0.1:${port}`, port };
}

let tmp: string;
let servers: Server[];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-token-request-"));
  servers = [];
});
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
  rmSync(tmp, { recursive: true, force: true });
});
const start = async (redirectTo?: () => string) => {
  const f = await fixture(redirectTo);
  servers.push(f.server);
  return f;
};

function setup() {
  const db = openDb(join(tmp, "app.db"));
  const tokens = createMcpTokens(db, loadMasterKey(join(tmp, "vault.key")));
  return { tokens, requests: createTokenRequests(tokens) };
}

const get = (headers: Record<string, string> = {}): Exchange => ({ method: "GET", headers, allowPrivate: true, maxBytes: 1024, timeoutMs: 2000 });

test("the token goes with a request for the stored URL, and not for another path, port, host or scheme", async () => {
  const home = await start();
  const otherPort = await start();
  const { tokens, requests } = setup();
  tokens.store(LOCAL_OWNER, `${home.origin}/mcp`, { accessToken: TOKEN });

  await requests.send(LOCAL_OWNER, new URL(`${home.origin}/mcp`), get());
  await requests.send(LOCAL_OWNER, new URL(`${home.origin}/other`), get());
  await requests.send(LOCAL_OWNER, new URL(`${home.origin}/mcp?x=1`), get());
  await requests.send(LOCAL_OWNER, new URL(`${otherPort.origin}/mcp`), get());
  await requests.send(LOCAL_OWNER, new URL(`http://localhost:${home.port}/mcp`), get());

  assert.deepEqual(home.seen, [
    { url: "/mcp", authorization: `Bearer ${TOKEN}` },
    { url: "/other", authorization: undefined },
    { url: "/mcp?x=1", authorization: undefined },
    { url: "/mcp", authorization: undefined },
  ]);
  assert.deepEqual(otherPort.seen, [{ url: "/mcp", authorization: undefined }]);
});

test("a look-alike host, another scheme, another owner and a URL with credentials never get the token", async () => {
  const sent: { url: string; authorization: string | undefined }[] = [];
  const stub = async (url: URL, o: Exchange): Promise<Received> => {
    sent.push({ url: url.href, authorization: o.headers.authorization });
    return { status: 200, headers: {}, body: Buffer.alloc(0), truncated: false };
  };
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run("bob", "Bob");
  const tokens = createMcpTokens(db, loadMasterKey(join(tmp, "vault.key")));
  const requests = createTokenRequests(tokens, stub);
  tokens.store(LOCAL_OWNER, "https://mcp.example.com/mcp", { accessToken: TOKEN });

  await requests.send(LOCAL_OWNER, new URL("https://mcp.example.com/mcp"), get());
  await requests.send(LOCAL_OWNER, new URL("https://mcp.example.com.evil.test/mcp"), get());
  await requests.send(LOCAL_OWNER, new URL("https://evil-mcp.example.com/mcp"), get());
  await requests.send(LOCAL_OWNER, new URL("https://mcp.example.com:8443/mcp"), get());
  await requests.send(LOCAL_OWNER, new URL("http://mcp.example.com/mcp"), get());
  await requests.send("bob" as OwnerId, new URL("https://mcp.example.com/mcp"), get());
  await assert.rejects(requests.send(LOCAL_OWNER, new URL("https://mcp.example.com@evil.test/mcp"), get()), /username or password/);
  await assert.rejects(requests.send(LOCAL_OWNER, new URL("https://user:pw@mcp.example.com/mcp"), get()), /username or password/);

  assert.deepEqual(sent.map((s) => s.authorization), [`Bearer ${TOKEN}`, undefined, undefined, undefined, undefined, undefined]);
});

test("a redirect from a request that carried the token is an error, and the target is never asked", async () => {
  const target = await start();
  const home = await start(() => `${target.origin}/mcp`);
  const { tokens, requests } = setup();
  tokens.store(LOCAL_OWNER, `${home.origin}/mcp`, { accessToken: TOKEN });

  await assert.rejects(requests.send(LOCAL_OWNER, new URL(`${home.origin}/mcp`), get()), /redirected/);
  assert.equal(home.seen.length, 1);
  assert.deepEqual(target.seen, []);

  // With no token stored there is nothing to protect: the answer comes back as it is.
  tokens.remove(LOCAL_OWNER, `${home.origin}/mcp`);
  const plain = await requests.send(LOCAL_OWNER, new URL(`${home.origin}/mcp`), get());
  assert.equal(plain.status, 302);
  assert.deepEqual(target.seen, []);
});

test("an authorization header from the caller is dropped, with or without a stored token", async () => {
  const home = await start();
  const { tokens, requests } = setup();

  await requests.send(LOCAL_OWNER, new URL(`${home.origin}/mcp`), get({ authorization: "Bearer caller-chose-this" }));
  tokens.store(LOCAL_OWNER, `${home.origin}/mcp`, { accessToken: TOKEN });
  await requests.send(LOCAL_OWNER, new URL(`${home.origin}/mcp`), get({ Authorization: "Bearer caller-chose-this" }));
  await requests.send(LOCAL_OWNER, new URL(`${home.origin}/elsewhere`), get({ authorization: "Bearer caller-chose-this" }));

  assert.deepEqual(home.seen.map((s) => s.authorization), [undefined, `Bearer ${TOKEN}`, undefined]);
});
