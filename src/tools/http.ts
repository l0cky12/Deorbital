import { exchange, isBlockedAddress } from "./public-net.ts";

export const HTTP_REQUEST = "http_request";

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
type Method = (typeof METHODS)[number];
const WITH_BODY: readonly Method[] = ["POST", "PUT", "PATCH", "DELETE"];

const MAX_URL_LENGTH = 2048;
const MAX_HEADERS = 30;
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;
/** The transport owns these. A caller who sets them could desync framing or defeat the size caps. */
const TRANSPORT_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "accept-encoding", "expect"]);
/** A browser forbids a page to set these. The server reads `sec-fetch-site` to tell the app's own page from a script, so a bot may not set it either. */
const BROWSER_ONLY_HEADER = /^(sec|proxy)-/;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export type Failure = {
  ok: false;
  reason: "invalid_input" | "host_not_allowed" | "blocked_address" | "network_error";
  message: string;
};

export type Responded = {
  ok: true;
  status: number;
  url: string;
  /** Lowercase names. Repeated headers are joined with ", ". */
  headers: Record<string, string>;
  /** The text of the answer, or null when it is not text (see `content-type` in `headers`). */
  body: string | null;
  truncated: boolean;
};

/**
 * A call that has passed input checks but has not touched the network. The tool layer shows `summary` to
 * the person, and only an approved call may `run`.
 */
export type Prepared = { ok: true; summary: string; run: () => Promise<Responded | Failure> } | Failure;

export type HttpTool = {
  name: typeof HTTP_REQUEST;
  risk: "internet";
  prepare(raw: unknown): Prepared;
};

export type HttpOptions = {
  /** Decides which hosts the tool may reach. It sees the lowercase hostname. Default: any public host. */
  allowHost?: (hostname: string) => boolean;
  /** Lets the tool reach loopback, private and link-local addresses. For tests and trusted networks only. */
  allowPrivateNetworks?: boolean;
  /** Cap on the answer read from the wire, after decompression. */
  maxBytes?: number;
  /** Cap on the answer text handed back to the bot. */
  maxChars?: number;
  timeoutMs?: number;
};

const fail = (reason: Failure["reason"], message: string): Failure => ({ ok: false, reason, message });
const invalid = (message: string) => fail("invalid_input", message);

function parseUrl(raw: unknown): URL | Failure {
  if (typeof raw !== "string") return invalid("url must be a string");
  if (raw.length > MAX_URL_LENGTH) return invalid(`url must be at most ${MAX_URL_LENGTH} characters`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid("url must be a complete address such as https://api.example.com/items");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return invalid("url must start with http:// or https://");
  if (url.username || url.password) return invalid("url must not contain a username or password; send credentials in headers");
  return url;
}

function parseHeaders(raw: unknown): { ok: true; headers: Record<string, string> } | Failure {
  if (raw === undefined) return { ok: true, headers: {} };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return invalid("headers must be an object of text values");
  const entries = Object.entries(raw);
  if (entries.length > MAX_HEADERS) return invalid(`at most ${MAX_HEADERS} headers`);
  const out = new Map<string, string>();
  let bytes = 0;
  for (const [name, value] of entries) {
    const key = name.toLowerCase();
    if (!TOKEN.test(key)) return invalid(`"${name}" is not a valid header name`);
    if (TRANSPORT_HEADERS.has(key)) return invalid(`the ${key} header is set by the tool and cannot be changed`);
    if (BROWSER_ONLY_HEADER.test(key)) return invalid(`the ${key} header is set by browsers and cannot be set here`);
    if (typeof value !== "string") return invalid(`header ${key} must be a text value`);
    if (/[\u0000-\u001f\u007f]/.test(value)) return invalid(`header ${key} must not contain control characters`);
    if (out.has(key)) return invalid(`header ${key} is given twice`);
    out.set(key, value);
    bytes += key.length + value.length;
  }
  if (bytes > MAX_HEADER_BYTES) return invalid(`headers must total at most ${MAX_HEADER_BYTES} bytes`);
  return { ok: true, headers: Object.fromEntries(out) };
}

function charset(contentType: string): string {
  const label = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(label).encoding;
  } catch {
    return "utf-8";
  }
}

