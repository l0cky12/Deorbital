/**
 * The tools a bot can be permitted to use in v1. The tool issues (web, HTTP, workspace files) implement
 * these and own this list. `ask_user` lets a bot stop and ask its owner a question. `memory` lets it keep notes
 * across chats. `mcp` offers the tools of the MCP servers the operator configured; it is one grant and one approval rule for all of them. Shell, computer use and screen control are out of v1.
 */
export const TOOLS = ["web_search", "web_browse", "http_request", "workspace_files", "ask_user", "memory", "mcp"] as const;
export type ToolName = (typeof TOOLS)[number];
