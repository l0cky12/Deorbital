import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, test } from "node:test";
import { discover, DiscoveryError } from "../src/mcp/discovery.ts";
import type { Exchange, Received } from "../src/tools/public-net.ts";

// Sign-in discovery (#269): the server's protected resource metadata (RFC 9728), then its authorization server's (RFC 8414).

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
});

type Reply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> };
type Fixture = { origin: string; seen: string[]; routes: Map<string, Reply> };

/** A real HTTP server on loopback with a table of path to reply. It records every path it is asked for. */
async function fixture(): Promise<Fixture> {
  const f: Fixture = { origin: "", seen: [], routes: new Map() };
  const server = createServer((req, res) => {
    req.resume();
    f.seen.push(req.url ?? "");
    const r = f.routes.get(req.url ?? "");
    if (!r) return void res.writeHead(404).end();
    res.writeHead(r.status ?? 200, { "content-type": "application/json", ...r.headers }).end(r.raw ?? JSON.stringify(r.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  f.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return f;
}

const LOCAL = { allowPrivateNetworks: true };
const PRM = "/.well-known/oauth-protected-resource";
const ASM = "/.well-known/oauth-authorization-server";

/** A working pair of servers: the MCP server `mcp` and its authorization server `auth`. */
async function pair(overrides: { prm?: Record<string, unknown>; asm?: Record<string, unknown> } = {}) {
  const mcp = await fixture();
  const auth = await fixture();
  mcp.routes.set(`${PRM}/mcp`, { body: { resource: `${mcp.origin}/mcp`, authorization_servers: [auth.origin], scopes_supported: ["mcp:tools"], ...overrides.prm } });
  auth.routes.set(ASM, {
    body: {
      issuer: auth.origin,
      authorization_endpoint: `${auth.origin}/authorize`,
      token_endpoint: `${auth.origin}/token`,
      registration_endpoint: `${auth.origin}/register`,
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp:tools", "mcp:admin"],
      ...overrides.asm,
    },
  });
  return { mcp, auth, url: `${mcp.origin}/mcp` };
}

test("discovery returns the endpoints and scopes, and asks only for the two metadata documents", async () => {
  const { mcp, auth, url } = await pair();
  const found = await discover(url, LOCAL);

  assert.deepEqual(found, {
    resource: url,
    issuer: auth.origin,
    authorizationEndpoint: `${auth.origin}/authorize`,
    tokenEndpoint: `${auth.origin}/token`,
    registrationEndpoint: `${auth.origin}/register`,
    scopes: ["mcp:tools"],
  });
  assert.deepEqual(mcp.seen, [`${PRM}/mcp`]);
  assert.deepEqual(auth.seen, [ASM]);
});

test("the other places are tried: the host-wide resource document, OpenID metadata, and the authorization server's scopes and a missing registration endpoint", async () => {
  const mcp = await fixture();
  const auth = await fixture();
  mcp.routes.set(PRM, { body: { resource: `${mcp.origin}/mcp`, authorization_servers: [auth.origin] } });
  auth.routes.set("/.well-known/openid-configuration", {
    body: { issuer: auth.origin, authorization_endpoint: `${auth.origin}/a`, token_endpoint: `${auth.origin}/t`, code_challenge_methods_supported: ["plain", "S256"], scopes_supported: ["read"] },
  });

  const found = await discover(`${mcp.origin}/mcp`, LOCAL);
  assert.deepEqual([found.registrationEndpoint, found.scopes], [null, ["read"]], "no registration endpoint means the owner types a client id; scopes come from the authorization server");
  assert.deepEqual(mcp.seen, [`${PRM}/mcp`, PRM]);
  assert.deepEqual(auth.seen, [ASM, "/.well-known/openid-configuration"]);
});

test("a server that names another resource, or none, is refused", async () => {
  for (const resource of ["https://other.example.com/mcp", undefined, 7, "/mcp"]) {
    const { url, auth } = await pair({ prm: { resource } });
    await assert.rejects(discover(url, LOCAL), (e) => e instanceof DiscoveryError && /not .*\/mcp, so signing in to it is refused/.test(e.message));
    assert.deepEqual(auth.seen, [], "the authorization server was never asked");
  }
});

test("an authorization server that names itself differently, or has no PKCE with S256, is refused", async () => {
  const wrongIssuer = await pair({ asm: { issuer: "https://impostor.example.com" } });
  await assert.rejects(discover(wrongIssuer.url, LOCAL), /names itself https:\/\/impostor.example.com/);

  for (const methods of [undefined, [], ["plain"], "S256"]) {
    const { url } = await pair({ asm: { code_challenge_methods_supported: methods } });
    await assert.rejects(discover(url, LOCAL), /does not support PKCE with S256/);
  }
});

test("a server with no metadata, a failing one, and one that sends something else are each refused with a message", async () => {
  const none = await fixture();
  await assert.rejects(discover(`${none.origin}/mcp`, LOCAL), /does not publish sign-in details/);

  const broken = await fixture();
  broken.routes.set(`${PRM}/mcp`, { status: 500 });
  await assert.rejects(discover(`${broken.origin}/mcp`, LOCAL), /answered 500/);

  for (const raw of ["<html>nope</html>", "[1, 2]", "null", '"text"']) {
    const odd = await fixture();
    odd.routes.set(`${PRM}/mcp`, { raw });
    await assert.rejects(discover(`${odd.origin}/mcp`, LOCAL), /not JSON|not a JSON object/, raw);
  }

  const noServers = await pair({ prm: { authorization_servers: [] } });
  await assert.rejects(discover(noServers.url, LOCAL), /does not name an authorization server/);
});

test("a redirect is not followed, and nothing at its target is asked", async () => {
  const target = await fixture();
  const mcp = await fixture();
  mcp.routes.set(`${PRM}/mcp`, { status: 302, headers: { location: `${target.origin}${PRM}/mcp` } });
  await assert.rejects(discover(`${mcp.origin}/mcp`, LOCAL), /redirect, which is not followed/);
  assert.deepEqual(target.seen, []);

  // The same for the authorization server's document.
  const { url, auth } = await pair();
  auth.routes.set(ASM, { status: 307, headers: { location: `${target.origin}${ASM}` } });
  await assert.rejects(discover(url, LOCAL), /redirect, which is not followed/);
  assert.deepEqual(target.seen, []);
});

test("an oversized document is refused", async () => {
  const mcp = await fixture();
  mcp.routes.set(`${PRM}/mcp`, { raw: JSON.stringify({ resource: `${mcp.origin}/mcp`, pad: "x".repeat(70 * 1024) }) });
  await assert.rejects(discover(`${mcp.origin}/mcp`, LOCAL), /too large/);
});

test("a loopback address is refused unless private networks are allowed, and nothing reaches it", async () => {
  const { mcp, url } = await pair();
  await assert.rejects(discover(url), /not on the public internet/);
  assert.deepEqual(mcp.seen, []);

  // The authorization server's address is checked the same way, even when the MCP server's was fine.
  const calls: string[] = [];
  const send = async (u: URL, o: Exchange): Promise<Received> => {
    calls.push(u.href);
    if (u.host === "mcp.example.com") return reply({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.internal.example"] });
    if (o.allowPrivate) throw new Error("the private-network flag must not be set");
    throw Object.assign(new Error("address is not public"), { code: "EBLOCKED" });
  };
  await assert.rejects(discover("https://mcp.example.com/mcp", { send }), /not on the public internet/);
  assert.deepEqual(calls, ["https://mcp.example.com/.well-known/oauth-protected-resource/mcp", "https://auth.internal.example/.well-known/oauth-authorization-server"]);
});

function reply(body: unknown, status = 200): Received {
  return { status, headers: {}, body: Buffer.from(JSON.stringify(body)), truncated: false };
}

test("endpoints must be whole https addresses with no username, password or fragment, and the server address is checked too", async () => {
  const good = { issuer: "https://auth.example.com", authorization_endpoint: "https://auth.example.com/authorize", token_endpoint: "https://auth.example.com/token", code_challenge_methods_supported: ["S256"] };
  const run = (asm: Record<string, unknown>) =>
    discover("https://mcp.example.com/mcp", {
      send: async (u) =>
        u.host === "mcp.example.com" ? reply({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://auth.example.com"] }) : reply({ ...good, ...asm }),
    });

  assert.equal((await run({})).tokenEndpoint, "https://auth.example.com/token");
  await assert.rejects(run({ token_endpoint: "http://auth.example.com/token" }), /token endpoint must start with https/);
  await assert.rejects(run({ token_endpoint: "https://user:pw@auth.example.com/token" }), /token endpoint must not contain a username or password/);
  await assert.rejects(run({ authorization_endpoint: "https://auth.example.com/authorize#x" }), /authorization endpoint must not contain a fragment/);
  await assert.rejects(run({ authorization_endpoint: "/authorize" }), /authorization endpoint is missing or not a complete address/);
  await assert.rejects(run({ token_endpoint: undefined }), /token endpoint is missing/);
  await assert.rejects(run({ registration_endpoint: "ftp://auth.example.com/register" }), /registration endpoint must start with https/);

  await assert.rejects(discover("ftp://mcp.example.com/mcp"), (e) => e instanceof DiscoveryError && /server address/.test(e.message));
  await assert.rejects(discover("https://user:pw@mcp.example.com/mcp"), /username or password/);
});