const isText = (mime: string) =>
  mime === "" || mime.startsWith("text/") || mime === "application/json" || mime === "application/xml" ||
  mime === "application/x-www-form-urlencoded" || /\+(json|xml)$/.test(mime);

/**
 * The generic HTTP tool. It is internet-bound, so it declares `risk: "internet"` and the approval layer asks
 * a person before any call runs. `prepare` only checks input and never touches the network.
 *
 * It does not follow redirects. A redirect would carry the bot's headers and body to a host the person never
 * approved, so the 3xx answer comes back as is, with its `location` header, and the bot asks again.
 */
export function createHttpTool(opts: HttpOptions = {}): HttpTool {
  const { allowHost = () => true, allowPrivateNetworks = false } = opts;
  const { maxBytes = 1024 * 1024, maxChars = 30_000, timeoutMs = 20_000 } = opts;
  for (const limit of [maxBytes, maxChars, timeoutMs]) {
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("limits must be positive integers");
  }

  async function run(method: Method, url: URL, headers: Record<string, string>, body: Buffer | undefined): Promise<Responded | Failure> {
    try {
      const got = await exchange(url, { method, headers, body, allowPrivate: allowPrivateNetworks, maxBytes, timeoutMs });
      const type = String(got.headers["content-type"] ?? "");
      const text = isText(type.split(";")[0].trim().toLowerCase())
        ? new TextDecoder(charset(type)).decode(got.body)
        : null;
      return {
        ok: true,
        status: got.status,
        url: url.href,
        headers: Object.fromEntries(
          Object.entries(got.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v)]),
        ),
        body: text === null ? null : text.slice(0, maxChars),
        truncated: got.truncated || (text !== null && text.length > maxChars),
      };
    } catch (e) {
      if (isBlockedAddress(e)) return fail("blocked_address", "that address is not on the public internet");
      const name = (e as { name?: unknown } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError") return fail("network_error", "the request timed out");
      const code = (e as { code?: unknown } | null)?.code;
      return fail("network_error", `the request failed (${typeof code === "string" ? code : "unknown error"})`);
    }
  }

  return {
    name: HTTP_REQUEST,
    risk: "internet",
    prepare(raw) {
      if (typeof raw !== "object" || raw === null) return invalid("input must be an object");
      const input = raw as Record<string, unknown>;

      const method = typeof input.method === "string" ? (input.method.toUpperCase() as Method) : undefined;
      if (method === undefined || !METHODS.includes(method)) return invalid(`method must be one of ${METHODS.join(", ")}`);
      const url = parseUrl(input.url);
      if (!(url instanceof URL)) return url;
      const parsed = parseHeaders(input.headers);
      if (!parsed.ok) return parsed;
      const { headers } = parsed;

      let body: Buffer | undefined;
      if (input.body !== undefined) {
        if (typeof input.body !== "string") return invalid("body must be text; send JSON as a string with a content-type header");
        if (!WITH_BODY.includes(method)) return invalid(`${method} requests cannot have a body`);
        body = Buffer.from(input.body);
        if (body.length > MAX_BODY_BYTES) return invalid(`body must be at most ${MAX_BODY_BYTES} bytes`);
      }

      if (!allowHost(url.hostname)) return fail("host_not_allowed", `${url.hostname} is not on the allowed list`);

      // Header values can hold credentials, so the person sees the names and never the values.
      const names = Object.keys(headers);
      const summary =
        `${method} ${url.href}` +
        (body && body.length > 0 ? ` with a ${body.length}-byte body` : "") +
        (names.length > 0 ? ` and the headers ${names.join(", ")}` : "");
      return { ok: true, summary, run: () => run(method, url, headers, body) };
    },
  };
}
