import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { ClientIdNeeded, createMcpClients, findMcpClient } from "../src/mcp/clients.ts";
import { createSignIn } from "../src/mcp/signin.ts";
import { createTokenRefresh } from "../src/mcp/token-refresh.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createMcpTokens } from "../src/vault/mcp-tokens.ts";

// A client secret the owner types beside a client id, for a server whose sign-in cannot register Deorbital and wants a
// confidential client (Google's). It is kept sealed, sent only to the server's own token endpoint, and used again to renew.

const SECRET = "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6789";
const CALLBACK = "https://deorbital.example.com/api/mcp/sign-in/callback";

let tmp: string;
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-mcp-secret-"));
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

/** An MCP server and an authorization server that cannot register clients and refuses any token request without the secret. */
async function confidential() {
  const f = { tokenRequests: [] as Record<string, string>[], mcpUrl: "", authOrigin: "" };
  f.authOrigin = await listen((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.url === "/.well-known/oauth-authorization-server") {
        return json(200, { issuer: f.authOrigin, authorization_endpoint: `${f.authOrigin}/authorize`, token_endpoint: `${f.authOrigin}/token`, code_challenge_methods_supported: ["S256"] });
      }
      if (req.url === "/token") {
        const form = Object.fromEntries(new URLSearchParams(raw));
        f.tokenRequests.push(form);
        if (form.client_id !== "typed-id" || form.client_secret !== SECRET) return json(401, { error: "invalid_client", error_description: "client secret is missing or wrong" });
        return json(200, { access_token: `access-${f.tokenRequests.length}`, token_type: "Bearer", refresh_token: "refresh-1", expires_in: 3600 });
      }
      json(404, {});
    });
  });
  const mcpOrigin = await listen((req, res) => {
    req.resume();
    if (req.url === "/.well-known/oauth-protected-resource/mcp") {
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ resource: `${mcpOrigin}/mcp`, authorization_servers: [f.authOrigin], scopes_supported: ["read"] }));
    }
    res.writeHead(404).end();
  });
  f.mcpUrl = `${mcpOrigin}/mcp`;
  return f;
}

function setup() {
  const db = openDb(join(tmp, "app.db"));
  const key = loadMasterKey(join(tmp, "vault.key"));
  const tokens = createMcpTokens(db, key);
  const signIn = createSignIn({ tokens, clientsFor: (redirectUri) => createMcpClients(db, { redirectUri, allowPrivateNetworks: true, key }), allowPrivateNetworks: true });
  return { db, key, tokens, signIn };
}
const stateOf = (u: string) => new URL(u).searchParams.get("state")!;
const dump = (s: ReturnType<typeof setup>) =>
  JSON.stringify(["mcp_clients", "mcp_tokens"].map((t) => s.db.prepare(`SELECT * FROM ${t}`).all()), (_k, v) => (v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v));

test("a typed client id and secret sign in: the secret reaches the token endpoint and is kept sealed, never as text", async () => {
  const o = await confidential();
  const s = setup();
  await assert.rejects(s.signIn.start(LOCAL_OWNER, "s1", { serverUrl: o.mcpUrl, redirectUri: CALLBACK }), ClientIdNeeded, "no registration and nothing typed");

  const { authorizationUrl } = await s.signIn.start(LOCAL_OWNER, "s1", { serverUrl: o.mcpUrl, redirectUri: CALLBACK, clientId: "typed-id", clientSecret: SECRET });
  assert.ok(!authorizationUrl.includes(SECRET), "the secret never goes through the browser");
  await s.signIn.finish(LOCAL_OWNER, "s1", { code: "c", state: stateOf(authorizationUrl) });
  assert.deepEqual([o.tokenRequests[0]!.client_id, o.tokenRequests[0]!.client_secret], ["typed-id", SECRET]);
  assert.equal(s.tokens.has(LOCAL_OWNER, o.mcpUrl), true);
  assert.ok(!dump(s).includes(SECRET), "no table holds the secret as text");
  assert.equal(findMcpClient(s.db, LOCAL_OWNER, o.mcpUrl, s.key)?.clientSecret, SECRET, "it opens with the vault key");
  assert.equal(findMcpClient(s.db, LOCAL_OWNER, o.mcpUrl), undefined, "and without the key there is no client to send it as");
  assert.equal(findMcpClient(s.db, LOCAL_OWNER, o.mcpUrl, Buffer.alloc(32, 7)), undefined, "nor with another key");

  // Signing in again needs nothing typed: the kept id and secret are used.
  const again = await s.signIn.start(LOCAL_OWNER, "s1", { serverUrl: o.mcpUrl, redirectUri: CALLBACK });
  await s.signIn.finish(LOCAL_OWNER, "s1", { code: "c2", state: stateOf(again.authorizationUrl) });
  assert.equal(o.tokenRequests[1]!.client_secret, SECRET);
});

