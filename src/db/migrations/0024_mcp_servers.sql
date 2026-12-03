-- Remote MCP servers an owner adds from Settings (#272). The servers in mcp.json are unchanged and are the whole install's;
-- these belong to one owner, and only that owner's bots are offered their tools. There is no token here: sign-in tokens
-- live in the vault, bound to the server URL.
CREATE TABLE mcp_servers (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL REFERENCES users(id),
  name       TEXT NOT NULL CHECK (length(name) > 0),
  url        TEXT NOT NULL CHECK (length(url) > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (owner_id, name),
  UNIQUE (owner_id, url)
);
