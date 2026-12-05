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

// While a bot writes a reply nothing is busy: the box, adding a bot, searching and saving a setting all work, and the reply
// arrives whole (#378, #422). Leaving the page does not stop the reply. The stub provider holds each reply until the test lets
// it go, so "mid-reply" is a state the test sits in, not a race.

const FIRST_HALF = "The satellite dips into the thick air. ";
const SECOND_HALF = "It burns up over the ocean.";

describe("the app while a bot is replying", { timeout: 120_000 }, () => {
  let tmp = "";
  let stub: Server;
  let app: ChildProcess;
  let base = "";
  let providerId = "";
  let botId = "";
  let held: Array<() => void> = [];
  let waiting = 0;
  let browser: Browser | undefined;

  const H = () => ({ "Content-Type": "application/json", origin: base });
  const call = async (method: string, path: string, body?: unknown) => {
    const started = Date.now();
    const res = await fetch(base + path, { method, headers: H(), body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, ms: Date.now() - started };
  };
  const bot = (name: string) => ({ name, instructions: "Reply.", providerId, model: "stub/model", tools: [], skills: [] });
  const until = async (what: string, ok: () => boolean) => {
    for (let i = 0; i < 200; i++) {
      if (ok()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  /** Lets every held reply finish. */
  const release = () => {
    for (const go of held) go();
    held = [];
    waiting = 0;
  };

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-busy-"));
    stub = createServer((req, res) => {
      if (!req.url?.includes("chat/completions")) return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [] }));
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        waiting++;
        const streaming = body.includes('"stream":true');
        const delta = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
        if (streaming) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write(delta(FIRST_HALF));
          held.push(() => res.end(delta(SECOND_HALF) + "data: [DONE]\n\n"));
        } else {
          held.push(() => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: FIRST_HALF + SECOND_HALF } }] })));
        }
      });
    });
    await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
    const db = openDb(join(tmp, "app.db"));
    providerId = createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "stub", kind: "openrouter", apiKey: "k" }).id;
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
    const made = await call("POST", "/api/bots", bot("Streamer"));
    assert.equal(made.status, 201);
    botId = JSON.parse(made.text).id;
  });

  after(async () => {
    release();
    await browser?.close();
    app?.kill();
    await new Promise<void>((r) => (stub ? stub.close(() => r()) : r()));
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  const storedReply = async (conversationId: string) =>
    (JSON.parse((await call("GET", `/api/conversations/${conversationId}/messages`)).text) as Array<{ role: string; content: string; stopped: boolean }>).find((m) => m.role === "assistant");

  test("the server makes a bot, saves a setting and searches while a reply is in flight, and the reply is whole", async () => {
    const chat = JSON.parse((await call("POST", `/api/bots/${botId}/conversations`)).text) as { id: string };
    const reply = fetch(`${base}/api/conversations/${chat.id}/messages`, { method: "POST", headers: H(), body: JSON.stringify({ content: "tell the satellite story" }) }).then((r) => r.text());
    await until("the provider to be asked", () => waiting > 0);

    const created = await call("POST", "/api/bots", bot("Made mid-reply"));
    assert.equal(created.status, 201);
    const saved = await call("PUT", `/api/providers/${providerId}/default-model`, { model: "stub/other" });
    assert.equal(saved.status, 200);
    const found = await call("GET", "/api/search?q=satellite");
    assert.equal(found.status, 200);
    for (const r of [created, saved, found]) assert.ok(r.ms < 1000, `answered in ${r.ms} ms while the reply was held`);

    release();
    const events = await reply;
    assert.match(events, /"type":"done"/);
    assert.equal((await storedReply(chat.id))?.content, FIRST_HALF + SECOND_HALF);
    assert.equal((await storedReply(chat.id))?.stopped, false);
  });

  test("the chat page keeps the box, New bot, search and Settings working while a reply is in flight", { skip: browserMissing(), timeout: 90_000 }, async () => {
    browser = await launchChromium();
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.goto(`${base}/?bot=${botId}`);
    await page.waitForFunction(() => !(document.querySelector("#input") as HTMLTextAreaElement).disabled);
    const asked = waiting;
    await page.locator("#input").fill("tell the satellite story again");
    await page.locator("#send").click();
    await until("the provider to be asked", () => waiting > asked);
    await page.locator(".msg.live").waitFor();

    // Nothing is busy: the box takes the next message, and New bot and search are open.
    assert.equal(await page.locator("#input").isDisabled(), false, "the box stays open");
    assert.equal(await page.locator("#new").isDisabled(), false, "New bot is open");
    assert.equal(await page.locator("#open-search").isDisabled(), false, "search is open");

    // A search result opens at once; the reply runs on.
    await page.locator("#open-search").click();
    await page.locator("#search").fill("satellite");
    await page.locator("#results li[role=option]").first().waitFor();
    await page.locator("#results li[role=option]").first().click();
    assert.equal(await page.locator("#palette").evaluate((d: HTMLDialogElement) => d.open), false, "the result opened");

    // A new bot is made and opened; the reply runs on.
    await page.locator("#new").click();
    await page.locator("#bot-name").fill("Made in the page");
    await page.locator("#bot-submit").click();
    await page.locator("#chat-name", { hasText: "Made in the page" }).waitFor();
    assert.deepEqual(await page.locator("#running-list .run-open .preview").allTextContents(), ["tell the satellite story again"], "the reply is still going");

    // Settings opens in this window: leaving the page no longer stops the reply.
    await page.locator("a.brand-link").click();
    await page.waitForURL(/\/settings$/);
    release();
    await page.goto(`${base}/?bot=${botId}`);
    const last = page.locator(".msg.assistant .body").last();
    await page.waitForFunction(() => document.querySelectorAll(".msg.live").length === 0);
    assert.equal(await last.textContent(), FIRST_HALF + SECOND_HALF, "the reply is whole");
    assert.equal(await page.locator("#running").isVisible(), false);
  });
});
