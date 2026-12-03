import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { remoteUrl } from "./http.ts";
import { McpConfigError, SERVER_NAME, type McpRuntime } from "./mcp.ts";

/** A remote MCP server an owner added from Settings. It holds no token: sign-in tokens live in the vault, bound to the URL. */
export type StoredMcpServer = { id: string; name: string; url: string; createdAt: string };
type Row = { id: string; owner_id: string; name: string; url: string; created_at: string };

const toServer = (r: Row): StoredMcpServer => ({ id: r.id, name: r.name, url: r.url, createdAt: r.created_at });

/** The servers owners added from Settings (#272), kept in the database. The servers in mcp.json are not here. */
export function createMcpServers(db: DatabaseSync) {
  return {
    /** Throws McpConfigError for a bad name or address, or one the owner already has. */
    add(owner: OwnerId, input: { name: string; url: string }): StoredMcpServer {
      const name = input.name.trim();
      if (!SERVER_NAME.test(name)) throw new McpConfigError("the name must be 1 to 24 lower-case letters, digits or dashes, starting with a letter or digit");
      let url: string;
      try {
        url = remoteUrl(input.url).href;
      } catch (e) {
        throw new McpConfigError(`the address ${(e as Error).message}`);
      }
      if (db.prepare("SELECT 1 FROM mcp_servers WHERE owner_id = ? AND name = ?").get(owner, name)) throw new McpConfigError(`you already have a server named "${name}"`);
      if (db.prepare("SELECT 1 FROM mcp_servers WHERE owner_id = ? AND url = ?").get(owner, url)) throw new McpConfigError("you already have a server at that address");
      const id = randomUUID();
      db.prepare("INSERT INTO mcp_servers (id, owner_id, name, url) VALUES (?, ?, ?, ?)").run(id, owner, name, url);
      return toServer(db.prepare("SELECT * FROM mcp_servers WHERE id = ?").get(id) as Row);
    },

    list: (owner: OwnerId): StoredMcpServer[] => (db.prepare("SELECT * FROM mcp_servers WHERE owner_id = ? ORDER BY created_at, name").all(owner) as Row[]).map(toServer),

    /** Every owner's servers, for connecting them when the app starts. */
    listAll: (): (StoredMcpServer & { ownerId: OwnerId })[] =>
      (db.prepare("SELECT * FROM mcp_servers ORDER BY created_at, name").all() as Row[]).map((r) => ({ ...toServer(r), ownerId: r.owner_id as OwnerId })),

    get(owner: OwnerId, id: string): StoredMcpServer | undefined {
      const row = db.prepare("SELECT * FROM mcp_servers WHERE owner_id = ? AND id = ?").get(owner, id) as Row | undefined;
      return row && toServer(row);
    },

    /** Returns false if `owner` has no such server. */
    remove: (owner: OwnerId, id: string): boolean => db.prepare("DELETE FROM mcp_servers WHERE owner_id = ? AND id = ?").run(owner, id).changes > 0,
  };
}

export type McpServers = ReturnType<typeof createMcpServers>;

/**
 * Connect every saved server, all at once, as the app starts. One that is down or asks for a sign-in is reported to `onError`
 * and the rest go on: it stays saved, so the owner can see it in Settings and remove or fix it.
 */
export async function restoreMcpServers(
  store: Pick<McpServers, "listAll">,
  mcp: Pick<McpRuntime, "add">,
  onError: (server: string, message: string) => void,
): Promise<void> {
  await Promise.all(
    store.listAll().map(async (s) => {
      try {
        const status = await mcp.add(s.ownerId, { name: s.name, url: s.url });
        if (status.state !== "connected") onError(s.name, status.message ?? status.state);
      } catch (e) {
        onError(s.name, (e as Error).message);
      }
    }),
  );
}
