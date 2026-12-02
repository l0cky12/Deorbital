import { extractText } from "../tools/html-text.ts";
import { createHttpTool, type Responded } from "../tools/http.ts";
import { robotsVerdict } from "../tools/robots.ts";

/**
 * What one look at a page found, or the reason there is none (`message` is shown to the owner as written). `text` is
 * what the owner and the bot read. `fingerprint` is what a change is judged on: the same as `text` for a web page, but
 * the answer as sent for JSON, since pretty-printing it rounds large numbers and would hide a change in one.
 */
export type Checked = { ok: true; text: string; fingerprint: string } | { ok: false; message: string };

/** One plain GET of a page. It makes no model call and never throws. */
export type Check = (url: string) => Promise<Checked>;

export type CheckOptions = {
  /** Lets a check reach loopback, private and link-local addresses: `DEORBITAL_ALLOW_PRIVATE_NETWORKS`, and tests. */
  allowPrivateNetworks?: boolean;
  timeoutMs?: number;
};

/** The most bytes read from one answer. A longer page is read up to here, and a change after it goes unseen. */
const MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECTS = [301, 302, 303, 307, 308];
const HTML = ["text/html", "application/xhtml+xml"];

type Failed = { ok: false; message: string };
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
  async function follow(start: URL, accept: string, beforeHop?: (url: URL) => Promise<Failed | undefined>): Promise<Got> {
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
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
        return { ok: false, message: `the page moved to ${next.href}`, movedOff: true };
      }
      url = next;
    }
    return { ok: false, message: "the page redirected too many times" };
  }

  /** The web tool's rule. A network error is reported as itself, not as a robots refusal. */
  async function robotsGate(url: URL): Promise<Failed | undefined> {
    const robots = await follow(new URL("/robots.txt", url), "text/plain");
    if (!robots.ok && !robots.movedOff) return robots;
    // A 200 whose body is not text cannot be read, so it closes the site like a robots.txt that moved off the host.
    const readable = robots.ok && (robots.res.status !== 200 || robots.res.body !== null);
    const answer = readable ? { status: robots.res.status, body: robots.res.body ?? "" } : undefined;
    const verdict = robotsVerdict(answer, url.pathname + url.search);
    if (verdict === "unreadable") return { ok: false, message: `robots.txt for ${url.hostname} could not be read, so the site is treated as closed to bots` };
    return verdict === "allowed" ? undefined : { ok: false, message: `${url.hostname} asks bots not to read ${url.pathname}` };
  }

  return async (raw) => {
    const parsed = parsePage(raw);
    if (!(parsed instanceof URL)) return parsed;
    const got = await follow(parsed, "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8", robotsGate);
    if (!got.ok) return got;
    const { status, body, headers } = got.res;
    if (status !== 200) return { ok: false, message: `the server answered ${status}` };
    const mime = (headers["content-type"] ?? "text/html").split(";")[0]!.trim().toLowerCase();
    if (body === null) return { ok: false, message: `${mime} is not a text page` };

    const sent = body.trim();
    const text = HTML.includes(mime) ? withTitle(extractText(body)) : mime === "application/json" ? prettyJson(sent) : sent;
    if (text === "") return { ok: false, message: "the page has no text without running its scripts" };
    return { ok: true, text, fingerprint: HTML.includes(mime) ? text : sent };
  };
}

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

const withTitle = ({ title, text }: { title: string; text: string }): string => (title === "" ? text : `${title}\n${text}`);

/** One key per line, so a change to one value is one changed line. A body that is not valid JSON stays as it is. */
function prettyJson(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 1);
  } catch {
    return body;
  }
}
