import type { OwnerId } from "../db/owner.ts";
import { exchange, type Exchange, type Received } from "../tools/public-net.ts";
import type { McpTokens } from "../vault/mcp-tokens.ts";

/**
 * The only code that puts a stored sign-in token on the wire. It sends the token with a request for the one URL the
 * token was stored for, and with no other request. The match is on the whole parsed URL (scheme, host, port, path and
 * query), so another host, port or path, or a look-alike name, gets no token. The caller never sets the `authorization`
 * header: any it passes is dropped, so this is the one place that decides. A redirect from a request that carried the
 * token is an error, so the token is never offered to wherever the server pointed.
 */
export function createTokenRequests(tokens: Pick<McpTokens, "useToken" | "has">, send: (url: URL, o: Exchange) => Promise<Received> = exchange) {
  return {
    async send(owner: OwnerId, url: URL, o: Exchange): Promise<Received> {
      if (url.username || url.password) throw new Error("the address must not contain a username or password; credentials are never sent");
      const headers = Object.fromEntries(Object.entries(o.headers).filter(([name]) => name.toLowerCase() !== "authorization"));
      if (!tokens.has(owner, url.href)) return send(url, { ...o, headers });

      const received = await tokens.useToken(owner, url.href, (token) => send(url, { ...o, headers: { ...headers, authorization: `Bearer ${token}` } }));
      if (received.status >= 300 && received.status < 400) {
        throw new Error("the server redirected the request; a sign-in token is never sent to another address");
      }
      return received;
    },
  };
}

export type TokenRequests = ReturnType<typeof createTokenRequests>;
