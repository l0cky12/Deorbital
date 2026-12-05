import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createAuth } from "../src/auth/auth.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createMcpClients } from "../src/mcp/clients.ts";
import { createSignIn, SignInError } from "../src/mcp/signin.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createMcpTokens } from "../src/vault/mcp-tokens.ts";
import { createAuthApi, SESSION_COOKIE } from "../src/web/auth.ts";
import { createMcpSignInApi } from "../src/web/mcp-sign-in.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";

// Signing in to a remote MCP server (#271): authorization code with PKCE, a one-time state, a resource indicator, and a token
// that is stored only when everything checks out. The servers here are real HTTP servers on loopback.

const BOB = "bob" as OwnerId;
const ACCESS = "FIXTURE-ACCESS-TOKEN-0123456789abcdef";
const REFRESH = "FIXTURE-REFRESH-TOKEN-fedcba9876543210";

let tmp: string;
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-mcp-signin-"));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  rmSync(tmp, { recursive: true, force: true });
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

type Oauth = {
  mcpUrl: string;
  authOrigin: string;
  /** What the token endpoint got: each request's form fields. */
  tokenRequests: Record<string, string>[];
  registrations: unknown[];
  /** What the token endpoint answers next. */
  tokenReply: { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> };
};

/** An MCP server and an authorization server that registers clients and issues tokens, as a fixture. */
async function oauth(opts: { register?: boolean; scopes?: string[] } = {}): Promise<Oauth> {
  const f = { tokenRequests: [] as Record<string, string>[], registrations: [] as unknown[], tokenReply: { body: { access_token: ACCESS, token_type: "Bearer", refresh_token: REFRESH } } as Oauth["tokenReply"] } as Oauth;
  f.authOrigin = await listen((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const json = (status: number, body: unknown, headers: Record<string, string> = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify(body));
      if (req.url === "/.well-known/oauth-authorization-server") {
        return json(200, {
          issuer: f.authOrigin,
          authorization_endpoint: `${f.authOrigin}/authorize`,
          token_endpoint: `${f.authOrigin}/token`,
          ...(opts.register === false ? {} : { registration_endpoint: `${f.authOrigin}/register` }),
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (req.url === "/register") {
        f.registrations.push(JSON.parse(raw));
        return json(201, { client_id: "registered-client-id", redirect_uris: (JSON.parse(raw) as { redirect_uris: string[] }).redirect_uris });
      }
      if (req.url === "/token") {
        f.tokenRequests.push(Object.fromEntries(new URLSearchParams(raw)));
        const r = f.tokenReply;
        return json(r.status ?? 200, r.raw ?? r.body ?? {}, r.headers);
      }
      json(404, {});
    });
  });
  const mcpOrigin = await listen((req, res) => {
    req.resume();
    if (req.url === "/.well-known/oauth-protected-resource/mcp") {
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ resource: `${mcpOrigin}/mcp`, authorization_servers: [f.authOrigin], scopes_supported: opts.scopes ?? ["mcp:tools", "mcp:read"] }));
    }
    res.writeHead(404).end();
  });
  f.mcpUrl = `${mcpOrigin}/mcp`;
  return f;
}

const CALLBACK = "https://deorbital.example.com/api/mcp/sign-in/callback";

function setup(opts: { now?: () => number; ttlMs?: number } = {}) {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const key = loadMasterKey(join(tmp, "vault.key"));
  const tokens = createMcpTokens(db, key);
  const signIn = createSignIn({ tokens, clientsFor: (redirectUri) => createMcpClients(db, { redirectUri, allowPrivateNetworks: true }), allowPrivateNetworks: true, ...opts });
  return { db, tokens, signIn };
}
const S1 = "session-one";
const S2 = "session-two";
const start = (s: ReturnType<typeof setup>, o: Oauth, extra: Record<string, unknown> = {}, owner: OwnerId = LOCAL_OWNER, session = S1) =>
  s.signIn.start(owner, session, { serverUrl: o.mcpUrl, redirectUri: CALLBACK, ...extra });
const stateOf = (authorizationUrl: string) => new URL(authorizationUrl).searchParams.get("state")!;
const stored = (s: ReturnType<typeof setup>, o: Oauth, owner: OwnerId = LOCAL_OWNER) => s.tokens.has(owner, o.mcpUrl);

