/**
 * The tools a bot can be permitted to use in v1. The tool issues (web, HTTP, workspace files) implement
 * these and own this list. `ask_user` lets a bot stop and ask its owner a question. `memory` lets it keep notes
 * across chats. `delegate` lets it hand a small task to another of the owner's bots and read back a short summary.
 * `mcp` offers the tools of the MCP servers the operator configured; it is one grant and one approval rule for all of them.
 * `computer` looks at a paired laptop's screen and acts on it, one approved action at a time. Only OpenRouter bots can have it.
 */
export const TOOLS = ["web_search", "web_browse", "http_request", "workspace_files", "ask_user", "memory", "delegate", "mcp", "computer"] as const;
export type ToolName = (typeof TOOLS)[number];

/** What a bot may run: every tool, except `computer`, which it gets only when its owner switched it on. Other stored grants are ignored. */
export const grantedTools = (stored: readonly ToolName[]): ToolName[] => TOOLS.filter((t) => t !== "computer" || stored.includes(t));
