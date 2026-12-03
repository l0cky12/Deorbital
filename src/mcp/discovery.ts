import { isRecord } from "../providers/types.ts";
import { exchange, isBlockedAddress, type Exchange, type Received } from "../tools/public-net.ts";
import { remoteUrl } from "./http.ts";

/**
 * Finding where a remote MCP server's sign-in lives (#269): the server's protected resource metadata (RFC 9728), then the
 * metadata of the authorization server it names (RFC 8414). Nothing is stored and nothing signs in. Every request goes
 * through the same network edge as the web and HTTP tools: public addresses only unless the operator opts in, no
 * redirects, a byte cap and a time cap.
 */

export type Discovery = {
  /** The server URL the sign-in is for, as the server's own metadata names it. A token is bound to this. */
  resource: string;
  /** The authorization server's issuer. */
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** Null when the server cannot register clients, so the owner has to type a client id. */
  registrationEndpoint: string | null;
  /** What the server says it supports: the resource's list if it has one, else the authorization server's. */
  scopes: string[];
};

/** Something wrong with the server's sign-in, in words the owner can read. Nothing was stored. */
export class DiscoveryError extends Error {}

export type DiscoveryOptions = {
  /** Let loopback and private addresses through, as `DEORBITAL_ALLOW_PRIVATE_NETWORKS=1` does. */
  allowPrivateNetworks?: boolean;
  timeoutMs?: number;
  /** For tests: stands in for the network edge. */
  send?: (url: URL, o: Exchange) => Promise<Received>;
};

const MAX_METADATA_BYTES = 64 * 1024;
const MAX_SCOPES = 100;
const WELL_KNOWN = "/.well-known/";

type Fetch = (url: URL) => Promise<unknown | undefined>;

/** The text a server sends at `url`, parsed as a JSON object. Undefined for a 404, so the next place can be tried. */
function fetcher(opts: DiscoveryOptions): Fetch {
  const { allowPrivateNetworks = false, timeoutMs = 10_000, send = exchange } = opts;
  return async (url) => {
    let got: Received;
    try {
      got = await send(url, { method: "GET", headers: { accept: "application/json" }, allowPrivate: allowPrivateNetworks, maxBytes: MAX_METADATA_BYTES, timeoutMs });
    } catch (err) {
      if (isBlockedAddress(err)) throw new DiscoveryError("that address is not on the public internet. Set DEORBITAL_ALLOW_PRIVATE_NETWORKS=1 to allow it");
      throw new DiscoveryError(`could not reach ${url.origin} (${err instanceof Error ? err.message : "failed"})`);
    }
    if (got.status === 404) return undefined;
    if (got.status >= 300 && got.status < 400) throw new DiscoveryError(`${url.origin} answered with a redirect, which is not followed`);
    if (got.status !== 200) throw new DiscoveryError(`${url.origin} answered ${got.status} for its sign-in details`);
    if (got.truncated) throw new DiscoveryError(`the sign-in details from ${url.origin} are too large`);
    let value: unknown;
    try {
      value = JSON.parse(got.body.toString("utf8"));
    } catch {
      throw new DiscoveryError(`the sign-in details from ${url.origin} are not JSON`);
    }
    if (!isRecord(value)) throw new DiscoveryError(`the sign-in details from ${url.origin} are not a JSON object`);
    return value;
  };
}

/** `https://h/mcp` and `/.well-known/oauth-protected-resource` give `https://h/.well-known/oauth-protected-resource/mcp` (RFC 8615: the path follows). */
function wellKnown(base: URL, suffix: string): URL {
  const path = base.pathname === "/" ? "" : base.pathname;
  return new URL(`${WELL_KNOWN}${suffix}${path}`, base.origin);
}

