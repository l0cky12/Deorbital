import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { discoverSignIn, endpoint, SignInDiscoveryError, type DiscoverOptions } from "../src/mcp/oauth-discovery.ts";
import { startOAuthFixture, type OAuthFixture, type OAuthFixtureOptions } from "./fixtures/oauth-server.ts";

const open: OAuthFixture[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((f) => f.close()));
});
async function fixture(opts?: OAuthFixtureOptions) {
  const f = await startOAuthFixture(opts);
  open.push(f);
  return f;
}
const LOCAL = { allowPrivateNetworks: true };
/** What discovery says when it refuses, as the owner would read it. */
const refusal = async (url: string, pattern: RegExp, opts: DiscoverOptions = LOCAL) =>
  assert.rejects(discoverSignIn(url, opts), (e: unknown) => e instanceof SignInDiscoveryError && pattern.test(e.message), String(pattern));

test("finds the sign-in server, its endpoints, how to get a client id and the scope the server asked for", async () => {
  const fx = await fixture({ challengeScope: "docs.read", scopesSupported: ["docs.read", "docs.write"] });
  assert.deepEqual(await discoverSignIn(fx.url, LOCAL), {
    resource: fx.url,
    issuer: fx.origin,
    authorizationEndpoint: `${fx.origin}/authorize`,
    tokenEndpoint: `${fx.origin}/token`,
    registration: { kind: "dynamic", endpoint: `${fx.origin}/register` },
    scopesSupported: ["docs.read", "docs.write"],
    challengeScope: "docs.read",
  });
  assert.deepEqual(fx.paths(), ["POST /mcp", "GET /.well-known/oauth-protected-resource/mcp", "GET /.well-known/oauth-authorization-server"]);
});

test("discovery sends no credentials, cookies or sign-in of its own", async () => {
  const fx = await fixture();
  await discoverSignIn(fx.url, LOCAL);
  assert.equal(fx.seen.length, 3);
  for (const s of fx.seen) {
    for (const name of ["authorization", "cookie", "proxy-authorization", "mcp-session-id"]) assert.equal(s.headers[name], undefined, `${s.path} sent ${name}`);
  }
});

test("without a pointer in the 401, the well-known addresses are tried: the path one, then the origin's", async () => {
  const withPath = await fixture({ header: false });
  assert.equal((await discoverSignIn(withPath.url, LOCAL)).issuer, withPath.origin);
  assert.deepEqual(withPath.paths().slice(0, 2), ["POST /mcp", "GET /.well-known/oauth-protected-resource/mcp"]);

  const rootOnly = await fixture({ header: false, resourceMetadata: "root" });
  assert.equal((await discoverSignIn(rootOnly.url, LOCAL)).issuer, rootOnly.origin);
  assert.deepEqual(rootOnly.paths().slice(0, 3), ["POST /mcp", "GET /.well-known/oauth-protected-resource/mcp", "GET /.well-known/oauth-protected-resource"]);
});

test("a sign-in server with a path is found at the RFC 8414 address, then by OpenID discovery", async () => {
  for (const serverMetadata of ["oauth", "oidc", "oidc-append"] as const) {
    const fx = await fixture({ issuerPath: "/tenant-1", serverMetadata });
    const found = await discoverSignIn(fx.url, LOCAL);
    assert.equal(found.issuer, `${fx.origin}/tenant-1`, serverMetadata);
    assert.equal(found.tokenEndpoint, `${fx.origin}/token`, serverMetadata);
  }
  const plainOidc = await fixture({ serverMetadata: "oidc" });
  assert.equal((await discoverSignIn(plainOidc.url, LOCAL)).issuer, plainOidc.origin);
});

test("a sign-in server that does not register clients says a client id is needed", async () => {
  const fx = await fixture({ registration: false });
  assert.deepEqual((await discoverSignIn(fx.url, LOCAL)).registration, { kind: "client-id-needed" });
});

test("scopes come from the resource's list, else the sign-in server's, else none, and a 401 with no scope names none", async () => {
  assert.deepEqual((await discoverSignIn((await fixture({ scopesSupported: ["a"], serverScopes: ["b"] })).url, LOCAL)).scopesSupported, ["a"]);
  assert.deepEqual((await discoverSignIn((await fixture({ serverScopes: ["b", "c"] })).url, LOCAL)).scopesSupported, ["b", "c"]);
  const none = await discoverSignIn((await fixture()).url, LOCAL);
  assert.deepEqual(none.scopesSupported, []);
  assert.equal("challengeScope" in none, false);
});

