import { isRecord } from "../providers/types.ts";
import { exchange, isBlockedAddress, type Received } from "../tools/public-net.ts";
import { PROTOCOL_VERSION } from "./client.ts";
import { remoteUrl } from "./http.ts";

/**
 * Finding out how to sign in to a remote MCP server, before anything is asked of anyone.
 *
 * The server's 401 points at its protected resource metadata (RFC 9728), which names an authorization server. That
 * server's metadata (RFC 8414, or OpenID Connect discovery) gives the endpoints and says whether it takes dynamic
 * client registration (RFC 7591). Nothing is stored and no sign-in starts here. Every request goes through the same
 * public-address checks as the rest of the MCP client: no loopback or private targets unless the operator opts in, and
 * no redirects. The sign-in server must be https unless that opt-in is set, so its metadata cannot be swapped on the wire.
 */

/** The server cannot be signed in to, or what it published is unusable. The message is for the owner. */
export class SignInDiscoveryError extends Error {}

export type ClientRegistration =
  /** The server registers clients on request, at this address. */
  | { kind: "dynamic"; endpoint: string }
  /** It does not, so a client id has to come from the owner. */
  | { kind: "client-id-needed" };

export type SignInServer = {
  /** The MCP server's address, which the token is for (RFC 8707). */
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registration: ClientRegistration;
  /** What the server says it supports: the resource's list, else the sign-in server's. Empty when neither says. */
  scopesSupported: string[];
  /** The scope the server's 401 asked for. It is the least a call needs, so the sign-in should ask for it. */
  challengeScope?: string;
};

export type DiscoverOptions = { allowPrivateNetworks?: boolean; timeoutMs?: number; signal?: AbortSignal };

const MAX_METADATA_BYTES = 256 * 1024;
const NOT_PUBLIC = "that address is not on the public internet. Set DEORBITAL_ALLOW_PRIVATE_NETWORKS=1 to allow it";

type Net = { allowPrivate: boolean; timeoutMs: number; signal?: AbortSignal };

/** One request, with its failures put in words. */
async function fetchOnce(url: URL, what: string, net: Net, init: { method: string; headers?: Record<string, string>; body?: Buffer; maxBytes: number }): Promise<Received> {
  let got: Received;
  try {
    got = await exchange(url, { method: init.method, headers: init.headers ?? {}, body: init.body, allowPrivate: net.allowPrivate, maxBytes: init.maxBytes, timeoutMs: net.timeoutMs, signal: net.signal });
  } catch (e) {
    if (net.signal?.aborted) throw net.signal.reason as Error;
    if (isBlockedAddress(e)) throw new SignInDiscoveryError(NOT_PUBLIC);
    const { name, code } = (e ?? {}) as { name?: unknown; code?: unknown };
    if (name === "TimeoutError" || name === "AbortError") throw new SignInDiscoveryError(`${what} did not answer in time`);
    throw new SignInDiscoveryError(`could not reach ${what} (${typeof code === "string" ? code : "unknown error"})`);
  }
  if (got.status >= 300 && got.status < 400) throw new SignInDiscoveryError(`${what} redirected to another address (HTTP ${got.status}), which is not followed`);
  return got;
}

/** The first of `candidates` that holds a JSON document. A missing one (404) moves on to the next. */
async function firstDocument(candidates: URL[], what: string, net: Net): Promise<{ url: URL; json: unknown }> {
  for (const url of candidates) {
    const got = await fetchOnce(url, what, net, { method: "GET", headers: { accept: "application/json" }, maxBytes: MAX_METADATA_BYTES });
    if (got.status === 404 || got.status === 410) continue;
    if (got.status < 200 || got.status >= 300) throw new SignInDiscoveryError(`${what} answered HTTP ${got.status}`);
    if (got.truncated) throw new SignInDiscoveryError(`${what} is too large`);
    try {
      return { url, json: JSON.parse(got.body.toString("utf8")) };
    } catch {
      throw new SignInDiscoveryError(`${what} is not JSON`);
    }
  }
  throw new SignInDiscoveryError(`${what} was not found`);
}

/** The parameters of the `Bearer` challenge in a `WWW-Authenticate` header, as `key="value"` or `key=value`. */
function bearerParams(header: string | string[] | undefined): Record<string, string> {
  const text = Array.isArray(header) ? header.join(", ") : (header ?? "");
  const start = text.search(/\bBearer\b/i);
  const params: Record<string, string> = {};
  if (start < 0) return params;
  for (const m of text.slice(start).matchAll(/([A-Za-z_][\w-]*)=(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)) {
    const key = m[1]!.toLowerCase();
    if (!(key in params)) params[key] = (m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3])!;
  }
  return params;
}

/** A well-known address for `base`, with the well-known part put in front of the path, as RFC 8615 and RFC 9728 say. */
function wellKnown(base: URL, name: string): URL {
  const path = base.pathname.replace(/\/+$/, "");
  return new URL(`${base.origin}/.well-known/${name}${path}`);
}

/** An address from published metadata: http or https, no username or password, and https unless private networks are allowed. */
export function endpoint(raw: unknown, what: string, allowPrivate: boolean): URL {
  let url: URL;
  try {
    url = remoteUrl(raw);
  } catch {
    throw new SignInDiscoveryError(`${what} is not a usable address`);
  }
  if (url.protocol !== "https:" && !allowPrivate) throw new SignInDiscoveryError(`${what} is not https, so it is not trusted`);
  return url;
}

