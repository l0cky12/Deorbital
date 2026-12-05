import { existsSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import net from "node:net";
import { isAbsolute, relative, resolve } from "node:path";
import { startGuardProxy, type GuardProxy } from "./browser-proxy.ts";
import { isNonPublicAddress } from "./public-net.ts";

export const BROWSER = "browser";

/** What `read` returns of the page text at most, in bytes. */
export const MAX_READ_BYTES = 20_000;
const MAX_TITLE_CHARS = 200;
/** One call, start to finish: a navigation, then the title. No page makes a call run longer. */
const CALL_DEADLINE_MS = 45_000;
const DNS_DEADLINE_MS = 5_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_MS = 5 * 60_000;
const MAX_URL_LENGTH = 2048;
const MAX_FIELD_CHARS = 2000;
const BOT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The part of Playwright's page, context and browser type this tool uses. Playwright's own classes fit it, and a test can fake it. */
export type PageLike = {
  goto(url: string, options: { timeout: number; waitUntil: "domcontentloaded" }): Promise<unknown>;
  click(selector: string, options: { timeout: number }): Promise<void>;
  getByText(text: string): { first(): { click(options: { timeout: number }): Promise<void> } };
  fill(selector: string, text: string, options: { timeout: number }): Promise<void>;
  getAttribute(selector: string, name: string, options: { timeout: number }): Promise<string | null>;
  evaluate(pageFunction: (max: number) => string, arg: number): Promise<string>;
  title(): Promise<string>;
  url(): string;
  close(): Promise<void>;
  setDefaultTimeout(ms: number): void;
  setDefaultNavigationTimeout(ms: number): void;
};
export type ContextLike = {
  pages(): PageLike[];
  newPage(): Promise<PageLike>;
  on(event: "page", listener: (page: PageLike) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  close(): Promise<void>;
};
export type Engine = {
  executablePath(): string;
  launchPersistentContext(
    profileDir: string,
    options: { headless: true; acceptDownloads: false; chromiumSandbox: true; timeout: number; proxy?: { server: string } },
  ): Promise<ContextLike>;
};

export type BrowserOptions = {
  /** Holds one profile folder per bot. */
  profilesRoot: string;
  /** Lets pages and the addresses they load come from private networks. Default: public addresses only. */
  allowPrivateNetworks?: boolean;
  /** Which addresses a page may not reach when private ones are not allowed. Default: every private, loopback and link-local address. */
  blockAddress?: (address: string) => boolean;
  /** How long a bot's browser stays open with nothing to do. Default 5 minutes. */
  idleMs?: number;
  /** Loads Playwright. Default: `import("playwright")`. Returns nothing when it is not installed. */
  load?: () => Promise<Engine | undefined>;
};

type Invalid = { ok: false; reason: "invalid_input"; message: string };
type Failure = { ok: false; reason: "invalid_input" | "blocked_address" | "page_changed" | "timeout" | "browser_unavailable" | "action_failed"; message: string };
type Done = { ok: true; action: string; url: string; title: string; text?: string; truncated?: boolean };

const invalid = (message: string): Invalid => ({ ok: false, reason: "invalid_input", message });
const shorten = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}… (${text.length} characters)` : text);

/** Playwright is optional: without the package, or without its Chromium, there is no engine and the tool is not offered. */
async function loadPlaywright(): Promise<Engine | undefined> {
  try {
    const { chromium } = await import("playwright");
    return existsSync(chromium.executablePath()) ? chromium : undefined;
  } catch {
    return undefined;
  }
}

/** The page a bot may open: http or https, no sign-in in the address, so no file:, chrome: or data: page. */
function parseUrl(value: unknown): URL | Invalid {
  if (typeof value !== "string" || value === "" || value.length > MAX_URL_LENGTH) return invalid(`url must be text of at most ${MAX_URL_LENGTH} characters`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return invalid("url must be a full address, starting with https:// or http://");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return invalid("url must start with https:// or http://");
  if (url.username !== "" || url.password !== "") return invalid("url must not contain a user name or password");
  return url;
}

function field(value: unknown, what: string): string | Invalid {
  if (typeof value !== "string" || value.trim() === "" || value.length > MAX_FIELD_CHARS) return invalid(`${what} must be text of 1 to ${MAX_FIELD_CHARS} characters`);
  return value;
}

/** Rejects when `work` runs past `ms`, so a step Playwright gives no timeout of its own cannot hold a call forever. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`took longer than ${ms / 1000} seconds`), { name: "TimeoutError" })), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** At most `max` bytes of `text`, cut on a whole character. */
function capBytes(text: string, max: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return { text, truncated: false };
  return { text: bytes.subarray(0, max).toString("utf8").replace(/\uFFFD+$/, ""), truncated: true };
}

/** One line of what went wrong, with none of Playwright's call log. */
function failed(err: unknown): Failure {
  const first = (err instanceof Error ? err.message : String(err)).split("\n")[0]!.trim();
  const message = first.length > 300 ? `${first.slice(0, 300)}…` : first;
  return (err as { name?: unknown } | null)?.name === "TimeoutError" ? { ok: false, reason: "timeout", message } : { ok: false, reason: "action_failed", message };
}

/**
 * A real headless browser for bots. Each bot has its own profile folder under `profilesRoot`, so cookies and sign-ins
 * never cross from one bot to another, and one browser per bot, started on first use and closed after `idleMs` with
 * nothing to do and when the app stops. Pages are loaded in one tab. Resolves to nothing when Playwright or its
 * Chromium is not installed.
 */
export async function openBrowser(opts: BrowserOptions): Promise<BrowserRuntime | undefined> {
  const engine = await (opts.load ?? loadPlaywright)().catch(() => undefined);
  return engine ? new BrowserRuntime(engine, opts) : undefined;
}

type Session = { context: ContextLike; page: PageLike; idle?: NodeJS.Timeout };

export class BrowserRuntime {
  readonly #engine: Engine;
  readonly #root: string;
  readonly #allowPrivate: boolean;
  readonly #blockAddress: (address: string) => boolean;
  #proxy?: Promise<GuardProxy>;
  /** Browsers still starting, so `close` can wait for them. */
  readonly #starting = new Set<Promise<unknown>>();
  readonly #idleMs: number;
  readonly #sessions = new Map<string, Session>();
  /** One call at a time per bot: they share one tab. */
  readonly #queues = new Map<string, Promise<unknown>>();
  /** A browser that is shutting down still holds its profile folder, so the next one for that bot waits for it. */
  readonly #closing = new Map<string, Promise<void>>();
  #closed = false;
  /** Set when Chromium cannot start here at all (no binary, no sandbox), so the tool stops being offered. */
  #broken = false;

  constructor(engine: Engine, opts: BrowserOptions) {
    if (!isAbsolute(opts.profilesRoot)) throw new Error("profilesRoot must be an absolute path");
    this.#engine = engine;
    this.#root = resolve(opts.profilesRoot);
    this.#allowPrivate = opts.allowPrivateNetworks === true;
    this.#blockAddress = opts.blockAddress ?? isNonPublicAddress;
    this.#idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
  }

  /** False once the app is stopping, or once Chromium has failed to start for a reason that will not go away. */
  available(): boolean {
    return !this.#closed && !this.#broken;
  }

  /** The folder holding one bot's cookies and storage. Throws for an id that is not a plain name, so it can never leave `profilesRoot`. */
  profileDir(botId: string): string {
    if (!BOT_ID.test(botId)) throw new Error("not a valid bot id");
    const dir = resolve(this.#root, botId);
    const rel = relative(this.#root, dir);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error("profile folder is outside the profiles root");
    return dir;
  }

  /** Whether the browser may load this address. Only http and https, and public addresses unless private ones are allowed. */
  async #mayLoad(url: URL): Promise<boolean> {
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (this.#allowPrivate) return true;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host)) return !this.#blockAddress(host);
    try {
      const found = await within(lookup(host, { all: true }), DNS_DEADLINE_MS);
      return !found.some((a) => this.#blockAddress(a.address));
    } catch (err) {
      return (err as { code?: unknown }).code === "ENOTFOUND"; // a name that does not exist fails in the browser on its own
    }
  }

  /** The proxy every request goes through when private addresses are not allowed. Started with the first browser. */
  #guard(): Promise<GuardProxy> {
    this.#proxy ??= startGuardProxy(this.#blockAddress);
    return this.#proxy;
  }

  /** A profile folder is ours alone: refuse one that is, or sits behind, a link. */
  async #assertPlainFolder(dir: string): Promise<void> {
    for (const path of [this.#root, dir]) {
      if ((await lstat(path)).isSymbolicLink()) throw new Error("a profile folder must not be a symbolic link");
    }
  }

  #start(botId: string): Promise<Session> {
    const starting = this.#launch(botId);
    this.#starting.add(starting);
    void starting.then(
      () => this.#starting.delete(starting),
      () => this.#starting.delete(starting),
    );
    return starting;
  }

  async #launch(botId: string): Promise<Session> {
    const dir = this.profileDir(botId);
    await this.#closing.get(botId);
    await mkdir(dir, { recursive: true });
    await this.#assertPlainFolder(dir);
    const proxy = this.#allowPrivate ? undefined : await this.#guard();
    let context: ContextLike;
    try {
      context = await this.#engine.launchPersistentContext(dir, {
        headless: true,
        acceptDownloads: false,
        chromiumSandbox: true,
        timeout: NAVIGATION_TIMEOUT_MS,
        ...(proxy ? { proxy: { server: proxy.url } } : {}),
      });
    } catch (err) {
      if (/Executable doesn't exist|sandbox/i.test(err instanceof Error ? err.message : "")) this.#broken = true;
      throw err;
    }
    try {
      if (this.#closed) throw new Error("the browser is shutting down");
      const page = context.pages()[0] ?? (await context.newPage());
      page.setDefaultTimeout(ACTION_TIMEOUT_MS);
      page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
      // One tab: a link that opens another is closed, and the bot reads the one it has.
      context.on("page", (extra) => {
        if (extra !== page) void extra.close().catch(() => {});
      });
      const session: Session = { context, page };
      context.on("close", () => {
        if (this.#sessions.get(botId) === session) this.#sessions.delete(botId);
      });
      this.#sessions.set(botId, session);
      return session;
    } catch (err) {
      await context.close().catch(() => {});
      throw err;
    }
  }

  #stopIdleTimer(session: Session): void {
    clearTimeout(session.idle);
    session.idle = undefined;
  }

  #startIdleTimer(botId: string, session: Session): void {
    this.#stopIdleTimer(session);
    session.idle = setTimeout(() => {
      if (this.#sessions.get(botId) === session) this.#sessions.delete(botId);
      const closing = session.context.close().catch(() => {});
      this.#closing.set(botId, closing);
      void closing.then(() => {
        if (this.#closing.get(botId) === closing) this.#closing.delete(botId);
      });
    }, this.#idleMs);
    session.idle.unref();
  }

  /**
   * Whether text typed into `selector` should stay out of the approval card and the activity log. True for a password field,
   * and when it cannot be told (no page is open, or the selector matches nothing or several), since the person still sees where it goes.
   */
  async #hidesText(botId: string, selector: string): Promise<boolean> {
    const page = this.#sessions.get(botId)?.page;
    if (!page) return true;
    try {
      return (await page.getAttribute(selector, "type", { timeout: 2000 }))?.toLowerCase() === "password";
    } catch {
      return true;
    }
  }

  /** Runs `work` on the bot's tab, one call at a time per bot, starting the browser when it is not open. */
  #use(botId: string, work: (page: PageLike) => Promise<Done | Failure>): Promise<Done | Failure> {
    const run = async (): Promise<Done | Failure> => {
      if (this.#closed) return { ok: false, reason: "browser_unavailable", message: "the browser is shutting down" };
      let session = this.#sessions.get(botId);
      try {
        session ??= await this.#start(botId);
      } catch (err) {
        console.error("browser tool could not start:", err);
        return { ok: false, reason: "browser_unavailable", message: "the browser could not start" };
      }
      this.#stopIdleTimer(session);
      try {
        return await within(work(session.page), CALL_DEADLINE_MS);
      } catch (err) {
        return failed(err);
      } finally {
        if (this.#sessions.get(botId) === session) this.#startIdleTimer(botId, session);
      }
    };
    const next = (this.#queues.get(botId) ?? Promise.resolve()).then(run, run);
    this.#queues.set(botId, next);
    void next.finally(() => {
      if (this.#queues.get(botId) === next) this.#queues.delete(botId);
    });
    return next;
  }

  /** Closes every bot's browser, those still starting or already closing included, then the proxy. Later calls are refused. */
  async close(): Promise<void> {
    this.#closed = true;
    await Promise.allSettled([...this.#starting]);
    const open = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all([
      ...open.map((s) => {
        this.#stopIdleTimer(s);
        return s.context.close().catch(() => {});
      }),
      ...this.#closing.values(),
    ]);
    await (await this.#proxy?.catch(() => undefined))?.close();
  }

  /** The `browser` tool for one bot. It declares `risk: "shell"`, so no rule that allows a tool skips its approval. */
  tool(botId: string) {
    const snapshot = async (page: PageLike, action: string): Promise<Done> => ({
      ok: true,
      action,
      url: shorten(page.url(), MAX_URL_LENGTH),
      title: (await page.title().catch(() => "")).slice(0, MAX_TITLE_CHARS),
    });
    /**
     * An action on the page that is open. The card names the page, and the action refuses to run if the tab moved to another
     * while the card waited, since the selector would then mean something else.
     */
    const onThisPage = (action: string): { where: string; run(act: (page: PageLike) => Promise<Done | Failure>): Promise<Done | Failure> } => {
      const at = this.#sessions.get(botId)?.page.url() ?? "about:blank";
      return {
        where: at === "about:blank" ? "no page open" : shorten(at, 120),
        run: (act) =>
          this.#use(botId, async (page) => {
            if (page.url() !== at) return { ok: false, reason: "page_changed", message: "the page changed while your owner was deciding, so nothing was done. Read it again and ask again."};
            return act(page);
          }),
      };
    };
    return {
      risk: "shell" as const,
      untrusted: true,
      prepare: async (raw: unknown): Promise<Invalid | { ok: true; summary: string; run(): Promise<Done | Failure> }> => {
        const args = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
        switch (args.action) {
          case "open": {
            const url = parseUrl(args.url);
            if (!(url instanceof URL)) return url;
            return {
              ok: true,
              summary: `Open ${shorten(url.href, 200)} in the browser`,
              run: async () => {
                if (!(await this.#mayLoad(url))) return { ok: false, reason: "blocked_address", message: "that address is not public" };
                return this.#use(botId, async (page) => {
                  await page.goto(url.href, { timeout: NAVIGATION_TIMEOUT_MS, waitUntil: "domcontentloaded" });
                  return snapshot(page, "open");
                });
              },
            };
          }
          case "click": {
            const hasSelector = args.selector !== undefined;
            const target = field(hasSelector ? args.selector : args.text, hasSelector ? "selector" : "text");
            if (typeof target !== "string") return hasSelector || args.text !== undefined ? target : invalid("click needs a selector or text");
            const here = onThisPage("click");
            return {
              ok: true,
              summary: `Click ${hasSelector ? "the element" : "the text"} ${JSON.stringify(shorten(target, 80))} on ${here.where}`,
              run: () =>
                here.run(async (page) => {
                  if (hasSelector) await page.click(target, { timeout: ACTION_TIMEOUT_MS });
                  else await page.getByText(target).first().click({ timeout: ACTION_TIMEOUT_MS });
                  return snapshot(page, "click");
                }),
            };
          }
          case "type": {
            const selector = field(args.selector, "selector");
            if (typeof selector !== "string") return selector;
            if (typeof args.text !== "string" || args.text.length > MAX_FIELD_CHARS) return invalid(`text must be text of at most ${MAX_FIELD_CHARS} characters`);
            const text = args.text;
            const shown = (await this.#hidesText(botId, selector)) ? `${text.length} hidden characters` : JSON.stringify(shorten(text, 60));
            const here = onThisPage("type");
            return {
              ok: true,
              summary: `Type ${shown} into ${JSON.stringify(shorten(selector, 80))} on ${here.where}`,
              run: () =>
                here.run(async (page) => {
                  await page.fill(selector, text, { timeout: ACTION_TIMEOUT_MS });
                  return snapshot(page, "type");
                }),
            };
          }
          case "read": {
            const here = onThisPage("read");
            return {
              ok: true,
              summary: `Read ${here.where}`,
              run: () =>
                here.run(async (page) => {
                  // The page cuts its own text first, so a huge page never crosses to Node whole. One character over the cap is enough to know it was cut.
                  const text = capBytes(await page.evaluate((max) => (document.body?.innerText ?? "").slice(0, max), MAX_READ_BYTES + 1), MAX_READ_BYTES);
                  return { ...(await snapshot(page, "read")), ...text };
                }),
            };
          }
          default:
            return invalid("action must be open, click, type or read");
        }
      },
    };
  }
}

export const BROWSER_SPEC = {
  description: `Use a real web browser, which runs scripts and keeps its own cookies and sign-ins, one tab at a time. open loads a page. click presses an element, by a CSS selector or by the text it shows. type fills a field found by selector. read returns the title, address and visible text of the page, up to 20 KB. If the page changes while your owner decides, the call does nothing and you read again. Only http and https addresses. Your owner approves every call.`,
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["open", "click", "type", "read"] },
      url: { type: "string", description: "The full address, starting with https:// or http://. Only for open." },
      selector: { type: "string", description: "A CSS selector. For click (instead of text) and type." },
      text: { type: "string", description: "For click: the text the element shows. For type: what to type." },
    },
    required: ["action"],
  },
} as const;
