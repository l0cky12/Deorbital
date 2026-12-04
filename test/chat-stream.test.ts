import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser } from "playwright";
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

  /** Send "go" and answer the message request with these server-sent events; returns what the page shows when the reply ends. */
  async function reply(events: object[]): Promise<{ text: string; atBottom: boolean }> {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.route(/\/api\/conversations\/[^/]+\/messages$/, (route) =>
      route.fulfill({ status: 200, contentType: "text/event-stream", body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") }),
    );
    await page.goto(`${base}/?bot=${botId}`);
    await page.locator("#input").fill("go");
    await page.locator("#send").click();
    const shown = page.locator(".msg.assistant.error .body");
    await shown.waitFor({ timeout: 30_000 });
    const text = (await shown.textContent()) ?? "";
    const atBottom = await page.locator("#log").evaluate((log) => log.scrollHeight - log.scrollTop - log.clientHeight < 2);
    await page.context().close();
    return { text, atBottom };
  }

  const words = Array.from({ length: 3000 }, (_, i) => `word${i} `);

  test("every text event reaches the reply, in order, and the log ends scrolled to the bottom when the stream breaks", async () => {
    const { text, atBottom } = await reply([...words.map((w) => ({ type: "text", text: w })), { type: "error", message: "the provider hung up" }]);
    assert.equal(text, `${words.join("")}\n\nThe reply stopped: the provider hung up`);
    assert.equal(atBottom, true);
  });
});
