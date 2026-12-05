import { createHash, randomBytes } from "node:crypto";
import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import { exchange, isBlockedAddress, type Exchange, type Received } from "../tools/public-net.ts";
import { ClientIdNeeded, type McpClientId, type McpClients } from "./clients.ts";
import { discover, DiscoveryError, type Discovery, type DiscoveryOptions } from "./discovery.ts";
import { remoteUrl } from "./http.ts";
import type { McpTokens } from "../vault/mcp-tokens.ts";

/**
 * Signing in to a remote MCP server from the owner's browser (#271): the authorization code flow with PKCE (S256), a one-time
 * `state` and an RFC 8707 resource indicator that names the one server the token is for. Pending sign-ins live in memory only:
 * a restart cancels them. A sign-in either ends with a token stored through the vault's `store` or stores nothing.
 *
 * A sign-in made with Deorbital's own Desktop client (#411) returns to a loopback address that `loopback` opens, because
 * Google allows nothing else for that kind of client.
 */

/**
 * Something the owner can read and act on: the sign-in did not finish and nothing was stored. `serverUrl` names the server
 * when the sign-in was one Deorbital started, so Settings can say it on that server's row.
 */
export class SignInError extends Error {
  serverUrl?: string;
}

/** The state is not one this session started, or it expired. Nothing was used up, so a sign-in that is still waiting can finish. */
export class SignInGone extends SignInError {}

const GONE = "this sign-in is not one Deorbital started, or it has expired. Start it again.";
const MAX_TOKEN_CHARS = 8192;
const MAX_REPLY_BYTES = 64 * 1024;
const MAX_SCOPES = 20;

type Pending = { owner: OwnerId; session: string; resource: string; clientId: string; clientSecret?: string; redirectUri: string; verifier: string; tokenEndpoint: string; expiresAt: number };

/**
 * Google gives a refresh token only to a sign-in that asks for offline access, and asks the owner again only with
 * prompt=consent. Without them its sign-in lasts an hour and cannot be renewed.
 */
const isGoogle = (endpoint: URL): boolean => endpoint.hostname === "accounts.google.com";

export type SignInDeps = {
  tokens: Pick<McpTokens, "store">;
  /** The client ids, made for the callback address this sign-in uses. */
  clientsFor(redirectUri: string): Pick<McpClients, "resolve">;
  allowPrivateNetworks?: boolean;
  /** For tests. */
  discover?: (serverUrl: string, opts: DiscoveryOptions) => Promise<Discovery>;
  send?: (url: URL, o: Exchange) => Promise<Received>;
  now?: () => number;
  ttlMs?: number;
  maxPendingPerOwner?: number;
};

const b64url = (bytes: Buffer): string => bytes.toString("base64url");
const plain = (value: unknown): string => (typeof value === "string" ? value.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 200) : "");
const printable = (value: unknown, max: number): value is string => typeof value === "string" && value !== "" && value.length <= max && /^[\x21-\x7e]+$/.test(value);

/** The audiences a token reply or a JWT access token names, as whole addresses. Names that are not addresses cannot be judged and are left out. */
function audiences(value: unknown): string[] {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return list.flatMap((a) => {
    try {
      const u = new URL(String(a));
      return u.protocol === "http:" || u.protocol === "https:" ? [u.href] : [];
    } catch {
      return [];
    }
  });
}

/** `aud` of an access token that is a JWT, read without trusting it for anything but this one comparison. */
function jwtAudience(token: string): unknown {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as unknown;
    return isRecord(payload) ? payload.aud : undefined;
  } catch {
    return undefined;
  }
}

