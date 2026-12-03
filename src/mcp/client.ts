import { spawn, type ChildProcess } from "node:child_process";
import { isRecord } from "../providers/types.ts";

/**
 * A minimal MCP client: the `initialize` handshake, `tools/list` and `tools/call` over JSON-RPC 2.0. It asks
 * for no client capabilities, so a server cannot ask it to sample, list roots or elicit anything. `connectStdio`
 * here speaks newline-delimited JSON to a local child; `http.ts` speaks Streamable HTTP to a remote server.
 * Both hand a `Rpc` to `handshake`, which holds everything the transports share.
 */

/** The version we ask for first, then the older ones we also accept from the server. */
export const PROTOCOL_VERSION = "2025-11-25";
const ACCEPTED_VERSIONS = [PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05"];

const MAX_LINE_CHARS = 4 * 1024 * 1024;
const MAX_TOOL_PAGES = 20;
const MAX_TOOLS = 200;
/** All a server gets of our environment. Tokens and keys in `process.env` stay out of the child. */
const CHILD_ENV_KEYS = ["PATH", "HOME", "LANG", "TMPDIR", "SYSTEMROOT"];

/** A local server we start and talk to over stdio. */
export type McpStdioConfig = { name: string; command: string; args: string[] };
/** A server somewhere else, reached over Streamable HTTP. It takes no headers or tokens. */
export type McpRemoteConfig = { name: string; url: string };
export type McpServerConfig = McpStdioConfig | McpRemoteConfig;
export type McpToolInfo = { name: string; description: string; inputSchema: Record<string, unknown> };
/** What a call came back with: the text the server returned, and whether the server called it a failure. */
export type McpCallResult = { isError: boolean; text: string };

export type McpClient = {
  tools: McpToolInfo[];
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult>;
  /** Stops the server. Calls in flight fail. A remote server's close resolves once it has been told, or after 2 seconds. */
  close(): void | Promise<void>;
};

export type ConnectOptions = {
  /** How long the handshake and each `tools/list` page may take. */
  startTimeoutMs?: number;
  /** How long one tool call may take. */
  callTimeoutMs?: number;
  /** Lets a remote server be on a loopback or private address. For tests and trusted networks only. */
  allowPrivateNetworks?: boolean;
};

/** What `handshake` needs from a transport. */
export type Rpc = {
  /** Resolves with the reply's `result`. Rejects with the server's error message, or a timeout or abort. */
  request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
  /** Sends a message that has no reply. Resolves once the server has it. */
  notify(method: string): Promise<void>;
};

type Pending = { resolve(value: unknown): void; reject(reason: Error): void; cleanup(): void };

export const rpcError = (e: unknown): string =>
  isRecord(e) && typeof e.message === "string" ? e.message.slice(0, 300) : "the server returned an error";

/** Start the server and finish the handshake. Rejects if it cannot start, does not answer, or speaks a version we do not. */
export async function connectStdio(config: McpStdioConfig, opts: ConnectOptions = {}): Promise<McpClient> {
  const { startTimeoutMs = 15_000, callTimeoutMs = 60_000 } = opts;
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key]!;

  const child: ChildProcess = spawn(config.command, config.args, { env, stdio: ["pipe", "pipe", "ignore"], shell: false });
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let closed: Error | undefined;

  const fail = (err: Error): void => {
    if (closed) return;
    closed = err;
    child.kill();
    for (const p of [...pending.values()]) p.reject(err);
    pending.clear();
  };

  const send = (message: Record<string, unknown>): void => {
    if (closed || !child.stdin?.writable) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };

  child.on("error", (err) => fail(new Error(`could not start: ${(err as NodeJS.ErrnoException).code ?? err.message}`)));
  child.on("exit", (code, sig) => fail(new Error(`the server exited (${sig ?? code})`)));
  child.stdin?.on("error", () => {});

  let buffered = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffered += chunk;
    let newline: number;
    while ((newline = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (line !== "") handle(line);
    }
    if (buffered.length > MAX_LINE_CHARS) fail(new Error("the server sent a message that is too large"));
  });

  function handle(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return fail(new Error("the server sent something that is not JSON"));
    }
    if (!isRecord(message)) return;
    if (typeof message.method === "string") {
      // A request from the server. We offered no capabilities, so only `ping` is answered.
      if (message.id !== undefined) {
        send(message.method === "ping" ? { id: message.id, result: {} } : { id: message.id, error: { code: -32601, message: "method not found" } });
      }
      return;
    }
    const waiting = typeof message.id === "number" ? pending.get(message.id) : undefined;
    if (!waiting) return;
    waiting.cleanup();
    pending.delete(message.id as number);
    if (message.error !== undefined) waiting.reject(new Error(rpcError(message.error)));
    else waiting.resolve(message.result);
  }

  function request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (closed) return Promise.reject(closed);
    const id = nextId++;
    const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    if (stop.aborted) return Promise.reject(signal?.aborted ? (signal.reason as Error) : new Error(`${method} timed out`));
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        pending.delete(id);
        send({ method: "notifications/cancelled", params: { requestId: id } });
        reject(signal?.aborted ? (signal.reason as Error) : new Error(`${method} timed out`));
      };
      stop.addEventListener("abort", onAbort, { once: true });
      pending.set(id, { resolve, reject, cleanup: () => stop.removeEventListener("abort", onAbort) });
      send({ id, method, params });
    });
  }

  const rpc: Rpc = {
    request,
    async notify(method) {
      send({ method });
    },
  };
  return handshake(rpc, { startTimeoutMs, callTimeoutMs }, () => fail(new Error("the server was stopped")));
}

