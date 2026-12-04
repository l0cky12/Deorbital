import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { findMcpClient, forgetMcpClient } from "../src/mcp/clients.ts";
import { SignInRequired } from "../src/mcp/http.ts";
import { startMcp, type McpRuntime } from "../src/mcp/mcp.ts";
import { createMcpServers, restoreMcpServers } from "../src/mcp/servers.ts";
import { createTokenRefresh, LOST_MESSAGE, RenewFailed, SignInLost } from "../src/mcp/token-refresh.ts";
import { createTokenRequests } from "../src/mcp/token-request.ts";
import type { Exchange, Received } from "../src/tools/public-net.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createMcpTokens, tokenUrl } from "../src/vault/mcp-tokens.ts";
import { createMcpServersApi } from "../src/web/mcp-servers.ts";
import { CLIENT_ID, startOAuthFixture, type OAuthFixture, type OAuthFixtureOptions } from "./fixtures/mcp-oauth-server.ts";

// #208: a stored sign-in token is used, renewed and lost. Every server here is a fixture on 127.0.0.1; nothing leaves the machine.

let tmp: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-mcp-token-use-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

async function fixture(opts?: OAuthFixtureOptions): Promise<OAuthFixture> {
  const f = await startOAuthFixture(opts);
  closers.push(() => f.close());
  return f;
}

/** The app's pieces as main.ts wires them: the token store, refresh, the token-adding send, and the MCP runtime. */
async function app() {
  const db = openDb(join(tmp, "app.db"));
  const key = loadMasterKey(join(tmp, "vault.key"));
  const tokens = createMcpTokens(db, key);
  const refresh = createTokenRefresh({ tokens, findClient: (owner, resource) => findMcpClient(db, owner, resource), allowPrivateNetworks: true });
  const requests = createTokenRequests(tokens, undefined, refresh.refresh);
  const errors: string[] = [];
  const mcp = await startMcp([], { allowPrivateNetworks: true, signIn: requests, onError: (s, m) => errors.push(`${s}: ${m}`) });
  closers.push(() => mcp.close());
  /** What a finished sign-in leaves behind: the tokens in the vault and the client id they were issued to. */
  const signIn = (f: OAuthFixture, opts: { expiresAt?: Date; owner?: OwnerId } = {}) => {
    const owner = opts.owner ?? LOCAL_OWNER;
    const pair = f.issue();
    tokens.store(owner, f.url, { accessToken: pair.access, refreshToken: pair.refresh, expiresAt: opts.expiresAt });
    db.prepare("INSERT OR REPLACE INTO mcp_clients (owner_id, server_url, issuer, redirect_uri, client_id, source) VALUES (?, ?, ?, ?, ?, 'registered')").run(
      owner,
      tokenUrl(f.url),
      f.issuer,
      "http://localhost/api/mcp-sign-in/callback",
      CLIENT_ID,
    );
    return pair;
  };
  const stored = (url: string) => ({ access: tokens.useToken(LOCAL_OWNER, url, (t) => t), refresh: tokens.useRefreshToken(LOCAL_OWNER, url, (t) => t) });
  return { db, tokens, refresh, requests, mcp, signIn, stored, errors };
}

const echo = (mcp: McpRuntime, server: string, text = "hi") => mcp.toolsFor(LOCAL_OWNER).find((t) => t.name === `mcp_${server}_echo`)!.call({ text });
const authorizations = (f: OAuthFixture, path = "/mcp") => f.seen.filter((s) => s.path === path).map((s) => s.authorization);

test("use: a server's token goes with that server's requests only, never to another server", async () => {
  const a = await fixture();
  const b = await fixture();
  const { mcp, signIn } = await app();
  const pair = signIn(a);

  assert.equal((await mcp.add(LOCAL_OWNER, { name: "a", url: a.url })).state, "connected");
  assert.equal((await echo(mcp, "a")).text, "echo: hi");
  // B is another server the owner has not signed in to. It asks for a sign-in, and gets no token while asking.
  assert.equal((await mcp.add(LOCAL_OWNER, { name: "b", url: b.url })).state, "needs-sign-in");

  assert.ok(authorizations(a).length >= 3, "A was really used: initialize, the notification, tools/list and the call");
  assert.ok(authorizations(a).every((h) => h === `Bearer ${pair.access}`));
  assert.ok(b.seen.length > 0, "B was really asked");
  assert.deepEqual(b.seen.map((s) => s.authorization), b.seen.map(() => undefined), "A's token reached server B");
  assert.ok(!JSON.stringify(b.seen).includes(pair.refresh));
});

