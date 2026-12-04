import { createHash } from "node:crypto";
import type { OwnerId } from "../db/owner.ts";
import { exchange, type Exchange, type Received } from "../tools/public-net.ts";
import type { McpTokens } from "../vault/mcp-tokens.ts";
import { SignInTrouble } from "./http.ts";

/** How long before its stated expiry an access token is renewed instead of sent. */
const EXPIRY_MARGIN_MS = 30_000;

/** A fingerprint of a token, so a request can tell whether the stored token changed while it was out. Kept in memory only. */
const fingerprint = (token: string): string => createHash("sha256").update(token).digest("base64url");

/**
 * The only code that puts a stored access token on the wire. It sends the token with a request for the one URL the
 * token was stored for, and with no other request. The match is on the whole parsed URL (scheme, host, port, path and
 * query), so another host, port or path, or a look-alike name, gets no token. The caller never sets the `authorization`
 * header: any it passes is dropped, so this is the one place that decides. A redirect from a request that carried the
 * token is an error, so the token is never offered to wherever the server pointed.
 *
 * With `refresh` (#208), a token past its stated expiry is renewed before it is sent, and a request the server answers 401
 * is sent once more after a renewal. A renewal that cannot happen throws the refresh's SignInLost or RenewFailed.
 */
export function createTokenRequests(
  tokens: Pick<McpTokens, "useToken" | "has" | "expiresAt">,
  send: (url: URL, o: Exchange) => Promise<Received> = exchange,
  refresh?: (owner: OwnerId, url: string) => Promise<void>,
  now: () => number = Date.now,
) {
  /** Send with the token stored now. Resolves with the reply and the fingerprint of the token that went with it. */
  async function withToken(owner: OwnerId, url: URL, o: Exchange, headers: Record<string, string>): Promise<{ received: Received; sent: string }> {
    let sent = "";
    const received = await tokens.useToken(owner, url.href, (token) => {
      sent = fingerprint(token);
      return send(url, { ...o, headers: { ...headers, authorization: `Bearer ${token}` } });
    });
    if (received.status >= 300 && received.status < 400) {
      throw new SignInTrouble("the server redirected the request; a sign-in token is never sent to another address");
    }
    return { received, sent };
  }

  return {
    async send(owner: OwnerId, url: URL, o: Exchange): Promise<Received> {
      if (url.username || url.password) throw new Error("the address must not contain a username or password; credentials are never sent");
      const headers = Object.fromEntries(Object.entries(o.headers).filter(([name]) => name.toLowerCase() !== "authorization"));
      if (!tokens.has(owner, url.href)) return send(url, { ...o, headers });

      const expiry = tokens.expiresAt(owner, url.href);
      if (refresh && expiry && expiry.getTime() - EXPIRY_MARGIN_MS <= now()) await refresh(owner, url.href);

      const first = await withToken(owner, url, o, headers);
      if (first.received.status !== 401 || !refresh) return first.received;
      // Renew only if the token the server refused is still the stored one: another request may have renewed it already.
      const current = tokens.has(owner, url.href) ? tokens.useToken(owner, url.href, fingerprint) : undefined;
      if (current === first.sent) await refresh(owner, url.href);
      if (!tokens.has(owner, url.href)) return first.received;
      return (await withToken(owner, url, o, headers)).received;
    },
  };
}

export type TokenRequests = ReturnType<typeof createTokenRequests>;
