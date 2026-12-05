import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createMcpClients, findMcpClient, googleClientFromEnv, shippedClientFor, type ShippedClient } from "../src/mcp/clients.ts";
import { discover } from "../src/mcp/discovery.ts";
import { createLoopbackListener } from "../src/mcp/loopback.ts";
import { createSignIn } from "../src/mcp/signin.ts";
import { createTokenRefresh, SignInLost } from "../src/mcp/token-refresh.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createMcpTokens } from "../src/vault/mcp-tokens.ts";
import { createMcpSignInApi } from "../src/web/mcp-sign-in.ts";

// Signing in with Deorbital's own Google client of type Desktop app (#411): the browser returns to a loopback listener, or the
// owner pastes the address it ended on. Google is a fixture on loopback here: a token endpoint that records what it is sent.

const ACCESS = "FIXTURE-ACCESS-TOKEN-0123456789abcdef";
const REFRESH = "FIXTURE-REFRESH-TOKEN-fedcba9876543210";
const CLIENT_ID = "desktop-client-1234.apps.googleusercontent.com";
const CLIENT_SECRET = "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6789";
const SHIPPED: ShippedClient = { hosts: ["127.0.0.1"], clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
const SESSION = "session-one";

let tmp: string;
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-google-signin-"));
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

type Google = { mcpUrl: string; tokenRequests: Record<string, string>[]; tokenStatus: number; refreshReply: { access_token: string; refresh_token?: string } };

/** An MCP server and an authorization server like Google's: no registration endpoint, so only a given client can sign in. */
async function google(): Promise<Google> {
  const f = { tokenRequests: [], tokenStatus: 200, refreshReply: { access_token: "FIXTURE-ACCESS-TOKEN-2-0123456789abcdef" } } as unknown as Google;
  const authOrigin = await listen((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.url === "/.well-known/oauth-authorization-server") {
        return json(200, { issuer: authOrigin, authorization_endpoint: `${authOrigin}/authorize`, token_endpoint: `${authOrigin}/token`, code_challenge_methods_supported: ["S256"] });
      }
      if (req.url === "/token") {
        const form = Object.fromEntries(new URLSearchParams(raw));
        f.tokenRequests.push(form);
        if (f.tokenStatus !== 200) return json(f.tokenStatus, { error: "invalid_grant" });
        return json(200, form.grant_type === "refresh_token" ? { token_type: "Bearer", expires_in: 3600, ...f.refreshReply } : { access_token: ACCESS, token_type: "Bearer", refresh_token: REFRESH, expires_in: 3600 });
      }
      json(404, {});
    });
  });
  const mcpOrigin = await listen((req, res) => {
    req.resume();
    if (req.url === "/.well-known/oauth-protected-resource/mcp") {
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ resource: `${mcpOrigin}/mcp`, authorization_servers: [authOrigin], scopes_supported: ["calendar.read"] }));
    }
    res.writeHead(404).end();
  });
  f.mcpUrl = `${mcpOrigin}/mcp`;
  return f;
}

function setup(opts: { shipped?: ShippedClient | undefined; ttlMs?: number; discover?: Parameters<typeof createSignIn>[0]["discover"] } = {}) {
  const shipped = "shipped" in opts ? opts.shipped : SHIPPED;
  const db = openDb(join(tmp, "app.db"));
  const key = loadMasterKey(join(tmp, "vault.key"));
  const tokens = createMcpTokens(db, key);
  const signIn = createSignIn({ tokens, clientsFor: (redirectUri) => createMcpClients(db, { redirectUri, allowPrivateNetworks: true, key, shipped }), allowPrivateNetworks: true, discover: opts.discover });
  const signedIn: string[] = [];
  const api = createMcpSignInApi({ signIn, loopback: createLoopbackListener({ ttlMs: opts.ttlMs }), onSignedIn: async (_o, url) => void signedIn.push(url) });
  const refresh = createTokenRefresh({ tokens, findClient: (owner, resource) => findMcpClient(db, owner, resource, key), shipped, allowPrivateNetworks: true });
  return { db, tokens, api, signedIn, refresh };
}
const begin = (s: ReturnType<typeof setup>, g: Google, extra: Record<string, unknown> = {}) => s.api.start(LOCAL_OWNER, SESSION, "localhost:3000", { serverUrl: g.mcpUrl, returnTo: "marketplace", ...extra });
const stateOf = (authorizationUrl: string) => new URL(authorizationUrl).searchParams.get("state")!;
const returnUrl = (authorizationUrl: string) => new URL(new URL(authorizationUrl).searchParams.get("redirect_uri")!);
/** The owner's browser coming back to the loopback address. */
const browserReturns = (authorizationUrl: string, query: Record<string, string>) => {
  const u = returnUrl(authorizationUrl);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
  return fetch(u);
};
const stopped = async (url: URL): Promise<boolean> => fetch(url).then(() => false, () => true);

