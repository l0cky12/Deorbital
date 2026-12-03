import { isRecord } from "../providers/types.ts";
import { exchange, isBlockedAddress, type Exchange, type Received } from "../tools/public-net.ts";
import { DiscoveryError, type Discovery } from "./discovery.ts";

/**
 * Dynamic client registration (RFC 7591) for signing in to a remote MCP server (#270). Deorbital registers as a public
 * client: one redirect URI (its own callback), no client secret asked for, PKCE at sign-in. The request goes through the
 * same network edge as the other tools: public addresses only unless the operator opts in, no redirects, byte and time caps.
 */

export type RegistrationOptions = {
  /** Deorbital's callback address: the only redirect URI the server is told about. */
  redirectUri: string;
  allowPrivateNetworks?: boolean;
  timeoutMs?: number;
  /** For tests: stands in for the network edge. */
  send?: (url: URL, o: Exchange) => Promise<Received>;
};

const MAX_REPLY_BYTES = 64 * 1024;
export const MAX_CLIENT_ID_CHARS = 256;

/** A client id as OAuth allows it: visible characters, no whitespace, not empty, not huge. */
export const validClientId = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= MAX_CLIENT_ID_CHARS && /^[\x21-\x7e]+$/.test(value);

/** What a server said, cut short and with anything but printable text taken out, so it is safe to show. */
const plain = (value: unknown): string => (typeof value === "string" ? value.replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 200) : "");

/**
 * Register a client with the server's registration endpoint and return its client id. Throws DiscoveryError, with a message
 * the owner can read, when the server has no registration endpoint, refuses, or answers with something that cannot be trusted.
 */
export async function registerClient(discovery: Discovery, opts: RegistrationOptions): Promise<string> {
  if (discovery.registrationEndpoint === null) throw new DiscoveryError("this server cannot register clients");
  const { allowPrivateNetworks = false, timeoutMs = 10_000, send = exchange } = opts;
  const url = new URL(discovery.registrationEndpoint);
  const body = Buffer.from(
    JSON.stringify({
      client_name: "Deorbital",
      redirect_uris: [opts.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  );

  let got: Received;
  try {
    got = await send(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body, allowPrivate: allowPrivateNetworks, maxBytes: MAX_REPLY_BYTES, timeoutMs });
  } catch (err) {
    if (isBlockedAddress(err)) throw new DiscoveryError("that address is not on the public internet. Set DEORBITAL_ALLOW_PRIVATE_NETWORKS=1 to allow it");
    throw new DiscoveryError(`could not reach ${url.origin} to register (${err instanceof Error ? err.message : "failed"})`);
  }
  if (got.status >= 300 && got.status < 400) throw new DiscoveryError(`${url.origin} answered the registration with a redirect, which is not followed`);
  if (got.truncated) throw new DiscoveryError(`the registration reply from ${url.origin} is too large`);

  let reply: unknown;
  try {
    reply = JSON.parse(got.body.toString("utf8"));
  } catch {
    reply = undefined;
  }
  if (got.status !== 200 && got.status !== 201) {
    const why = isRecord(reply) ? plain(reply.error_description) || plain(reply.error) : "";
    throw new DiscoveryError(`${url.origin} refused to register Deorbital (HTTP ${got.status}${why ? `: ${why}` : ""})`);
  }
  if (!isRecord(reply)) throw new DiscoveryError(`the registration reply from ${url.origin} is not a JSON object`);
  if (!validClientId(reply.client_id)) throw new DiscoveryError(`the registration reply from ${url.origin} has no usable client id`);
  // We asked for the one callback and no secret. A reply that registered another address, or a client that signs in with a
  // secret, is not what we asked for, so it is not used. A client secret in the reply is ignored and never kept.
  if (reply.redirect_uris !== undefined && !(Array.isArray(reply.redirect_uris) && reply.redirect_uris.length === 1 && reply.redirect_uris[0] === opts.redirectUri)) {
    throw new DiscoveryError(`${url.origin} registered a different callback address than Deorbital's, so it is refused`);
  }
  if (reply.token_endpoint_auth_method !== undefined && reply.token_endpoint_auth_method !== "none") {
    throw new DiscoveryError(`${url.origin} made Deorbital a client that signs in with a secret, which is not supported`);
  }
  return reply.client_id;
}
