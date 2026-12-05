import type { OwnerId } from "../db/owner.ts";
import { McpConfigError, type McpRuntime, type McpServerStatus } from "../mcp/mcp.ts";
import type { McpServers, StoredMcpServer } from "../mcp/servers.ts";
import { isRecord } from "../providers/types.ts";
import { HttpError } from "./http.ts";

/**
 * A server an owner added, and how it is doing: connected, needs a sign-in, or failed with a reason. `signedIn` says whether a
 * sign-in is stored for it: some servers list their tools to anyone and ask for a sign-in only when a tool is called.
 */
export type McpServerView = StoredMcpServer & Pick<McpServerStatus, "state" | "message" | "tools"> & { signedIn: boolean };

export type McpServersDeps = {
  store: McpServers;
  mcp: Pick<McpRuntime, "add" | "remove" | "status">;
  /**
   * Delete the owner's stored sign-in for a server URL: its tokens and the client id it was made with (#208). Returns
   * whether there was a sign-in to delete. Without it, Disconnect is not offered.
   */
  signOut?: (owner: OwnerId, url: string) => boolean;
  /** Whether the owner holds a sign-in for a server URL. Says nothing about the tokens. Without it every server reads as not signed in. */
  signedIn?: (owner: OwnerId, url: string) => boolean;
};

/**
 * The calls behind the Servers settings: list, add (connecting at once), disconnect and remove. Each only ever touches the
 * owner's own servers.
 */
export function createMcpServersApi({ store, mcp, signOut, signedIn }: McpServersDeps) {
  const view = (owner: OwnerId, s: StoredMcpServer, status?: McpServerStatus): McpServerView => ({
    ...s,
    state: status?.state ?? "failed",
    message: status ? status.message : "not connected",
    tools: status?.tools ?? 0,
    signedIn: signedIn?.(owner, s.url) ?? false,
  });

  return {
    list(owner: OwnerId): McpServerView[] {
      const byName = new Map(mcp.status(owner).map((s) => [s.name, s]));
      return store.list(owner).map((s) => view(owner, s, byName.get(s.name)));
    },

    /** Saves the server, then connects it. One that is down or asks for a sign-in is still saved, and says so. */
    async add(owner: OwnerId, body: unknown): Promise<McpServerView> {
      if (!isRecord(body) || typeof body.name !== "string" || typeof body.url !== "string") throw new HttpError(400, "send a name and a url");
      let saved: StoredMcpServer;
      try {
        saved = store.add(owner, { name: body.name, url: body.url });
      } catch (err) {
        if (err instanceof McpConfigError) throw new HttpError(/already/.test(err.message) ? 409 : 400, err.message);
        throw err;
      }
      try {
        return view(owner, saved, await mcp.add(owner, { name: saved.name, url: saved.url }));
      } catch (err) {
        store.remove(owner, saved.id); // the running app refused it (for example the name is one in mcp.json), so it is not kept
        if (err instanceof McpConfigError) throw new HttpError(/already/.test(err.message) ? 409 : 400, err.message);
        throw err;
      }
    },

    /**
     * Deletes the stored sign-in for the server and connects it again without one, so the server stays saved and the
     * status says what it is now (usually that it needs a sign-in). Nothing stored can be sent to it after this returns.
     */
    async disconnect(owner: OwnerId, id: string): Promise<McpServerView & { signedOut: boolean }> {
      if (!signOut) throw new HttpError(404, "not found");
      const server = store.get(owner, id);
      if (!server) throw new HttpError(404, "no such server");
      const signedOut = signOut(owner, server.url);
      await mcp.remove(owner, server.name);
      return { ...view(owner, server, await mcp.add(owner, { name: server.name, url: server.url })), signedOut };
    },

    /** Connects the owner's saved servers at `url` again, after a sign-in stored a token for it, so no restart is needed. */
    async reconnect(owner: OwnerId, url: string): Promise<void> {
      for (const s of store.list(owner).filter((s) => s.url === url)) {
        await mcp.remove(owner, s.name);
        await mcp.add(owner, { name: s.name, url: s.url });
      }
    },

    /** Stops offering the server's tools at once, and deletes its stored sign-in. Returns the removed server. */
    async remove(owner: OwnerId, id: string): Promise<StoredMcpServer> {
      const server = store.get(owner, id);
      if (!server) throw new HttpError(404, "no such server");
      store.remove(owner, id);
      signOut?.(owner, server.url);
      await mcp.remove(owner, server.name);
      return server;
    },
  };
}

export type McpServersApi = ReturnType<typeof createMcpServersApi>;
