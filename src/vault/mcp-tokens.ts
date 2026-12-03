import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { open, seal } from "./crypto.ts";

/**
 * The sign-in tokens an owner holds for remote MCP servers, one row per owner and server URL.
 *
 * Like provider keys, a token is sealed with the vault key and has no way out except `useAccessToken` and
 * `useRefreshToken`, which decrypt it and hand it to a function. Unlike a provider key, a token is bound to the one
 * address it was issued for: the caller names the URL the request goes to, and a token stored for any other URL,
 * host, port, path or owner is not found. The sealed value is also tied to its owner, URL and kind, so a database row
 * edited to point at another URL does not decrypt.
 *
 * Nothing here is listed, exported or logged. `status` says whether there is a sign-in and when it expires, and
 * has no token in it.
 */

export type McpSignIn = { accessToken: string; refreshToken?: string; /** When the access token stops working, if the server said. */ expiresAt?: Date };
export type McpSignInStatus = { serverUrl: string; hasRefreshToken: boolean; expiresAt: string | null; updatedAt: string };

type Kind = "access" | "refresh";
type Row = { access_secret: Uint8Array; refresh_secret: Uint8Array | null };

/** The form of `raw` that a stored row and a request are compared in. Only http and https, no username or password, no fragment. */
export function mcpServerKey(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("an MCP server address must be a complete address such as https://mcp.example.com/mcp");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("an MCP server address must start with http:// or https://");
  if (url.username || url.password) throw new Error("an MCP server address must not contain a username or password");
  url.hash = "";
  return url.href;
}

const bind = (owner: OwnerId, serverUrl: string, kind: Kind) => `mcp-token:${kind}:${owner}:${serverUrl}`;

export function createMcpTokens(db: DatabaseSync, key: Buffer) {
  function use<T>(kind: Kind, owner: OwnerId, requestUrl: string, fn: (token: string) => T): T {
    const serverUrl = mcpServerKey(requestUrl);
    const row = db.prepare("SELECT access_secret, refresh_secret FROM mcp_tokens WHERE owner_id = ? AND server_url = ?").get(owner, serverUrl) as Row | undefined;
    const sealed = kind === "access" ? row?.access_secret : row?.refresh_secret;
    if (!sealed) throw new Error(`no ${kind} token stored for that server`);
    return fn(open(key, bind(owner, serverUrl, kind), sealed));
  }

  /** Whether `owner` is signed in to `serverUrl`, and until when. Never a token. */
  function status(owner: OwnerId, serverUrl: string): McpSignInStatus | undefined {
    const url = mcpServerKey(serverUrl);
    const row = db.prepare("SELECT refresh_secret IS NOT NULL AS refresh, expires_at, updated_at FROM mcp_tokens WHERE owner_id = ? AND server_url = ?").get(owner, url) as
      | { refresh: number; expires_at: string | null; updated_at: string }
      | undefined;
    return row && { serverUrl: url, hasRefreshToken: row.refresh === 1, expiresAt: row.expires_at, updatedAt: row.updated_at };
  }

  return {
    /** Keep `signIn` for `serverUrl`, replacing any earlier one whole, so a refresh token the server did not send again is not kept. */
    store(owner: OwnerId, serverUrl: string, signIn: McpSignIn): McpSignInStatus {
      const url = mcpServerKey(serverUrl);
      if (signIn.accessToken === "") throw new Error("an access token is required");
      if (signIn.refreshToken === "") throw new Error("a refresh token cannot be empty");
      if (signIn.expiresAt !== undefined && !Number.isFinite(signIn.expiresAt.getTime())) throw new Error("the expiry is not a valid date");
      db.prepare(
        `INSERT INTO mcp_tokens (owner_id, server_url, access_secret, refresh_secret, expires_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (owner_id, server_url) DO UPDATE SET access_secret = excluded.access_secret, refresh_secret = excluded.refresh_secret,
           expires_at = excluded.expires_at, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      ).run(
        owner,
        url,
        seal(key, bind(owner, url, "access"), signIn.accessToken),
        signIn.refreshToken === undefined ? null : seal(key, bind(owner, url, "refresh"), signIn.refreshToken),
        signIn.expiresAt?.toISOString() ?? null,
      );
      return status(owner, url)!;
    },

    status,

    /** Forget the sign-in. Returns false if there was none. */
    remove(owner: OwnerId, serverUrl: string): boolean {
      return db.prepare("DELETE FROM mcp_tokens WHERE owner_id = ? AND server_url = ?").run(owner, mcpServerKey(serverUrl)).changes > 0;
    },

    /**
     * Hand the access token to `fn`, which must be code that sends it to `requestUrl` and nowhere else. It throws,
     * without calling `fn`, unless `owner` has a token stored for exactly that URL.
     */
    useAccessToken<T>(owner: OwnerId, requestUrl: string, fn: (token: string) => T): T {
      return use("access", owner, requestUrl, fn);
    },

    /**
     * Hand the refresh token to `fn`, under the same URL rule. `requestUrl` is the MCP server the sign-in belongs to, which
     * is how the right row is found. The refresh call itself goes to the sign-in server's token endpoint, and that is
     * the caller's to check.
     */
    useRefreshToken<T>(owner: OwnerId, requestUrl: string, fn: (token: string) => T): T {
      return use("refresh", owner, requestUrl, fn);
    },
  };
}

export type McpTokens = ReturnType<typeof createMcpTokens>;