export function createSignIn(deps: SignInDeps) {
  const { allowPrivateNetworks = false, now = Date.now, ttlMs = 10 * 60_000, maxPendingPerOwner = 20, send = exchange } = deps;
  const find = deps.discover ?? discover;
  const pending = new Map<string, Pending>();

  function prune(): void {
    for (const [state, p] of pending) if (p.expiresAt <= now()) pending.delete(state);
  }

  return {
    /**
     * Begin a sign-in to `serverUrl` for `owner`, from the browser session `session`. Returns the address to send the owner's
     * browser to. `scopes` may only name scopes the server offers; with none given, the server's own list is asked for.
     * `loopback` opens the listener a shipped client returns to and says its address; it is called only for that client.
     */
    async start(
      owner: OwnerId,
      session: string,
      input: { serverUrl: string; redirectUri: string; clientId?: string; clientSecret?: string; scopes?: string[]; loopback?: () => Promise<string> },
    ): Promise<{ authorizationUrl: string; clientIdSource: McpClientId["source"]; flow: "loopback" | "web" }> {
      let server: string;
      try {
        server = remoteUrl(input.serverUrl).href;
      } catch (err) {
        throw new SignInError(`the server address ${err instanceof Error ? err.message : "is not usable"}`);
      }
      const discovery = await find(server, { allowPrivateNetworks });
      const offered = new Set(discovery.scopes);
      const asked = input.scopes ?? discovery.scopes;
      for (const scope of asked) if (!offered.has(scope)) throw new SignInError(`the server does not offer the scope "${plain(scope)}"`);
      if (asked.length > MAX_SCOPES) throw new SignInError("too many scopes");
      const client = await deps.clientsFor(input.redirectUri).resolve(owner, discovery, input.clientId, input.clientSecret);
      const flow = client.source === "shipped" ? "loopback" : "web";
      const redirectUri = flow === "loopback" ? await input.loopback?.() : input.redirectUri;
      if (!redirectUri) throw new SignInError("this Deorbital cannot receive the sign-in's return on this computer. Use Advanced to sign in with your own client");

      const verifier = b64url(randomBytes(32));
      const state = b64url(randomBytes(32));
      const url = new URL(discovery.authorizationEndpoint);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("client_id", client.clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", b64url(createHash("sha256").update(verifier).digest()));
      url.searchParams.set("code_challenge_method", "S256");
      url.searchParams.set("resource", discovery.resource); // the token is for this server and no other
      if (asked.length > 0) url.searchParams.set("scope", asked.join(" "));
      if (isGoogle(url)) {
        url.searchParams.set("access_type", "offline");
        url.searchParams.set("prompt", "consent");
      }

      prune();
      const mine = [...pending].filter(([, p]) => p.owner === owner);
      for (const [oldest] of mine.slice(0, Math.max(0, mine.length - maxPendingPerOwner + 1))) pending.delete(oldest);
      pending.set(state, { owner, session, resource: discovery.resource, clientId: client.clientId, clientSecret: client.clientSecret, redirectUri, verifier, tokenEndpoint: discovery.tokenEndpoint, expiresAt: now() + ttlMs });
      return { authorizationUrl: url.href, clientIdSource: client.source, flow };
    },

    /**
     * The owner's browser came back with `query`. The `state` must be one this session started, still unexpired, and is used up
     * by this call whatever happens next. A cancelled or failed sign-in stores nothing.
     */
    async finish(owner: OwnerId, session: string, query: { code?: string | null; state?: string | null; error?: string | null; error_description?: string | null }): Promise<{ serverUrl: string }> {
      prune();
      const p = typeof query.state === "string" ? pending.get(query.state) : undefined;
      // Someone else's state is refused the same way as an unknown one, and is not used up, so it does not cancel their sign-in.
      if (!p || p.owner !== owner || p.session !== session) throw new SignInGone(GONE);
      pending.delete(query.state!);
      try {
        return await exchangeCode(owner, p, query);
      } catch (err) {
        if (err instanceof SignInError) err.serverUrl = p.resource;
        throw err;
      }
    },

    /** Forget every sign-in `owner` started from `session` that has not come back, so a late return finds nothing. */
    cancel(owner: OwnerId, session: string): void {
      for (const [state, p] of pending) if (p.owner === owner && p.session === session) pending.delete(state);
    },

    /** How many sign-ins are waiting for their browser to come back. */
    pendingCount: (): number => (prune(), pending.size),
  };

  async function exchangeCode(owner: OwnerId, p: Pending, query: { code?: string | null; error?: string | null; error_description?: string | null }): Promise<{ serverUrl: string }> {
    if (query.error) {
      throw new SignInError(query.error === "access_denied" ? "the sign-in was cancelled at the server" : `the server refused the sign-in (${plain(query.error)}${query.error_description ? `: ${plain(query.error_description)}` : ""})`);
    }
    if (!printable(query.code, 2048)) throw new SignInError("the server's reply had no usable code");

    const url = new URL(p.tokenEndpoint);
    const form = new URLSearchParams({ grant_type: "authorization_code", code: query.code, redirect_uri: p.redirectUri, client_id: p.clientId, code_verifier: p.verifier, resource: p.resource });
    if (p.clientSecret) form.set("client_secret", p.clientSecret); // client_secret_post, which Google's token endpoint takes
    const body = Buffer.from(form.toString());
    let got: Received;
    try {
      got = await send(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body, allowPrivate: allowPrivateNetworks, maxBytes: MAX_REPLY_BYTES, timeoutMs: 15_000 });
    } catch (err) {
      if (isBlockedAddress(err)) throw new SignInError("that address is not on the public internet. Set DEORBITAL_ALLOW_PRIVATE_NETWORKS=1 to allow it");
      throw new SignInError(`could not reach ${url.origin} to finish the sign-in`);
    }
    if (got.status >= 300 && got.status < 400) throw new SignInError(`${url.origin} answered with a redirect, which is not followed`);
    if (got.truncated) throw new SignInError(`the token reply from ${url.origin} is too large`);
    let reply: unknown;
    try {
      reply = JSON.parse(got.body.toString("utf8"));
    } catch {
      reply = undefined;
    }
    if (got.status !== 200) {
      const why = isRecord(reply) ? plain(reply.error_description) || plain(reply.error) : "";
      throw new SignInError(`${url.origin} refused the sign-in (HTTP ${got.status}${why ? `: ${why}` : ""})`);
    }
    if (!isRecord(reply)) throw new SignInError(`the token reply from ${url.origin} is not a JSON object`);
    if (!printable(reply.access_token, MAX_TOKEN_CHARS)) throw new SignInError(`the token reply from ${url.origin} has no usable access token`);
    if (typeof reply.token_type !== "string" || reply.token_type.toLowerCase() !== "bearer") throw new SignInError(`the token reply from ${url.origin} is not a bearer token`);
    if (reply.refresh_token !== undefined && !printable(reply.refresh_token, MAX_TOKEN_CHARS)) throw new SignInError(`the token reply from ${url.origin} has an unusable refresh token`);
    // A token made for another server is not stored. Only audiences that are addresses can be compared.
    for (const named of [audiences(reply.resource), audiences(reply.aud), audiences(jwtAudience(reply.access_token))]) {
      if (named.length > 0 && !named.includes(p.resource)) throw new SignInError(`the server issued a token for ${named[0]}, not for ${p.resource}, so it is not kept`);
    }

    deps.tokens.store(owner, p.resource, { accessToken: reply.access_token, refreshToken: typeof reply.refresh_token === "string" ? reply.refresh_token : undefined });
    return { serverUrl: p.resource };
  }
}

export type SignIn = ReturnType<typeof createSignIn>;
export { ClientIdNeeded, DiscoveryError };
