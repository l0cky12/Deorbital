import { readFileSync } from "node:fs";
import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import { connectStdio, type ConnectOptions, type McpCallResult, type McpClient, type McpServerConfig } from "./client.ts";
import type { Exchange, Received } from "../tools/public-net.ts";
import { connectHttp, remoteUrl, SignInRequired, SignInTrouble } from "./http.ts";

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

export type Mcp = { tools: readonly McpTool[]; close(): void | Promise<void> };

/** A server an owner added from Settings, as the running app knows it. `needs-sign-in` is not a failure: the owner can fix it. */
export type McpServerStatus = { name: string; url: string; state: "connected" | "needs-sign-in" | "failed"; message: string | null; tools: number };

/**
 * What `startMcp` returns: the servers from mcp.json (`tools`, offered to every owner) and, on top of them, the servers
 * owners add while the app runs. An owner's own servers add to what `toolsFor(owner)` offers, and to nobody else's.
 */
export type McpRuntime = Mcp & {
  toolsFor(owner: OwnerId): readonly McpTool[];
  /** Connect a server for `owner` now. A server that is down or asks for a sign-in comes back with that state, not as an error. */
  add(owner: OwnerId, server: { name: string; url: string }): Promise<McpServerStatus>;
  /** Close an owner's server and stop offering its tools. False if the owner had none by that name. */
  remove(owner: OwnerId, name: string): Promise<boolean>;
  status(owner: OwnerId): McpServerStatus[];
};

export class McpConfigError extends Error {}

export const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,23}$/;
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
  try {
    return remoteUrl(raw).href;
  } catch (e) {
    throw new McpConfigError(`${at}.url ${(e as Error).message}`);
  }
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

/** The tools a connected server offers, under the names the model sees. A name that is invalid or clashes with one in `taken` is skipped and reported. */
function toolsOf(server: string, client: McpClient, taken: Set<string>, onError: (server: string, message: string) => void): McpTool[] {
  const out: McpTool[] = [];
  for (const info of client.tools) {
    const name = `mcp_${server}_${info.name.replace(/[^A-Za-z0-9_-]/g, "_")}`;
    if (!FUNCTION_NAME.test(name) || taken.has(name)) {
      onError(server, `skipped tool "${info.name}": its name is too long or clashes with another tool`);
      continue;
    }
    taken.add(name);
    out.push({
      name,
      server,
      tool: info.name,
      description: `[MCP server "${server}"] ${info.description}`.slice(0, MAX_DESCRIPTION_CHARS),
      inputSchema: info.inputSchema,
      call: (args, signal) => client.call(info.name, args, signal),
    });
  }
  return out;
}

type Entry = { owner: OwnerId; name: string; url: string; client?: McpClient; tools: McpTool[]; state: McpServerStatus["state"]; message: string | null };
const statusOf = (e: Entry): McpServerStatus => ({ name: e.name, url: e.url, state: e.state, message: e.message, tools: e.tools.length });

/**
 * Connect to every server in `servers` at once. A server that fails to start is reported to `onError` and left out, so one
 * broken entry does not take the rest down. These tools are listed once, here: restart to pick up changes to the file.
 * Servers an owner adds later go through `add` and `remove` on the result, with no restart.
 */
