import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { DiscoveryError, type Discovery } from "./discovery.ts";
import { registerClient, validClientId, type RegistrationOptions } from "./registration.ts";

/** The server cannot register clients and the owner has not typed a client id: the owner has to type one. Nothing was stored. */
export class ClientIdNeeded extends DiscoveryError {}

export type McpClientId = { clientId: string; source: "registered" | "typed"; reused: boolean };

type Row = { issuer: string; redirect_uri: string; client_id: string; source: "registered" | "typed" };

/**
 * The client id kept for an owner's server, and the authorization server it was made with. A refresh needs only these: it
 * does not use the callback address, so it does not depend on which address the browser reached Deorbital at.
 */
export function findMcpClient(db: DatabaseSync, owner: OwnerId, resource: string): { issuer: string; clientId: string } | undefined {
  const row = db.prepare("SELECT issuer, client_id FROM mcp_clients WHERE owner_id = ? AND server_url = ?").get(owner, resource) as { issuer: string; client_id: string } | undefined;
  return row && { issuer: row.issuer, clientId: row.client_id };
}

/** Forget the client id for a server, for example when the owner disconnects it. False if there was none. */
export const forgetMcpClient = (db: DatabaseSync, owner: OwnerId, resource: string): boolean =>
  db.prepare("DELETE FROM mcp_clients WHERE owner_id = ? AND server_url = ?").run(owner, resource).changes > 0;

/**
 * The client ids an owner signs in to remote MCP servers with, one per owner and server URL (#270). A client id is not a
 * secret; there is no client secret anywhere here.
 */
export function createMcpClients(db: DatabaseSync, opts: RegistrationOptions) {
  const find = (owner: OwnerId, resource: string) =>
    db.prepare("SELECT issuer, redirect_uri, client_id, source FROM mcp_clients WHERE owner_id = ? AND server_url = ?").get(owner, resource) as Row | undefined;
  const keep = (owner: OwnerId, d: Discovery, clientId: string, source: Row["source"]) =>
    db
      .prepare(
        `INSERT INTO mcp_clients (owner_id, server_url, issuer, redirect_uri, client_id, source) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner_id, server_url) DO UPDATE SET issuer = excluded.issuer, redirect_uri = excluded.redirect_uri, client_id = excluded.client_id, source = excluded.source`,
      )
      .run(owner, d.resource, d.issuer, opts.redirectUri, clientId, source);

  return {
    /**
     * The client id to sign in with. A typed id wins and is kept. Otherwise one kept before is reused while it is for the same
     * authorization server and callback. Otherwise the server registers one. A server that cannot register, and no typed id,
     * is ClientIdNeeded. A refused or failed registration throws and keeps nothing.
     */
    async resolve(owner: OwnerId, discovery: Discovery, typedClientId?: string): Promise<McpClientId> {
      if (typedClientId !== undefined && typedClientId !== "") {
        if (!validClientId(typedClientId)) throw new DiscoveryError("the client id must be 1 to 256 visible characters with no spaces");
        keep(owner, discovery, typedClientId, "typed");
        return { clientId: typedClientId, source: "typed", reused: false };
      }
      const kept = find(owner, discovery.resource);
      if (kept && kept.issuer === discovery.issuer && kept.redirect_uri === opts.redirectUri) return { clientId: kept.client_id, source: kept.source, reused: true };
      if (discovery.registrationEndpoint === null) {
        throw new ClientIdNeeded("this server cannot register clients, so a client id is needed. Get one from the server's own sign-in settings and enter it here.");
      }
      const clientId = await registerClient(discovery, opts);
      keep(owner, discovery, clientId, "registered");
      return { clientId, source: "registered", reused: false };
    },

    /** Forget the client id for a server, for example when the owner disconnects it. False if there was none. */
    forget: (owner: OwnerId, resource: string): boolean => forgetMcpClient(db, owner, resource),
  };
}

export type McpClients = ReturnType<typeof createMcpClients>;