test("use: another owner's server at the same address gets none of this owner's token", async () => {
  const a = await fixture();
  const { db, mcp, signIn } = await app();
  const bob = "bob" as OwnerId;
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(bob, "Bob");
  signIn(a);

  assert.equal((await mcp.add(bob, { name: "a", url: a.url })).state, "needs-sign-in");
  assert.ok(a.seen.length > 0 && a.seen.every((s) => s.authorization === undefined));
});

test("use: the servers in mcp.json never get an owner's token", async () => {
  const a = await fixture();
  const { tokens, requests } = await app();
  tokens.store(LOCAL_OWNER, a.url, { accessToken: "OWNER-TOKEN-NOT-FOR-SHARED-SERVERS" });
  const shared = await startMcp([{ name: "shared", url: a.url }], { allowPrivateNetworks: true, signIn: requests });
  closers.push(() => shared.close());

  assert.equal(shared.tools.length, 0, "it could not connect without a token");
  assert.ok(a.seen.length > 0 && a.seen.every((s) => s.authorization === undefined));
});

test("refresh: an access token the server stopped accepting is renewed, the call goes through, and the old tokens are never sent again", async () => {
  const f = await fixture({ expiresIn: 3600 });
  const { mcp, signIn, stored, tokens } = await app();
  const old = signIn(f);
  await mcp.add(LOCAL_OWNER, { name: "a", url: f.url });

  f.expireAccess(old.access);
  const before = f.seen.length;
  assert.equal((await echo(mcp, "a", "after")).text, "echo: after");

  const now = stored(f.url);
  assert.notEqual(now.access, old.access);
  assert.notEqual(now.refresh, old.refresh, "the refresh token rotated");
  const expiry = tokens.expiresAt(LOCAL_OWNER, f.url)!;
  assert.ok(Math.abs(expiry.getTime() - (Date.now() + 3600_000)) < 60_000, "expires_in is kept as expires_at");

  const after = f.seen.slice(before);
  assert.deepEqual(after.map((s) => `${s.method} ${s.path} ${s.authorization === `Bearer ${old.access}` ? "old" : s.authorization === `Bearer ${now.access}` ? "new" : "none"}`), [
    "POST /mcp old", // refused with 401
    "GET /.well-known/oauth-protected-resource/mcp none",
    "GET /.well-known/oauth-authorization-server none",
    "POST /token none",
    "POST /mcp new",
  ]);
  const form = after.find((s) => s.path === "/token")!.form!;
  assert.deepEqual(form, { grant_type: "refresh_token", refresh_token: old.refresh, client_id: CLIENT_ID, resource: tokenUrl(f.url) });

  // The old tokens stop working: the server refuses them, and Deorbital never sends them again.
  assert.equal(f.accepts(old.access), false);
  const later = f.seen.length;
  await echo(mcp, "a", "again");
  assert.ok(f.seen.slice(later).every((s) => s.authorization === `Bearer ${now.access}`));
  assert.ok(!JSON.stringify(f.seen.slice(later)).includes(old.refresh));
});

test("refresh: a token past its stated expiry is renewed before it is sent, so the server never sees it", async () => {
  const f = await fixture({ expiresIn: 3600 });
  const { mcp, signIn, stored } = await app();
  const old = signIn(f, { expiresAt: new Date(Date.now() - 1000) });

  assert.equal((await mcp.add(LOCAL_OWNER, { name: "a", url: f.url })).state, "connected");
  assert.ok(!f.seen.some((s) => s.authorization === `Bearer ${old.access}`), "the expired token was sent");
  assert.equal(f.seen.filter((s) => s.path === "/token").length, 1);
  assert.ok(f.seen.filter((s) => s.path === "/mcp").every((s) => s.authorization === `Bearer ${stored(f.url).access}`));
});

