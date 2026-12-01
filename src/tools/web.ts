import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { pipeline } from "node:stream";
import zlib from "node:zlib";
import { DUCKDUCKGO_HTML, parseDuckDuckGo } from "./duckduckgo.ts";
import { extractText } from "./html-text.ts";
import { robotsAllows } from "./robots.ts";

export const WEB_BROWSE = "web_browse";
export const WEB_SEARCH = "web_search";

/** The product token in our User-Agent, which is the name robots.txt files address us by. */
const ROBOTS_AGENT = "deorbital";
const USER_AGENT = "Deorbital/1";
const MAX_REDIRECTS = 5;
const MAX_URL_LENGTH = 2048;
const MAX_QUERY_LENGTH = 400;

export type Hit = { title: string; url: string; snippet: string };

export type Failure = {
  ok: false;
  reason:
    | "invalid_input"
    | "host_not_allowed"
    | "blocked_address"
    | "robots_disallowed"
    | "redirected"
    | "http_error"
    | "unsupported_content"
    | "no_readable_text"
    | "bad_response"
    | "network_error";
  message: string;
  /** Where a `redirected` answer points. The bot may ask again for it, and that call needs its own approval. */
  location?: string;
};

export type Browsed = { ok: true; op: "browse"; url: string; title: string; text: string; truncated: boolean };
export type Searched = { ok: true; op: "search"; results: Hit[] };
export type Result = Browsed | Searched | Failure;

/**
 * A call that has passed input checks but has not touched the network. The tool layer shows `summary` to
 * the person, and only an approved call may `run`.
 */
export type Prepared<Done> = { ok: true; summary: string; run: () => Promise<Done | Failure> } | Failure;

export type WebTool<Name extends string, Done> = {
  name: Name;
  risk: "internet";
  prepare(raw: unknown): Prepared<Done>;
};

export type WebOptions = {
  /** Decides which hosts `web_browse` may reach. It sees the lowercase hostname. Default: any public host. */
  allowHost?: (hostname: string) => boolean;
  /** A SearXNG-compatible endpoint, such as `https://searx.example/search`. It wins over the built-in search. */
  searchEndpoint?: string;
  /** The DuckDuckGo-style HTML endpoint `web_search` uses when `searchEndpoint` is unset. Tests point it at a local server. */
  defaultSearchEndpoint?: string;
  /** Lets `web_browse` reach loopback, private and link-local addresses. For tests and trusted networks only. */
  allowPrivateNetworks?: boolean;
  maxBytes?: number;
  maxChars?: number;
  timeoutMs?: number;
};

const fail = (reason: Failure["reason"], message: string, location?: string): Failure => ({
  ok: false,
  reason,
  message,
  ...(location === undefined ? {} : { location }),
});

// ---- the network edge ----------------------------------------------------------------------------------

const NON_PUBLIC = new net.BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NON_PUBLIC.addSubnet(addr, bits, "ipv4");
}
for (const [addr, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) {
  NON_PUBLIC.addSubnet(addr, bits, "ipv6");
}

/** `BlockList` judges an IPv4-mapped IPv6 address by the IPv4 address inside it. */
function nonPublic(address: string): boolean {
  const family = net.isIP(address);
  return family !== 0 && NON_PUBLIC.check(address, family === 4 ? "ipv4" : "ipv6");
}

const blocked = () => Object.assign(new Error("address is not public"), { code: "EBLOCKED" });

type Net = { allowPrivate: boolean; maxBytes: number; timeoutMs: number };
type Fetched = {
  ok: true;
  status: number;
  url: URL;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  truncated: boolean;
};

/**
 * One GET. The address check runs inside the connect-time lookup, so the address we check is the address
 * we connect to and DNS cannot swap in a private one afterwards. IP literals skip the lookup, so they are
 * checked up front. Bodies are decompressed under the byte cap, which also bounds a compression bomb.
 */
function request(url: URL, o: Net, accept: string): Promise<Fetched> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!o.allowPrivate && net.isIP(host) && nonPublic(host)) return Promise.reject(blocked());

  const lookup: net.LookupFunction = (hostname, options, cb) => {
    dns.lookup(hostname, options, (err, address, family) => {
      const list = Array.isArray(address) ? address.map((a) => a.address) : [address];
      if (!err && !o.allowPrivate && list.some(nonPublic)) return cb(blocked(), "", 4);
      cb(err, address as string, family as number);
    });
  };

  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      url,
      {
        agent: false,
        lookup,
        signal: AbortSignal.timeout(o.timeoutMs),
        headers: { "user-agent": USER_AGENT, accept, "accept-encoding": "gzip, deflate, br" },
      },
      (res) => {
        const encoding = res.headers["content-encoding"];
        const body =
          encoding === "gzip" ? pipeline(res, zlib.createGunzip(), () => {})
          : encoding === "deflate" ? pipeline(res, zlib.createInflate(), () => {})
          : encoding === "br" ? pipeline(res, zlib.createBrotliDecompress(), () => {})
          : res;
        readCapped(body, o.maxBytes).then(
          ({ buffer, truncated }) =>
            resolve({ ok: true, status: res.statusCode ?? 0, url, headers: res.headers, body: buffer, truncated }),
          reject,
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function readCapped(stream: AsyncIterable<Buffer>, max: number): Promise<{ buffer: Buffer; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    if (size + chunk.length > max) {
      chunks.push(chunk.subarray(0, max - size));
      return { buffer: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(chunk);
    size += chunk.length;
  }
  return { buffer: Buffer.concat(chunks), truncated: false };
}

function networkFailure(e: unknown): Failure {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "EBLOCKED") return fail("blocked_address", "that address is not on the public internet");
  const name = (e as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return fail("network_error", "the request timed out");
  return fail("network_error", `the request failed (${typeof code === "string" ? code : "unknown error"})`);
}

/**
 * GET and follow redirects, but only within one host: the person approved that host, so a hop to another
 * host comes back as `redirected` and the bot must ask again. `beforeHop` can stop a hop, as robots.txt does.
 */
async function follow(
  start: URL,
  o: Net,
  accept: string,
  beforeHop?: (url: URL) => Promise<Failure | undefined>,
): Promise<Fetched | Failure> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const stop = await beforeHop?.(url);
    if (stop) return stop;
    const res = await request(url, o, accept);
    const location = res.headers.location;
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;

    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      return fail("bad_response", "the server sent a redirect to an invalid address");
    }
    if (next.hostname !== url.hostname || !/^https?:$/.test(next.protocol)) {
      return fail("redirected", `the page moved to ${next.href}`, next.href);
    }
    url = next;
  }
  return fail("redirected", "the page redirected too many times");
}

