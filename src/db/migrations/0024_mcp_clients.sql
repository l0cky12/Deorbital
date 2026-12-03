-- The client id an owner signs in to one remote MCP server with (#270): registered with the server (RFC 7591) or typed in by
-- the owner. A client id is not a secret, and no client secret is ever kept: Deorbital signs in as a public client with PKCE.
-- It is kept per owner and server URL so a second sign-in reuses it, and only while the authorization server and the callback
-- it was made for are still the ones in use.
CREATE TABLE mcp_clients (
  owner_id     TEXT NOT NULL REFERENCES users(id),
  server_url   TEXT NOT NULL CHECK (length(server_url) > 0),
  issuer       TEXT NOT NULL CHECK (length(issuer) > 0),
  redirect_uri TEXT NOT NULL CHECK (length(redirect_uri) > 0),
  client_id    TEXT NOT NULL CHECK (length(client_id) > 0),
  source       TEXT NOT NULL CHECK (source IN ('registered', 'typed')),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (owner_id, server_url)
);
