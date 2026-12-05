import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser, Page } from "playwright";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { browserMissing, launchChromium } from "./browser.ts";

// While a bot writes a reply, only that chat's composer and the controls that would swap the chat under the reply are busy.
// Adding a bot, searching, and saving a setting still work, and the reply arrives whole (#378). The stub provider holds each
// reply until the test lets it go, so "mid-reply" is a state the test sits in, not a race. Settings and the Marketplace open in the
// chat page while a reply streams (#410): the desktop window has no second window, and leaving the page would stop the bot.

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
    const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
    providerId = vault.add(LOCAL_OWNER, { name: "stub", kind: "openrouter", apiKey: "k" }).id;
    vault.add(LOCAL_OWNER, { name: "second stub", kind: "openrouter", apiKey: "k2" }); // something for Settings' fallback form to switch to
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

  test("the chat page keeps New bot, search and Settings working while a reply is in flight", { skip: browserMissing(), timeout: 90_000 }, async () => {
    browser = await launchChromium();
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.goto(`${base}/?bot=${botId}`);
    await page.locator("#input").fill("tell the satellite story again");
    await page.locator("#send").click();
    await until("the provider to be asked", () => waiting > 0);
    await page.locator("#stop").waitFor();

    // Only the chat that is replying stays busy.
    assert.equal(await page.locator("#input").isDisabled(), true, "this chat's composer is busy");
    assert.equal(await page.locator("#new").isDisabled(), false, "New bot is open");
    assert.equal(await page.locator("#open-search").isDisabled(), false, "search is open");

    // Search finds the message, and says a result opens after the reply.
    await page.locator("#open-search").click();
    await page.locator("#search").fill("satellite");
    await page.locator("#results li[role=option]").first().waitFor();
    assert.match((await page.locator("#palette-hint").textContent()) ?? "", /reply is being written/);
    await page.locator("#results li[role=option]").first().click();
    assert.equal(await page.locator("#palette").evaluate((d: HTMLDialogElement) => d.open), true, "a result waits for the reply: the palette stays");
    await page.keyboard.press("Escape");

    // A new bot is made, and the chat the reply is in stays where it is.
    await page.locator("#new").click();
    await page.locator("#bot-name").fill("Made in the page");
    await page.locator("#bot-submit").click();
    await page.locator("#bots .bot-open", { hasText: "Made in the page" }).waitFor();
    assert.equal(await page.locator("#bot-dialog").evaluate((d: HTMLDialogElement) => d.open), false);
    assert.equal(await page.locator("#chat-name").textContent(), "Streamer", "the chat the reply is in stays open");
    assert.equal(await page.locator("#stop").isVisible(), true, "the reply is still going");

    // Settings opens over the chat, in a browser as in the desktop window: leaving this page would cancel the reply.
    await page.locator("a.brand-link").click();
    await page.frameLocator("#inset-frame").locator("#providers-title").waitFor();
    assert.match(page.url(), /\/\?bot=/, "the chat page did not leave");
    assert.equal(page.context().pages().length, 1, "no new tab");
    await page.locator("#inset-back").click();

    release();
    await page.locator("#stop").waitFor({ state: "hidden" });
    await composerFree(page); // Stop hides a moment before the composer frees up (a race that failed CI once on #432)
    const last = page.locator(".msg.assistant .body").last();
    assert.equal(await last.textContent(), FIRST_HALF + SECOND_HALF, "the reply is whole");
    assert.equal(await page.locator("#input").isDisabled(), false, "and the composer is free again");
    assert.match((await page.locator("#palette-hint").textContent()) ?? "", /^Searches every bot's chats/, "and search stops saying results wait");
  });

  const composerFree = (page: Page) => page.waitForFunction(() => !(document.querySelector("#input") as HTMLTextAreaElement).disabled);

  /** A chat page in a window that cannot open a second one, as the desktop shell is, with a reply held mid-stream and `open` clicked. */
  const replyingInDesktopWindow = async (open = "#marketplace") => {
    browser ??= await launchChromium();
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.addInitScript(() => {
      window.open = () => null;
    });
    await page.goto(`${base}/?bot=${botId}`);
    await composerFree(page);
    const before = await page.locator(".msg.assistant").count();
    const asked = waiting;
    await page.locator("#input").fill("tell the satellite story for the marketplace");
    await page.locator("#send").click();
    await until("the provider to be asked", () => waiting > asked);
    await page.locator("#stop").waitFor();
    await page.locator(open).click();
    return { page, before };
  };

  test("the Marketplace opens beside a reply in a window that cannot open another, and the reply is whole on the way back", { skip: browserMissing(), timeout: 90_000 }, async () => {
    const { page, before } = await replyingInDesktopWindow();
    const frame = page.frameLocator("#inset-frame");
    await frame.locator("#home").waitFor();
    assert.equal(await page.locator("#toast").isVisible(), false, "no toast says the window cannot open it");
    assert.match(page.url(), /\/\?bot=/, "the chat page did not leave");
    assert.equal(await page.locator("#inset").isVisible(), true);
    assert.equal(await page.locator("#inset-stop").isVisible(), true, "Stop stays reachable");

    release();
    await page.locator("#inset-stop").waitFor({ state: "hidden" });
    await page.locator("#inset-back").click();
    await composerFree(page);
    assert.equal(await page.locator("#inset").isVisible(), false);
    assert.equal(await page.locator("#inset-frame").count(), 0, "the frame is gone");
    const replies = page.locator(".msg.assistant .body");
    assert.equal(await replies.last().textContent(), FIRST_HALF + SECOND_HALF, "the reply is whole");
    assert.equal(await page.locator(".msg.assistant").count(), before + 1, "and appears once");
  });

  test("Settings opens beside a reply in a window that cannot open another, and the reply is whole on the way back", { skip: browserMissing(), timeout: 90_000 }, async () => {
    const { page, before } = await replyingInDesktopWindow("a.brand-link");
    const frame = page.frameLocator("#inset-frame");
    await frame.locator("#providers-title").waitFor();
    assert.equal(await page.locator("#toast").isVisible(), false, "no toast says the window cannot open it");
    assert.match(page.url(), /\/\?bot=/, "the chat page did not leave");
    assert.equal(await page.locator("#inset").getAttribute("aria-label"), "Settings");
    assert.equal(await frame.locator("#to-chat").isVisible(), false, "the frame's own Back to chat, which would load the chat inside it, is hidden");
    assert.equal(await page.locator("#inset-stop").isVisible(), true, "Stop stays reachable");

    release();
    await page.locator("#inset-stop").waitFor({ state: "hidden" });
    await page.locator("#inset-back").click();
    await composerFree(page);
    assert.equal(await page.locator("#inset").isVisible(), false);
    assert.equal(await page.locator("#inset-frame").count(), 0, "the frame is gone");
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("brand-link")), true, "the focus goes back to the Settings link");
    const replies = page.locator(".msg.assistant .body");
    assert.equal(await replies.last().textContent(), FIRST_HALF + SECOND_HALF, "the reply is whole");
    assert.equal(await page.locator(".msg.assistant").count(), before + 1, "and appears once");
  });

  test("Back to chat asks before it drops a Settings edit that is not saved, as a section change does", { skip: browserMissing(), timeout: 90_000 }, async () => {
    const { page } = await replyingInDesktopWindow("a.brand-link");
    const frame = page.frameLocator("#inset-frame");
    await frame.locator("#providers-title").waitFor();
    await page.frame({ url: /\/settings/ })!.evaluate(() => (location.hash = "#/settings/fallback"));
    const picker = frame.locator("#fallback-provider");
    await picker.waitFor();
    const other = await picker.locator("option:not(:checked)").first().getAttribute("value");
    await picker.selectOption(other!);

    await page.locator("#inset-back").click();
    await frame.locator("#leave").waitFor();
    assert.match((await frame.locator("#leave-text").textContent()) ?? "", /not saved\. Discard them to go back to the chat\.$/);
    assert.equal(await page.locator("#inset").isVisible(), true, "the edit is still there");
    await frame.locator("#leave-stay").click();
    assert.equal(await picker.inputValue(), other, "Keep editing keeps the edit");
    assert.equal(await page.locator("#inset").isVisible(), true);

    await page.locator("#inset-back").click();
    await frame.locator("#leave-go").click();
    await page.locator("#inset").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#inset-frame").count(), 0, "Discard changes closes the frame");
    assert.equal(await page.locator("#stop").isVisible(), true, "and the reply is still going");
    release();
    await composerFree(page);
  });

  test("Stop works with Settings open and after coming back from it", { skip: browserMissing(), timeout: 90_000 }, async () => {
    const first = await replyingInDesktopWindow("a.brand-link");
    await first.page.frameLocator("#inset-frame").locator("#providers-title").waitFor();
    await first.page.locator("#inset-stop").click();
    await first.page.locator("#inset-stop").waitFor({ state: "hidden" });
    await first.page.locator("#inset-back").click();
    await composerFree(first.page);
    assert.equal(await first.page.locator("#stop").isVisible(), false, "the reply ended and the composer is free");

    const second = await replyingInDesktopWindow("a.brand-link");
    await second.page.frameLocator("#inset-frame").locator("#providers-title").waitFor();
    await second.page.locator("#inset-back").click();
    assert.equal(await second.page.locator("#stop").isVisible(), true, "the reply is still going");
    await second.page.locator("#stop").click();
    await second.page.locator("#stop").waitFor({ state: "hidden" });
    await composerFree(second.page);
    release();
  });

  test("Stop works with the Marketplace open and after coming back from it", { skip: browserMissing(), timeout: 90_000 }, async () => {
    const first = await replyingInDesktopWindow();
    await first.page.frameLocator("#inset-frame").locator("#home").waitFor();
    await first.page.locator("#inset-stop").click();
    await first.page.locator("#inset-stop").waitFor({ state: "hidden" });
    await first.page.locator("#inset-back").click();
    await composerFree(first.page);
    assert.equal(await first.page.locator("#stop").isVisible(), false, "the reply ended and the composer is free");

    const second = await replyingInDesktopWindow();
    await second.page.frameLocator("#inset-frame").locator("#home").waitFor();
    await second.page.locator("#inset-back").click();
    assert.equal(await second.page.locator("#stop").isVisible(), true, "the reply is still going");
    await second.page.locator("#stop").click();
    await second.page.locator("#stop").waitFor({ state: "hidden" });
    await composerFree(second.page);
    release();
  });
});
