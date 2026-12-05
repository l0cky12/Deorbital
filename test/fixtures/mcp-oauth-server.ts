// Test helper: a remote MCP server that wants a sign-in, and its own authorization server, on one 127.0.0.1 port.
// - POST /mcp answers MCP (initialize, tools/list, tools/call echo) only with a Bearer token it issued and has not revoked;
//   anything else is 401.
// - GET /.well-known/oauth-protected-resource/mcp and /.well-known/oauth-authorization-server describe the sign-in.
// - GET /authorize approves at once: it sends the browser on to redirect_uri with code=FIXTURE_CODE and the state it was given.
// - POST /token takes grant_type=authorization_code with FIXTURE_CODE, or grant_type=refresh_token, from client CLIENT_ID.
//   Each refresh rotates: new access and refresh tokens, and the old ones stop working.
// It records every request, with its Authorization header and, for /token, its form fields.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const CLIENT_ID = "fixture-client-id";
export const FIXTURE_CODE = "fixture-code";

export type OAuthSeen = { method: string; path: string; authorization: string | undefined; form?: Record<string, string>; rpc?: string };
export type OAuthFixtureOptions = {
  /** Seconds the token endpoint says a new access token lasts. Undefined leaves expires_in out. */
  expiresIn?: number;
  /** Answer /token with this status and no tokens, as a sign-in server that is down or refuses would. */
  tokenStatus?: () => number | undefined;
  /** Hold each /token reply until this resolves. */
  tokenGate?: () => Promise<void>;
  /** The sign-in page the discovery document names, in place of this server's own /authorize. */
  authorizationEndpoint?: string;
};

export type OAuthFixture = {
  base: string;
  url: string;
  issuer: string;
  seen: OAuthSeen[];
  /** Make a fresh access and refresh token pair the server accepts, as a finished sign-in would. */
  issue(): { access: string; refresh: string };
  /** The access token stops working; the refresh token still does, as when an access token expires. */
  expireAccess(token: string): void;
  /** Every token stops working, as when the owner revokes Deorbital at the server. */
  revokeAll(): void;
  accepts(access: string): boolean;
  close(): Promise<void>;
};

export async function startOAuthFixture(opts: OAuthFixtureOptions = {}): Promise<OAuthFixture> {
  const access = new Set<string>();
  const refresh = new Set<string>();
  const seen: OAuthSeen[] = [];
  let n = 0;
  let base = "";
  const issue = () => {
    n += 1;
    const pair = { access: `FIXTURE-ACCESS-${n}-a8c1e0f7`, refresh: `FIXTURE-REFRESH-${n}-5b2d9e4c` };
    access.add(pair.access);
    refresh.add(pair.refresh);
    return pair;
  };

  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const path = (req.url ?? "").split("?")[0]!;
      const entry: OAuthSeen = { method: req.method ?? "", path, authorization: req.headers.authorization };
      seen.push(entry);
      const send = (status: number, value?: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(value === undefined ? "" : JSON.stringify(value));

      if (req.method === "GET" && path === "/.well-known/oauth-protected-resource/mcp") return send(200, { resource: `${base}/mcp`, authorization_servers: [base] });
      if (req.method === "GET" && path === "/.well-known/oauth-authorization-server") {
        return send(200, { issuer: base, authorization_endpoint: opts.authorizationEndpoint ?? `${base}/authorize`, token_endpoint: `${base}/token`, code_challenge_methods_supported: ["S256"] });
      }
      if (req.method === "GET" && path === "/authorize") {
        const asked = new URL(req.url ?? "", "http://fixture").searchParams;
        const back = new URL(asked.get("redirect_uri") ?? "");
        back.searchParams.set("code", FIXTURE_CODE);
        back.searchParams.set("state", asked.get("state") ?? "");
        return void res.writeHead(302, { location: back.href }).end();
      }
      if (req.method === "POST" && path === "/token") {
        const form = Object.fromEntries(new URLSearchParams(body));
        entry.form = form;
        if (opts.tokenGate) await opts.tokenGate();
        const forced = opts.tokenStatus?.();
        if (forced !== undefined) return send(forced, { error: "temporarily_unavailable" });
        if (form.grant_type === "authorization_code" && form.client_id === CLIENT_ID && form.code === FIXTURE_CODE) {
          const pair = issue();
          return send(200, { access_token: pair.access, refresh_token: pair.refresh, token_type: "Bearer", ...(opts.expiresIn === undefined ? {} : { expires_in: opts.expiresIn }) });
        }
        if (form.grant_type !== "refresh_token" || form.client_id !== CLIENT_ID || !refresh.has(form.refresh_token ?? "")) {
          return send(400, { error: "invalid_grant", error_description: `refresh token ${form.refresh_token} is not valid` });
        }
        refresh.delete(form.refresh_token!);
        const pair = issue();
        return send(200, { access_token: pair.access, refresh_token: pair.refresh, token_type: "Bearer", ...(opts.expiresIn === undefined ? {} : { expires_in: opts.expiresIn }) });
      }
      if (path === "/mcp") {
        if (req.method === "DELETE") return send(200);
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
        if (!token || !access.has(token)) return res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="/.well-known/oauth-protected-resource/mcp"' }).end();
        const msg = JSON.parse(body) as { id?: number; method: string; params?: Record<string, any> };
        entry.rpc = msg.method + (msg.params?.name ? `:${msg.params.name}` : "");
        if (msg.id === undefined) return void res.writeHead(202).end();
        const result =
          msg.method === "initialize"
            ? { protocolVersion: msg.params!.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "oauth-fixture", version: "1" } }
            : msg.method === "tools/list"
              ? { tools: [{ name: "echo", description: "Echo the text back.", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] }
              : { content: [{ type: "text", text: `echo: ${String(msg.params?.arguments?.text)}` }], isError: false };
        return send(200, { jsonrpc: "2.0", id: msg.id, result });
      }
      send(404);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    url: `${base}/mcp`,
    issuer: base,
    seen,
    issue,
    expireAccess: (token) => void access.delete(token),
    revokeAll: () => {
      access.clear();
      refresh.clear();
    },
    accepts: (token) => access.has(token),
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}