test("the sign-in sends the browser with PKCE, a state and the resource, and the code is exchanged and the token kept", async () => {
  const o = await oauth();
  const s = setup();
  const { authorizationUrl, clientIdSource } = await start(s, o);
  const url = new URL(authorizationUrl);
  const q = url.searchParams;

  assert.equal(`${url.origin}${url.pathname}`, `${o.authOrigin}/authorize`);
  assert.deepEqual([q.get("response_type"), q.get("client_id"), q.get("redirect_uri"), q.get("code_challenge_method"), q.get("resource"), q.get("scope"), clientIdSource], ["code", "registered-client-id", CALLBACK, "S256", o.mcpUrl, "mcp:tools mcp:read", "registered"]);
  assert.match(q.get("state")!, /^[A-Za-z0-9_-]{43}$/);
  assert.match(q.get("code_challenge")!, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(o.registrations.length, 1);
  assert.equal(stored(s, o), false, "nothing is stored until the browser comes back");

  const done = await s.signIn.finish(LOCAL_OWNER, S1, { code: "the-code", state: stateOf(authorizationUrl) });
  assert.deepEqual(done, { serverUrl: o.mcpUrl });
  assert.equal(s.tokens.useToken(LOCAL_OWNER, o.mcpUrl, (t) => t), ACCESS);
  assert.equal(s.tokens.useRefreshToken(LOCAL_OWNER, o.mcpUrl, (t) => t), REFRESH);

  const req = o.tokenRequests[0]!;
  assert.deepEqual([req.grant_type, req.code, req.redirect_uri, req.client_id, req.resource], ["authorization_code", "the-code", CALLBACK, "registered-client-id", o.mcpUrl]);
  assert.equal(createHash("sha256").update(req.code_verifier!).digest("base64url"), q.get("code_challenge"), "the verifier the server got is the one the challenge was made from");
  assert.ok(!authorizationUrl.includes(req.code_verifier!), "the verifier never went through the browser");
  assert.equal(s.signIn.pendingCount(), 0);
});

test("a wrong, reused, expired or someone else's state stores nothing and never reaches the token endpoint", async () => {
  const o = await oauth();
  let t = 1_000_000;
  const s = setup({ now: () => t, ttlMs: 60_000 });
  const refuse = (owner: OwnerId, session: string, state: string | null | undefined) =>
    assert.rejects(s.signIn.finish(owner, session, { code: "c", state }), (e) => e instanceof SignInError && /not one Deorbital started, or it has expired/.test(e.message));

  const first = stateOf((await start(s, o)).authorizationUrl);
  await refuse(LOCAL_OWNER, S1, "not-a-state");
  await refuse(LOCAL_OWNER, S1, undefined);
  await refuse(LOCAL_OWNER, S1, "");
  await refuse(LOCAL_OWNER, S2, first); // another browser session
  await refuse(BOB, S1, first); // another owner
  assert.equal(stored(s, o), false);
  assert.deepEqual(o.tokenRequests, []);

  // The refused tries did not use the state up: its own session can still finish.
  await s.signIn.finish(LOCAL_OWNER, S1, { code: "c", state: first });
  assert.equal(stored(s, o), true);
  await refuse(LOCAL_OWNER, S1, first); // used once
  assert.equal(o.tokenRequests.length, 1);

  // An old state expires.
  s.tokens.remove(LOCAL_OWNER, o.mcpUrl);
  const old = stateOf((await start(s, o)).authorizationUrl);
  t += 61_000;
  await refuse(LOCAL_OWNER, S1, old);
  assert.deepEqual([stored(s, o), o.tokenRequests.length, s.signIn.pendingCount()], [false, 1, 0]);
});

test("a cancelled or refused sign-in stores nothing and uses the state up", async () => {
  const o = await oauth();
  const s = setup();
  const state = stateOf((await start(s, o)).authorizationUrl);
  await assert.rejects(s.signIn.finish(LOCAL_OWNER, S1, { error: "access_denied", state }), /was cancelled at the server/);
  await assert.rejects(s.signIn.finish(LOCAL_OWNER, S1, { code: "c", state }), /not one Deorbital started/);

  const second = stateOf((await start(s, o)).authorizationUrl);
  await assert.rejects(s.signIn.finish(LOCAL_OWNER, S1, { error: "server_error", error_description: "boom\u0000\u001b[31m", state: second }), (e) => /refused the sign-in \(server_error: boom/.test((e as Error).message) && !/[\u0000\u001b]/.test((e as Error).message));
  const third = stateOf((await start(s, o)).authorizationUrl);
  await assert.rejects(s.signIn.finish(LOCAL_OWNER, S1, { state: third }), /no usable code/);
  assert.deepEqual([stored(s, o), o.tokenRequests], [false, []]);
});

test("a failing token endpoint, and a token reply that cannot be trusted, store nothing", async () => {
  const o = await oauth();
  const s = setup();
  const jwt = (aud: unknown) => `h.${Buffer.from(JSON.stringify({ aud })).toString("base64url")}.s`;
  const cases: [typeof o.tokenReply, RegExp][] = [
    [{ status: 400, body: { error: "invalid_grant", error_description: "that code was used" } }, /HTTP 400: that code was used/],
    [{ status: 500, raw: "oops" }, /HTTP 500/],
    [{ raw: "<html>" }, /not a JSON object/],
    [{ body: {} }, /no usable access token/],
    [{ body: { access_token: "has space", token_type: "Bearer" } }, /no usable access token/],
    [{ body: { access_token: ACCESS, token_type: "mac" } }, /not a bearer token/],
    [{ body: { access_token: ACCESS } }, /not a bearer token/],
    [{ body: { access_token: ACCESS, token_type: "Bearer", refresh_token: "has space" } }, /unusable refresh token/],
    [{ body: { access_token: ACCESS, token_type: "Bearer", resource: "https://other.example.com/mcp" } }, /token for https:\/\/other.example.com\/mcp, not for/],
    [{ body: { access_token: ACCESS, token_type: "Bearer", aud: ["https://other.example.com/mcp"] } }, /token for https:\/\/other.example.com\/mcp/],
    [{ body: { access_token: jwt("https://other.example.com/mcp"), token_type: "Bearer" } }, /token for https:\/\/other.example.com\/mcp/],
    [{ status: 307, headers: { location: "https://elsewhere.example.com/token" }, body: {} }, /redirect, which is not followed/],
  ];
  for (const [reply, why] of cases) {
    o.tokenReply = reply;
    const state = stateOf((await start(s, o)).authorizationUrl);
    await assert.rejects(s.signIn.finish(LOCAL_OWNER, S1, { code: "c", state }), (e) => e instanceof SignInError && why.test(e.message), JSON.stringify(reply));
    assert.equal(stored(s, o), false, "nothing was kept");
  }

  // An audience that names this server, or one that is not an address and cannot be judged, is fine.
  for (const body of [{ access_token: ACCESS, token_type: "bearer", resource: o.mcpUrl }, { access_token: jwt(["mcp-api", o.mcpUrl]), token_type: "Bearer" }, { access_token: jwt("mcp-api"), token_type: "Bearer" }]) {
    o.tokenReply = { body };
    s.tokens.remove(LOCAL_OWNER, o.mcpUrl);
    await s.signIn.finish(LOCAL_OWNER, S1, { code: "c", state: stateOf((await start(s, o)).authorizationUrl) });
    assert.equal(stored(s, o), true);
  }
});

test("scopes: the server's list by default, a subset on request, and one it does not offer is refused", async () => {
  const o = await oauth();
  const s = setup();
  assert.equal(new URL((await start(s, o)).authorizationUrl).searchParams.get("scope"), "mcp:tools mcp:read");
  assert.equal(new URL((await start(s, o, { scopes: ["mcp:read"] })).authorizationUrl).searchParams.get("scope"), "mcp:read");
  assert.equal(new URL((await start(s, o, { scopes: [] })).authorizationUrl).searchParams.has("scope"), false);
  await assert.rejects(start(s, o, { scopes: ["mcp:admin"] }), /does not offer the scope "mcp:admin"/);

  const none = await oauth({ scopes: [] });
  assert.equal(new URL((await start(s, none)).authorizationUrl).searchParams.has("scope"), false, "no scopes offered, none asked for");
});

test("a server that cannot register needs a client id, and a typed one signs in; a bad server address is refused", async () => {
  const o = await oauth({ register: false });
  const s = setup();
  await assert.rejects(start(s, o), /a client id is needed/);
  const typed = await start(s, o, { clientId: "my-typed-id" });
  assert.deepEqual([new URL(typed.authorizationUrl).searchParams.get("client_id"), typed.clientIdSource], ["my-typed-id", "typed"]);
  await s.signIn.finish(LOCAL_OWNER, S1, { code: "c", state: stateOf(typed.authorizationUrl) });
  assert.equal(o.tokenRequests[0]!.client_id, "my-typed-id");

  await assert.rejects(s.signIn.start(LOCAL_OWNER, S1, { serverUrl: "ftp://x.example.com/mcp", redirectUri: CALLBACK }), SignInError);
  await assert.rejects(s.signIn.start(LOCAL_OWNER, S1, { serverUrl: "https://u:p@x.example.com/mcp", redirectUri: CALLBACK }), /username or password/);
});

test("pending sign-ins are capped per owner, and the oldest goes first", async () => {
  const o = await oauth();
  const s = setup();
  const small = createSignIn({ tokens: s.tokens, clientsFor: (r) => createMcpClients(s.db, { redirectUri: r, allowPrivateNetworks: true }), allowPrivateNetworks: true, maxPendingPerOwner: 2 });
  const a = stateOf((await small.start(LOCAL_OWNER, S1, { serverUrl: o.mcpUrl, redirectUri: CALLBACK })).authorizationUrl);
  const b = stateOf((await small.start(LOCAL_OWNER, S1, { serverUrl: o.mcpUrl, redirectUri: CALLBACK })).authorizationUrl);
  const c = stateOf((await small.start(LOCAL_OWNER, S1, { serverUrl: o.mcpUrl, redirectUri: CALLBACK })).authorizationUrl);
  assert.equal(small.pendingCount(), 2);
  await assert.rejects(small.finish(LOCAL_OWNER, S1, { code: "c", state: a }), /not one Deorbital started/);
  await small.finish(LOCAL_OWNER, S1, { code: "c", state: c });
  assert.deepEqual(await small.finish(LOCAL_OWNER, S1, { code: "c", state: b }), { serverUrl: o.mcpUrl }, "the newer one that was kept still works");
});

// ---- over HTTP, with real sign-in required ------------------------------------------------------------------------

async function web(publicUrl?: string) {
  const o = await oauth();
  const s = setup();
  const auth = createAuth(s.db, { required: true });
  const password = "correct horse battery staple";
  const one = (await auth.createFirstPassword(LOCAL_OWNER, password))!;
  const two = (await auth.signIn(LOCAL_OWNER, password))!;
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: createAuthApi({ auth, owner: LOCAL_OWNER }),
    mcpSignIn: createMcpSignInApi({ signIn: s.signIn, publicUrl }),
    assets: {},
    allowedHosts: ["127.0.0.1"],
  } as unknown as WebDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, cookie: string | undefined, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method,
      redirect: "manual",
      headers: { ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: text.startsWith("{") ? JSON.parse(text) : undefined, type: res.headers.get("content-type") ?? "", location: res.headers.get("location") };
  };
  /** How the session's last sign-in ended, as Settings reads it after the callback sends the browser back. */
  const result = async (cookie: string) => (await call("GET", "/api/mcp/sign-in/result", cookie)).json.result;
  return { o, s, base, one, two, call, result };
}

