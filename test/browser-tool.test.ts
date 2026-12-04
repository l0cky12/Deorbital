import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { listActivity } from "../src/activity/log.ts";
import { getApproval, listPending, resolveApproval, setRule } from "../src/approvals/approvals.ts";
import { createBots } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { MAX_READ_BYTES, openBrowser, type ContextLike, type Engine, type PageLike } from "../src/tools/browser.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { browserMissing } from "./browser.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-browser-tool-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A browser that records what it was asked and shows a page with `body` as its text. */
function fakeEngine(body = "Hello from a page", closeMs = 0) {
  const launched: { dir: string; closed: boolean; options: unknown }[] = [];
  const goto: string[] = [];
  const events: string[] = [];
  const engine: Engine = {
    executablePath: () => "/nowhere",
    async launchPersistentContext(dir, options) {
      const entry = { dir, closed: false, options };
      launched.push(entry);
      events.push("launch");
      let url = "about:blank";
      const page: PageLike = {
        async goto(to) {
          goto.push(to);
          url = to;
        },
        click: async () => {},
        getByText: () => ({ first: () => ({ click: async () => {} }) }),
        fill: async () => {},
        getAttribute: async (selector) => (selector === "#pw" ? "password" : selector === "#gone" ? Promise.reject(new Error("no element")) : null),
        evaluate: async (_read, max) => body.slice(0, max),
        title: async () => "A page",
        url: () => url,
        close: async () => {},
        setDefaultTimeout() {},
        setDefaultNavigationTimeout() {},
      };
      const context: ContextLike = {
        pages: () => [page],
        newPage: async () => page,
        on: () => undefined,
        close: async () => {
          await new Promise((r) => setTimeout(r, closeMs));
          entry.closed = true;
          events.push("closed");
        },
      };
      return context;
    },
  };
  return { engine, launched, goto, events };
}

function setup(browser?: Awaited<ReturnType<typeof openBrowser>>) {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-test" });
  const mk = (name: string) => bots.create(LOCAL_OWNER, { name, instructions: "", selection: { providerId: provider.id, model: "stub" }, tools: [] });
  const toolbox = createToolbox(db, { browser, approvalPollMs: 5 });
  /** Answers every request as it appears, and returns what each one said. */
  const approver = (decision: "approved" | "denied") => {
    const seen: { summary: string }[] = [];
    const timer = setInterval(() => {
      for (const p of listPending(db, { ownerId: LOCAL_OWNER })) {
        seen.push({ summary: p.summary });
        resolveApproval(db, { ownerId: LOCAL_OWNER, id: p.id, decision });
      }
    }, 2);
    return { seen, stop: () => clearInterval(timer) };
  };
  return { db, mk, toolbox, approver };
}

type Runtime = NonNullable<Awaited<ReturnType<typeof openBrowser>>>;
/** One call as the tool layer makes it after approval: check the input, then run it. */
const exec = async (browser: Runtime, bot: string, args: unknown) => {
  const prepared = await browser.tool(bot).prepare(args);
  assert.ok(prepared.ok, JSON.stringify(prepared));
  return (await prepared.run()) as Record<string, any>;
};
const names = (set: { definitions: { name: string }[] } | undefined) => set?.definitions.map((d) => d.name) ?? [];
/** What the model reads back: a refusal as it is, a result that came from the web inside its untrusted wrapper. */
const run = async (call: (name: string, args: unknown) => Promise<string>, args: unknown) => {
  const answer = JSON.parse(await call("browser", args)) as Record<string, any>;
  return answer.untrusted_content ? (answer.result as Record<string, any>) : answer;
};

describe("when Playwright is not there", () => {
  test("no browser runtime exists, so the tool is not offered and nothing crashes", async () => {
    assert.equal(await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => undefined }), undefined);
    assert.equal(await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => Promise.reject(new Error("Cannot find package 'playwright'")) }), undefined);
    const s = setup(undefined);
    assert.ok(!names(s.toolbox.forBot(LOCAL_OWNER, s.mk("a"), undefined, { source: "chat" })).includes("browser"));
  });
});