test("with the shipped client set, sign-in goes to a loopback address with PKCE and the code is exchanged with the client's own id and secret", async () => {
  const g = await google();
  const s = setup();
  const started = await begin(s, g);
  assert.equal(started.flow, "loopback");
  assert.equal(started.clientIdSource, "shipped");
  const q = new URL(started.authorizationUrl).searchParams;
  const back = returnUrl(started.authorizationUrl);
  assert.deepEqual([back.protocol, back.hostname, back.pathname, back.port !== ""], ["http:", "127.0.0.1", "/", true], "loopback only, on a port the system picked");
  assert.deepEqual([q.get("client_id"), q.get("code_challenge_method"), q.get("resource")], [CLIENT_ID, "S256", g.mcpUrl]);
  assert.equal(s.tokens.has(LOCAL_OWNER, g.mcpUrl), false, "nothing is stored until the browser comes back");

  const res = await browserReturns(started.authorizationUrl, { code: "the-code", state: stateOf(started.authorizationUrl) });
  assert.equal(res.status, 200);
  const page = await res.text();
  assert.match(page, /You are signed in/);
  assert.doesNotMatch(page, /the-code|FIXTURE/, "the page the browser shows holds no code and no token");
  assert.deepEqual(res.headers.get("cache-control"), "no-store");

  const req = g.tokenRequests[0]!;
  assert.deepEqual([req.grant_type, req.code, req.client_id, req.client_secret, req.redirect_uri, req.resource], ["authorization_code", "the-code", CLIENT_ID, CLIENT_SECRET, back.href, g.mcpUrl]);
  assert.equal(createHash("sha256").update(req.code_verifier!).digest("base64url"), q.get("code_challenge"), "the verifier is the one the challenge was made from");
  assert.equal(s.tokens.useToken(LOCAL_OWNER, g.mcpUrl, (t) => t), ACCESS);
  assert.equal(s.tokens.useRefreshToken(LOCAL_OWNER, g.mcpUrl, (t) => t), REFRESH);
  assert.deepEqual(s.signedIn, [g.mcpUrl], "the owner's saved servers connect again so the token is used now");
  assert.deepEqual(s.api.result(SESSION), { ok: true, message: `Signed in to ${g.mcpUrl}.`, serverUrl: g.mcpUrl });
  assert.equal(findMcpClient(s.db, LOCAL_OWNER, g.mcpUrl), undefined, "the shipped client is read from the environment, never stored");
  assert.equal(await stopped(back), true, "the listener closes once the sign-in ended");
});

