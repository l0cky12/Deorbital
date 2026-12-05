import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { ClientIdNeeded } from "../src/mcp/clients.ts";
import type { McpServerStatus } from "../src/mcp/mcp.ts";
import { createMcpServers } from "../src/mcp/servers.ts";
import type { SignIn } from "../src/mcp/signin.ts";
import { createSkills } from "../src/skills/skills.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createMcpServersApi } from "../src/web/mcp-servers.ts";
import { createMcpSignInApi, RETURN_PATHS } from "../src/web/mcp-sign-in.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import type { Browser, BrowserContext, Page } from "playwright";
import { browserMissing, launchChromium } from "./browser.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

// The Marketplace (/marketplace): apps to connect, the skills folder and the owner's bots, found from one search box. Its
// rules run here as the page has them, its routes over HTTP, and the page itself in Chromium.

const WEB = join(import.meta.dirname, "..", "src", "web");
const PAGE = readFileSync(join(WEB, "marketplace.html"), "utf8");
const CHAT = readFileSync(join(WEB, "chat.html"), "utf8");

type App = { id: string; name: string; category: string; server?: { name: string; url: string }; signInRequired?: boolean; custom?: boolean; mark?: string };
type Saved = { id: string; name: string; url: string; state: McpServerStatus["state"]; message: string | null; tools: number; signedIn: boolean };
type Item = { name: string; line?: string; categoryName?: string; developer?: string; kindName?: string };
type Model = {
  CATALOG: App[];
  CATEGORIES: { id: string; name: string }[];
  appState(app: App, servers: Saved[]): { kind: string; server: Saved | null };
  customApps(servers: Saved[]): App[];
  recommend(apps: App[], servers: Saved[], limit?: number): App[];
  search<T extends Item>(items: T[], query: string): T[];
  route(hash: string): { view: string; id?: string };
};
/** The page's model, run as the page has it: the block between its markers, with no DOM. */
function model(): Model {
  const start = PAGE.indexOf("// marketplace model: start");
  const end = PAGE.indexOf("// marketplace model: end");
  assert.ok(start > 0 && end > start, "the page marks its model");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ CATALOG, CATEGORIES, appState, customApps, recommend, search, route })`, { URL }) as Model;
}
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const GCAL = "https://calendarmcp.googleapis.com/mcp/v1";
const saved = (over: Partial<Saved>): Saved => ({ id: "s1", name: "google-calendar", url: GCAL, state: "connected", message: null, tools: 9, signedIn: true, ...over });

test("Google Calendar is the one app that connects, at Google's own MCP address; the rest say Soon", () => {
  const m = model();
  const connectable = m.CATALOG.filter((a) => a.server);
  assert.deepEqual(plain(connectable.map((a) => [a.id, a.server!.url, a.server!.name])), [["google-calendar", GCAL, "google-calendar"]]);
  assert.equal(m.appState(m.CATALOG.find((a) => a.id === "gmail")!, []).kind, "soon");
  assert.deepEqual(plain(m.CATEGORIES.map((c) => c.name)), ["Productivity", "Communication", "Design & media", "Developer tools", "Data & analytics", "Sales & marketing"]);
  for (const a of m.CATALOG) assert.ok(m.CATEGORIES.some((c) => c.id === a.category), `${a.id} is in a listed category`);
  assert.equal(new Set(m.CATALOG.map((a) => a.id)).size, m.CATALOG.length, "ids are unique, so each has one page");
});

test("an app is connected only once its server is saved and, for Google, signed in", () => {
  const m = model();
  const gcal = m.CATALOG.find((a) => a.id === "google-calendar")!;
  assert.equal(m.appState(gcal, []).kind, "connect");
  // Google lists its tools to anyone, so Deorbital reads it as connected before any sign-in. That is not connected here.
  assert.equal(m.appState(gcal, [saved({ signedIn: false })]).kind, "sign-in");
  assert.equal(m.appState(gcal, [saved({})]).kind, "connected");
  assert.equal(m.appState(gcal, [saved({ state: "needs-sign-in", signedIn: false })]).kind, "sign-in");
  assert.equal(m.appState(gcal, [saved({ state: "failed", message: "could not reach it" })]).kind, "failed");
  assert.equal(m.appState(gcal, [saved({ url: GCAL.replace("https://calendarmcp", "HTTPS://CALENDARMCP") })]).kind, "connected", "the same URL written another way");
  assert.equal(m.appState(gcal, [saved({ url: "not a url" })]).kind, "connect");
  const custom = m.customApps([saved({}), saved({ id: "s2", name: "docs", url: "https://docs.example.com/mcp", signedIn: false })]);
  assert.deepEqual(plain(custom.map((a) => [a.id, a.name, a.mark, a.custom])), [["custom-s2", "docs", "Do", true]], "a saved server no app stands for is its own app");
  assert.equal(m.appState(custom[0]!, [saved({ id: "s2", name: "docs", url: "https://docs.example.com/mcp", signedIn: false })]).kind, "connected", "a custom server's own word is taken");
});

test("Recommended puts what connects today first, then the owner's categories, and leaves out what is saved", () => {
  const m = model();
  const ids = (apps: App[]) => plain(apps.map((a) => a.id));
  assert.deepEqual(ids(m.recommend(m.CATALOG, [])), ["google-calendar", "google-drive", "google-docs", "google-sheets"]);
  const withCal = m.recommend(m.CATALOG, [saved({})]);
  assert.ok(!ids(withCal).includes("google-calendar"), "a connected app is not suggested again");
  assert.deepEqual(ids(withCal), ["google-drive", "google-docs", "google-sheets", "notion"], "the rest of Productivity, the category the owner uses");
  const dev: App[] = [{ id: "a", name: "A", category: "developer" }, { id: "b", name: "B", category: "sales", server: { name: "b", url: "https://b.example.com/mcp" } }];
  assert.deepEqual(ids(m.recommend(dev, [], 1)), ["b"], "one that connects beats a placeholder");
});

test("one search finds apps, skills and bots by any word, in any case or accent, names that start with it first", () => {
  const m = model();
  const items: Item[] = [
    { name: "Outlook", line: "Mail and calendar from Microsoft", categoryName: "Communication", kindName: "app" },
    { name: "Google Calendar", line: "Search events", categoryName: "Productivity", developer: "Google", kindName: "app" },
    { name: "calendar-tidy", line: "Finds double-booked meetings", kindName: "skill private" },
    { name: "Café Bot", line: "stepfun/step-5", kindName: "bot private" },
  ];
  const names = (q: string) => plain(m.search(items, q).map((i) => i.name));
  assert.deepEqual(names("cal"), ["calendar-tidy", "Outlook", "Google Calendar"], "the name that starts with it first, then the list's order");
  assert.deepEqual(names("  GOOGLE   calendar "), ["Google Calendar"]);
  assert.deepEqual(names("cafe"), ["Café Bot"]);
  assert.deepEqual(names("skill"), ["calendar-tidy"]);
  assert.deepEqual(names("developer tools"), [], "every word must match");
  assert.deepEqual(names("("), [], "punctuation is text, not a pattern");
  assert.equal(m.search(items, "").length, items.length);
});

test("the address names the list or one item, and nothing else opens a page", () => {
  const m = model();
  assert.deepEqual(plain(m.route("#/apps/google-calendar")), { view: "app", id: "google-calendar" });
  assert.deepEqual(plain(m.route("#/skills/grill-me")), { view: "skill", id: "grill-me" });
  assert.deepEqual(plain(m.route("#/bots/" + "0".repeat(36))), { view: "bot", id: "0".repeat(36) });
  assert.deepEqual(plain(m.route("#/skills/%3Cb%3E")), { view: "skill", id: "<b>" }, "decoded, and the page writes it as text");
  for (const h of ["", "#", "#/", "#/apps/", "#/apps/a/b", "#/apps/%E0%A4%A", "#/tools/x", "#/apps/" + "x".repeat(201)]) assert.deepEqual(plain(m.route(h)), { view: "home" }, h);
});

test("the page writes server text as text and asks for a sign-in through the existing route, coming back to the Marketplace", () => {
  assert.doesNotMatch(PAGE, /innerHTML|insertAdjacentHTML|document\.write/, "no server text becomes markup");
  assert.match(PAGE, /fetch\("\/api\/mcp\/sign-in", \{ method: "POST"/);
  assert.match(PAGE, /returnTo: "marketplace"/);
  assert.match(PAGE, /rel: "noopener noreferrer"/, "outside sites open without a handle on this page");
});

test("neither page navigates itself to the sign-in address: it opens in the owner's own browser, and the page waits", () => {
  const settings = readFileSync(join(WEB, "settings.html"), "utf8");
  for (const [name, html] of [["Marketplace", PAGE], ["Settings", settings]] as const) {
    assert.doesNotMatch(html, /location\.assign\((started|got)\.go\)/, `${name} does not leave itself for the sign-in page`);
    assert.match(html, /top\.deorbitalOpenExternal\(url\)/, `${name} hands the address to the desktop window when there is one, from the frame the chat page opens it in too`);
    assert.doesNotMatch(html, /window\.deorbitalOpenExternal/, `${name} does not look for it on a frame: the desktop window gives it to the top page only`);
    assert.match(html, /SIGN_IN_WAIT_MS/, `${name} stops waiting after a while`);
  }
  assert.doesNotMatch(PAGE, /needsClient/, "the client box is not asked for up front");
});

test("the sidebar's store button opens the Marketplace, and opens it beside a running reply", () => {
  const foot = /<div class="side-foot">([\s\S]*?)<\/div>/.exec(CHAT)![1]!;
  assert.match(foot, /<a id="marketplace" class="icon-btn round" href="\/marketplace" aria-label="Marketplace"/);
  assert.doesNotMatch(foot, /aria-disabled|coming soon/i, "it works now");
  assert.match(CHAT, /closest\('a\[href\^="\/settings"\], a\[href\^="\/marketplace"\]'\)/);
});

test("every listed app has its brand logo, and no logo can run or load anything", () => {
  const m = model();
  const dir = join(WEB, "logos");
  const files = readdirSync(dir).filter((f) => f.endsWith(".svg"));
  assert.deepEqual(files.map((f) => f.slice(0, -4)).sort(), plain(m.CATALOG.map((a) => a.id)).sort(), "one logo per app, and none left over");
  for (const f of files) {
    const svg = readFileSync(join(dir, f), "utf8");
    assert.match(svg, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, `${f} is a bare SVG`);
    assert.doesNotMatch(svg, /<script|<foreignObject|<image|<iframe|\son[a-z]+\s*=|javascript:|<!ENTITY|@import|url\((?!#)|href\s*=\s*"(?!#)/i, `${f} holds nothing that runs or loads`);
  }
  const assets = loadAssets();
  assert.equal(assets["/logos/google-calendar.svg"]?.type, "image/svg+xml");
});

// ---------- over HTTP

let tmp = "";
const servers: Server[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-market-"));
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => (s.closeAllConnections(), s.close(r)))));
  rmSync(tmp, { recursive: true, force: true });
});

/** `unsigned`: the server answers the way Google does before a sign-in. `noClient`: Deorbital has no sign-in app of its own for it. */
async function app(opts: { skills?: boolean; unsigned?: boolean; noClient?: boolean } = {}) {
  const db = openDb(join(tmp, "app.db"));
  const store = createMcpServers(db);
  const tokens = new Set<string>();
  const running = new Map<string, McpServerStatus>();
  const mcp = {
    // Like Google: the tools are listed to anyone, so the server reads as connected with no sign-in.
    async add(_owner: OwnerId, s: { name: string; url: string }): Promise<McpServerStatus> {
      const status: McpServerStatus = opts.unsigned && !tokens.has(s.url)
        ? { ...s, state: "needs-sign-in", message: "the server asks for a sign-in (HTTP 401)", tools: 0 }
        : { ...s, state: "connected", message: null, tools: 9 };
      running.set(s.name, status);
      return status;
    },
    async remove(_owner: OwnerId, name: string) {
      return running.delete(name);
    },
    status: () => [...running.values()],
  };
  const signIn: Pick<SignIn, "start" | "finish"> = {
    async start(_owner, _session, input) {
      if (opts.noClient && !input.clientId) throw new ClientIdNeeded("this server cannot register clients, so a client id is needed.");
      return { authorizationUrl: `https://auth.example.com/authorize?state=s&resource=${encodeURIComponent(input.serverUrl)}`, clientIdSource: "typed", flow: "web" };
    },
    async finish() {
      tokens.add(GCAL);
      return { serverUrl: GCAL };
    },
  };
  const mcpServers = createMcpServersApi({ store, mcp, signOut: (_o, url) => tokens.delete(url), signedIn: (_o, url) => tokens.has(url) });
  if (opts.skills !== false) {
    mkdirSync(join(tmp, "skills", "grill-me"), { recursive: true });
    writeFileSync(join(tmp, "skills", "grill-me", "SKILL.md"), "---\nname: grill-me\ndescription: A relentless interview.\n---\nAsk.\n");
  }
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(db),
    mcpServers,
    bots: { list: () => [] },
    mcpSignIn: createMcpSignInApi({ signIn, onSignedIn: mcpServers.reconnect }),
    ...(opts.skills === false ? {} : { skills: createSkills(join(tmp, "skills")) }),
    assets: loadAssets(),
    allowedHosts: ["127.0.0.1"],
  } as unknown as WebDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, redirect: "manual", headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, type: res.headers.get("content-type"), json: text && res.headers.get("content-type")?.includes("json") ? (JSON.parse(text) as any) : undefined, location: res.headers.get("location") };
  };
  return { call, base };
}

