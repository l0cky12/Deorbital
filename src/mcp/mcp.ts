import { readFileSync } from "node:fs";
import { isRecord } from "../providers/types.ts";
import { connectStdio, type ConnectOptions, type McpCallResult, type McpClient, type McpServerConfig } from "./client.ts";
import { connectHttp } from "./http.ts";

/** One tool from one connected server, under the name the model sees. */
export type McpTool = {
  /** What the model calls it: `mcp_<server>_<tool>`. */
  name: string;
  server: string;
  /** The tool's own name on its server. */
  tool: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call(args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult>;
};

export type Mcp = { tools: readonly McpTool[]; close(): void };

export class McpConfigError extends Error {}

const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,23}$/;
/** What providers accept as a function name. */
const FUNCTION_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_DESCRIPTION_CHARS = 1000;

/**
 * Read the servers list. The file is `{ "servers": [{ "name": "files", "command": "node", "args": ["server.js"] }] }`
 * for a local server, and `{ "name": "docs", "url": "https://mcp.example.com/mcp" }` for a remote one.
 * There is no place for environment variables, headers or tokens: a server gets none of ours and none from here.
 */
export function parseMcpConfig(text: string): McpServerConfig[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new McpConfigError("the MCP config is not valid JSON");
  }
  if (!isRecord(doc) || !Array.isArray(doc.servers)) throw new McpConfigError('the MCP config must be an object with a "servers" list');
  const seen = new Set<string>();
  return doc.servers.map((raw, i): McpServerConfig => {
    const at = `servers[${i}]`;
    if (!isRecord(raw)) throw new McpConfigError(`${at} must be an object`);
    const remote = "url" in raw;
    const allowed = remote ? ["name", "url"] : ["name", "command", "args"];
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) {
        throw new McpConfigError(
          remote
            ? `${at} has "${key}", which is not supported. A remote server takes only name and url; headers and tokens are never sent`
            : `${at} has "${key}", which is not supported. Only name, command and args are; tokens and environment variables are never passed to a server`,
        );
      }
    }
    const { name } = raw;
    if (typeof name !== "string" || !SERVER_NAME.test(name)) throw new McpConfigError(`${at}.name must be 1 to 24 lowercase letters, digits or hyphens`);
    if (seen.has(name)) throw new McpConfigError(`${at}.name "${name}" is used twice`);
    seen.add(name);
    if (remote) return { name, url: parseRemoteUrl(raw.url, at) };
    const { command, args = [] } = raw;
    if (typeof command !== "string" || command.trim() === "") throw new McpConfigError(`${at}.command must be the program to run`);
    if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) throw new McpConfigError(`${at}.args must be a list of text values`);
    return { name, command, args: args as string[] };
  });
}

function parseRemoteUrl(raw: unknown, at: string): string {
  let url: URL;
  try {
    url = new URL(typeof raw === "string" ? raw : "");
  } catch {
    throw new McpConfigError(`${at}.url must be a complete address such as https://mcp.example.com/mcp`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new McpConfigError(`${at}.url must start with http:// or https://`);
  if (url.username || url.password) throw new McpConfigError(`${at}.url must not contain a username or password; credentials are never sent`);
  return url.href;
}

/** The config file's servers. A file that does not exist means none. */
export function loadMcpConfig(path: string): McpServerConfig[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return parseMcpConfig(text);
}

const connectServer = (server: McpServerConfig, connect: ConnectOptions): Promise<McpClient> =>
  "url" in server ? connectHttp(server, connect) : connectStdio(server, connect);

/**
 * Connect to every server at once. A server that fails to start is reported to `onError` and left out, so one
 * broken entry does not take the rest down. Tools are listed once, here: restart to pick up changes.
 */
export async function startMcp(
  servers: McpServerConfig[],
  { onError = () => {}, ...connect }: ConnectOptions & { onError?: (server: string, message: string) => void } = {},
): Promise<Mcp> {
  const tools: McpTool[] = [];
  const clients: { close(): void }[] = [];
  const taken = new Set<string>();

  await Promise.all(
    servers.map(async (server) => {
      try {
        const client = await connectServer(server, connect);
        clients.push(client);
        for (const info of client.tools) {
          const name = `mcp_${server.name}_${info.name.replace(/[^A-Za-z0-9_-]/g, "_")}`;
          if (!FUNCTION_NAME.test(name) || taken.has(name)) {
            onError(server.name, `skipped tool "${info.name}": its name is too long or clashes with another tool`);
            continue;
          }
          taken.add(name);
          tools.push({
            name,
            server: server.name,
            tool: info.name,
            description: `[MCP server "${server.name}"] ${info.description}`.slice(0, MAX_DESCRIPTION_CHARS),
            inputSchema: info.inputSchema,
            call: (args, signal) => client.call(info.name, args, signal),
          });
        }
      } catch (e) {
        onError(server.name, (e as Error).message);
      }
    }),
  );

  tools.sort((a, b) => a.name.localeCompare(b.name));
  return { tools, close: () => clients.forEach((c) => c.close()) };
}