/**
 * Initialize, list every tool, and return a client over `rpc`. If any step fails, `close` runs and the error is
 * thrown, so a server that does not answer or speaks a version we do not leaves nothing running.
 */
export async function handshake(
  rpc: Rpc,
  { startTimeoutMs, callTimeoutMs }: { startTimeoutMs: number; callTimeoutMs: number },
  close: () => void | Promise<void>,
): Promise<McpClient> {
  try {
    const init = await rpc.request(
      "initialize",
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "deorbital", version: "1" } },
      startTimeoutMs,
    );
    const version = isRecord(init) ? init.protocolVersion : undefined;
    if (typeof version !== "string" || !ACCEPTED_VERSIONS.includes(version)) {
      throw new Error(`the server speaks protocol version ${String(version)}, which this client does not`);
    }
    await rpc.notify("notifications/initialized");

    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await rpc.request("tools/list", cursor === undefined ? {} : { cursor }, startTimeoutMs);
      const list = isRecord(result) && Array.isArray(result.tools) ? result.tools : [];
      for (const t of list) {
        if (!isRecord(t) || typeof t.name !== "string" || t.name === "") continue;
        tools.push({
          name: t.name,
          description: typeof t.description === "string" ? t.description : "",
          inputSchema: isRecord(t.inputSchema) ? t.inputSchema : { type: "object" },
        });
      }
      cursor = isRecord(result) && typeof result.nextCursor === "string" && result.nextCursor !== "" ? result.nextCursor : undefined;
      if (cursor === undefined || tools.length >= MAX_TOOLS) break;
    }

    return {
      tools: tools.slice(0, MAX_TOOLS),
      async call(tool, args, signal) {
        const result = await rpc.request("tools/call", { name: tool, arguments: args }, callTimeoutMs, signal);
        return readCallResult(result);
      },
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

/** Flatten a `tools/call` result to text. Images, audio and embedded resources are named, not copied in. */
function readCallResult(result: unknown): McpCallResult {
  if (!isRecord(result)) throw new Error("the server sent a malformed tool result");
  const parts = Array.isArray(result.content) ? result.content : [];
  const text = parts
    .map((part) => {
      if (!isRecord(part)) return "";
      if (part.type === "text" && typeof part.text === "string") return part.text;
      if (part.type === "resource_link" && typeof part.uri === "string") return `[link: ${part.uri}]`;
      return `[${String(part.type)} content not shown]`;
    })
    .filter((t) => t !== "")
    .join("\n");
  const structured = text === "" && result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : text;
  return { isError: result.isError === true, text: structured };
}
