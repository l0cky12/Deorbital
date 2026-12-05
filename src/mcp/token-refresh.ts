import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import { exchange, isBlockedAddress, type Received } from "../tools/public-net.ts";
import { tokenUrl, type McpTokens } from "../vault/mcp-tokens.ts";
import { shippedClientFor, type ShippedClient } from "./clients.ts";
import { discover, DiscoveryError, type Discovery } from "./discovery.ts";
import { SignInRequired, SignInTrouble, type Send } from "./http.ts";

/**
 * Renewing an owner's sign-in to a remote MCP server (#208): the refresh token goes to the token endpoint the server's own
 * metadata names, with the client id the owner signed in with and the server URL as the resource (RFC 8707), and the
 * tokens that come back replace the old ones in one write. The refresh token is sent nowhere else.
 *
 * A refresh ends one of three ways, and none of them leaves a half-stored credential:
 * - renewed: the new tokens replace the old ones together;
 * - SignInLost: the sign-in cannot be renewed (the server refused the refresh token, or there is none to send). The stored
 *   tokens are deleted, so the server shows as needing a sign-in and nothing can use them again;
 * - RenewFailed: the sign-in server could not be reached or answered with something unusable. The stored tokens stay as
 *   they were, so a later call can try again.
 */

/** The sign-in cannot be renewed and its tokens are deleted. The owner has to sign in again. */
export class SignInLost extends SignInRequired {}
/** The sign-in could not be renewed this time. Nothing was changed. */
export class RenewFailed extends SignInTrouble {}

export const LOST_MESSAGE = "the sign-in to this server expired or was revoked. The owner has to sign in again in Settings";

export type TokenRefreshOptions = {
  tokens: Pick<McpTokens, "useRefreshToken" | "replace" | "remove" | "has">;
  /** The client kept for the owner's server (`findMcpClient`): its id, its secret if it has one, and the authorization server it was made with. */
  findClient: (owner: OwnerId, resource: string) => { issuer: string; clientId: string; clientSecret?: string } | undefined;
  /** Deorbital's own client for one authorization server: a sign-in made with it has no kept client, so a refresh asks for it here. */
  shipped?: ShippedClient;
  allowPrivateNetworks?: boolean;
  timeoutMs?: number;
  /** For tests: stands in for the network edge. */
  send?: Send;
  /** For tests: stands in for discovery. */
  discover?: (serverUrl: string) => Promise<Discovery>;
  now?: () => number;
};

const MAX_REPLY_BYTES = 64 * 1024;

export function createTokenRefresh(opts: TokenRefreshOptions) {
  const { tokens, findClient, allowPrivateNetworks = false, timeoutMs = 10_000, send = exchange, now = Date.now } = opts;
  const find = opts.discover ?? ((serverUrl: string) => discover(serverUrl, { allowPrivateNetworks, timeoutMs, send }));
  /** One refresh at a time per owner and server: a second caller waits for the first, so a rotated refresh token is spent once. */
  const inFlight = new Map<string, Promise<void>>();

  const lose = (owner: OwnerId, serverUrl: string): never => {
    tokens.remove(owner, serverUrl);
    throw new SignInLost(LOST_MESSAGE);
  };

  async function renew(owner: OwnerId, serverUrl: string): Promise<void> {
    let discovery: Discovery;
    try {
      discovery = await find(serverUrl);
    } catch (err) {
      throw new RenewFailed(`could not renew the sign-in to this server: ${err instanceof DiscoveryError ? err.message : "its sign-in details could not be read"}`);
    }
    if (discovery.resource !== serverUrl) throw new RenewFailed("could not renew the sign-in to this server: it names another resource than the one signed in to");
    const shipped = shippedClientFor(opts.shipped, discovery);
    const client = findClient(owner, serverUrl) ?? (shipped ? { issuer: discovery.issuer, clientId: shipped.clientId, clientSecret: shipped.clientSecret } : undefined);
    // Without the client id the sign-in was made with, or with a server that now names another authorization server, the
    // old tokens cannot be renewed and are not sent anywhere new.
    if (!client || client.issuer !== discovery.issuer) return lose(owner, serverUrl);

    const endpoint = new URL(discovery.tokenEndpoint);
    let got: Received;
    try {
      got = await tokens.useRefreshToken(owner, serverUrl, (refreshToken) => {
        const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.clientId, resource: serverUrl });
        if (client.clientSecret) body.set("client_secret", client.clientSecret);
        return send(endpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: Buffer.from(body.toString()),
          allowPrivate: allowPrivateNetworks,
          maxBytes: MAX_REPLY_BYTES,
          timeoutMs,
        });
      });
    } catch (err) {
      if (!tokens.has(owner, serverUrl)) throw new SignInLost(LOST_MESSAGE);
      if (err instanceof Error && /^no refresh token stored/.test(err.message)) return lose(owner, serverUrl);
      if (isBlockedAddress(err)) throw new RenewFailed("could not renew the sign-in: its token endpoint is not on the public internet");
      throw new RenewFailed("could not renew the sign-in: the sign-in server could not be reached. Try again later");
    }
    // What the server said is never shown: an error description could repeat the refresh token.
    if (got.status >= 300 && got.status < 400) throw new RenewFailed("could not renew the sign-in: the sign-in server answered with a redirect, which is not followed");
    // 400 and 401 are how a token endpoint refuses a refresh token or a client (RFC 6749 section 5.2): the sign-in is gone.
    if (got.status === 400 || got.status === 401) return lose(owner, serverUrl);
    if (got.status !== 200) throw new RenewFailed(`could not renew the sign-in: the sign-in server answered HTTP ${got.status}. Try again later`);
    if (got.truncated) throw new RenewFailed("could not renew the sign-in: the sign-in server's reply is too large");

    let reply: unknown;
    try {
      reply = JSON.parse(got.body.toString("utf8"));
    } catch {
      reply = undefined;
    }
    if (!isRecord(reply) || typeof reply.access_token !== "string" || reply.access_token === "") throw new RenewFailed("could not renew the sign-in: the sign-in server's reply has no access token");
    if (reply.token_type !== undefined && (typeof reply.token_type !== "string" || reply.token_type.toLowerCase() !== "bearer")) {
      throw new RenewFailed("could not renew the sign-in: the sign-in server gave a kind of token Deorbital cannot use");
    }
    if (reply.refresh_token !== undefined && (typeof reply.refresh_token !== "string" || reply.refresh_token === "")) {
      throw new RenewFailed("could not renew the sign-in: the sign-in server's reply has an unusable refresh token");
    }
    const seconds = reply.expires_in;
    const expiresAt = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? new Date(now() + seconds * 1000) : undefined;
    // `replace` changes only a row that is still there: a refresh that ends after a Disconnect stores nothing.
    if (!tokens.replace(owner, serverUrl, { accessToken: reply.access_token, refreshToken: reply.refresh_token as string | undefined, expiresAt })) {
      throw new SignInLost(LOST_MESSAGE);
    }
  }

  return {
    /** Renew the tokens stored for `rawUrl`. Resolves once new ones are stored; throws SignInLost or RenewFailed. */
    refresh(owner: OwnerId, rawUrl: string): Promise<void> {
      const serverUrl = tokenUrl(rawUrl);
      const key = `${owner}\u0000${serverUrl}`;
      let running = inFlight.get(key);
      if (!running) {
        running = renew(owner, serverUrl).finally(() => inFlight.delete(key));
        inFlight.set(key, running);
      }
      return running;
    },
  };
}

export type TokenRefresh = ReturnType<typeof createTokenRefresh>;
