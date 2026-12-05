import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { ClientIdNeeded, createMcpClients } from "../src/mcp/clients.ts";
import type { Discovery } from "../src/mcp/discovery.ts";
import { DiscoveryError } from "../src/mcp/discovery.ts";
import { registerClient } from "../src/mcp/registration.ts";

// Client registration for signing in to a remote MCP server (#270): RFC 7591, or a client id the owner types.

const BOB = "bob" as OwnerId;
const CALLBACK = "https://deorbital.example.com/api/mcp/callback";
const LOCAL = { allowPrivateNetworks: true };

let tmp: string;
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-mcp-reg-"));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  rmSync(tmp, { recursive: true, force: true });
});

type Reply = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> };
/** A real HTTP server on loopback that answers each POST to /register with `next`, and keeps every request body it was sent. */
async function registrar(next: () => Reply) {
  const f = { origin: "", bodies: [] as any[], methods: [] as string[] };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      f.methods.push(`${req.method} ${req.url}`);
      try {
        f.bodies.push(JSON.parse(raw));
      } catch {
        f.bodies.push(raw);
      }
      const r = next();
      res.writeHead(r.status ?? 201, { "content-type": "application/json", ...r.headers }).end(r.raw ?? JSON.stringify(r.body ?? {}));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  f.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return f;
}

const discovery = (registrationEndpoint: string | null, over: Partial<Discovery> = {}): Discovery => ({
  resource: "https://mcp.example.com/mcp",
  issuer: "https://auth.example.com",
  authorizationEndpoint: "https://auth.example.com/authorize",
  tokenEndpoint: "https://auth.example.com/token",
  registrationEndpoint,
  scopes: [],
  ...over,
});

function setup(opts: Partial<Parameters<typeof createMcpClients>[1]> = {}, file = "app.db") {
  const db = openDb(join(tmp, file));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const clients = createMcpClients(db, { redirectUri: CALLBACK, ...LOCAL, ...opts });
  const rows = () => db.prepare("SELECT * FROM mcp_clients").all() as Record<string, unknown>[];
  return { db, clients, rows };
}

