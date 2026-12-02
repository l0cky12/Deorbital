import { extractText } from "../tools/html-text.ts";
import { createHttpTool, type Responded } from "../tools/http.ts";
import { robotsVerdict } from "../tools/robots.ts";

/** What one look at a page found: its text, or the reason there is none. `message` is shown to the owner as written. */
export type Checked = { ok: true; text: string } | { ok: false; message: string };

/** One plain GET of a page. It makes no model call and never throws. */
export type Check = (url: string) => Promise<Checked>;

export type CheckOptions = {
  /** The longest a whole check may take. Default 90 seconds. */
  deadlineMs?: number;
  /** Lets a check reach loopback, private and link-local addresses: `DEORBITAL_ALLOW_PRIVATE_NETWORKS`, and tests. */
  allowPrivateNetworks?: boolean;
  timeoutMs?: number;
};

/** The longest a whole check may take by default, robots.txt and redirects included. Each request has its own time cap besides. */
const CHECK_DEADLINE_MS = 90_000;
/** The most bytes read from one answer. A longer page is read up to here, and a change after it goes unseen. */
const MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECTS = [301, 302, 303, 307, 308];
const HTML = ["text/html", "application/xhtml+xml"];

type Failed = { ok: false; message: string };
const TOO_LONG: Failed = { ok: false, message: "the check took too long" };
/** `movedOff`: the page redirected to another host, which a check never follows. */
type Got = { ok: true; res: Responded } | (Failed & { movedOff?: true });

/**
 * The check behind a watch. It reads a page the way the web tool does, with the HTTP tool doing the reaching: public
 * addresses only unless allowed (src/tools/public-net.ts), a size cap and a time cap. A redirect is followed only within
 * the host, and robots.txt is asked before the page and before every hop, by the one rule the web tool uses
 * (`robotsVerdict`). A page is HTML text, JSON or other text. An empty page counts as a failure, as a page built by
 * scripts is.
 */
export function createCheck(opts: CheckOptions = {}): Check {
  const http = createHttpTool({ allowPrivateNetworks: opts.allowPrivateNetworks, maxBytes: MAX_BYTES, maxChars: MAX_BYTES, timeoutMs: opts.timeoutMs });

  async function get(url: URL, accept: string): Promise<Got> {
    const prepared = http.prepare({ method: "GET", url: url.href, headers: { accept } });
    if (!prepared.ok) return prepared;
    const res = await prepared.run();
    return res.ok ? { ok: true, res } : res;
  }

  /** GET, following redirects within one host. `beforeHop` runs before each request and can stop it. */
  async function follow(start: URL, accept: string, over: AbortSignal, beforeHop?: (url: URL) => Promise<Failed | undefined>): Promise<Got> {
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (over.aborted) return TOO_LONG; // the check was given up on, so no hop starts another request
      const stop = await beforeHop?.(url);
      if (stop) return stop;
      const got = await get(url, accept);
      const location = got.ok ? got.res.headers.location : undefined;
      if (!got.ok || !REDIRECTS.includes(got.res.status) || !location) return got;

      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        return { ok: false, message: "the server sent a redirect to an invalid address" };
      }
      if (next.hostname !== url.hostname || !/^https?:$/.test(next.protocol)) {
        return { ok: false, message: `the page moved to ${shownUrl(next)}`, movedOff: true };
      }
      url = next;
    }
    return { ok: false, message: "the page redirected too many times" };
  }

  /**
   * The web tool's rule. A network error is reported as itself, not as a robots refusal. `cache` holds this check's
   * robots.txt reads, so a redirect within the host does not read it again.
   */
  async function robotsGate(url: URL, cache: Map<string, Promise<Got>>, over: AbortSignal): Promise<Failed | undefined> {
    if (!cache.has(url.origin)) cache.set(url.origin, follow(new URL("/robots.txt", url), "text/plain", over));
    const robots = await cache.get(url.origin)!;
    if (!robots.ok && !robots.movedOff) return robots;
    // A 200 whose body is not text, or was cut at the size cap, cannot be trusted, so it closes the site like a robots.txt that moved off the host.
    const readable = robots.ok && (robots.res.status !== 200 || (robots.res.body !== null && !robots.res.truncated));
    const answer = readable ? { status: robots.res.status, body: robots.res.body ?? "" } : undefined;
    const verdict = robotsVerdict(answer, url.pathname + url.search);
    if (verdict === "unreadable") return { ok: false, message: `robots.txt for ${url.hostname} could not be read, so the site is treated as closed to bots` };
    return verdict === "allowed" ? undefined : { ok: false, message: `${url.hostname} asks bots not to read ${url.pathname}` };
  }

  async function read(raw: string, over: AbortSignal): Promise<Checked> {
    const parsed = parsePage(raw);
    if (!(parsed instanceof URL)) return parsed;
    const robots = new Map<string, Promise<Got>>();
    const got = await follow(parsed, "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8", over, (url) => robotsGate(url, robots, over));
    if (!got.ok) return got;
    const { status, body, headers } = got.res;
    if (status !== 200) return { ok: false, message: `the server answered ${status}` };
    const mime = (headers["content-type"] ?? "text/html").split(";")[0]!.trim().toLowerCase();
    if (body === null) return { ok: false, message: `${mime} is not a text page` };

    const page = HTML.includes(mime) ? extractText(body) : { title: "", text: mime === "application/json" ? jsonLines(body.trim()) : body.trim() };
    // A page built by scripts has a title and no text of its own, so the title alone does not make it readable.
    if (page.text === "") return { ok: false, message: "the page has no text without running its scripts" };
    return { ok: true, text: page.title === "" ? page.text : `${page.title}\n${page.text}` };
  }

  return (raw) => {
    const over = AbortSignal.timeout(opts.deadlineMs ?? CHECK_DEADLINE_MS);
    const late = new Promise<Checked>((resolve) => over.addEventListener("abort", () => resolve(TOO_LONG)));
    return Promise.race([read(raw, over), late]);
  };
}

/** The address with its query and fragment left out, for anything shown outside Settings: a query often holds a key. */
export const shownUrl = (url: URL | string): string => {
  const u = new URL(url);
  return `${u.origin}${u.pathname}${u.search === "" ? "" : "?…"}`;
};

function parsePage(raw: string): URL | Failed {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: "the address must be complete, such as https://example.com/page" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, message: "the address must start with http:// or https://" };
  if (url.username || url.password) return { ok: false, message: "the address must not contain a username or password" };
  return url;
}

/**
 * Breaks JSON into lines after each `{`, `[` and `,` and before each `}` and `]` outside strings, so a change to one
 * value is one changed line. Nothing is parsed or rewritten, so a large number keeps every digit, and the text is at
 * most twice as long as the answer. A `\uXXXX` escape in a string is written as its character, so "Café" is found in
 * `Caf\u00e9`.
 */
function jsonLines(body: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (inString && c === "\\") {
      const hex = /^u([0-9a-fA-F]{4})/.exec(body.slice(i + 1, i + 6));
      out += hex ? String.fromCharCode(parseInt(hex[1]!, 16)) : c + (body[i + 1] ?? "");
      i += hex ? 5 : 1;
    } else if (c === '"') {
      inString = !inString;
      out += c;
    } else if (inString) {
      out += c;
    } else if (c === "{" || c === "[" || c === ",") {
      out += c + "\n";
    } else if (c === "}" || c === "]") {
      out += "\n" + c;
    } else {
      out += c;
    }
  }
  return out;
}