test("refresh: calls that hit the same expired token together renew it once", async () => {
  const f = await fixture();
  const { mcp, signIn } = await app();
  const old = signIn(f);
  await mcp.add(LOCAL_OWNER, { name: "a", url: f.url });
  f.expireAccess(old.access);

  const results = await Promise.all([echo(mcp, "a", "1"), echo(mcp, "a", "2"), echo(mcp, "a", "3")]);
  assert.deepEqual(results.map((r) => r.text), ["echo: 1", "echo: 2", "echo: 3"]);
  assert.equal(f.seen.filter((s) => s.path === "/token").length, 1, "a rotated refresh token was spent twice");
});

test("lose: a revoked sign-in deletes the stored tokens, says to sign in again, and the bot's error holds no token", async () => {
  const f = await fixture();
  const { mcp, signIn, tokens, db } = await app();
  const old = signIn(f);
  await mcp.add(LOCAL_OWNER, { name: "a", url: f.url });

  f.revokeAll();
  const err = await echo(mcp, "a").then(
    () => assert.fail("the call worked with a revoked token"),
    (e: unknown) => e as Error,
  );
  assert.ok(err instanceof SignInLost && err instanceof SignInRequired);
  assert.equal(err.message, LOST_MESSAGE);
  assert.ok(err.message.length < 120, "the bot's message is short");
  for (const t of [old.access, old.refresh]) assert.ok(!err.message.includes(t) && !String(err.stack).includes(t));

  assert.equal(tokens.has(LOCAL_OWNER, f.url), false, "the refused tokens are deleted");
  assert.equal((db.prepare("SELECT count(*) AS n FROM mcp_tokens").get() as { n: number }).n, 0);
  assert.deepEqual(mcp.status(LOCAL_OWNER).map((s) => [s.state, s.message]), [["needs-sign-in", LOST_MESSAGE]]);

  // Nothing can use them now: the next call sends no token at all.
  const before = f.seen.length;
  await assert.rejects(echo(mcp, "a"), SignInRequired);
  assert.ok(f.seen.slice(before).every((s) => s.authorization === undefined));
});

for (const [why, opts] of [
  ["answers 503", { tokenStatus: () => 503 }],
  ["is rate limiting", { tokenStatus: () => 429 }],
] as const) {
  test(`refresh: when the sign-in server ${why}, the call fails clearly and the stored tokens stay exactly as they were`, async () => {
    const f = await fixture(opts);
    const { mcp, signIn, stored, tokens } = await app();
    const old = signIn(f);
    await mcp.add(LOCAL_OWNER, { name: "a", url: f.url });
    f.expireAccess(old.access);

    await assert.rejects(echo(mcp, "a"), (e: Error) => e instanceof RenewFailed && /Try again later/.test(e.message) && !e.message.includes(old.refresh));
    assert.deepEqual(stored(f.url), { access: old.access, refresh: old.refresh });
    assert.equal(tokens.expiresAt(LOCAL_OWNER, f.url), null);
  });
}

test("refresh: a token reply that cannot be used stores nothing and keeps the old tokens", async () => {
  const { db } = await app();
  const tokens = createMcpTokens(db, loadMasterKey(join(tmp, "vault.key")));
  const url = "https://mcp.example.com/mcp";
  tokens.store(LOCAL_OWNER, url, { accessToken: "OLD-ACCESS", refreshToken: "OLD-REFRESH" });
  const discovery = { resource: url, issuer: "https://auth.example.com", authorizationEndpoint: "https://auth.example.com/a", tokenEndpoint: "https://auth.example.com/t", registrationEndpoint: null, scopes: [] };

  for (const reply of [{ token_type: "Bearer" }, { access_token: "NEW", token_type: "mac" }, { access_token: "NEW", refresh_token: 7 }, "not json"]) {
    const refresh = createTokenRefresh({
      tokens,
      findClient: () => ({ issuer: discovery.issuer, clientId: "c" }),
      discover: async () => discovery,
      send: async () => ({ status: 200, headers: {}, body: Buffer.from(typeof reply === "string" ? reply : JSON.stringify(reply)), truncated: false }),
    });
    await assert.rejects(refresh.refresh(LOCAL_OWNER, url), RenewFailed);
    assert.equal(tokens.useToken(LOCAL_OWNER, url, (t) => t), "OLD-ACCESS");
    assert.equal(tokens.useRefreshToken(LOCAL_OWNER, url, (t) => t), "OLD-REFRESH");
  }
});

