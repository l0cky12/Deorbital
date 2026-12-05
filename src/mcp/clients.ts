import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";
import { open, seal } from "../vault/crypto.ts";
import { DiscoveryError, type Discovery } from "./discovery.ts";
import { registerClient, validClientId, type RegistrationOptions } from "./registration.ts";

/** The server cannot register clients and the owner has not typed a client id: the owner has to type one. Nothing was stored. */
export class ClientIdNeeded extends DiscoveryError {}

/** `clientSecret` is there only for a typed or shipped client that came with one. It is sent to the server's token endpoint and nowhere else. */
export type McpClientId = { clientId: string; clientSecret?: string; source: "registered" | "typed" | "shipped"; reused: boolean };

/**
 * The OAuth client of type Desktop app that Deorbital signs in to Google with, so an owner never types a client id (#411). Its
 * "secret" is not confidential by Google's own rules, but it is still kept out of the code and read from the environment.
 * `hosts` are the only hosts it is for: a server's issuer, authorization endpoint and token endpoint must all be on them, so a
 * server that names Google's sign-in page but its own token endpoint never receives the code, the verifier or the secret.
 */
export type ShippedClient = { hosts: string[]; clientId: string; clientSecret?: string };

const GOOGLE_HOSTS = ["accounts.google.com", "oauth2.googleapis.com"];

/** Google's Desktop client from `DEORBITAL_GOOGLE_CLIENT_ID` and `DEORBITAL_GOOGLE_CLIENT_SECRET`, or undefined while the id is unset. */
export function googleClientFromEnv(env: Record<string, string | undefined>): ShippedClient | undefined {
  const clientId = env.DEORBITAL_GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.DEORBITAL_GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId) return undefined;
  if (!validClientId(clientId)) throw new Error("DEORBITAL_GOOGLE_CLIENT_ID must be 1 to 256 visible characters with no spaces");
  if (clientSecret && !validClientSecret(clientSecret)) throw new Error("DEORBITAL_GOOGLE_CLIENT_SECRET must be 1 to 512 visible characters with no spaces");
  return { hosts: GOOGLE_HOSTS, clientId, ...(clientSecret ? { clientSecret } : {}) };
}

/** The shipped client, when it is configured and every address in the server's sign-in details is on its hosts. It is never stored: a refresh asks again. */
export function shippedClientFor(shipped: ShippedClient | undefined, discovery: Pick<Discovery, "issuer" | "authorizationEndpoint" | "tokenEndpoint">): ShippedClient | undefined {
  if (!shipped) return undefined;
  try {
    return [discovery.issuer, discovery.authorizationEndpoint, discovery.tokenEndpoint].every((u) => shipped.hosts.includes(new URL(u).hostname)) ? shipped : undefined;
  } catch {
    return undefined;
  }
}

type Row = { issuer: string; redirect_uri: string; client_id: string; source: "registered" | "typed"; client_secret: Uint8Array | null };

/** The context a client secret is sealed to: its owner and the one server URL, so it cannot be moved to another. */
const secretContext = (owner: OwnerId, resource: string) => `mcp-client-secret:${owner}:${resource}`;
const MAX_CLIENT_SECRET_CHARS = 512;
export const validClientSecret = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= MAX_CLIENT_SECRET_CHARS && /^[\x21-\x7e]+$/.test(value);

/**
 * The client kept for an owner's server, and the authorization server it was made with. A refresh needs only these: it
 * does not use the callback address, so it does not depend on which address the browser reached Deorbital at. A kept
 * secret is opened with `key`; without the key, or if it cannot be opened, there is no client to renew with.
 */
export function findMcpClient(db: DatabaseSync, owner: OwnerId, resource: string, key?: Buffer): { issuer: string; clientId: string; clientSecret?: string } | undefined {
  const row = db.prepare("SELECT issuer, client_id, client_secret FROM mcp_clients WHERE owner_id = ? AND server_url = ?").get(owner, resource) as
    | { issuer: string; client_id: string; client_secret: Uint8Array | null }
    | undefined;
  if (!row) return undefined;
  if (row.client_secret === null) return { issuer: row.issuer, clientId: row.client_id };
  if (!key) return undefined;
  try {
    return { issuer: row.issuer, clientId: row.client_id, clientSecret: open(key, secretContext(owner, resource), row.client_secret) };
  } catch {
    return undefined;
  }
}