test("over HTTP: the page is served, and the skills folder is listed by name and description only", async () => {
  const w = await app();
  const page = await w.call("GET", "/marketplace");
  assert.deepEqual([page.status, page.type], [200, "text/html; charset=utf-8"]);
  assert.match(page.text, /<title>Marketplace · Deorbital<\/title>/);
  assert.deepEqual((await w.call("GET", "/api/skills")).json, [{ name: "grill-me", description: "A relentless interview." }], "no body, no path");
  const bare = await app({ skills: false });
  assert.equal((await bare.call("GET", "/api/skills")).status, 404, "not served without a skills folder");
});

test("over HTTP: Connect on Google Calendar saves it, it is not signed in yet, and the sign-in comes back to the Marketplace", async () => {
  const w = await app();
  const added = await w.call("POST", "/api/mcp-servers", { name: "google-calendar", url: GCAL });
  assert.deepEqual([added.status, added.json.state, added.json.signedIn], [201, "connected", false], "the server lists its tools, but nobody signed in");
  const bad = await w.call("POST", "/api/mcp/sign-in", { serverUrl: GCAL, returnTo: "https://evil.example.com/" });
  assert.deepEqual([bad.status, bad.json.error], [400, "returnTo must be settings or marketplace"], "the way back is one of two pages, never an address");
  assert.equal((await w.call("POST", "/api/mcp/sign-in", { serverUrl: GCAL, returnTo: ["marketplace"] })).status, 400);
  assert.deepEqual((await w.call("POST", "/api/mcp/sign-in", { serverUrl: GCAL, clientId: "id", clientSecret: 7 })).json, { error: "clientSecret must be text" });
  const started = await w.call("POST", "/api/mcp/sign-in", { serverUrl: GCAL, clientId: "abc.apps.googleusercontent.com", returnTo: "marketplace" });
  assert.equal(started.status, 200);
  const back = await w.call("GET", "/api/mcp/sign-in/callback?code=c&state=s");
  assert.deepEqual([back.status, back.location], [303, RETURN_PATHS.marketplace + "?back=1"]);
  assert.equal((await w.call("GET", "/api/mcp/sign-in/result?peek=1")).json.result.ok, true, "a peek leaves it for the page that is waiting");
  assert.equal((await w.call("GET", "/api/mcp/sign-in/result")).json.result.ok, true);
  assert.equal((await w.call("GET", "/api/mcp/sign-in/result")).json.result, null, "read once");
  assert.deepEqual((await w.call("GET", "/api/mcp-servers")).json.map((s: Saved) => [s.name, s.state, s.signedIn]), [["google-calendar", "connected", true]]);

  // A sign-in started from Settings afterwards goes back to Settings: the Marketplace's choice does not stick.
  await w.call("POST", "/api/mcp/sign-in", { serverUrl: GCAL, returnTo: "marketplace" });
  await w.call("POST", "/api/mcp/sign-in", { serverUrl: GCAL });
  assert.equal((await w.call("GET", "/api/mcp/sign-in/callback?code=c&state=s")).location, "/settings?back=1#/settings/servers");
  assert.equal((await w.call("GET", "/api/mcp/sign-in/callback?code=c&state=s")).location, "/settings?back=1#/settings/servers", "read once");
});

