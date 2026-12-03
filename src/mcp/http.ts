import { StringDecoder } from "node:string_decoder";
import { exchange, isBlockedAddress, type Exchange, type Received } from "../tools/public-net.ts";
import { isRecord } from "../providers/types.ts";
import { handshake, rpcError, type ConnectOptions, type McpClient, type McpRemoteConfig, type Rpc } from "./client.ts";

/**
 * The remote half of the MCP client: Streamable HTTP, where each message is one POST and the reply is either
 * one JSON body or an event stream. The address rules are the web and HTTP tools': public addresses only, no
 * redirects, a cap on the reply. It sends no credentials of its own: a server an owner signed in to gets its token from
 * the `send` it is given (`token-request.ts`), which is the only code that adds one. A request the server makes of us
 * (a `ping`, or anything else) is not answered: we offered no capabilities.
 */

const MAX_REPLY_BYTES = 4 * 1024 * 1024;
class TimedOut extends Error {}
/**
 * Something about the owner's sign-in to a server, in words the owner can read and that never hold a token. It reaches the
 * owner's settings and, as the reason a call failed, the bot.
 */
export class SignInTrouble extends Error {}
/** The server wants a sign-in before it will talk: HTTP 401. The owner can fix it, so it is not a failure of the server. */
export class SignInRequired extends SignInTrouble {}

/** How a request reaches the network. The default is the public-address edge; an owner's server gets one that adds its token. */
export type Send = (url: URL, o: Exchange) => Promise<Received>;
export type HttpConnectOptions = ConnectOptions & { send?: Send };
const SESSION_ENDED = "the server ended the session. Restart Deorbital to reconnect";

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

const isReplyTo = (message: unknown, id: number): message is Record<string, unknown> =>
  isRecord(message) && message.id === id && typeof message.method !== "string";

/**
 * Reads an event stream as the SSE standard frames it (https://html.spec.whatwg.org/multipage/server-sent-events.html):
 * lines end in CR, LF or CRLF, an event is the `data:` lines before a blank line, and an event the stream ends in
 * the middle of is dropped. `feed` takes chunks as they arrive, keeps what it has not finished, and returns true
 * once a complete event holds the reply to request `id`. An event that is not JSON is skipped.
 */
function replyScanner(id: number) {
  const decoder = new StringDecoder("utf8");
  let line = "";
  let data: string[] = [];
  let afterCr = false;
  const scanner = {
    reply: undefined as Record<string, unknown> | undefined,
    feed(chunk: Buffer): boolean {
      for (const ch of decoder.write(chunk)) {
        if (scanner.reply) return true;
        if (ch === "\n" && afterCr) {
          afterCr = false;
          continue;
        }
        afterCr = ch === "\r";
        if (ch !== "\r" && ch !== "\n") {
          line += ch;
          continue;
        }
        if (line !== "") {
          if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
          line = "";
          continue;
        }
        if (data.length === 0) continue;
        const payload = data.join("\n");
        data = [];
        try {
          const message: unknown = JSON.parse(payload);
          if (isReplyTo(message, id)) scanner.reply = message;
        } catch {
          // Not a message we can use.
        }
      }
      return scanner.reply !== undefined;
    },
  };
  return scanner;
}

/** The reply to request `id` in a response body, or undefined if the body holds none. */
function findReply(contentType: string, body: Buffer, id: number): Record<string, unknown> | undefined {
  if (contentType.startsWith("text/event-stream")) {
    const scan = replyScanner(id);
    scan.feed(body);
    return scan.reply;
  }
  let message: unknown;
  try {
    message = JSON.parse(body.toString("utf8"));
  } catch {
    throw new Error("the server sent something that is not JSON");
  }
  return isReplyTo(message, id) ? message : undefined;
}