export async function startMcp(
  servers: McpServerConfig[],
  {
    onError = () => {},
    signIn,
    ...connect
  }: ConnectOptions & {
    onError?: (server: string, message: string) => void;
    /**
     * How an owner's own server is reached (`createTokenRequests`): it adds the owner's token for that server's URL, if one
     * is stored. The servers in mcp.json belong to no one owner, so they never get a token.
     */
    signIn?: { send(owner: OwnerId, url: URL, o: Exchange): Promise<Received> };
  } = {},
): Promise<McpRuntime> {
  const tools: McpTool[] = [];
  const clients: McpClient[] = [];
  const taken = new Set<string>();

  await Promise.all(
    servers.map(async (server) => {
      try {
        const client = await connectServer(server, connect);
        clients.push(client);
        tools.push(...toolsOf(server.name, client, taken, onError));
      } catch (e) {
        onError(server.name, (e as Error).message);
      }
    }),
  );
  tools.sort((a, b) => a.name.localeCompare(b.name));

  const fileNames = new Set(servers.map((s) => s.name));
  const owned = new Map<string, Entry>();
  const keyOf = (owner: OwnerId, name: string) => `${owner}\u0000${name}`;
  const ownersEntries = (owner: OwnerId) => [...owned.values()].filter((e) => e.owner === owner);

  return {
    tools,
    toolsFor(owner) {
      const mine = ownersEntries(owner).flatMap((e) => e.tools);
      return mine.length === 0 ? tools : [...tools, ...mine].sort((a, b) => a.name.localeCompare(b.name));
    },

    async add(owner, server) {
      const name = server.name;
      if (!SERVER_NAME.test(name)) throw new McpConfigError(`the name "${name}" must be 1 to 24 lower-case letters, digits or dashes, starting with a letter or digit`);
      const url = parseRemoteUrl(server.url, "the server");
      if (fileNames.has(name)) throw new McpConfigError(`"${name}" is already used by a server in mcp.json`);
      if (owned.has(keyOf(owner, name))) throw new McpConfigError(`you already have a server named "${name}"`);
      // The entry is there before the connection is, so a second add of the same name is refused while this one is connecting.
      const entry: Entry = { owner, name, url, tools: [], state: "failed", message: "still connecting" };
      owned.set(keyOf(owner, name), entry);
      try {
        const send = signIn && ((target: URL, o: Exchange) => signIn.send(owner, target, o));
        const client = await connectHttp({ name, url }, { ...connect, send });
        if (owned.get(keyOf(owner, name)) !== entry) {
          await client.close(); // removed while it was connecting
          entry.message = "removed while it was connecting";
          return statusOf(entry);
        }
        entry.client = client;
        const taken = new Set([...tools.map((t) => t.name), ...ownersEntries(owner).flatMap((e) => e.tools.map((t) => t.name))]);
        // A call that finds the sign-in gone moves the server to needs-sign-in, so Settings says so. Other sign-in trouble, such as a
        // renewal the sign-in server cannot do now, keeps it connected, since the stored sign-in may still work, and says why. A call
        // that works clears both.
        entry.tools = toolsOf(name, client, taken, onError).map((t) => ({
          ...t,
          async call(args, signal) {
            try {
              const out = await t.call(args, signal);
              if (owned.get(keyOf(owner, name)) === entry && (entry.state === "needs-sign-in" || entry.message !== null)) {
                entry.state = "connected";
                entry.message = null;
              }
              return out;
            } catch (e) {
              if (e instanceof SignInTrouble && owned.get(keyOf(owner, name)) === entry) {
                if (e instanceof SignInRequired) entry.state = "needs-sign-in";
                entry.message = e.message;
              }
              throw e;
            }
          },
        }));
        entry.state = "connected";
        entry.message = null;
      } catch (e) {
        if (owned.get(keyOf(owner, name)) === entry) {
          entry.state = e instanceof SignInRequired ? "needs-sign-in" : "failed";
          entry.message = (e as Error).message;
        }
      }
      return statusOf(entry);
    },

    async remove(owner, name) {
      const entry = owned.get(keyOf(owner, name));
      if (!entry) return false;
      owned.delete(keyOf(owner, name));
      await Promise.allSettled([entry.client?.close()]);
      return true;
    },

    status: (owner) => ownersEntries(owner).map(statusOf),

    close: async () => {
      const all = [...clients, ...[...owned.values()].flatMap((e) => (e.client ? [e.client] : []))];
      owned.clear();
      await Promise.allSettled(all.map(async (c) => c.close()));
    },
  };
}
