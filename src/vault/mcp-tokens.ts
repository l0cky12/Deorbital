import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { open, seal } from "./crypto.ts";

export type McpTokenInput = { accessToken: string; refreshToken?: string };

/**
 * The one form a server URL is stored and matched in: parsed, with the host lower-cased, the default port dropped and
 * any fragment removed. The path and query stay as given, so a token for one path is not offered for another.
 */
export function tokenUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("the server URL is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("the server URL must start with http:// or https://");
  if (url.username || url.password) throw new Error("the server URL must not contain a username or password");
  url.hash = "";
  return url.href;
}

/** The context a token is sealed to: its owner, the one server URL, and which of the two tokens it is. */
const bind = (owner: OwnerId, serverUrl: string, kind: "access" | "refresh") => `mcp-token:${owner}:${serverUrl}:${kind}`;

type Row = { access_token: Uint8Array; refresh_token: Uint8Array | null };

/**
 * An owner's sign-in tokens for remote MCP servers, one set per server URL. There is deliberately no call that returns
 * a token: `useToken` and `useRefreshToken` hand it to a function that sends it to the URL it was stored for.
 */
export function createMcpTokens(db: DatabaseSync, key: Buffer) {
  const find = (owner: OwnerId, serverUrl: string): Row | undefined =>
    db.prepare("SELECT access_token, refresh_token FROM mcp_tokens WHERE owner_id = ? AND server_url = ?").get(owner, serverUrl) as Row | undefined;

  return {
    /** Keep the tokens for `serverUrl`, replacing any stored for it before. A failed write leaves the old ones in place. */
    store(owner: OwnerId, rawUrl: string, tokens: McpTokenInput): void {
      const serverUrl = tokenUrl(rawUrl);
      if (tokens.accessToken === "") throw new Error("an access token is required");
      const access = seal(key, bind(owner, serverUrl, "access"), tokens.accessToken);
      const refresh = tokens.refreshToken ? seal(key, bind(owner, serverUrl, "refresh"), tokens.refreshToken) : null;
      db.prepare(
        `INSERT INTO mcp_tokens (id, owner_id, server_url, access_token, refresh_token) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (owner_id, server_url) DO UPDATE SET access_token = excluded.access_token, refresh_token = excluded.refresh_token`,
      ).run(randomUUID(), owner, serverUrl, access, refresh);
    },

    /** Whether tokens are stored for `serverUrl`. Says nothing about them. */
    has(owner: OwnerId, rawUrl: string): boolean {
      return find(owner, tokenUrl(rawUrl)) !== undefined;
    },

    /** Returns false if `owner` had no tokens for that URL. */
    remove(owner: OwnerId, rawUrl: string): boolean {
      return db.prepare("DELETE FROM mcp_tokens WHERE owner_id = ? AND server_url = ?").run(owner, tokenUrl(rawUrl)).changes > 0;
    },

    /** Hand the access token for `serverUrl` to `fn`, which belongs to code that sends it to that URL. */
    useToken<T>(owner: OwnerId, rawUrl: string, fn: (token: string) => T): T {
      const serverUrl = tokenUrl(rawUrl);
      const row = find(owner, serverUrl);
      if (!row) throw new Error(`no sign-in token stored for ${serverUrl}`);
      return fn(open(key, bind(owner, serverUrl, "access"), row.access_token));
    },

    /** Hand the refresh token for `serverUrl` to `fn`. Throws if the server gave none. */
    useRefreshToken<T>(owner: OwnerId, rawUrl: string, fn: (token: string) => T): T {
      const serverUrl = tokenUrl(rawUrl);
      const row = find(owner, serverUrl);
      if (!row) throw new Error(`no sign-in token stored for ${serverUrl}`);
      if (!row.refresh_token) throw new Error(`no refresh token stored for ${serverUrl}`);
      return fn(open(key, bind(owner, serverUrl, "refresh"), row.refresh_token));
    },
  };
}

export type McpTokens = ReturnType<typeof createMcpTokens>;
