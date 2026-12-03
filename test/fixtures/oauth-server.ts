// Test helper: an MCP server that wants a sign-in, and the OAuth server that signs people in to it, on 127.0.0.1.
// It publishes the metadata a real pair would (RFC 9728 and RFC 8414), and every option breaks one thing about it.
// It records every request it gets.
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type OAuthSeen = { method: string; path: string; headers: IncomingHttpHeaders };
export type OAuthFixtureOptions = {
  /** What the MCP server answers to an unsigned request. Default 401. */
  mcpStatus?: number;
  /** Point `WWW-Authenticate` at the metadata. Default true. With false, only the well-known addresses are left. */
  header?: boolean;
  /** The `scope` the 401 asks for. */
  challengeScope?: string;
  /** Where the protected resource metadata is. `path` is the RFC 9728 address, `root` only the origin's, `none` a 404, `not-json` and `redirect` break it. */
  resourceMetadata?: "path" | "root" | "none" | "not-json" | "redirect" | "huge" | "error";
  /** The `resource` the metadata claims. Default: the MCP server's own address. */
  resource?: string;
  /** The `authorization_servers` the metadata lists. `none` leaves the field out. */
  authorizationServers?: "self" | "none";
  scopesSupported?: string[];
  /** The sign-in server's issuer path, as for a multi-tenant server: `/tenant`. Default none. */
  issuerPath?: string;
  /** Where the sign-in server's metadata is. */
  serverMetadata?: "oauth" | "oidc" | "oidc-append" | "none" | "redirect";
  /** The issuer the sign-in server's own metadata claims. Default: its real one. */
  metadataIssuer?: string;
  /** The server's scopes_supported, when the resource lists none. */
  serverScopes?: string[];
  registration?: boolean;
  /** `code_challenge_methods_supported`. `absent` leaves the field out. */
  pkce?: string[] | "absent";
  responseTypes?: string[];
  grantTypes?: string[];
  /** Never answers the sign-in server's metadata, so the caller has to give up. */
  hangMetadata?: boolean;
};

export type OAuthFixture = { url: string; origin: string; issuer: string; seen: OAuthSeen[]; paths(): string[]; close(): Promise<void> };

export async function startOAuthFixture(opts: OAuthFixtureOptions = {}): Promise<OAuthFixture> {
  const seen: OAuthSeen[] = [];
  const {
    mcpStatus = 401,
    header = true,
    resourceMetadata = "path",
    authorizationServers = "self",
    serverMetadata = "oauth",
    registration = true,
    pkce = ["S256"],
    issuerPath = "",
  } = opts;
  let origin = "";
  const issuer = () => `${origin}${issuerPath}`;
  const mcpPath = "/mcp";
  const resourceAt = `/.well-known/oauth-protected-resource${mcpPath}`;
  const rootAt = "/.well-known/oauth-protected-resource";
  const serverAt: Record<string, string> = {
    oauth: `/.well-known/oauth-authorization-server${issuerPath}`,
    oidc: `/.well-known/openid-configuration${issuerPath}`,
    "oidc-append": `${issuerPath}/.well-known/openid-configuration`,
    redirect: `/.well-known/oauth-authorization-server${issuerPath}`,
  };

  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0]!;
      seen.push({ method: req.method ?? "", path, headers: req.headers });
      const json = (body: unknown, status = 200) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

      if (path === mcpPath) {
        if (mcpStatus === 307) return void res.writeHead(307, { location: `${origin}/elsewhere` }).end();
        if (mcpStatus !== 401) return void res.writeHead(mcpStatus, { "content-type": "application/json" }).end("{}");
        const params = [header ? `resource_metadata="${origin}${resourceAt}"` : "", opts.challengeScope ? `scope="${opts.challengeScope}"` : ""].filter(Boolean);
        return void res.writeHead(401, { "www-authenticate": `Bearer realm="mcp"${params.map((p) => `, ${p}`).join("")}` }).end();
      }

      const resourceDoc = () => ({
        resource: opts.resource ?? `${origin}${mcpPath}`,
        ...(authorizationServers === "self" ? { authorization_servers: [issuer()] } : {}),
        ...(opts.scopesSupported ? { scopes_supported: opts.scopesSupported } : {}),
        bearer_methods_supported: ["header"],
      });
      if (path === resourceAt || path === rootAt) {
        const here = resourceMetadata === "path" ? resourceAt : resourceMetadata === "root" ? rootAt : "";
        if (resourceMetadata === "redirect") return void res.writeHead(302, { location: `${origin}/elsewhere` }).end();
        if (resourceMetadata === "not-json") return void res.writeHead(200, { "content-type": "text/html" }).end("<html>not json</html>");
        if (resourceMetadata === "huge") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ filler: "x".repeat(300 * 1024) }));
        if (resourceMetadata === "error") return void res.writeHead(500).end();
        if (path === here) return json(resourceDoc());
        return void res.writeHead(404).end();
      }

      const serverDoc = () => ({
        issuer: opts.metadataIssuer ?? issuer(),
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        ...(registration ? { registration_endpoint: `${origin}/register` } : {}),
        ...(pkce === "absent" ? {} : { code_challenge_methods_supported: pkce }),
        response_types_supported: opts.responseTypes ?? ["code"],
        ...(opts.grantTypes ? { grant_types_supported: opts.grantTypes } : {}),
        ...(opts.serverScopes ? { scopes_supported: opts.serverScopes } : {}),
      });
      if (Object.values(serverAt).includes(path)) {
        if (opts.hangMetadata) return;
        if (serverMetadata === "redirect") return void res.writeHead(301, { location: `${origin}/elsewhere` }).end();
        if (serverMetadata !== "none" && path === serverAt[serverMetadata]) return json(serverDoc());
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${origin}${mcpPath}`,
    origin,
    get issuer() {
      return issuer();
    },
    seen,
    paths: () => seen.map((s) => `${s.method} ${s.path}`),
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}
