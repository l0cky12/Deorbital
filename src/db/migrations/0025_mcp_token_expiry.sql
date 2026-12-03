-- When an owner's access token for a remote MCP server runs out (#208), as the token endpoint said with `expires_in`.
-- NULL when the server did not say. This is not a secret: it is a time, and the tokens stay sealed in their own columns.
ALTER TABLE mcp_tokens ADD COLUMN expires_at TEXT;