test("over HTTP: only the signed-in owner can start or finish, and the whole flow stores the token", async (t) => {
  const logged: string[] = [];
  for (const k of ["log", "info", "warn", "error"] as const) t.mock.method(console, k, (...a: unknown[]) => void logged.push(a.map(String).join(" ")));
  const w = await web();
  // No session, no sign-in. A bot or a woken run has none.
  assert.equal((await w.call("POST", "/api/mcp/sign-in", undefined, { serverUrl: w.o.mcpUrl })).status, 401);
  assert.equal((await w.call("GET", "/api/mcp/sign-in/callback?code=c&state=x", undefined)).status, 401);
  assert.equal((await w.call("POST", "/api/mcp/sign-in", "0".repeat(64), { serverUrl: w.o.mcpUrl })).status, 401, "a made-up session");
  // A woken run's signed headers are no session either: only the wake route reads them.
  const wakeHeaders = { "x-deorbital-timestamp": String(Math.floor(Date.now() / 1000)), "x-deorbital-signature": "0".repeat(64) };
  assert.equal((await w.call("POST", "/api/mcp/sign-in", undefined, { serverUrl: w.o.mcpUrl }, wakeHeaders)).status, 401, "a wake's identity");
  assert.equal((await w.call("GET", "/api/mcp/sign-in/callback?code=c&state=x", undefined, undefined, wakeHeaders)).status, 401, "a wake's identity");
  assert.equal((await w.call("POST", "/api/mcp/sign-in", w.one, { serverUrl: w.o.mcpUrl }, { origin: "https://evil.example.com" })).status, 403, "another site's page cannot start one");
  assert.deepEqual(w.o.registrations, [], "none of that reached the authorization server");

  const started = await w.call("POST", "/api/mcp/sign-in", w.one, { serverUrl: w.o.mcpUrl });
  assert.equal(started.status, 200);
  assert.equal(new URL(started.json.authorizationUrl).searchParams.get("redirect_uri"), `${w.base}/api/mcp/sign-in/callback`, "the callback is the address the browser used");
  const state = stateOf(started.json.authorizationUrl);

  // The same owner's other session cannot finish it, and that does not cancel it.
  const other = await w.call("GET", `/api/mcp/sign-in/callback?code=c&state=${state}`, w.two);
  assert.deepEqual([other.status, other.location], [303, "/settings?back=1#/settings/servers"], "the browser goes back to Settings either way");
  assert.match((await w.result(w.two)).message, /not one Deorbital started/);
  assert.equal(w.s.tokens.has(LOCAL_OWNER, w.o.mcpUrl), false);

  const done = await w.call("GET", `/api/mcp/sign-in/callback?code=the-code&state=${state}`, w.one);
  assert.deepEqual([done.status, done.location], [303, "/settings?back=1#/settings/servers"]);
  const said = await w.result(w.one);
  assert.deepEqual(said, { ok: true, message: `Signed in to ${w.o.mcpUrl}.`, serverUrl: w.o.mcpUrl });
  assert.equal(await w.result(w.one), null, "it is said once");
  assert.equal(w.s.tokens.useToken(LOCAL_OWNER, w.o.mcpUrl, (t) => t), ACCESS);
  assert.ok(![done.text, done.location, started.text, JSON.stringify(said)].some((t) => t?.includes(ACCESS) || t?.includes(REFRESH)), "no answer ever carries the token");
  assert.ok(!logged.some((line) => line.includes(ACCESS) || line.includes(REFRESH)), "and no log line does");
});