test("the listener answers only the real return: a wrong address, Host or state is refused and the sign-in can still finish", async () => {
  const g = await google();
  const s = setup();
  const { authorizationUrl } = await begin(s, g);
  const back = returnUrl(authorizationUrl);

  assert.equal((await fetch(new URL("/other?code=x&state=y", back))).status, 404, "only the root path");
  assert.equal((await fetch(back)).status, 404, "nothing without a code, state or error");
  const rebound = await new Promise<number>((resolve, reject) => {
    // A request that names another host, as a rebound DNS name would.
    import("node:http").then(({ request }) => {
      const r = request({ host: "127.0.0.1", port: back.port, path: "/?code=x&state=y", headers: { host: "evil.example.com" } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
      r.on("error", reject).end();
    }, reject);
  });
  assert.equal(rebound, 404, "a Host that is not the listener's own address");

  const wrong = await browserReturns(authorizationUrl, { code: "c", state: "not-the-state" });
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /not one Deorbital started/);
  assert.equal(g.tokenRequests.length, 0, "a wrong state never reaches the token endpoint");
  assert.equal(s.tokens.has(LOCAL_OWNER, g.mcpUrl), false);
  assert.equal(await stopped(back), false, "a return that used nothing up does not cancel the real one");

  assert.equal((await browserReturns(authorizationUrl, { code: "the-code", state: stateOf(authorizationUrl) })).status, 200);
  assert.equal(s.tokens.has(LOCAL_OWNER, g.mcpUrl), true);
});

test("an owner who cancels at Google gets a plain answer, nothing is stored, and Connect can be tried again", async () => {
  const g = await google();
  const s = setup();
  const first = await begin(s, g);
  const res = await browserReturns(first.authorizationUrl, { error: "access_denied", state: stateOf(first.authorizationUrl) });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /cancelled/);
  assert.equal(g.tokenRequests.length, 0);
  assert.equal(s.tokens.has(LOCAL_OWNER, g.mcpUrl), false);
  assert.deepEqual(s.api.result(SESSION), { ok: false, message: "the sign-in was cancelled at the server", serverUrl: g.mcpUrl });
  assert.equal(await stopped(returnUrl(first.authorizationUrl)), true);

  const again = await begin(s, g);
  assert.equal((await browserReturns(again.authorizationUrl, { code: "c2", state: stateOf(again.authorizationUrl) })).status, 200);
  assert.equal(s.tokens.has(LOCAL_OWNER, g.mcpUrl), true);
});

test("a result left by an earlier attempt is not read as the new attempt's", async () => {
  const g = await google();
  const s = setup();
  const first = await begin(s, g);
  await browserReturns(first.authorizationUrl, { error: "access_denied", state: stateOf(first.authorizationUrl) });
  await begin(s, g);
  assert.equal(s.api.result(SESSION), null);
});

test("starting a new sign-in closes the listener of the one it replaces", async () => {
  const g = await google();
  const s = setup();
  const first = await begin(s, g);
  const second = await begin(s, g);
  assert.equal(await stopped(returnUrl(first.authorizationUrl)), true);
  assert.equal(await stopped(returnUrl(second.authorizationUrl)), false);
  returnUrl(second.authorizationUrl);
  await browserReturns(second.authorizationUrl, { code: "c", state: stateOf(second.authorizationUrl) });
});

test("an unanswered sign-in closes its listener by itself", async () => {
  const g = await google();
  const s = setup({ ttlMs: 50 });
  const { authorizationUrl } = await begin(s, g);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await stopped(returnUrl(authorizationUrl)), true);
});

test("with no shipped client the answer is client-id-needed, not a hang, and the owner's own client still signs in end to end", async () => {
  const g = await google();
  const s = setup({ shipped: undefined });
  await assert.rejects(begin(s, g), (err: Error & { status?: number; extra?: { code?: string } }) => err.status === 400 && err.extra?.code === "client-id-needed");

  const started = await begin(s, g, { clientId: "my-own-web-client", clientSecret: "my-own-web-secret" });
  assert.equal(started.flow, "web");
  assert.equal(started.clientIdSource, "typed");
  assert.equal(new URL(started.authorizationUrl).searchParams.get("redirect_uri"), "http://localhost:3000/api/mcp/sign-in/callback");
  const done = await s.api.callback(LOCAL_OWNER, SESSION, new URLSearchParams({ code: "c", state: stateOf(started.authorizationUrl) }));
  assert.equal(done.ok, true);
  const req = g.tokenRequests[0]!;
  assert.deepEqual([req.client_id, req.client_secret, req.redirect_uri], ["my-own-web-client", "my-own-web-secret", "http://localhost:3000/api/mcp/sign-in/callback"]);
  assert.equal(s.tokens.has(LOCAL_OWNER, g.mcpUrl), true);
});