test("renewing a sign-in sends the kept secret, so a confidential client's token keeps working past its hour", async () => {
  const o = await confidential();
  const s = setup();
  const { authorizationUrl } = await s.signIn.start(LOCAL_OWNER, "s1", { serverUrl: o.mcpUrl, redirectUri: CALLBACK, clientId: "typed-id", clientSecret: SECRET });
  await s.signIn.finish(LOCAL_OWNER, "s1", { code: "c", state: stateOf(authorizationUrl) });
  const refresh = createTokenRefresh({ tokens: s.tokens, findClient: (owner, resource) => findMcpClient(s.db, owner, resource, s.key), allowPrivateNetworks: true });
  await refresh.refresh(LOCAL_OWNER, o.mcpUrl);
  const renewal = o.tokenRequests.at(-1)!;
  assert.deepEqual([renewal.grant_type, renewal.client_id, renewal.client_secret], ["refresh_token", "typed-id", SECRET]);
  assert.equal(s.tokens.useToken(LOCAL_OWNER, o.mcpUrl, (t) => t), "access-2", "the renewed token is the one kept");
});

test("a secret alone, a secret with spaces, or a secret with nowhere safe to keep it is refused, and nothing is kept", async () => {
  const o = await confidential();
  const s = setup();
  await assert.rejects(s.signIn.start(LOCAL_OWNER, "s1", { serverUrl: o.mcpUrl, redirectUri: CALLBACK, clientSecret: SECRET }), /needs the client id it belongs to/);
  await assert.rejects(s.signIn.start(LOCAL_OWNER, "s1", { serverUrl: o.mcpUrl, redirectUri: CALLBACK, clientId: "typed-id", clientSecret: "has a space" }), /1 to 512 visible characters/);
  const keyless = createSignIn({ tokens: s.tokens, clientsFor: (redirectUri) => createMcpClients(s.db, { redirectUri, allowPrivateNetworks: true }), allowPrivateNetworks: true });
  await assert.rejects(keyless.start(LOCAL_OWNER, "s1", { serverUrl: o.mcpUrl, redirectUri: CALLBACK, clientId: "typed-id", clientSecret: SECRET }), /cannot be kept here/);
  assert.deepEqual(s.db.prepare("SELECT * FROM mcp_clients").all(), []);
  // A client id typed alone, as before this change, is kept with no secret and signs in as a public client.
  await s.signIn.start(LOCAL_OWNER, "s1", { serverUrl: o.mcpUrl, redirectUri: CALLBACK, clientId: "public-id" });
  assert.deepEqual(s.db.prepare("SELECT client_id, client_secret FROM mcp_clients").all().map((r) => [r.client_id, r.client_secret]), [["public-id", null]]);
});

test("Google's sign-in asks for offline access and consent, so it gives a refresh token; other servers are asked for neither", async () => {
  const s = setup();
  const google = createSignIn({
    tokens: s.tokens,
    clientsFor: (redirectUri) => createMcpClients(s.db, { redirectUri, key: s.key }),
    discover: async () => ({
      resource: "https://calendarmcp.googleapis.com/mcp/v1",
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      registrationEndpoint: null,
      scopes: ["https://www.googleapis.com/auth/calendar"],
    }),
  });
  const { authorizationUrl } = await google.start(LOCAL_OWNER, "s1", { serverUrl: "https://calendarmcp.googleapis.com/mcp/v1", redirectUri: CALLBACK, clientId: "1-abc.apps.googleusercontent.com", clientSecret: SECRET });
  const q = new URL(authorizationUrl).searchParams;
  assert.deepEqual([q.get("access_type"), q.get("prompt"), q.get("client_id"), q.get("client_secret")], ["offline", "consent", "1-abc.apps.googleusercontent.com", null]);

  const o = await confidential();
  const other = await s.signIn.start(LOCAL_OWNER, "s1", { serverUrl: o.mcpUrl, redirectUri: CALLBACK, clientId: "typed-id", clientSecret: SECRET });
  assert.deepEqual([new URL(other.authorizationUrl).searchParams.get("access_type"), new URL(other.authorizationUrl).searchParams.get("prompt")], [null, null]);
});