test("over HTTP: a failed sign-in says why to Settings, with the server's words kept out of the address, and bad requests are 400", async () => {
  const w = await web();
  const state = stateOf((await w.call("POST", "/api/mcp/sign-in", w.one, { serverUrl: w.o.mcpUrl })).json.authorizationUrl);
  const failed = await w.call("GET", `/api/mcp/sign-in/callback?error=server_error&error_description=${encodeURIComponent("<script>alert(1)</script>")}&state=${state}`, w.one);
  assert.deepEqual([failed.status, failed.location, failed.text], [303, "/settings?back=1#/settings/servers", ""], "the server's words are not in the answer or the address");
  assert.deepEqual(await w.result(w.one), { ok: false, message: "the server refused the sign-in (server_error: <script>alert(1)</script>)", serverUrl: w.o.mcpUrl });
  assert.equal(w.s.tokens.has(LOCAL_OWNER, w.o.mcpUrl), false);

  for (const body of [undefined, {}, { serverUrl: 7 }, { serverUrl: w.o.mcpUrl, clientId: 7 }, { serverUrl: w.o.mcpUrl, scopes: "all" }, { serverUrl: w.o.mcpUrl, scopes: ["mcp:admin"] }, { serverUrl: "ftp://x.example.com" }]) {
    assert.equal((await w.call("POST", "/api/mcp/sign-in", w.one, body ?? "nope")).status, 400, JSON.stringify(body));
  }
});

test("over HTTP: a server with no registration answers client-id-needed, and DEORBITAL_PUBLIC_URL names the callback", async () => {
  const w = await web("https://deorbital.example.com:8443/ignored/path");
  const started = await w.call("POST", "/api/mcp/sign-in", w.one, { serverUrl: w.o.mcpUrl });
  assert.equal(new URL(started.json.authorizationUrl).searchParams.get("redirect_uri"), "https://deorbital.example.com:8443/api/mcp/sign-in/callback");

  const none = await oauth({ register: false });
  const needed = await w.call("POST", "/api/mcp/sign-in", w.one, { serverUrl: none.mcpUrl });
  assert.deepEqual([needed.status, needed.json.code], [400, "client-id-needed"]);
  assert.equal((await w.call("POST", "/api/mcp/sign-in", w.one, { serverUrl: none.mcpUrl, clientId: "typed" })).status, 200);
});
