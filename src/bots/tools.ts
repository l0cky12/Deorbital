/**
 * The tools a bot can be permitted to use in v1. The tool issues (web, HTTP, workspace files) implement
 * these and own this list. `ask_user` lets a bot stop and ask its owner a question. `memory` lets it keep notes
 * across chats. Shell, computer use and screen control are out of v1.
 */
export const TOOLS = ["web_search", "web_browse", "http_request", "workspace_files", "ask_user", "memory"] as const;
export type ToolName = (typeof TOOLS)[number];