/** Forget the client id for a server, for example when the owner disconnects it. False if there was none. */
export const forgetMcpClient = (db: DatabaseSync, owner: OwnerId, resource: string): boolean =>
  db.prepare("DELETE FROM mcp_clients WHERE owner_id = ? AND server_url = ?").run(owner, resource).changes > 0;

/**
 * The client ids an owner signs in to remote MCP servers with, one per owner and server URL (#270). A client id is not a
 * secret. A client secret is kept only when the owner typed one with a client id, sealed with `key`.
 */
export function createMcpClients(db: DatabaseSync, opts: RegistrationOptions & { key?: Buffer; shipped?: ShippedClient }) {
  const find = (owner: OwnerId, resource: string) =>
    db.prepare("SELECT issuer, redirect_uri, client_id, source, client_secret FROM mcp_clients WHERE owner_id = ? AND server_url = ?").get(owner, resource) as Row | undefined;
  const keep = (owner: OwnerId, d: Discovery, clientId: string, source: Row["source"], secret: Buffer | null = null) =>
    db
      .prepare(
        `INSERT INTO mcp_clients (owner_id, server_url, issuer, redirect_uri, client_id, source, client_secret) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner_id, server_url) DO UPDATE SET issuer = excluded.issuer, redirect_uri = excluded.redirect_uri, client_id = excluded.client_id, source = excluded.source, client_secret = excluded.client_secret`,
      )
      .run(owner, d.resource, d.issuer, opts.redirectUri, clientId, source, secret);
  const openSecret = (owner: OwnerId, resource: string, sealed: Uint8Array | null): string | undefined => {
    if (sealed === null || !opts.key) return undefined;
    try {
      return open(opts.key, secretContext(owner, resource), sealed);
    } catch {
      return undefined;
    }
  };

  return {
    /**
     * The client id to sign in with. A typed id wins and is kept, with the secret typed beside it if any. Otherwise one kept
     * before is reused while it is for the same authorization server and callback. Otherwise the shipped client is used when it is
     * for this authorization server. Otherwise the server registers one. A server
     * that cannot register, and no typed id, is ClientIdNeeded. A refused or failed registration throws and keeps nothing.
     */
    async resolve(owner: OwnerId, discovery: Discovery, typedClientId?: string, typedSecret?: string): Promise<McpClientId> {
      const hasSecret = typedSecret !== undefined && typedSecret !== "";
      if (typedClientId !== undefined && typedClientId !== "") {
        if (!validClientId(typedClientId)) throw new DiscoveryError("the client id must be 1 to 256 visible characters with no spaces");
        if (hasSecret && !validClientSecret(typedSecret)) throw new DiscoveryError("the client secret must be 1 to 512 visible characters with no spaces");
        if (hasSecret && !opts.key) throw new DiscoveryError("a client secret cannot be kept here");
        keep(owner, discovery, typedClientId, "typed", hasSecret ? seal(opts.key!, secretContext(owner, discovery.resource), typedSecret) : null);
        return { clientId: typedClientId, ...(hasSecret ? { clientSecret: typedSecret } : {}), source: "typed", reused: false };
      }
      if (hasSecret) throw new DiscoveryError("a client secret needs the client id it belongs to. Enter both");
      const kept = find(owner, discovery.resource);
      if (kept && kept.issuer === discovery.issuer && kept.redirect_uri === opts.redirectUri) {
        const clientSecret = openSecret(owner, discovery.resource, kept.client_secret);
        if (kept.client_secret !== null && clientSecret === undefined) throw new ClientIdNeeded("the kept client secret cannot be read. Enter the client id and secret again.");
        return { clientId: kept.client_id, ...(clientSecret === undefined ? {} : { clientSecret }), source: kept.source, reused: true };
      }
      const shipped = shippedClientFor(opts.shipped, discovery);
      if (shipped) return { clientId: shipped.clientId, ...(shipped.clientSecret ? { clientSecret: shipped.clientSecret } : {}), source: "shipped", reused: false };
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