/** Connect to a remote server and finish the handshake. Rejects if it is unreachable, refused, or speaks a version we do not. */
export async function connectHttp(config: McpRemoteConfig, opts: HttpConnectOptions = {}): Promise<McpClient> {
  const { startTimeoutMs = 15_000, callTimeoutMs = 60_000, allowPrivateNetworks = false, send = exchange } = opts;
  const url = remoteUrl(config.url);
  const shutdown = new AbortController();
  let sessionId: string | undefined;
  let sessionEnded = false;
  let protocolVersion: string | undefined;
  let nextId = 1;

  /** The headers every request after `initialize` carries. */
  function session(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (protocolVersion !== undefined) headers["mcp-protocol-version"] = protocolVersion;
    if (sessionId !== undefined) headers["mcp-session-id"] = sessionId;
    return headers;
  }

  /** What every POST says it sends and accepts. The spec wants both reply types named on each one. */
  const postHeaders = (): Record<string, string> => ({ "content-type": "application/json", accept: "application/json, text/event-stream", ...session() });

  /** Best effort and bounded: tells the server a call was abandoned. The caller already has its answer. */
  function cancel(requestId: number): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } }));
    send(url, { method: "POST", headers: postHeaders(), body, allowPrivate: allowPrivateNetworks, maxBytes: 1024, timeoutMs: 2000 }).catch(() => {});
  }

  async function post(message: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<Received> {
    if (shutdown.signal.aborted) throw new Error("the server was stopped");
    if (sessionEnded) throw new Error(SESSION_ENDED);
    const headers = postHeaders();
    const id = typeof message.id === "number" ? message.id : undefined;

    let got: Received;
    try {
      got = await send(url, {
        method: "POST",
        headers,
        body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message })),
        allowPrivate: allowPrivateNetworks,
        maxBytes: MAX_REPLY_BYTES,
        timeoutMs,
        signal: signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal,
        stopWhen: id === undefined ? undefined : replyScanner(id).feed,
      });
    } catch (e) {
      if (signal?.aborted) throw signal.reason as Error;
      if (shutdown.signal.aborted) throw new Error("the server was stopped");
      if (e instanceof SignInTrouble) throw e;
      if (isBlockedAddress(e)) throw new Error("that address is not on the public internet. Set DEORBITAL_ALLOW_PRIVATE_NETWORKS=1 to allow it");
      const { name, code } = (e ?? {}) as { name?: unknown; code?: unknown };
      if (name === "TimeoutError" || name === "AbortError") throw new TimedOut(`${String(message.method)} timed out`);
      throw new Error(`could not reach the server (${typeof code === "string" ? code : "unknown error"})`);
    }
    if (got.status >= 300 && got.status < 400) throw new Error(`the server redirected to another address (HTTP ${got.status}), which is not followed`);
    if (got.status === 404 && sessionId !== undefined) {
      sessionEnded = true;
      throw new Error(SESSION_ENDED);
    }
    if (got.status === 401) throw new SignInRequired("the server asks for a sign-in (HTTP 401)");
    if (got.status < 200 || got.status >= 300) throw new Error(`the server answered HTTP ${got.status}`);
    if (got.truncated) throw new Error("the server sent a reply that is too large");
    return got;
  }

  const rpc: Rpc = {
    async request(method, params, timeoutMs, signal) {
      if (signal?.aborted) throw signal.reason as Error;
      const id = nextId++;
      let got: Received;
      try {
        got = await post({ id, method, params }, timeoutMs, signal);
      } catch (e) {
        // The same as the stdio client: a call we gave up on is cancelled, so the server can stop working on it.
        if (method === "tools/call" && !shutdown.signal.aborted && (signal?.aborted || e instanceof TimedOut)) cancel(id);
        throw e;
      }
      const opened = got.headers["mcp-session-id"];
      if (method === "initialize" && typeof opened === "string" && opened !== "") sessionId = opened;
      const type = String(got.headers["content-type"] ?? "").toLowerCase();
      const reply = findReply(type, got.body, id);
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

  let closing: Promise<void> | undefined;
  return handshake(rpc, { startTimeoutMs, callTimeoutMs }, () => (closing ??= close()));

  async function close(): Promise<void> {
    shutdown.abort();
    // Ends the server's session if it opened one, so the server can free it. The caller may wait for this, for at
    // most 2 seconds. A server that ignores it or is gone costs nothing.
    if (sessionId !== undefined && !sessionEnded) {
      await send(url, { method: "DELETE", headers: session(), allowPrivate: allowPrivateNetworks, maxBytes: 1024, timeoutMs: 2000 }).catch(() => {});
    }
  }
}
