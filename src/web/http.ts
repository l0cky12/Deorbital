import type { IncomingMessage, ServerResponse } from "node:http";

const MAX_BODY_BYTES = 256 * 1024;

/** An error with the HTTP status to answer with. Its message is shown to the user as written. `extra` adds fields to the body beside `error`. */
export class HttpError extends Error {
  status: number;
  extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "Content-Type": "application/json", "X-Content-Type-Options": "nosniff" }).end(JSON.stringify(body));
};

/** The whole request body, as received. Refuses anything over the size limit. */
export async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const part of req) {
    size += (part as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, "request too large");
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}

export function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new HttpError(400, "request is not valid JSON");
  }
}

/** Half of a UTF-16 pair with no other half. Only a `\ud800` escape in JSON makes one, and SQLite would store it as U+FFFD. */
const LONE_SURROGATE = /\p{Cs}/u;

function hasLoneSurrogate(value: unknown): boolean {
  const pending = [value];
  while (pending.length > 0) {
    const v = pending.pop();
    if (typeof v === "string") {
      if (LONE_SURROGATE.test(v)) return true;
    } else if (Array.isArray(v)) {
      for (const item of v) pending.push(item);
    } else if (typeof v === "object" && v !== null) {
      for (const [key, item] of Object.entries(v)) {
        if (LONE_SURROGATE.test(key)) return true;
        pending.push(item);
      }
    }
  }
  return false;
}

/** A body from our own pages or API clients. Text that cannot be saved as it was sent is refused, so nothing is changed without a word. */
export async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new HttpError(415, "send application/json");
  const value = parseJson(await readBody(req, maxBytes));
  if (hasLoneSurrogate(value)) throw new HttpError(400, "some text has a broken character that cannot be saved. Remove it and try again");
  return value;
}
