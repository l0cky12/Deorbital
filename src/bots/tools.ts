import { ACP_RULE } from "../approvals/approvals.ts";

/**
 * The tools a bot can be permitted to use in v1. The tool issues (web, HTTP, workspace files) implement
 * these and own this list. `ask_user` lets a bot stop and ask its owner a question. `memory` lets it keep notes
 * across chats. `delegate` lets it hand a small task to another of the owner's bots, get a job id back at once, and be sent the short summary when it is done.
 * `browser` drives a headless browser, and exists only when Playwright and its Chromium are installed.
 * `mcp` offers the tools of the MCP servers the operator configured; it is one grant and one approval rule for all of them.
 * `run_command` runs one shell command in the bot's workspace under bubblewrap. It is offered only where bwrap works.
 */
export const TOOLS = ["web_search", "web_browse", "http_request", "workspace_files", "ask_user", "memory", "delegate", "run_command", "browser", "mcp"] as const;
export type ToolName = (typeof TOOLS)[number];

/** Every name a rule can be kept under: each tool, and the one rule for an ACP tool's own permission requests. */
export const RULE_TOOLS = [...TOOLS, ACP_RULE] as const;
export type RuleTool = (typeof RULE_TOOLS)[number];

/** The tools a bot with this scope may use: all of them for no scope (null), else the ones the scope names, in the order of `TOOLS`. */
export const toolsInScope = (scope: readonly ToolName[] | null): readonly ToolName[] => (scope === null ? TOOLS : TOOLS.filter((t) => scope.includes(t)));