// ---------- in Chromium

async function startApp(dir: string): Promise<{ child: ChildProcess; base: string }> {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: dir, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const base = await new Promise<string>((resolve, reject) => {
    let out = "";
    child.stdout!.on("data", (d) => {
      out += d;
      const m = /running at (http:\/\/[^\s]+)/.exec(out);
      if (m) resolve(m[1]!.replace(/\/$/, ""));
    });
    child.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
  });
  return { child, base };
}

test("in a browser: search finds Google Calendar, its page says what it does, Add custom checks the name, and a phone gets 44px targets", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-market-ui-"));
  mkdirSync(join(dir, "skills", "calendar-tidy"), { recursive: true });
  writeFileSync(join(dir, "skills", "calendar-tidy", "SKILL.md"), "---\nname: calendar-tidy\ndescription: Finds double-booked meetings.\n---\nDo it.\n");
  const { child, base } = await startApp(dir);
  const browser = await launchChromium();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(base + "/marketplace");
    await page.locator(".item").first().waitFor();
    await page.locator("#q").fill("cal");
    await page.locator(".sec h2", { hasText: /^Apps$/ }).waitFor();
    assert.deepEqual(await page.locator(".item-name").allTextContents(), ["Google Calendar", "Outlook", "calendar-tidy"]);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#q").inputValue(), "");

    await page.locator(".item-open", { hasText: "Google Calendar" }).first().click();
    await page.locator("#d-title").waitFor();
    assert.equal(await page.locator("#d-title").textContent(), "Google Calendar");
    assert.equal(await page.locator("#d-connect").textContent(), "Connect");
    const info = await page.locator(".info").textContent();
    for (const words of ["Developer", "Google", "Category", "Productivity", "Website", "Availability", "Public", GCAL]) assert.ok(info!.includes(words), `the information names ${words}`);
    await page.locator(".d-bar .back").click();
    await page.locator("#home").waitFor();

    await page.locator("#add-custom").click();
    await page.locator("#c-name").fill("My Server");
    assert.equal(await page.locator("#c-name").getAttribute("aria-invalid"), "true");
    await page.locator("#c-name").fill("my-server");
    await page.locator("#c-url").fill("ftp://example.com");
    await page.locator("#custom-add").click();
    assert.equal(await page.locator("#c-url-error").textContent(), "The address must start with https://");
    assert.equal(await page.locator("#custom").evaluate((d: HTMLDialogElement) => d.open), true, "nothing was sent");
    await page.locator("#custom-cancel").click();
    assert.equal(await page.locator("#c-name").inputValue(), "", "closing empties the form");

    await page.setViewportSize({ width: 390, height: 800 });
    for (const hash of ["", "#/apps/google-calendar"]) {
      await page.goto(base + "/marketplace" + hash);
      await page.locator(hash ? "#d-title" : ".item").first().waitFor();
      const short = await page.evaluate(() =>
        [...document.querySelectorAll("button, input, a.button, .tab, .chip")]
          .filter((e) => (e as HTMLElement).offsetParent !== null && e.getBoundingClientRect().height < 43.5)
          .map((e) => `${e.tagName} "${(e.textContent || e.id).trim().slice(0, 20)}" ${Math.round(e.getBoundingClientRect().height)}px`),
      );
      assert.deepEqual(short, [], `every control is at least 44px tall at ${hash || "the list"}`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll");
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- Connect in Chromium (#411)

/**
 * A browser the way the desktop window treats Google: the main page may not navigate off the Deorbital address (that request is
 * aborted, as the window refuses it), while a new tab to the sign-in address opens and shows a stand-in page. `desktop` also
 * defines the `window.deorbitalOpenExternal` the window adds, which records the addresses it is given.
 */
async function connectBrowser(browser: Browser, base: string, opts: { desktop?: boolean } = {}): Promise<{ ctx: BrowserContext; page: Page; errors: string[] }> {
  const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await ctx.route((url) => url.origin !== base, (route) => {
    const request = route.request();
    if (request.isNavigationRequest() && request.frame().page() === page) return route.abort("aborted");
    return request.isNavigationRequest() ? route.fulfill({ contentType: "text/html", body: "<h1>Sign in to your account</h1>" }) : route.abort();
  });
  if (opts.desktop) await page.addInitScript(() => { (window as any).opened = []; (window as any).deorbitalOpenExternal = (url: string) => (window as any).opened.push(url); });
  return { ctx, page, errors };
}
const AUTH = /^https:\/\/auth\.example\.com\/authorize\?state=s&resource=/;

test("in a browser: Connect opens the sign-in page in another tab, the Marketplace waits, and shows Connected when the browser comes back", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const w = await app({ unsigned: true });
  const browser = await launchChromium();
  try {
    const { ctx, page, errors } = await connectBrowser(browser, w.base);
    await page.goto(w.base + "/marketplace#/apps/google-calendar");
    await page.locator("#d-connect").waitFor();
    assert.equal(await page.locator("#d-advanced").evaluate((d: HTMLDetailsElement) => d.open), false, "the default view has no client ID or secret to fill in");
    assert.equal(await page.locator("#d-client").isVisible(), false);
    assert.equal(await page.getByText("The server says").count(), 0, "the 401 before a sign-in is not shown as a failure");

    const opened = ctx.waitForEvent("page");
    await page.locator("#d-connect").click();
    const tab = await opened;
    await page.locator(".waiting").waitFor();
    await tab.waitForURL(AUTH);
    assert.match(page.url(), /\/marketplace#\/apps\/google-calendar$/, "this page never went to the sign-in address");
    assert.deepEqual([await page.locator("#d-connect").textContent(), await page.locator("#d-connect").isDisabled()], ["Waiting for sign-in…", true]);

    // The owner allows access: the browser comes back to Deorbital's callback, which stores the token.
    assert.equal((await ctx.request.get(w.base + "/api/mcp/sign-in/callback?code=c&state=s", { maxRedirects: 0 })).status(), 303);
    await page.locator(".state.ok").waitFor({ timeout: 10_000 });
    assert.equal(await page.locator(".state.ok").textContent(), "Connected");
    assert.match((await page.locator("#d-status").textContent())!, /Signed in/);
    assert.equal(await page.locator(".waiting").count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("in a window that refuses to leave Deorbital, Connect never stays on Connecting…", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const w = await app({ unsigned: true });
  const browser = await launchChromium();
  try {
    const { page } = await connectBrowser(browser, w.base);
    await page.goto(w.base + "/marketplace#/apps/google-calendar");
    await page.locator("#d-connect").click();
    await page.waitForFunction(() => document.querySelector("#d-connect")?.textContent !== "Connecting…", null, { timeout: 5000 });
    assert.match(page.url(), /\/marketplace#\/apps\/google-calendar$/);
  } finally {
    await browser.close();
  }
});

test("in the frame the chat page opens while a reply streams: Connect opens the sign-in page in another tab and the frame stays", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const w = await app({ unsigned: true });
  const browser = await launchChromium();
  try {
    const { ctx, page } = await connectBrowser(browser, w.base);
    await page.goto(w.base + "/"); // the chat page, which is the one that frames the Marketplace
    await page.evaluate(() => { const f = document.createElement("iframe"); f.id = "mid-reply"; f.src = "/marketplace#/apps/google-calendar"; f.style.cssText = "position:fixed;inset:0;width:100%;height:100%"; document.body.append(f); });
    const frame = page.frameLocator("#mid-reply");
    await frame.locator("#d-connect").waitFor();
    const opened = ctx.waitForEvent("page");
    await frame.locator("#d-connect").click();
    const tab = await opened;
    await frame.locator(".waiting").waitFor({ timeout: 10_000 });
    await tab.waitForURL(AUTH);
    assert.equal(await page.locator("#mid-reply").count(), 1, "the frame, and the reply behind it, stayed");
    await ctx.request.get(w.base + "/api/mcp/sign-in/callback?code=c&state=s", { maxRedirects: 0 });
    await frame.locator(".state.ok").waitFor({ timeout: 10_000 });
  } finally {
    await browser.close();
  }
});

test("in the desktop window: Connect hands the address to the window and the page waits, instead of sticking on Connecting…", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const w = await app({ unsigned: true });
  const browser = await launchChromium();
  try {
    const { ctx, page, errors } = await connectBrowser(browser, w.base, { desktop: true });
    await page.goto(w.base + "/marketplace#/apps/google-calendar");
    await page.locator("#d-connect").click();
    await page.locator(".waiting").waitFor({ timeout: 5000 });
    const opened = () => page.evaluate(() => (window as any).opened as string[]);
    assert.equal((await opened()).length, 1);
    assert.match((await opened())[0]!, AUTH);
    assert.equal(ctx.pages().length, 1, "no tab, and no navigation of this page: the window would refuse both");
    assert.notEqual(await page.locator("#d-connect").textContent(), "Connecting…");

    await page.locator("#d-open-again").click();
    assert.equal((await opened()).length, 2, "the sign-in page can be opened again");

    await page.locator("#d-cancel").click();
    assert.deepEqual([await page.locator("#d-connect").textContent(), await page.locator("#d-connect").isDisabled()], ["Sign in", false], "Cancel leaves the button usable");
    assert.match((await page.locator("#d-status").textContent())!, /cancelled/);

    // Connect again, and finish by pasting the address the browser ended on, as when it was on another computer.
    await page.locator("#d-connect").click();
    await page.locator(".waiting").waitFor();
    await page.locator(".waiting summary").click();
    await page.locator("#d-finish").click();
    assert.match((await page.locator("#d-status").textContent())!, /Paste the address/);
    await page.locator("#d-paste").fill("http://127.0.0.1:1/?code=c&state=s");
    await page.locator("#d-finish").click();
    await page.locator(".state.ok").waitFor({ timeout: 10_000 });
    assert.equal(await page.locator(".state.ok").textContent(), "Connected");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("in a browser: with no sign-in app set up, Connect ends at once with a plain answer that opens Advanced, and the owner's own client then signs in", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const w = await app({ unsigned: true, noClient: true });
  const browser = await launchChromium();
  try {
    const { ctx, page, errors } = await connectBrowser(browser, w.base, { desktop: true });
    await page.goto(w.base + "/marketplace#/apps/google-calendar");
    await page.locator("#d-connect").click();
    await page.locator("#d-status", { hasText: "no sign-in app is set up" }).waitFor({ timeout: 5000 });
    assert.notEqual(await page.locator("#d-connect").textContent(), "Connecting…", "a 401 with no client does not hang the button");
    assert.equal(await page.locator("#d-connect").isDisabled(), false);
    assert.equal(await page.locator("#d-advanced").evaluate((d: HTMLDetailsElement) => d.open), true);
    assert.equal(await page.locator("#d-client").isVisible(), true);
    assert.equal(await page.evaluate(() => (window as any).opened.length), 0);

    await page.locator("#d-client").fill("my-own-client");
    await page.locator("#d-secret").fill("my-own-secret");
    await page.locator("#d-connect").click();
    await page.locator(".waiting").waitFor({ timeout: 5000 });
    assert.equal(await page.evaluate(() => (window as any).opened.length), 1);
    await ctx.request.get(w.base + "/api/mcp/sign-in/callback?code=c&state=s", { maxRedirects: 0 });
    await page.locator(".state.ok").waitFor({ timeout: 10_000 });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("in a browser: a sign-in nobody finishes stops waiting after ten minutes, with an error and Retry", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const w = await app({ unsigned: true });
  const browser = await launchChromium();
  try {
    const { page } = await connectBrowser(browser, w.base, { desktop: true });
    await page.clock.install();
    await page.goto(w.base + "/marketplace#/apps/google-calendar");
    await page.locator("#d-connect").click();
    await page.locator(".waiting").waitFor();
    await page.clock.fastForward("11:00");
    await page.locator("#d-status", { hasText: "did not finish in time" }).waitFor({ timeout: 10_000 });
    assert.equal(await page.locator("#d-connect").textContent(), "Retry");
    assert.equal(await page.locator("#d-connect").isDisabled(), false);
    assert.equal(await page.locator(".waiting").count(), 0);
  } finally {
    await browser.close();
  }
});
