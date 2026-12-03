import { exchange, isBlockedAddress, type Received } from "../tools/public-net.ts";
import { isRecord } from "../providers/types.ts";
import { handshake, rpcError, type ConnectOptions, type McpClient, type McpRemoteConfig, type Rpc } from "./client.ts";

/**
 * The remote half of the MCP client: Streamable HTTP, where each message is one POST and the reply is either
 * one JSON body or an event stream. The address rules are the web and HTTP tools': public addresses only, no
 * redirects, a cap on the reply. It sends no headers of ours and no credentials. A request the server makes of
 * us (a `ping`, or anything else) is not answered: we offered no capabilities.
 */

const MAX_REPLY_BYTES = 4 * 1024 * 1024;

/** The address of a remote server, or an Error saying what is wrong with it. Only http and https, and no username or password. */
export function remoteUrl(raw: unknown): URL {
  let url: URL;
  try {
    url = new URL(typeof raw === "string" ? raw : "");
  } catch {
    throw new Error("must be a complete address such as https://mcp.example.com/mcp");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("must start with http:// or https://");
  if (url.username || url.password) throw new Error("must not contain a username or password; credentials are never sent");
  return url;
}

/** Every `data:` payload in an event stream, one string per event. */
function sseEvents(text: string): string[] {
  return text
    .split(/\r?\n\r?\n/)
    .map((block) =>
      block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n"),
    )
    .filter((data) => data !== "");
}

const isReplyTo = (message: unknown, id: number): message is Record<string, unknown> =>
  isRecord(message) && message.id === id && typeof message.method !== "string";

/** The reply to request `id` in a response body, or undefined if the body holds none. */
function findReply(contentType: string, body: string, id: number): Record<string, unknown> | undefined {
  const payloads = contentType.startsWith("text/event-stream") ? sseEvents(body) : [body];
  for (const payload of payloads) {
    let message: unknown;
    try {
      message = JSON.parse(payload);
    } catch {
      throw new Error("the server sent something that is not JSON");
    }
    if (isReplyTo(message, id)) return message;
  }
  return undefined;
}

/** True once a complete event in a partly read stream is the reply to `id`. Half-read events are skipped. */
function streamHasReply(body: Buffer, id: number): boolean {
  const text = body.toString("utf8");
  const events = sseEvents(text);
  const complete = /\r?\n\r?\n$/.test(text) ? events : events.slice(0, -1);
  return complete.some((payload) => {
    try {
      return isReplyTo(JSON.parse(payload), id);
    } catch {
      return false;
    }
  });
}

/** Connect to a remote server and finish the handshake. Rejects if it is unreachable, refused, or speaks a version we do not. */
export async function connectHttp(config: McpRemoteConfig, opts: ConnectOptions = {}): Promise<McpClient> {
  const { startTimeoutMs = 15_000, callTimeoutMs = 60_000, allowPrivateNetworks = false } = opts;
  const url = remoteUrl(config.url);
  const shutdown = new AbortController();
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;
  let nextId = 1;

  async function post(message: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<Received> {
    if (shutdown.signal.aborted) throw new Error("the server was stopped");
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (protocolVersion !== undefined) headers["mcp-protocol-version"] = protocolVersion;
    if (sessionId !== undefined) headers["mcp-session-id"] = sessionId;
    const id = typeof message.id === "number" ? message.id : undefined;

    let got: Received;
    try {
      got = await exchange(url, {
        method: "POST",
        headers,
        body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message })),
        allowPrivate: allowPrivateNetworks,
        maxBytes: MAX_REPLY_BYTES,
        timeoutMs,
        signal: signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal,
        stopWhen: id === undefined ? undefined : (body) => streamHasReply(body, id),
      });
    } catch (e) {
      if (signal?.aborted) throw signal.reason as Error;
      if (shutdown.signal.aborted) throw new Error("the server was stopped");
      if (isBlockedAddress(e)) throw new Error("that address is not on the public internet. Set DEORBITAL_ALLOW_PRIVATE_NETWORKS=1 to allow it");
      const { name, code } = (e ?? {}) as { name?: unknown; code?: unknown };
      if (name === "TimeoutError" || name === "AbortError") throw new Error(`${String(message.method)} timed out`);
      throw new Error(`could not reach the server (${typeof code === "string" ? code : "unknown error"})`);
    }
    if (got.status >= 300 && got.status < 400) throw new Error(`the server redirected to another address (HTTP ${got.status}), which is not followed`);
    if (got.status === 404 && sessionId !== undefined) {
      sessionId = undefined;
      throw new Error("the server ended the session. Restart Deorbital to reconnect");
    }
    if (got.status < 200 || got.status >= 300) throw new Error(`the server answered HTTP ${got.status}`);
    if (got.truncated) throw new Error("the server sent a reply that is too large");
    return got;
  }

  const rpc: Rpc = {
    async request(method, params, timeoutMs, signal) {
      if (signal?.aborted) throw signal.reason as Error;
      const id = nextId++;
      const got = await post({ id, method, params }, timeoutMs, signal);
      const session = got.headers["mcp-session-id"];
      if (method === "initialize" && typeof session === "string" && session !== "") sessionId = session;
      const type = String(got.headers["content-type"] ?? "").toLowerCase();
      const reply = findReply(type, got.body.toString("utf8"), id);
      if (!reply) throw new Error("the server did not answer the request");
      if (reply.error !== undefined) throw new Error(rpcError(reply.error));
      if (method === "initialize" && isRecord(reply.result) && typeof reply.result.protocolVersion === "string") {
        protocolVersion = reply.result.protocolVersion;
      }
      return reply.result;
    },
    async notify(method) {
      await post({ method }, startTimeoutMs);
    },
  };

  return handshake(rpc, { startTimeoutMs, callTimeoutMs }, () => {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    // Ends the server's session if it opened one. It is a courtesy: a server that ignores it, or a process that
    // exits first, loses nothing, because the server drops idle sessions on its own.
    if (sessionId !== undefined) {
      const headers: Record<string, string> = { "mcp-session-id": sessionId };
      if (protocolVersion !== undefined) headers["mcp-protocol-version"] = protocolVersion;
      exchange(url, { method: "DELETE", headers, allowPrivate: allowPrivateNetworks, maxBytes: 1024, timeoutMs: 2000 }).catch(() => {});
    }
  });
}