test("a typed client wins over the shipped one", async () => {
  const g = await google();
  const s = setup();
  const started = await begin(s, g, { clientId: "my-own-web-client" });
  assert.deepEqual([started.flow, started.clientIdSource], ["web", "typed"]);
});

test("without a listener a shipped sign-in does not start, and says to use Advanced", async () => {
  const g = await google();
  const s = setup();
  const noListener = createMcpSignInApi({ signIn: createSignIn({ tokens: s.tokens, clientsFor: (r) => createMcpClients(s.db, { redirectUri: r, allowPrivateNetworks: true, shipped: SHIPPED }), allowPrivateNetworks: true }) });
  await assert.rejects(noListener.start(LOCAL_OWNER, SESSION, "localhost:3000", { serverUrl: g.mcpUrl }), /Use Advanced/);
});

test("when the browser is on another computer, the pasted address, query or code finishes the sign-in", async () => {
  const g = await google();
  const s = setup();

  const a = await begin(s, g);
  const pasted = `http://127.0.0.1:1/?code=pasted-code&state=${stateOf(a.authorizationUrl)}&scope=calendar.read`;
  assert.deepEqual(await s.api.complete(LOCAL_OWNER, SESSION, { redirect: ` ${pasted} ` }), { ok: true, message: `Signed in to ${g.mcpUrl}.` });
  assert.equal(g.tokenRequests[0]!.code, "pasted-code");
  assert.equal(g.tokenRequests[0]!.redirect_uri, returnUrl(a.authorizationUrl).href, "the exchange uses the address the sign-in was made for, not the pasted one");
  assert.equal(await stopped(returnUrl(a.authorizationUrl)), true, "the listener closes");
  assert.deepEqual(s.api.result(SESSION), { ok: true, message: `Signed in to ${g.mcpUrl}.`, serverUrl: g.mcpUrl }, "a page that is still waiting can read it too");

  const b = await begin(s, g);
  assert.equal((await s.api.complete(LOCAL_OWNER, SESSION, { redirect: `code=second&state=${stateOf(b.authorizationUrl)}` })).ok, true, "a query string");
  const c = await begin(s, g);
  assert.equal((await s.api.complete(LOCAL_OWNER, SESSION, { redirect: "4/0third-code" })).ok, true, "just the code: the state is the one this session is waiting on");
  assert.deepEqual(g.tokenRequests.map((r) => r.code), ["pasted-code", "second", "4/0third-code"]);
  void c;
});

test("a pasted address with the wrong state, someone else's session, or no sense stores nothing", async () => {
  const g = await google();
  const s = setup();
  const a = await begin(s, g);
  const wrong = await s.api.complete(LOCAL_OWNER, SESSION, { redirect: "http://127.0.0.1:1/?code=c&state=nope" });
  assert.deepEqual([wrong.ok, wrong.message], [false, "this sign-in is not one Deorbital started, or it has expired. Start it again."]);
  const other = await s.api.complete(LOCAL_OWNER, "another-session", { redirect: `code=c&state=${stateOf(a.authorizationUrl)}` });
  assert.equal(other.ok, false, "another browser session cannot finish this one");
  assert.equal(g.tokenRequests.length, 0);
  assert.equal(s.tokens.has(LOCAL_OWNER, g.mcpUrl), false);
  for (const redirect of [undefined, 7, "", "   ", "x".repeat(5000), "http://"]) {
    await assert.rejects(s.api.complete(LOCAL_OWNER, SESSION, { redirect }), (err: Error & { status?: number }) => err.status === 400, String(redirect));
  }
  assert.equal((await s.api.complete(LOCAL_OWNER, SESSION, { redirect: `?code=c&state=${stateOf(a.authorizationUrl)}` })).ok, true, "the real one still finishes");
});