// ---- tools ---------------------------------------------------------------------------------------------

function charset(contentType: string): string {
  const label = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(label).encoding;
  } catch {
    return "utf-8";
  }
}

function parseBrowseUrl(raw: unknown): URL | Failure {
  const invalid = (message: string) => fail("invalid_input", message);
  if (typeof raw !== "string") return invalid("url must be a string");
  if (raw.length > MAX_URL_LENGTH) return invalid(`url must be at most ${MAX_URL_LENGTH} characters`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid("url must be a complete address such as https://example.com/page");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return invalid("url must start with http:// or https://");
  if (url.username || url.password) return invalid("url must not contain a username or password");
  return url;
}

/**
 * The two web tools. Both are internet-bound, so each declares `risk: "internet"` and the approval layer
 * asks a person before any call runs. `prepare` only checks input and never touches the network.
 */
export function createWebTools(opts: WebOptions = {}): {
  browse: WebTool<typeof WEB_BROWSE, Browsed>;
  search: WebTool<typeof WEB_SEARCH, Searched>;
} {
  const { allowHost = () => true, searchEndpoint, defaultSearchEndpoint = DUCKDUCKGO_HTML, allowPrivateNetworks = false } = opts;
  const { maxBytes = 2 * 1024 * 1024, maxChars = 30_000, timeoutMs = 20_000 } = opts;
  for (const limit of [maxBytes, maxChars, timeoutMs]) {
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("limits must be positive integers");
  }
  const endpoint = searchEndpoint === undefined ? undefined : new URL(searchEndpoint);
  const fallbackEndpoint = new URL(defaultSearchEndpoint);
  const pageNet: Net = { allowPrivate: allowPrivateNetworks, maxBytes, timeoutMs };
  // The operator chose the search endpoint, and a self-hosted one usually sits on a private address.
  const searchNet: Net = { ...pageNet, allowPrivate: true };

  /**
   * RFC 9309: no robots.txt (4xx) allows all, and one that cannot be read (5xx, a move off the host) allows
   * nothing. A network error propagates, so the caller reports it as itself and not as a robots refusal.
   */
  async function robotsGate(url: URL): Promise<Failure | undefined> {
    const robots = await follow(new URL("/robots.txt", url), pageNet, "text/plain");
    if (robots.ok && robots.status >= 400 && robots.status < 500) return undefined;
    if (!robots.ok || robots.status !== 200) {
      return fail("robots_disallowed", `robots.txt for ${url.hostname} could not be read, so the site is treated as closed to bots`);
    }
    const allowed = robotsAllows(robots.body.toString("utf8"), ROBOTS_AGENT, url.pathname + url.search);
    return allowed ? undefined : fail("robots_disallowed", `${url.hostname} asks bots not to read ${url.pathname}`);
  }

  async function browse(url: URL): Promise<Browsed | Failure> {
    let got: Fetched | Failure;
    try {
      got = await follow(url, pageNet, "text/html,application/xhtml+xml,text/plain;q=0.9", robotsGate);
    } catch (e) {
      return networkFailure(e);
    }
    if (!got.ok) return got;
    if (got.status !== 200) return fail("http_error", `the server answered ${got.status}`);

    const type = String(got.headers["content-type"] ?? "text/html");
    const mime = type.split(";")[0].trim().toLowerCase();
    const isHtml = mime === "text/html" || mime === "application/xhtml+xml";
    if (!isHtml && !mime.startsWith("text/") && mime !== "application/json") {
      return fail("unsupported_content", `${mime} is not a text page`);
    }
    const decoded = new TextDecoder(charset(type)).decode(got.body);
    const page = isHtml ? extractText(decoded) : { title: "", text: decoded.trim() };
    // A page built in the browser by scripts arrives as an empty shell. Say so instead of returning nothing.
    if (page.text === "") return fail("no_readable_text", "the page has no text without running its scripts");
    const text = page.text.slice(0, maxChars);
    return {
      ok: true,
      op: "browse",
      url: got.url.href,
      title: page.title,
      text,
      truncated: got.truncated || text.length < page.text.length,
    };
  }

  /** The built-in search: a public site, so it takes the same network path and robots.txt check as `web_browse`. */
  async function searchDefault(limit: number, target: URL): Promise<Searched | Failure> {
    let got: Fetched | Failure;
    try {
      got = await follow(target, pageNet, "text/html", robotsGate);
    } catch (e) {
      return networkFailure(e);
    }
    if (!got.ok) return got;
    if (got.status !== 200) return fail("http_error", `the search service answered ${got.status}`);
    const html = got.body.toString("utf8");
    const hits = parseDuckDuckGo(html);
    // A challenge or changed page has no results and no "no results" notice. Say so instead of claiming nothing matched.
    if (hits.length === 0 && !/no-results|No results/.test(html)) {
      return fail("bad_response", "the search service sent a page with no results list, it may be limiting this server");
    }
    const results = hits.slice(0, limit).map((h) => ({ title: h.title, url: h.url, snippet: h.content }));
    return { ok: true, op: "search", results };
  }

  async function search(limit: number, target: URL): Promise<Searched | Failure> {
    let got: Fetched | Failure;
    try {
      got = await follow(target, searchNet, "application/json");
    } catch (e) {
      return networkFailure(e);
    }
    if (!got.ok) return got;
    if (got.status !== 200) return fail("http_error", `the search service answered ${got.status}`);
    // A cut-off body cannot be valid JSON, so truncation lands here too.
    let parsed: unknown;
    try {
      parsed = JSON.parse(got.body.toString("utf8"));
    } catch {
      return fail("bad_response", "the search service did not answer with JSON");
    }
    const rows = (parsed as { results?: unknown } | null)?.results;
    if (!Array.isArray(rows)) return fail("bad_response", "the search answer has no results list");
    const results: Hit[] = [];
    for (const row of rows as Record<string, unknown>[]) {
      if (typeof row?.url !== "string" || !/^https?:\/\//i.test(row.url)) continue;
      results.push({
        title: typeof row.title === "string" ? row.title : row.url,
        url: row.url,
        snippet: typeof row.content === "string" ? row.content : "",
      });
      if (results.length === limit) break;
    }
    return { ok: true, op: "search", results };
  }

  return {
    browse: {
      name: WEB_BROWSE,
      risk: "internet",
      prepare(raw) {
        if (typeof raw !== "object" || raw === null) return fail("invalid_input", "input must be an object");
        const url = parseBrowseUrl((raw as Record<string, unknown>).url);
        if (!(url instanceof URL)) return url;
        if (!allowHost(url.hostname)) return fail("host_not_allowed", `${url.hostname} is not on the allowed list`);
        return { ok: true, summary: `read the page ${url.href}`, run: () => browse(url) };
      },
    },
    search: {
      name: WEB_SEARCH,
      risk: "internet",
      prepare(raw) {
        if (typeof raw !== "object" || raw === null) return fail("invalid_input", "input must be an object");
        const { query, limit = 5 } = raw as Record<string, unknown>;
        if (typeof query !== "string" || query.trim() === "") return fail("invalid_input", "query must be a non-empty string");
        if (query.length > MAX_QUERY_LENGTH) return fail("invalid_input", `query must be at most ${MAX_QUERY_LENGTH} characters`);
        if (/[\u0000-\u001f\u007f]/.test(query)) return fail("invalid_input", "query must not contain control characters");
        if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 10) {
          return fail("invalid_input", "limit must be a whole number from 1 to 10");
        }
        const target = new URL(endpoint ?? fallbackEndpoint);
        target.searchParams.set("q", query.trim());
        if (endpoint) target.searchParams.set("format", "json");
        return {
          ok: true,
          summary: `search the web for "${query.trim()}"`,
          run: () => (endpoint ? search : searchDefault)(limit as number, target),
        };
      },
    },
  };
}
