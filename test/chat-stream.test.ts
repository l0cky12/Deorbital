import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser, Locator } from "playwright";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { browserMissing, launchChromium } from "./browser.ts";

// A reply that streams into the chat page as thousands of small text events. The page writes them a frame at a time, so
// every word must still reach the reply, in order, when the stream ends or breaks. `npm run bench:stream` times it.

describe("a streamed reply in the chat page", { skip: browserMissing(), timeout: 120_000 }, () => {
  let tmp = "";
  let stub: Server;
  let app: ChildProcess;
  let browser: Browser;
  let base = "";
  let botId = "";

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-chat-stream-"));
    stub = createServer((_req, res) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [] })));
    await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
    const db = openDb(join(tmp, "app.db"));
    const providerId = createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "stub", kind: "openrouter", apiKey: "k" }).id;
    db.close();
    app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
      env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_OPENROUTER_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    base = await new Promise<string>((resolve, reject) => {
      let out = "";
      app.stdout!.on("data", (d) => {
        out += d;
        const m = /running at (http:\/\/[^\s]+)/.exec(out);
        if (m) resolve(m[1]!);
      });
      app.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
    });
    const made = await fetch(`${base}/api/bots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Streamer", instructions: "Reply.", providerId, model: "stub/model", tools: [], skills: [] }),
    });
    assert.equal(made.status, 201);
    botId = ((await made.json()) as { id: string }).id;
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    await new Promise<void>((r) => (stub ? stub.close(() => r()) : r()));
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  /**
   * Send "go", then play these reply events on the page's event stream once the message is sent. The stored chat holds
   * only "go", as it would while its reply runs. Returns what the page shows when the reply ends.
   */
  async function reply(events: object[], look?: (shown: Locator) => Promise<void>): Promise<{ text: string; atBottom: boolean }> {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    let sent!: (id: string) => void;
    const conversation = new Promise<string>((r) => (sent = r));
    await page.route(/\/api\/conversations\/[^/]+\/messages\?stream=0$/, (route) => {
      sent(/conversations\/([^/]+)\//.exec(route.request().url())![1]!);
      return route.fulfill({ status: 202, contentType: "application/json", body: JSON.stringify({ user: { id: 1 }, turn: 1 }) });
    });
    await page.route(/\/api\/conversations\/[^/]+\/messages$/, (route) =>
      route.fulfill({ contentType: "application/json", body: JSON.stringify([{ id: 1, role: "user", content: "go", createdAt: new Date().toISOString(), stopped: false, attachments: [] }]) }),
    );
    await page.route(/\/api\/events$/, async (route) => {
      const id = await conversation;
      const at = { conversationId: id, botId, turn: 1 };
      const all = [{ type: "started", reply: { ...at, question: "go", text: "", startedAt: new Date().toISOString() } }, ...events.map((e) => ({ ...at, ...e }))];
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: "retry: 600000\n\n" + all.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") });
    });
    await page.goto(`${base}/?bot=${botId}`);
    await page.locator("#input").fill("go");
    await page.locator("#send").click();
    const shown = page.locator(".msg.assistant.error .body");
    await shown.waitFor({ timeout: 30_000 });
    const text = await shown.innerText();
    await look?.(shown);
    const atBottom = await page.locator("#log").evaluate((log) => log.scrollHeight - log.scrollTop - log.clientHeight < 2);
    await page.context().close();
    return { text, atBottom };
  }

  const words = Array.from({ length: 3000 }, (_, i) => `word${i} `);

  test("every text event reaches the reply, in order, and the log ends scrolled to the bottom when the stream breaks", async () => {
    const { text, atBottom } = await reply([...words.map((w) => ({ type: "text", text: w })), { type: "ended", outcome: "failed", error: "the provider hung up" }]);
    assert.equal(text, `${words.join("").trimEnd()}\n\nThe reply stopped: the provider hung up`);
    assert.equal(atBottom, true);
  });

  test("a streamed reply shows as its markdown, and nothing in it becomes markup or a link that runs code", async () => {
    const markdown = [
      "### What I'd build\n\n",
      "| App | Notes |\n|---|---|\n| Grok | [Docs](https://docs.example.com/x) |\n| Evil | [click](javascript:window.pwned=1) |\n\n",
      "<img src=x onerror=\"window.pwned=1\"> and **bold**",
    ];
    await reply([...markdown.map((text) => ({ type: "text", text })), { type: "ended", outcome: "failed", error: "the provider hung up" }], async (shown) => {
      assert.equal(await shown.locator("h5").innerText(), "What I'd build", "### is a heading, with no hashes");
      assert.deepEqual(await shown.locator("th").allInnerTexts(), ["App", "Notes"]);
      assert.equal(await shown.locator("tbody tr").count(), 2);
      assert.deepEqual(await shown.locator("a").evaluateAll((links) => links.map((a) => [a.textContent, a.getAttribute("href"), a.getAttribute("target"), a.getAttribute("rel")])), [
        ["Docs", "https://docs.example.com/x", "_blank", "noopener noreferrer"],
      ]);
      assert.match(await shown.locator("tbody tr").last().innerText(), /click/, "the unsafe link stays as its words");
      assert.equal(await shown.locator("img").count(), 0);
      assert.match(await shown.innerText(), /<img src=x onerror="window\.pwned=1"> and bold/);
      assert.equal(await shown.evaluate(() => (window as { pwned?: number }).pwned), undefined);
    });
  });

  test("a code block shows its language, colours its code, and Copy puts the exact code on the clipboard", async () => {
    const code = 'def greet(name):\n    return f"Hi {name}"  # <b>not bold</b>';
    await reply([{ type: "text", text: "Run this:\n\n```python\n" + code + "\n```\n" }, { type: "ended", outcome: "failed", error: "the provider hung up" }], async (shown) => {
      const block = shown.locator(".code");
      assert.equal(await block.locator(".code-lang").innerText(), "python");
      assert.equal(await block.locator("pre").innerText(), code, "the code shows as written");
      assert.deepEqual(await block.locator(".tok-keyword").allInnerTexts(), ["def", "return"]);
      assert.equal(await block.locator("b").count(), 0, "markup in code is text");
      await shown.page().context().grantPermissions(["clipboard-read", "clipboard-write"]);
      await block.locator(".code-copy").click();
      await block.locator(".code-copy", { hasText: "Copied" }).waitFor();
      assert.equal(await shown.page().evaluate(() => navigator.clipboard.readText()), code);
    });
  });
});