test("refresh: the refresh token goes only to the token endpoint of the server's own authorization server", async () => {
  const { db } = await app();
  const tokens = createMcpTokens(db, loadMasterKey(join(tmp, "vault.key")));
  const url = "https://mcp.example.com/mcp";
  const discovery = { resource: url, issuer: "https://auth.example.com", authorizationEndpoint: "https://auth.example.com/a", tokenEndpoint: "https://auth.example.com/t", registrationEndpoint: null, scopes: [] };
  const sent: string[] = [];
  const send = async (u: URL, o: Exchange): Promise<Received> => {
    sent.push(`${u.href} ${o.body?.toString()}`);
    return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ access_token: "NEW-ACCESS", token_type: "bearer" })), truncated: false };
  };

  // The server now names another authorization server than the one the client id was made with: nothing is sent, and the
  // sign-in is gone.
  tokens.store(LOCAL_OWNER, url, { accessToken: "OLD-ACCESS", refreshToken: "OLD-REFRESH" });
  const moved = createTokenRefresh({ tokens, findClient: () => ({ issuer: "https://other.example.com", clientId: "c" }), discover: async () => discovery, send });
  await assert.rejects(moved.refresh(LOCAL_OWNER, url), SignInLost);
  assert.deepEqual(sent, []);
  assert.equal(tokens.has(LOCAL_OWNER, url), false);

  // The same issuer: the refresh token goes to its token endpoint, and a reply with no new refresh token keeps the old one.
  tokens.store(LOCAL_OWNER, url, { accessToken: "OLD-ACCESS", refreshToken: "OLD-REFRESH" });
  const same = createTokenRefresh({ tokens, findClient: () => ({ issuer: discovery.issuer, clientId: "c" }), discover: async () => discovery, send });
  await same.refresh(LOCAL_OWNER, url);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^https:\/\/auth\.example\.com\/t grant_type=refresh_token&refresh_token=OLD-REFRESH&client_id=c&resource=/);
  assert.equal(tokens.useToken(LOCAL_OWNER, url, (t) => t), "NEW-ACCESS");
  assert.equal(tokens.useRefreshToken(LOCAL_OWNER, url, (t) => t), "OLD-REFRESH");
});

test("lose: a refresh that finishes after the owner disconnected stores nothing", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const f = await fixture({ tokenGate: () => gate });
  const { refresh, signIn, tokens } = await app();
  signIn(f);

  const renewing = refresh.refresh(LOCAL_OWNER, f.url);
  while (!f.seen.some((s) => s.path === "/token")) await new Promise((r) => setTimeout(r, 5));
  assert.equal(tokens.remove(LOCAL_OWNER, f.url), true); // Disconnect, while the token endpoint is still answering
  release();

  await assert.rejects(renewing, SignInLost);
  assert.equal(tokens.has(LOCAL_OWNER, f.url), false, "the refresh brought the deleted sign-in back");
});

test("renew failed: a sign-in server that is down keeps the row connected and says why, and the next call that works clears it", async () => {
  let down = false;
  const f = await fixture({ tokenStatus: () => (down ? 503 : undefined) });
  const { mcp, signIn, stored } = await app();
  const pair = signIn(f);
  assert.equal((await mcp.add(LOCAL_OWNER, { name: "rx", url: f.url })).state, "connected");
  f.expireAccess(pair.access);
  down = true;

  await assert.rejects(echo(mcp, "rx"), RenewFailed);
  assert.deepEqual(mcp.status(LOCAL_OWNER), [{ name: "rx", url: f.url, state: "connected", message: "could not renew the sign-in: the sign-in server answered HTTP 503. Try again later", tools: 1 }], "the stored sign-in may still work, so the row stays connected");
  assert.deepEqual(stored(f.url), pair, "nothing half-stored");

  down = false;
  await echo(mcp, "rx");
  assert.deepEqual(mcp.status(LOCAL_OWNER).map((s) => [s.state, s.message]), [["connected", null]]);
});