describe("the tool", () => {
  test("is offered to a bot when a browser exists, but not to a helper another bot handed a task", async () => {
    const browser = await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fakeEngine().engine });
    const s = setup(browser);
    const bot = s.mk("a");
    assert.ok(names(s.toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })).includes("browser"));
    assert.ok(!names(s.toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "handoff" })).includes("browser"));
    await browser!.close();
    assert.ok(!names(s.toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })).includes("browser"), "a browser that has shut down is not offered");
  });

  test("refuses an address that is not http or https, and never starts the browser", async () => {
    const fake = fakeEngine();
    const browser = await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fake.engine });
    const s = setup(browser);
    const { call } = s.toolbox.forBot(LOCAL_OWNER, s.mk("a"), undefined, { source: "chat" })!;
    for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "data:text/html,hi", "ftp://example.com/", "about:blank", "example.com", "", "https://user:pw@example.com/", 7]) {
      const answer = await run(call, { action: "open", url });
      assert.deepEqual([answer.ok, answer.reason], [false, "invalid_input"], String(url));
    }
    assert.deepEqual(fake.launched, []);
    assert.deepEqual(listPending(s.db, { ownerId: LOCAL_OWNER }), []);
  });

  test("refuses input it cannot use", async () => {
    const browser = await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fakeEngine().engine });
    const s = setup(browser);
    const { call } = s.toolbox.forBot(LOCAL_OWNER, s.mk("a"), undefined, { source: "chat" })!;
    for (const args of [{}, { action: "scroll" }, { action: "click" }, { action: "click", selector: "" }, { action: "type", selector: "#a" }, { action: "type", text: "x" }, { action: "type", selector: "x".repeat(3000), text: "x" }]) {
      assert.equal((await run(call, args)).reason, "invalid_input", JSON.stringify(args));
    }
  });

  test("asks a person before every call, even when the bot's rule for it is allow", async () => {
    const fake = fakeEngine();
    const browser = await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fake.engine });
    const s = setup(browser);
    const bot = s.mk("a");
    setRule(s.db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "browser", rule: "allow" });
    const { call } = s.toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;

    const denier = s.approver("denied");
    const denied = await run(call, { action: "open", url: "https://example.com/" });
    denier.stop();
    assert.deepEqual([denied.ok, denied.reason], [false, "denied"]);
    assert.deepEqual(fake.launched, [], "a denied call never started the browser");
    assert.equal(denier.seen.length, 1);

    const approver = s.approver("approved");
    const first = await run(call, { action: "open", url: "https://example.com/" });
    const second = await run(call, { action: "read" });
    const raw = JSON.parse(await call("browser", { action: "read" })) as { untrusted_content?: boolean };
    approver.stop();
    assert.equal(raw.untrusted_content, true, "what the page says reaches the model marked as data");
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.deepEqual(
      approver.seen.map((r) => r.summary),
      ["Open https://example.com/ in the browser", "Read https://example.com/", "Read https://example.com/"],
      "each call asked",
    );
  });

  test("a block rule still blocks it", async () => {
    const fake = fakeEngine();
    const browser = await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fake.engine });
    const s = setup(browser);
    const bot = s.mk("a");
    setRule(s.db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "browser", rule: "block" });
    const { call } = s.toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
    assert.equal((await run(call, { action: "open", url: "https://example.com/" })).reason, "blocked");
    assert.deepEqual(fake.launched, []);
  });

  test("gives two bots different profile folders under the root, and only one browser each", async () => {
    const fake = fakeEngine();
    const root = join(tmp, "profiles");
    const browser = (await openBrowser({ profilesRoot: root, load: async () => fake.engine }))!;
    const s = setup(browser);
    const [a, b] = [s.mk("a"), s.mk("b")];
    const approver = s.approver("approved");
    const callA = s.toolbox.forBot(LOCAL_OWNER, a, undefined, { source: "chat" })!.call;
    const callB = s.toolbox.forBot(LOCAL_OWNER, b, undefined, { source: "chat" })!.call;
    for (const call of [callA, callB, callA]) await run(call, { action: "open", url: "https://example.com/" });
    approver.stop();
    assert.deepEqual(fake.launched.map((l) => l.dir).sort(), [browser.profileDir(a.id), browser.profileDir(b.id)].sort());
    assert.notEqual(browser.profileDir(a.id), browser.profileDir(b.id));
    assert.ok(browser.profileDir(a.id).startsWith(root));
    await browser.close();
    assert.ok(fake.launched.every((l) => l.closed), "closing the runtime closes every bot's browser");
  });

  test("never builds a profile path outside the root", async () => {
    const browser = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fakeEngine().engine }))!;
    for (const id of ["", ".", "..", "../x", "a/b", "a\\b", "/etc", "a\0b", "x".repeat(65)]) assert.throws(() => browser.profileDir(id), /valid bot id/, JSON.stringify(id));
    const result = await exec(browser, "../x", { action: "read" });
    assert.deepEqual([result.ok, result.reason], [false, "browser_unavailable"], "a bad id never starts a browser");
  });

  test("returns at most 20 KB of a long page, on a whole character, and says it cut it", async () => {
    const browser = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fakeEngine("a".repeat(MAX_READ_BYTES * 3)).engine }))!;
    const done = await exec(browser, "bot-1", { action: "read" });
    assert.equal(Buffer.byteLength(done.text), MAX_READ_BYTES);
    assert.equal(done.truncated, true);
    assert.equal(done.title, "A page");
    await browser.close();

    const wide = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fakeEngine("é".repeat(MAX_READ_BYTES)).engine }))!;
    const cut = await exec(wide, "bot-1", { action: "read" });
    assert.ok(Buffer.byteLength(cut.text) <= MAX_READ_BYTES && cut.truncated, "two-byte characters are counted as bytes");
    assert.ok(!cut.text.includes("\uFFFD") && /^é+$/.test(cut.text), "and never cut in half");
    await wide.close();

    const short = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fakeEngine("short").engine }))!;
    const small = await exec(short, "bot-1", { action: "read" });
    assert.deepEqual([small.text, small.truncated], ["short", false]);
    await short.close();
  });

  test("refuses a private address unless private networks are allowed", async () => {
    const fake = fakeEngine();
    const strict = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fake.engine }))!;
    for (const url of ["http://127.0.0.1:8080/", "http://[::1]/", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.5/"]) {
      assert.equal((await exec(strict, "bot-1", { action: "open", url })).reason, "blocked_address", url);
    }
    assert.deepEqual(fake.goto, []);
    const open = (await openBrowser({ profilesRoot: join(tmp, "profiles"), allowPrivateNetworks: true, load: async () => fake.engine }))!;
    await exec(open, "bot-1", { action: "open", url: "http://127.0.0.1:8080/" });
    assert.deepEqual(fake.goto, ["http://127.0.0.1:8080/"]);
    await strict.close();
    await open.close();
  });

  test("closes a bot's browser after it sits idle, and starts it again on the next call", async () => {
    const fake = fakeEngine();
    const browser = (await openBrowser({ profilesRoot: join(tmp, "profiles"), idleMs: 20, load: async () => fake.engine }))!;
    await exec(browser, "bot-1", { action: "open", url: "https://example.com/" });
    assert.equal(fake.launched.length, 1);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fake.launched[0]!.closed, true);
    await exec(browser, "bot-1", { action: "read" });
    assert.equal(fake.launched.length, 2);
    await browser.close();
  });

  test("starts a bot's next browser only after the idle one has let go of the profile folder", async () => {
    const fake = fakeEngine("page", 60);
    const browser = (await openBrowser({ profilesRoot: join(tmp, "profiles"), idleMs: 10, load: async () => fake.engine }))!;
    await exec(browser, "bot-1", { action: "open", url: "https://example.com/" });
    await new Promise((r) => setTimeout(r, 30));
    await exec(browser, "bot-1", { action: "read" });
    assert.deepEqual(fake.events.slice(0, 3), ["launch", "closed", "launch"]);
    await browser.close();
  });

  test("keeps typed text out of the summary for a password field, and when it cannot tell what the field is", async () => {
    const browser = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fakeEngine().engine }))!;
    const summary = async (selector: string, text = "hunter2") => {
      const prepared = await browser.tool("bot-1").prepare({ action: "type", selector, text });
      assert.ok(prepared.ok);
      return prepared.summary;
    };
    assert.ok(!(await summary("#name")).includes("hunter2"), "no page is open yet, so it cannot tell");
    await exec(browser, "bot-1", { action: "open", url: "https://example.com/" });
    assert.equal(await summary("#name"), 'Type "hunter2" into "#name" on https://example.com/');
    assert.equal(await summary("#pw"), 'Type 7 hidden characters into "#pw" on https://example.com/');
    assert.equal(await summary("#gone"), 'Type 7 hidden characters into "#gone" on https://example.com/');
    await browser.close();
  });

  test("refuses a click or type when the page changed while the card waited, and names the page on the card", async () => {
    const fake = fakeEngine();
    const browser = (await openBrowser({ profilesRoot: join(tmp, "profiles"), allowPrivateNetworks: true, load: async () => fake.engine }))!;
    await exec(browser, "bot-1", { action: "open", url: "https://a.example/" });
    const click = await browser.tool("bot-1").prepare({ action: "click", selector: "#buy" });
    const type = await browser.tool("bot-1").prepare({ action: "type", selector: "#name", text: "x" });
    assert.ok(click.ok && type.ok);
    assert.match(click.summary, /on https:\/\/a\.example\//);
    assert.match(type.summary, /on https:\/\/a\.example\//);
    await exec(browser, "bot-1", { action: "open", url: "https://b.example/" });
    for (const stale of [click, type]) {
      const answer = (await stale.run()) as { ok: boolean; reason: string };
      assert.deepEqual([answer.ok, answer.reason], [false, "page_changed"]);
    }
    const fresh = await browser.tool("bot-1").prepare({ action: "click", selector: "#buy" });
    assert.ok(fresh.ok);
    assert.equal(((await fresh.run()) as { ok: boolean }).ok, true, "asked again on the page that is open, it runs");
    await browser.close();
  });

  test("launches with Chromium's sandbox, through the guard proxy unless private networks are allowed", async () => {
    const strictFake = fakeEngine();
    const strict = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => strictFake.engine }))!;
    await exec(strict, "bot-1", { action: "read" });
    const options = strictFake.launched[0]!.options as { chromiumSandbox: boolean; headless: boolean; acceptDownloads: boolean; proxy?: { server: string } };
    assert.deepEqual([options.chromiumSandbox, options.headless, options.acceptDownloads], [true, true, false]);
    assert.match(options.proxy?.server ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
    await strict.close();

    const openFake = fakeEngine();
    const open = (await openBrowser({ profilesRoot: join(tmp, "profiles"), allowPrivateNetworks: true, load: async () => openFake.engine }))!;
    await exec(open, "bot-1", { action: "read" });
    assert.equal((openFake.launched[0]!.options as { proxy?: unknown }).proxy, undefined);
    await open.close();
  });

  test("refuses a profile folder that is a symbolic link", async () => {
    const fake = fakeEngine();
    const root = join(tmp, "profiles");
    mkdirSync(root);
    mkdirSync(join(tmp, "elsewhere"));
    symlinkSync(join(tmp, "elsewhere"), join(root, "bot-1"));
    const browser = (await openBrowser({ profilesRoot: root, load: async () => fake.engine }))!;
    const answer = await exec(browser, "bot-1", { action: "read" });
    assert.deepEqual([answer.ok, answer.reason], [false, "browser_unavailable"]);
    assert.deepEqual(fake.launched, []);
    await browser.close();
  });

  test("stops being offered once Chromium cannot start here at all, but not after another kind of failure", async () => {
    const missing: Engine = { executablePath: () => "/nowhere", launchPersistentContext: async () => Promise.reject(new Error("browserType.launchPersistentContext: Executable doesn't exist at /x/headless_shell")) };
    const a = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => missing }))!;
    assert.equal(a.available(), true);
    assert.equal((await exec(a, "bot-1", { action: "read" })).reason, "browser_unavailable");
    assert.equal(a.available(), false);
    const s = setup(a);
    assert.ok(!names(s.toolbox.forBot(LOCAL_OWNER, s.mk("a"), undefined, { source: "chat" })).includes("browser"));

    const flaky: Engine = { executablePath: () => "/nowhere", launchPersistentContext: async () => Promise.reject(new Error("profile is locked")) };
    const b = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => flaky }))!;
    assert.equal((await exec(b, "bot-1", { action: "read" })).reason, "browser_unavailable");
    assert.equal(b.available(), true);
  });

  test("shutting down while a browser is still starting closes that browser too", async () => {
    const fake = fakeEngine();
    const slow: Engine = {
      ...fake.engine,
      async launchPersistentContext(dir, o) {
        await new Promise((r) => setTimeout(r, 60));
        return fake.engine.launchPersistentContext(dir, o);
      },
    };
    const browser = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => slow }))!;
    const call = exec(browser, "bot-1", { action: "read" });
    await new Promise((r) => setTimeout(r, 10));
    await browser.close();
    assert.equal(fake.launched.length, 1);
    assert.equal(fake.launched[0]!.closed, true, "close waited for the launch and shut the new browser");
    assert.equal((await call).reason, "browser_unavailable");
  });

  test("keeps a password out of the stored approval and the activity log, as well as the card", async () => {
    const browser = await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => fakeEngine().engine });
    const s = setup(browser);
    const bot = s.mk("a");
    const { call } = s.toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
    const approver = s.approver("approved");
    await run(call, { action: "open", url: "https://example.com/" });
    await run(call, { action: "type", selector: "#pw", text: "correct-horse-battery" });
    await run(call, { action: "type", selector: "#name", text: "plain-visible-text" });
    approver.stop();
    const stored = JSON.stringify([listActivity(s.db, { ownerId: LOCAL_OWNER, botId: bot.id }), approver.seen]);
    assert.ok(!stored.includes("correct-horse-battery"));
    assert.ok(stored.includes("21 hidden characters"));
    assert.ok(stored.includes("plain-visible-text"));
    const row = s.db.prepare("SELECT summary FROM approvals WHERE summary LIKE '%hidden%'").get() as { summary: string };
    assert.ok(!row.summary.includes("correct-horse-battery"));
  });

  test("shows a failure as a short refusal, not a stack trace", async () => {
    const fake = fakeEngine();
    const engine: Engine = {
      ...fake.engine,
      async launchPersistentContext(dir, o) {
        const context = await fake.engine.launchPersistentContext(dir, o);
        context.pages()[0]!.goto = async () => {
          throw Object.assign(new Error("page.goto: Timeout 30000ms exceeded.\nCall log:\n  - navigating to secret"), { name: "TimeoutError" });
        };
        return context;
      },
    };
    const browser = (await openBrowser({ profilesRoot: join(tmp, "profiles"), load: async () => engine }))!;
    const answer = await exec(browser, "bot-1", { action: "open", url: "https://example.com/" });
    assert.deepEqual([answer.ok, answer.reason], [false, "timeout"]);
    assert.ok(!answer.message.includes("Call log"));
    await browser.close();
  });
});