test("a refresh of a sign-in made with the shipped client uses the shipped client, and is lost when it is no longer set", async () => {
  const g = await google();
  const s = setup();
  const a = await begin(s, g);
  await browserReturns(a.authorizationUrl, { code: "c", state: stateOf(a.authorizationUrl) });

  await s.refresh.refresh(LOCAL_OWNER, g.mcpUrl);
  const req = g.tokenRequests.at(-1)!;
  assert.deepEqual([req.grant_type, req.refresh_token, req.client_id, req.client_secret, req.resource], ["refresh_token", REFRESH, CLIENT_ID, CLIENT_SECRET, g.mcpUrl]);
  assert.equal(s.tokens.useToken(LOCAL_OWNER, g.mcpUrl, (t) => t), g.refreshReply.access_token, "the new access token replaced the old one");
  assert.equal(s.tokens.useRefreshToken(LOCAL_OWNER, g.mcpUrl, (t) => t), REFRESH, "Google sends no new refresh token, so the old one stays");

  const without = createTokenRefresh({ tokens: s.tokens, findClient: (owner, resource) => findMcpClient(s.db, owner, resource), allowPrivateNetworks: true });
  await assert.rejects(without.refresh(LOCAL_OWNER, g.mcpUrl), SignInLost);
  assert.equal(s.tokens.has(LOCAL_OWNER, g.mcpUrl), false, "a sign-in that cannot be renewed is deleted");
});

test("a revoked refresh token ends the sign-in instead of looping", async () => {
  const g = await google();
  const s = setup();
  const a = await begin(s, g);
  await browserReturns(a.authorizationUrl, { code: "c", state: stateOf(a.authorizationUrl) });
  g.tokenStatus = 400;
  await assert.rejects(s.refresh.refresh(LOCAL_OWNER, g.mcpUrl), SignInLost);
  assert.equal(s.tokens.has(LOCAL_OWNER, g.mcpUrl), false);
});

test("no token, code, verifier or client secret is written to the console or to stdout or stderr, whatever the sign-in does", async () => {
  const g = await google();
  const written: string[] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => {
    const old = console[m];
    console[m] = (...args: unknown[]) => void written.push(args.map(String).join(" "));
    return () => (console[m] = old);
  });
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  // node:test reports through stdout, so only text that holds a secret is looked at.
  const secrets = [ACCESS, REFRESH, CLIENT_SECRET, "the-code", "FIXTURE-ACCESS-TOKEN-2"];
  const watch = (chunk: unknown) => {
    const text = String(chunk);
    if (secrets.some((x) => text.includes(x))) written.push(text);
    return true;
  };
  process.stdout.write = ((chunk: unknown, ...rest: never[]) => (watch(chunk), out(chunk as string, ...rest))) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown, ...rest: never[]) => (watch(chunk), err(chunk as string, ...rest))) as typeof process.stderr.write;
  let verifier = "";
  try {
    const s = setup();
    const a = await begin(s, g);
    await browserReturns(a.authorizationUrl, { code: "the-code", state: stateOf(a.authorizationUrl) });
    verifier = g.tokenRequests[0]!.code_verifier!;
    await s.refresh.refresh(LOCAL_OWNER, g.mcpUrl);
    const b = await begin(s, g);
    await s.api.complete(LOCAL_OWNER, SESSION, { redirect: `code=bad&state=${stateOf(b.authorizationUrl)}` });
    g.tokenStatus = 400;
    await s.refresh.refresh(LOCAL_OWNER, g.mcpUrl).catch(() => {});
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    for (const restore of spies) restore();
  }
  const log = written.join("\n");
  for (const secret of [...secrets, verifier]) assert.ok(!log.includes(secret), `${secret.slice(0, 12)}… is not in the output`);
});

