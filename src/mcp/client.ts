import { spawn, type ChildProcess } from "node:child_process";
import { isRecord } from "../providers/types.ts";

/**
 * A minimal MCP client for one local stdio server: newline-delimited JSON-RPC 2.0 over the child's
 * stdin and stdout, the `initialize` handshake, `tools/list` and `tools/call`. It asks for no client
 * capabilities, so a server cannot ask it to sample, list roots or elicit anything.
 */

/** The version we ask for first, then the older ones we also accept from the server. */
const PROTOCOL_VERSION = "2025-11-25";
const ACCEPTED_VERSIONS = [PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05"];

const MAX_LINE_CHARS = 4 * 1024 * 1024;
const MAX_TOOL_PAGES = 20;
const MAX_TOOLS = 200;
/** All a server gets of our environment. Tokens and keys in `process.env` stay out of the child. */
const CHILD_ENV_KEYS = ["PATH", "HOME", "LANG", "TMPDIR", "SYSTEMROOT"];

export type McpServerConfig = { name: string; command: string; args: string[] };
export type McpToolInfo = { name: string; description: string; inputSchema: Record<string, unknown> };
/** What a call came back with: the text the server returned, and whether the server called it a failure. */
export type McpCallResult = { isError: boolean; text: string };

export type McpClient = {
  tools: McpToolInfo[];
  call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult>;
  /** Stops the server process. Calls in flight fail. */
  close(): void;
};

export type ConnectOptions = {
  /** How long the handshake and each `tools/list` page may take. */
  startTimeoutMs?: number;
  /** How long one tool call may take. */
  callTimeoutMs?: number;
};

type Pending = { resolve(value: unknown): void; reject(reason: Error): void; cleanup(): void };

const rpcError = (e: unknown): string =>
  isRecord(e) && typeof e.message === "string" ? e.message.slice(0, 300) : "the server returned an error";

/** Start the server and finish the handshake. Rejects if it cannot start, does not answer, or speaks a version we do not. */
export async function connectStdio(config: McpServerConfig, opts: ConnectOptions = {}): Promise<McpClient> {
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

  try {
    const init = await request(
      "initialize",
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "deorbital", version: "1" } },
      startTimeoutMs,
    );
    const version = isRecord(init) ? init.protocolVersion : undefined;
    if (typeof version !== "string" || !ACCEPTED_VERSIONS.includes(version)) {
      throw new Error(`the server speaks protocol version ${String(version)}, which this client does not`);
    }
    send({ method: "notifications/initialized" });

    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await request("tools/list", cursor === undefined ? {} : { cursor }, startTimeoutMs);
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
        const result = await request("tools/call", { name: tool, arguments: args }, callTimeoutMs, signal);
        return readCallResult(result);
      },
      close: () => fail(new Error("the server was stopped")),
    };
  } catch (err) {
    fail(err as Error);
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
