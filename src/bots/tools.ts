/**
 * The tools a bot can be permitted to use. The tool issues (web, HTTP, workspace files) implement
 * these and own this list. Shell, computer use and screen control are out of v1.
 */
export const TOOLS = ["web_search", "web_browse", "http_request", "workspace_files", "memory"] as const;
export type ToolName = (typeof TOOLS)[number];
