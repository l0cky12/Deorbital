import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { BotId, Bots } from "../bots/bots.ts";
import { ChatError, type Chat, type ConversationId } from "../chat/chat.ts";
import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";

export type WebDeps = {
  /** Deorbital ships single-user: every request acts as this owner. */
  owner: OwnerId;
  bots: Pick<Bots, "list">;
  chat: Chat;
  /** The page, served at `/`. */
  page: string;
  /** Host names the server answers to. Anything else is refused, which stops DNS-rebinding attacks. */
  allowedHosts: readonly string[];
};

const MAX_BODY_BYTES = 256 * 1024;
const STATUS: Record<string, number> = { not_found: 404, busy: 409, invalid: 400, empty_reply: 502 };
const ID = "([0-9a-f-]{36})";

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
};

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "send application/json");
  let size = 0;
  const parts: Buffer[] = [];
  for await (const part of req) {
    size += (part as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request too large");
    parts.push(part as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new HttpError(400, "request is not valid JSON");
  }
}

export function createWebServer(deps: WebDeps): Server {
  const { owner, bots, chat } = deps;

  /** Run the bot and stream its reply as server-sent events. Failures before the first byte get a real status. */
  async function sendMessage(req: IncomingMessage, res: ServerResponse, id: ConversationId): Promise<void> {
    const body = await readJson(req);
    if (!isRecord(body) || typeof body.content !== "string") throw new HttpError(400, "content must be a string");

    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort(); // the browser went away: stop the bot, stop the spend
    });
    let started = false;
    const emit = (event: unknown): void => {
      if (!started) {
        started = true;
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
        res.flushHeaders();
      }
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      const { user, assistant } = await chat.send(owner, id, body.content, {
        signal: abort.signal,
        onText: (text) => emit({ type: "text", text }),
      });
      emit({ type: "done", user, assistant });
      res.end();
    } catch (err) {
      if (abort.signal.aborted) return;
      if (!started) throw err;
      emit({ type: "error", message: err instanceof Error ? err.message : "the bot failed" });
      res.end();
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (!deps.allowedHosts.includes(host)) throw new HttpError(403, "unexpected host");

    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const at = (method: string, pattern: string): RegExpExecArray | null =>
      req.method === method ? new RegExp(`^${pattern}$`).exec(path) : null;
    let m: RegExpExecArray | null;

    if (at("GET", "/")) {
      res
        .writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'",
          "X-Content-Type-Options": "nosniff",
        })
        .end(deps.page);
    } else if (at("GET", "/api/bots")) {
      json(res, 200, bots.list(owner).map((b) => ({ id: b.id, name: b.name, model: b.selection.model })));
    } else if ((m = at("GET", `/api/bots/${ID}/conversations`))) {
      json(res, 200, chat.list(owner, m[1] as BotId));
    } else if ((m = at("POST", `/api/bots/${ID}/conversations`))) {
      json(res, 201, chat.start(owner, m[1] as BotId));
    } else if ((m = at("GET", `/api/conversations/${ID}/messages`))) {
      json(res, 200, chat.messages(owner, m[1] as ConversationId));
    } else if ((m = at("POST", `/api/conversations/${ID}/messages`))) {
      await sendMessage(req, res, m[1] as ConversationId);
    } else {
      throw new HttpError(404, "not found");
    }
  }

  return createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (res.headersSent) return void res.end();
      if (err instanceof HttpError) return json(res, err.status, { error: err.message });
      if (err instanceof ChatError) return json(res, STATUS[err.code] ?? 500, { error: err.message });
      // Anything else came from the provider. Its message is what the user needs to see.
      json(res, 502, { error: err instanceof Error ? err.message : "the bot failed" });
    });
  });
}