/** An address the sign-in may use: whole, https (http only when private networks are allowed), no username or password, no fragment. */
function endpoint(value: unknown, what: string, allowPrivate: boolean): string {
  let url: URL;
  try {
    url = new URL(typeof value === "string" ? value : "");
  } catch {
    throw new DiscoveryError(`the server's ${what} is missing or not a complete address`);
  }
  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) throw new DiscoveryError(`the server's ${what} must start with https://`);
  if (url.username || url.password) throw new DiscoveryError(`the server's ${what} must not contain a username or password`);
  if (url.hash) throw new DiscoveryError(`the server's ${what} must not contain a fragment`);
  return url.href;
}

/** Whether `value` is the address `href`, compared as parsed addresses and never as relative to anything. */
function sameUrl(value: unknown, href: string): boolean {
  try {
    return typeof value === "string" && new URL(value).href === href;
  } catch {
    return false;
  }
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v !== "" && !/\s/.test(v)).slice(0, MAX_SCOPES) : [];

/**
 * Find the sign-in details for the remote MCP server at `serverUrl`. Throws DiscoveryError when the server has none, names
 * another resource than the one asked about, or offers a sign-in that cannot be used safely (no PKCE with S256).
 */
export async function discover(serverUrl: string, opts: DiscoveryOptions = {}): Promise<Discovery> {
  const allowPrivate = opts.allowPrivateNetworks ?? false;
  const get = fetcher(opts);
  let server: URL;
  try {
    server = remoteUrl(serverUrl);
  } catch (err) {
    throw new DiscoveryError(`the server address ${err instanceof Error ? err.message : "is not usable"}`);
  }
  server.hash = "";
  const resource = server.href;

  // The server's own details: one place for its path, then one for the whole host.
  const rootPlace = new URL(`${WELL_KNOWN}oauth-protected-resource`, server.origin);
  let meta: Record<string, unknown> | undefined;
  for (const place of [wellKnown(server, "oauth-protected-resource"), rootPlace]) {
    meta = (await get(place)) as Record<string, unknown> | undefined;
    if (meta) break;
  }
  if (!meta) throw new DiscoveryError(`${server.origin} does not publish sign-in details for this server`);
  // The token will be bound to this resource, so it has to be the server the owner asked about and no other.
  if (!sameUrl(meta.resource, resource)) {
    throw new DiscoveryError(`the server names ${typeof meta.resource === "string" ? meta.resource : "no resource"}, not ${resource}, so signing in to it is refused`);
  }
  const servers = strings(meta.authorization_servers);
  if (servers.length === 0) throw new DiscoveryError("the server does not name an authorization server to sign in with");
  const issuer = endpoint(servers[0], "authorization server", allowPrivate);
  const issuerUrl = new URL(issuer);

  // The authorization server's details, at the OAuth place and then the OpenID place.
  let asMeta: Record<string, unknown> | undefined;
  for (const place of [wellKnown(issuerUrl, "oauth-authorization-server"), wellKnown(issuerUrl, "openid-configuration")]) {
    asMeta = (await get(place)) as Record<string, unknown> | undefined;
    if (asMeta) break;
  }
  if (!asMeta) throw new DiscoveryError(`${issuerUrl.origin} does not publish its sign-in details`);
  if (!sameUrl(asMeta.issuer, issuer)) {
    throw new DiscoveryError(`the authorization server names itself ${String(asMeta.issuer)}, not ${issuer}, so it is refused`);
  }
  if (!strings(asMeta.code_challenge_methods_supported).includes("S256")) {
    throw new DiscoveryError("the authorization server does not support PKCE with S256, so signing in to it is refused");
  }
  const registration = asMeta.registration_endpoint;
  const resourceScopes = strings(meta.scopes_supported);
  return {
    resource,
    issuer: String(asMeta.issuer),
    authorizationEndpoint: endpoint(asMeta.authorization_endpoint, "authorization endpoint", allowPrivate),
    tokenEndpoint: endpoint(asMeta.token_endpoint, "token endpoint", allowPrivate),
    registrationEndpoint: registration === undefined ? null : endpoint(registration, "registration endpoint", allowPrivate),
    scopes: resourceScopes.length > 0 ? resourceScopes : strings(asMeta.scopes_supported),
  };
}