test("lose: Disconnect deletes the stored row and the client id, the server says it needs a sign-in, and nothing further sends a token", async () => {
  const f = await fixture();
  const { db, mcp, signIn, tokens } = await app();
  const pair = signIn(f);
  const store = createMcpServers(db);
  const api = createMcpServersApi({
    store,
    mcp,
    signOut: (owner, url) => [tokens.remove(owner, url), forgetMcpClient(db, owner, tokenUrl(url))].some(Boolean),
  });
  const saved = await api.add(LOCAL_OWNER, { name: "a", url: f.url });
  assert.equal(saved.state, "connected");

  const before = f.seen.length;
  const out = await api.disconnect(LOCAL_OWNER, saved.id);
  assert.equal(out.signedOut, true);
  assert.equal(out.state, "needs-sign-in");
  assert.equal((db.prepare("SELECT count(*) AS n FROM mcp_tokens").get() as { n: number }).n, 0, "the stored row is gone");
  assert.equal(findMcpClient(db, LOCAL_OWNER, tokenUrl(f.url)), undefined);
  assert.throws(() => tokens.useToken(LOCAL_OWNER, f.url, (t) => t), /no sign-in token stored/);
  assert.ok(f.seen.slice(before).filter((s) => s.method === "POST").every((s) => s.authorization === undefined), "a token went out after Disconnect");
  assert.deepEqual(api.list(LOCAL_OWNER).map((s) => s.state), ["needs-sign-in"], "the server stays saved");

  // A second Disconnect has nothing to delete, and says so. Another owner cannot disconnect it.
  assert.equal((await api.disconnect(LOCAL_OWNER, saved.id)).signedOut, false);
  await assert.rejects(api.disconnect("bob" as OwnerId, saved.id), /no such server/);
  for (const text of [JSON.stringify(out), JSON.stringify(api.list(LOCAL_OWNER))]) assert.ok(!text.includes(pair.access) && !text.includes(pair.refresh));
});

test("lose: removing a server deletes its stored sign-in too", async () => {
  const f = await fixture();
  const { db, mcp, signIn, tokens } = await app();
  signIn(f);
  const api = createMcpServersApi({ store: createMcpServers(db), mcp, signOut: (owner, url) => [tokens.remove(owner, url), forgetMcpClient(db, owner, tokenUrl(url))].some(Boolean) });
  const saved = await api.add(LOCAL_OWNER, { name: "a", url: f.url });

  await api.remove(LOCAL_OWNER, saved.id);
  assert.equal(tokens.has(LOCAL_OWNER, f.url), false);
  assert.equal(findMcpClient(db, LOCAL_OWNER, tokenUrl(f.url)), undefined);
});

test("no token, old or new, is in any status, API reply, log line or other table after a renewal and a loss", async () => {
  const f = await fixture({ expiresIn: 60 });
  const { db, mcp, signIn, stored, tokens, requests } = await app();
  const store = createMcpServers(db);
  const api = createMcpServersApi({ store, mcp, signOut: (owner, url) => tokens.remove(owner, url) });
  const first = signIn(f);
  const saved = await api.add(LOCAL_OWNER, { name: "a", url: f.url });

  f.expireAccess(first.access);
  await echo(mcp, "a");
  const renewed = stored(f.url);
  f.revokeAll();
  const lost = await echo(mcp, "a").catch((e: Error) => e.message);
  // What main.ts logs as the app starts and connects the saved servers, now that the sign-in is gone.
  const logs: string[] = [];
  const restarted = await startMcp([], { allowPrivateNetworks: true, signIn: requests, onError: (s, m) => logs.push(`${s}: ${m}`) });
  closers.push(() => restarted.close());
  await restoreMcpServers(store, restarted, (s, m) => logs.push(`Deorbital: MCP server "${s}": ${m}`));
  const all = [first.access, first.refresh, renewed.access, renewed.refresh];

  const others = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'mcp_tokens'").all() as { name: string }[])
    .map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all(), (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v)))
    .join("\n");
  const places = {
    callError: String(lost),
    status: JSON.stringify(mcp.status(LOCAL_OWNER)),
    list: JSON.stringify(api.list(LOCAL_OWNER)),
    disconnect: JSON.stringify(await api.disconnect(LOCAL_OWNER, saved.id)),
    logs: JSON.stringify(logs),
    otherTables: others,
  };
  for (const [place, text] of Object.entries(places)) {
    assert.ok(text.length > 2, `${place} was empty, so it proves nothing`);
    for (const t of all) assert.ok(!text.includes(t), `a token is in ${place}`);
  }
  // The checks can see a token: the fixture's own record has them all.
  for (const t of [first.access, renewed.access]) assert.ok(JSON.stringify(f.seen).includes(t));
});