const strings = (value: unknown): string[] | undefined => (Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : undefined);
const sameAddress = (a: string, b: string): boolean => {
  try {
    const [x, y] = [new URL(a), new URL(b)];
    x.hash = y.hash = "";
    return x.href === y.href;
  } catch {
    return false;
  }
};

/**
 * Work out how to sign in to the MCP server at `serverUrl`. Throws a `SignInDiscoveryError` that says what is wrong
 * when the server asks for no sign-in, cannot be reached, or publishes metadata we cannot trust or use.
 */
export async function discoverSignIn(serverUrl: string, opts: DiscoverOptions = {}): Promise<SignInServer> {
  const allowPrivate = opts.allowPrivateNetworks ?? false;
  const net: Net = { allowPrivate, timeoutMs: opts.timeoutMs ?? 10_000, signal: opts.signal };
  let resource: URL;
  try {
    resource = remoteUrl(serverUrl);
  } catch (e) {
    throw new SignInDiscoveryError(`the server address ${(e as Error).message}`);
  }
  resource.hash = "";

  // 1. Ask the server for something without signing in. A server that wants a sign-in answers 401 and says where to look.
  const probe = await fetchOnce(resource, "the MCP server", net, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "deorbital", version: "1" } } })),
    maxBytes: 4096,
  });
  if (probe.status >= 200 && probe.status < 300) throw new SignInDiscoveryError("the server did not ask for a sign-in");
  if (probe.status !== 401) throw new SignInDiscoveryError(`the server answered HTTP ${probe.status}, not a request to sign in`);
  const challenge = bearerParams(probe.headers["www-authenticate"]);

  // 2. The server's own description of itself: which sign-in server it trusts, and the scopes it knows.
  const candidates: URL[] = [];
  if (challenge.resource_metadata !== undefined) candidates.push(endpoint(challenge.resource_metadata, "the sign-in details address the server gave", allowPrivate));
  candidates.push(wellKnown(resource, "oauth-protected-resource"), new URL(`${resource.origin}/.well-known/oauth-protected-resource`));
  const unique = candidates.filter((u, i) => candidates.findIndex((v) => v.href === u.href) === i);
  const { json: described } = await firstDocument(unique, "the server's sign-in details", net);
  if (!isRecord(described)) throw new SignInDiscoveryError("the server's sign-in details are not an object");
  if (typeof described.resource !== "string" || !sameAddress(described.resource, resource.href)) {
    throw new SignInDiscoveryError("the server's sign-in details are for a different address, so they are not trusted");
  }
  const named = strings(described.authorization_servers);
  if (!named || named.length === 0) throw new SignInDiscoveryError("the server does not say which server signs people in");
  const issuerText = named[0]!;
  const issuer = endpoint(issuerText, "the sign-in server's address", allowPrivate);
  if (issuer.search !== "" || issuer.hash !== "") throw new SignInDiscoveryError("the sign-in server's address has a query or fragment");

  // 3. The sign-in server's metadata. Its issuer must be the one we asked for, or anyone could answer for it.
  const path = issuer.pathname.replace(/\/+$/, "");
  const asCandidates = [
    new URL(`${issuer.origin}/.well-known/oauth-authorization-server${path}`),
    new URL(`${issuer.origin}/.well-known/openid-configuration${path}`),
    new URL(`${issuer.origin}${path}/.well-known/openid-configuration`),
  ];
  const { json: meta } = await firstDocument(asCandidates.filter((u, i) => asCandidates.findIndex((v) => v.href === u.href) === i), "the sign-in server's details", net);
  if (!isRecord(meta)) throw new SignInDiscoveryError("the sign-in server's details are not an object");
  if (meta.issuer !== issuerText) throw new SignInDiscoveryError("the sign-in server's details name a different issuer than the one the MCP server trusts, so they are not trusted");

  const authorizationEndpoint = endpoint(meta.authorization_endpoint, "the sign-in server's authorization address", allowPrivate);
  const tokenEndpoint = endpoint(meta.token_endpoint, "the sign-in server's token address", allowPrivate);
  const methods = strings(meta.code_challenge_methods_supported);
  if (!methods?.includes("S256")) throw new SignInDiscoveryError("the sign-in server does not support PKCE (S256), so Deorbital will not sign in to it");
  const responseTypes = strings(meta.response_types_supported);
  if (responseTypes && !responseTypes.includes("code")) throw new SignInDiscoveryError("the sign-in server does not offer the authorization code flow");
  const grants = strings(meta.grant_types_supported);
  if (grants && !grants.includes("authorization_code")) throw new SignInDiscoveryError("the sign-in server does not offer the authorization code flow");

  const registration: ClientRegistration =
    meta.registration_endpoint === undefined
      ? { kind: "client-id-needed" }
      : { kind: "dynamic", endpoint: endpoint(meta.registration_endpoint, "the sign-in server's registration address", allowPrivate).href };

  return {
    resource: resource.href,
    issuer: issuerText,
    authorizationEndpoint: authorizationEndpoint.href,
    tokenEndpoint: tokenEndpoint.href,
    registration,
    scopesSupported: strings(described.scopes_supported) ?? strings(meta.scopes_supported) ?? [],
    ...(challenge.scope?.trim() ? { challengeScope: challenge.scope.trim() } : {}),
  };
}