test("a loopback or private address is refused unless private networks are allowed, and nothing reaches it", async () => {
  const fx = await fixture();
  await refusal(fx.url, /not on the public internet.*DEORBITAL_ALLOW_PRIVATE_NETWORKS=1/, {});
  await refusal("http://10.0.0.5/mcp", /not on the public internet/, {});
  await refusal("http://192.168.1.20/mcp", /not on the public internet/, { allowPrivateNetworks: false });
  assert.deepEqual(fx.seen, []);
});

test("redirects are refused at the MCP server, the server's details and the sign-in server's details", async () => {
  await refusal((await fixture({ mcpStatus: 307 })).url, /MCP server redirected.*not followed/);
  await refusal((await fixture({ resourceMetadata: "redirect" })).url, /sign-in details redirected.*not followed/);
  await refusal((await fixture({ serverMetadata: "redirect" })).url, /sign-in server's details redirected.*not followed/);
});

test("metadata that is for another address or another issuer is not trusted", async () => {
  await refusal((await fixture({ resource: "https://other.example.com/mcp" })).url, /different address/);
  await refusal((await fixture({ metadataIssuer: "https://evil.example.com" })).url, /different issuer/);
  await refusal((await fixture({ issuerPath: "/tenant-1", metadataIssuer: "http://127.0.0.1:1" })).url, /different issuer/);
});

test("a server with no usable metadata gives a short reason", async () => {
  await refusal((await fixture({ resourceMetadata: "none" })).url, /sign-in details was not found/);
  await refusal((await fixture({ resourceMetadata: "not-json" })).url, /sign-in details is not JSON/);
  await refusal((await fixture({ resourceMetadata: "huge" })).url, /sign-in details is too large/);
  await refusal((await fixture({ resourceMetadata: "error" })).url, /sign-in details answered HTTP 500/);
  await refusal((await fixture({ authorizationServers: "none" })).url, /does not say which server signs people in/);
  await refusal((await fixture({ serverMetadata: "none" })).url, /sign-in server's details was not found/);
});

test("a sign-in server that cannot do the authorization code flow with PKCE is refused", async () => {
  await refusal((await fixture({ pkce: "absent" })).url, /does not support PKCE/);
  await refusal((await fixture({ pkce: ["plain"] })).url, /does not support PKCE/);
  await refusal((await fixture({ responseTypes: ["token"] })).url, /authorization code flow/);
  await refusal((await fixture({ grantTypes: ["client_credentials"] })).url, /authorization code flow/);
});

test("a server that asks for no sign-in, or answers something else, is reported as that", async () => {
  await refusal((await fixture({ mcpStatus: 200 })).url, /did not ask for a sign-in/);
  await refusal((await fixture({ mcpStatus: 500 })).url, /answered HTTP 500, not a request to sign in/);
  await refusal((await fixture({ mcpStatus: 403 })).url, /answered HTTP 403/);
});

test("a server that is down, a bad address and a sign-in server that never answers each give a short reason", async () => {
  const fx = await fixture();
  const url = fx.url;
  await fx.close();
  await refusal(url, /could not reach the MCP server \(ECONNREFUSED\)/);
  await refusal("not a url", /server address must be a complete address/);
  await refusal("ftp://example.com/mcp", /must start with http/);
  await refusal("https://user:pass@example.com/mcp", /username or password/);
  await refusal((await fixture({ hangMetadata: true })).url, /did not answer in time/, { allowPrivateNetworks: true, timeoutMs: 300 });
});

test("an abandoned discovery stops with the caller's reason", async () => {
  const fx = await fixture({ hangMetadata: true });
  const stop = new AbortController();
  const pending = discoverSignIn(fx.url, { ...LOCAL, signal: stop.signal });
  await new Promise((r) => setTimeout(r, 100));
  stop.abort(new Error("gone"));
  await assert.rejects(pending, /gone/);
});

test("a sign-in server's addresses must be https, unless private networks are allowed, and carry no username or password", () => {
  // The fixture is on loopback, which needs the private-network opt-in, so the https rule is checked on its own here.
  assert.equal(endpoint("https://auth.example.com/token", "the token address", false).href, "https://auth.example.com/token");
  assert.throws(() => endpoint("http://auth.example.com/token", "the token address", false), /token address is not https/);
  assert.equal(endpoint("http://127.0.0.1:9/token", "the token address", true).protocol, "http:");
  assert.throws(() => endpoint("https://user:pw@auth.example.com/token", "the token address", false), /not a usable address/);
  assert.throws(() => endpoint("ftp://auth.example.com/token", "the token address", true), /not a usable address/);
  assert.throws(() => endpoint(undefined, "the token address", true), /not a usable address/);
});