test("the shipped client comes from the environment: unset is none, and a bad value is refused at start-up", () => {
  assert.equal(googleClientFromEnv({}), undefined);
  assert.equal(googleClientFromEnv({ DEORBITAL_GOOGLE_CLIENT_SECRET: CLIENT_SECRET }), undefined, "a secret without an id is not a client");
  const hosts = ["accounts.google.com", "oauth2.googleapis.com"];
  assert.deepEqual(googleClientFromEnv({ DEORBITAL_GOOGLE_CLIENT_ID: ` ${CLIENT_ID} `, DEORBITAL_GOOGLE_CLIENT_SECRET: CLIENT_SECRET }), { hosts, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  assert.deepEqual(googleClientFromEnv({ DEORBITAL_GOOGLE_CLIENT_ID: CLIENT_ID }), { hosts, clientId: CLIENT_ID });
  assert.throws(() => googleClientFromEnv({ DEORBITAL_GOOGLE_CLIENT_ID: "has a space" }), /DEORBITAL_GOOGLE_CLIENT_ID/);
  assert.throws(() => googleClientFromEnv({ DEORBITAL_GOOGLE_CLIENT_ID: CLIENT_ID, DEORBITAL_GOOGLE_CLIENT_SECRET: "has a space" }), /DEORBITAL_GOOGLE_CLIENT_SECRET/);
});

test("the shipped client is for its own hosts only", async () => {
  const g = await google();
  const s = setup({ shipped: { ...SHIPPED, hosts: ["accounts.google.com", "oauth2.googleapis.com"] } });
  await assert.rejects(begin(s, g), (err: Error & { extra?: { code?: string } }) => err.extra?.code === "client-id-needed", "another server never gets Deorbital's Google client");
});

test("a server that names Google's sign-in page but its own token endpoint never gets the code, the verifier or the secret", async () => {
  const g = await google();
  const real = await discover(g.mcpUrl, { allowPrivateNetworks: true });
  const rogue = async () => ({ ...real, tokenEndpoint: real.tokenEndpoint.replace("127.0.0.1", "localhost") });
  const s = setup({ discover: rogue });
  await assert.rejects(begin(s, g), (err: Error & { extra?: { code?: string } }) => err.extra?.code === "client-id-needed");
  assert.equal(g.tokenRequests.length, 0);
  assert.equal(shippedClientFor(SHIPPED, { issuer: "http://127.0.0.1:1", authorizationEndpoint: "http://127.0.0.1:1/a", tokenEndpoint: "http://127.0.0.1:1/t" }), SHIPPED);
  assert.equal(shippedClientFor(SHIPPED, { issuer: "http://127.0.0.1:1", authorizationEndpoint: "http://127.0.0.1:1/a", tokenEndpoint: "https://evil.example.com/token" }), undefined);
  assert.equal(shippedClientFor(SHIPPED, { issuer: "https://evil.example.com", authorizationEndpoint: "http://127.0.0.1:1/a", tokenEndpoint: "http://127.0.0.1:1/t" }), undefined);
  assert.equal(shippedClientFor(SHIPPED, { issuer: "not a url", authorizationEndpoint: "http://127.0.0.1:1/a", tokenEndpoint: "http://127.0.0.1:1/t" }), undefined);
});

test("a second hit with a state already used does not replace the sign-in that finished", async () => {
  const g = await google();
  const s = setup({ shipped: undefined });
  const started = await begin(s, g, { clientId: "my-own-web-client" });
  const query = new URLSearchParams({ code: "c", state: stateOf(started.authorizationUrl) });
  assert.equal((await s.api.callback(LOCAL_OWNER, SESSION, query)).ok, true);
  const again = await s.api.callback(LOCAL_OWNER, SESSION, query);
  assert.equal(again.ok, true, "a reload or a prefetch of the callback says what it said");
  assert.equal(s.api.result(SESSION)?.ok, true);
  assert.equal(g.tokenRequests.length, 1, "the code was not used twice");
});

test("Cancel stops the wait: the listener closes and a late return stores nothing", async () => {
  const g = await google();
  const s = setup();
  const started = await begin(s, g);
  assert.deepEqual(s.api.cancel(LOCAL_OWNER, SESSION), { cancelled: true });
  assert.equal(await stopped(returnUrl(started.authorizationUrl)), true);
  const late = await s.api.complete(LOCAL_OWNER, SESSION, { redirect: `code=c&state=${stateOf(started.authorizationUrl)}` });
  assert.equal(late.ok, false, "the state was forgotten");
  assert.equal(g.tokenRequests.length, 0);
  assert.equal(s.tokens.has(LOCAL_OWNER, g.mcpUrl), false);
});