describe("a real headless Chromium", { skip: browserMissing(), timeout: 120_000 }, () => {
  let site: Server;
  let base: string;
  beforeEach(async () => {
    site = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        req.url === "/other"
          ? "<title>Other</title><p>second page</p>"
          : `<title>Static page</title><h1>Hello browser</h1><p id="cookie"></p>
             <input id="name"><input id="pw" type="password"><button onclick="document.getElementById('out').textContent = 'Hi ' + document.getElementById('name').value">Greet</button>
             <p id="out"></p><a href="/other">Go on</a>
             <script>document.getElementById('cookie').textContent = document.cookie || 'no cookie'; if (!document.cookie) document.cookie = 'seen=1; max-age=3600';</script>`,
      );
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise((r) => (site.closeAllConnections(), site.close(r))));

  test("opens a local page, reads it, types, clicks, follows a link, and keeps each bot's cookies apart", async () => {
    const browser = await openBrowser({ profilesRoot: join(tmp, "profiles"), allowPrivateNetworks: true });
    assert.ok(browser, "Playwright and its Chromium are installed");
    const act = (bot: string, args: unknown) => exec(browser, bot, args);
    try {
      const opened = await act("bot-a", { action: "open", url: `${base}/` });
      assert.deepEqual([opened.ok, opened.title, opened.url], [true, "Static page", `${base}/`]);
      const first = await act("bot-a", { action: "read" });
      assert.match(first.text, /Hello browser/);
      assert.match(first.text, /no cookie/);

      const typing = await browser.tool("bot-a").prepare({ action: "type", selector: "#pw", text: "hunter2" });
      assert.ok(typing.ok);
      assert.ok(!typing.summary.includes("hunter2"), "the real page says #pw is a password field");
      assert.equal((await act("bot-a", { action: "type", selector: "#pw", text: "hunter2" })).ok, true);
      assert.equal((await act("bot-a", { action: "type", selector: "#name", text: "Ada" })).ok, true);
      assert.equal((await act("bot-a", { action: "click", text: "Greet" })).ok, true);
      assert.match((await act("bot-a", { action: "read" })).text, /Hi Ada/);
      assert.equal((await act("bot-a", { action: "click", selector: "a" })).url, `${base}/other`);
      assert.match((await act("bot-a", { action: "read" })).text, /second page/);

      const again = await act("bot-a", { action: "open", url: `${base}/` });
      assert.equal(again.ok, true);
      assert.match((await act("bot-a", { action: "read" })).text, /seen=1/, "the same bot keeps its cookie");
      await act("bot-b", { action: "open", url: `${base}/` });
      assert.match((await act("bot-b", { action: "read" })).text, /no cookie/, "another bot does not get it");

      const missing = await act("bot-a", { action: "click", selector: "#nothing-here" });
      assert.deepEqual([missing.ok, missing.reason], [false, "timeout"]);
      assert.ok(existsSync(browser.profileDir("bot-a")) && existsSync(browser.profileDir("bot-b")));
    } finally {
      await browser.close();
    }
  });

  test("cannot be sent to a private address by a redirect, and still loads ordinary pages through the guard", async () => {
    const secret = createServer((_, res) => res.end("<title>SECRET</title>private service"));
    await new Promise<void>((r) => secret.listen(0, "127.0.0.2", r));
    const secretPort = (secret.address() as AddressInfo).port;
    const front = createServer((req, res) => {
      if (req.url === "/go") res.writeHead(302, { location: `http://127.0.0.2:${secretPort}/` }).end();
      else res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Front</title>front page");
    });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
    const frontPort = (front.address() as AddressInfo).port;
    // Only 127.0.0.2 is private for this test, so the front page, on 127.0.0.1, stands in for a public site.
    const browser = await openBrowser({ profilesRoot: join(tmp, "profiles"), blockAddress: (a) => a === "127.0.0.2" });
    assert.ok(browser);
    try {
      const fine = await exec(browser, "bot-a", { action: "open", url: `http://127.0.0.1:${frontPort}/` });
      assert.deepEqual([fine.ok, fine.title], [true, "Front"]);
      await exec(browser, "bot-a", { action: "open", url: `http://127.0.0.1:${frontPort}/go` });
      const after = await exec(browser, "bot-a", { action: "read" });
      assert.ok(!JSON.stringify(after).includes("SECRET") && !JSON.stringify(after).includes("private service"), JSON.stringify(after));
      assert.equal((await exec(browser, "bot-a", { action: "open", url: `http://127.0.0.2:${secretPort}/` })).reason, "blocked_address");
    } finally {
      await browser.close();
      await new Promise((r) => (secret.closeAllConnections(), secret.close(r)));
      await new Promise((r) => (front.closeAllConnections(), front.close(r)));
    }
  });

  test("keeps a bot's cookie across a close and a fresh start, and closes the app's browser for good on shutdown", async () => {
    const browser = await openBrowser({ profilesRoot: join(tmp, "profiles"), allowPrivateNetworks: true, idleMs: 300 });
    assert.ok(browser);
    try {
      await exec(browser, "bot-a", { action: "open", url: `${base}/` });
      assert.match((await exec(browser, "bot-a", { action: "read" })).text, /no cookie/);
      await new Promise((r) => setTimeout(r, 1200)); // idle: the browser closes and writes its profile
      await exec(browser, "bot-a", { action: "open", url: `${base}/` });
      assert.match((await exec(browser, "bot-a", { action: "read" })).text, /seen=1/, "a fresh Chromium on the same folder has the cookie");
    } finally {
      await browser.close();
    }
  });

  test("refuses a private page when private networks are off", async () => {
    const browser = await openBrowser({ profilesRoot: join(tmp, "profiles") });
    assert.ok(browser);
    try {
      assert.equal((await exec(browser, "bot-a", { action: "open", url: `${base}/` })).reason, "blocked_address");
    } finally {
      await browser.close();
    }
  });
});