test("registration asks for one callback and no secret, and returns the client id, which is kept and reused", async () => {
  const reg = await registrar(() => ({ body: { client_id: "client-abc123", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" } }));
  const { clients, rows } = setup();
  const d = discovery(`${reg.origin}/register`);

  assert.deepEqual(await clients.resolve(LOCAL_OWNER, d), { clientId: "client-abc123", source: "registered", reused: false });
  assert.deepEqual(reg.bodies, [{ client_name: "Deorbital", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }]);
  assert.deepEqual(reg.methods, ["POST /register"]);

  assert.deepEqual(await clients.resolve(LOCAL_OWNER, d), { clientId: "client-abc123", source: "registered", reused: true });
  assert.equal(reg.bodies.length, 1, "the second sign-in did not register again");
  assert.deepEqual(rows().map((r) => [r.owner_id, r.server_url, r.issuer, r.client_id, r.source]), [[LOCAL_OWNER, "https://mcp.example.com/mcp", "https://auth.example.com", "client-abc123", "registered"]]);
});

test("a server that cannot register needs a typed client id, which is kept; with none typed it says so and keeps nothing", async () => {
  const { clients, rows } = setup();
  const d = discovery(null);

  await assert.rejects(clients.resolve(LOCAL_OWNER, d), (e) => e instanceof ClientIdNeeded && /a client id is needed/.test(e.message));
  await assert.rejects(clients.resolve(LOCAL_OWNER, d, ""), ClientIdNeeded);
  assert.deepEqual(rows(), []);

  assert.deepEqual(await clients.resolve(LOCAL_OWNER, d, "typed-id-42"), { clientId: "typed-id-42", source: "typed", reused: false });
  assert.deepEqual(await clients.resolve(LOCAL_OWNER, d), { clientId: "typed-id-42", source: "typed", reused: true }, "later sign-ins reuse it without typing it again");
  assert.deepEqual(await clients.resolve(LOCAL_OWNER, d, "typed-id-43"), { clientId: "typed-id-43", source: "typed", reused: false }, "a newly typed id replaces it");
  assert.equal(rows().length, 1);
});

test("a typed client id wins over registering, and a bad one is refused", async () => {
  const reg = await registrar(() => ({ body: { client_id: "from-server" } }));
  const { clients, rows } = setup();
  const d = discovery(`${reg.origin}/register`);

  assert.equal((await clients.resolve(LOCAL_OWNER, d, "mine")).clientId, "mine");
  assert.equal(reg.bodies.length, 0, "the owner's own id means no registration");

  for (const bad of ["has space", "tab\there", "x".repeat(257), "é"]) {
    await assert.rejects(clients.resolve(BOB, d, bad), /1 to 256 visible characters/, JSON.stringify(bad));
  }
  assert.deepEqual(rows().map((r) => r.owner_id), [LOCAL_OWNER], "nothing was kept for the refused ids");
});

test("a reply that registered another callback, wants a secret, has no usable id, or is not JSON is refused and nothing is kept", async () => {
  const cases: [Reply, RegExp][] = [
    [{ body: { client_id: "c", redirect_uris: ["https://evil.example.com/cb"] } }, /different callback address/],
    [{ body: { client_id: "c", redirect_uris: [CALLBACK, "https://evil.example.com/cb"] } }, /different callback address/],
    [{ body: { client_id: "c", token_endpoint_auth_method: "client_secret_basic" } }, /signs in with a secret/],
    [{ body: {} }, /no usable client id/],
    [{ body: { client_id: "has space" } }, /no usable client id/],
    [{ body: { client_id: 7 } }, /no usable client id/],
    [{ raw: "<html>nope</html>" }, /not a JSON object/],
    [{ raw: "[1]" }, /not a JSON object/],
  ];
  for (const [i, [reply, why]] of cases.entries()) {
    const reg = await registrar(() => reply);
    const { clients, rows } = setup({}, `case-${i}.db`);
    await assert.rejects(clients.resolve(LOCAL_OWNER, discovery(`${reg.origin}/register`)), (e) => e instanceof DiscoveryError && why.test(e.message), JSON.stringify(reply));
    assert.deepEqual(rows(), []);
  }
});

test("a refusal shows the server's reason in plain text, and a client secret in the reply is never kept", async () => {
  const refuse = await registrar(() => ({ status: 400, body: { error: "invalid_redirect_uri", error_description: "that callback is not allowed\u0000\u001b[31m" } }));
  const { clients, rows, db } = setup();
  await assert.rejects(clients.resolve(LOCAL_OWNER, discovery(`${refuse.origin}/register`)), /refused to register Deorbital \(HTTP 400: that callback is not allowed/);
  await assert.rejects(clients.resolve(LOCAL_OWNER, discovery(`${refuse.origin}/register`)), (e) => !/[\u0000\u001b]/.test((e as Error).message));
  assert.deepEqual(rows(), []);

  const secret = "SERVER-ISSUED-CLIENT-SECRET-9f8e7d6c";
  const gave = await registrar(() => ({ body: { client_id: "public-id", client_secret: secret, client_secret_expires_at: 0 } }));
  assert.equal((await clients.resolve(LOCAL_OWNER, discovery(`${gave.origin}/register`, { resource: "https://other.example.com/mcp" }))).clientId, "public-id");
  const dump = JSON.stringify(db.prepare("SELECT * FROM mcp_clients").all());
  assert.ok(!dump.includes(secret), "the secret is not stored");
  assert.deepEqual(db.prepare("SELECT client_secret FROM mcp_clients").all().map((r) => r.client_secret), [null], "a registered client keeps no secret: only one the owner types is kept");
  assert.equal(rows().length, 1);
});

test("a redirect is not followed, an oversized reply and a server that is down are refused, and a loopback address is refused unless allowed", async () => {
  const target = await registrar(() => ({ body: { client_id: "elsewhere" } }));
  const redirecting = await registrar(() => ({ status: 307, headers: { location: `${target.origin}/register` } }));
  await assert.rejects(registerClient(discovery(`${redirecting.origin}/register`), { redirectUri: CALLBACK, ...LOCAL }), /redirect, which is not followed/);
  assert.equal(target.bodies.length, 0, "the redirect target was never asked");

  const big = await registrar(() => ({ raw: JSON.stringify({ client_id: "c", pad: "x".repeat(70 * 1024) }) }));
  await assert.rejects(registerClient(discovery(`${big.origin}/register`), { redirectUri: CALLBACK, ...LOCAL }), /too large/);
  await assert.rejects(registerClient(discovery("http://127.0.0.1:1/register"), { redirectUri: CALLBACK, ...LOCAL }), /could not reach/);

  const private_ = await registrar(() => ({ body: { client_id: "c" } }));
  await assert.rejects(registerClient(discovery(`${private_.origin}/register`), { redirectUri: CALLBACK }), /not on the public internet/);
  assert.equal(private_.bodies.length, 0, "nothing reached the loopback server");
  await assert.rejects(registerClient(discovery(null), { redirectUri: CALLBACK }), /cannot register clients/);
});

test("a kept client id is for one owner, one server, one authorization server and one callback; a change registers again", async () => {
  let n = 0;
  const reg = await registrar(() => ({ body: { client_id: `id-${++n}` } }));
  const { db, clients, rows } = setup();
  const d = discovery(`${reg.origin}/register`);

  assert.equal((await clients.resolve(LOCAL_OWNER, d)).clientId, "id-1");
  assert.equal((await clients.resolve(BOB, d)).clientId, "id-2", "another owner registers their own");
  assert.equal((await clients.resolve(LOCAL_OWNER, discovery(d.registrationEndpoint, { resource: "https://mcp2.example.com/mcp" }))).clientId, "id-3", "another server");
  assert.equal((await clients.resolve(LOCAL_OWNER, discovery(d.registrationEndpoint, { issuer: "https://other-auth.example.com" }))).clientId, "id-4", "the server moved to another authorization server");
  assert.equal(rows().length, 3);

  const moved = createMcpClients(db, { redirectUri: "https://moved.example.com/cb", ...LOCAL });
  assert.equal((await moved.resolve(LOCAL_OWNER, d)).clientId, "id-5", "the callback changed, so the old registration does not apply");

  assert.equal((await clients.resolve(LOCAL_OWNER, d)).reused, false, "the replaced one was for the old callback");
  assert.equal(clients.forget(BOB, d.resource), true);
  assert.equal(clients.forget(BOB, d.resource), false);
});
