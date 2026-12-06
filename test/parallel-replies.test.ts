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

// Several messages in one chat at once (#422). The stand-in model answers "Answer to <message>: done." and holds each answer
// until the test lets it go, so "three replies running" is a state the test sits in, not a race. These bots have tools, and
// their replies stream (#447): `speak` sends an answer's first words, `finish` the rest. Until a reply has words, it shows the
// bot's face and "Thinking…".

describe("several replies at once in the chat page", { skip: browserMissing(), timeout: 180_000 }, () => {
  let tmp = "";
  let stub: Server;
  let app: ChildProcess;
  let base = "";
  let providerId = "";
  let browser: Browser;
  /** The held answers, by the message they answer. Each call sends the next part, and says whether that was the last. */
  const held = new Map<string, () => boolean>();

  const H = () => ({ "Content-Type": "application/json", origin: base });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: H(), body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const until = async (what: string, ok: () => boolean) => {
    for (let i = 0; i < 400; i++) {
      if (ok()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail(`timed out waiting for ${what}`);
  };
  const speak = (message: string) => {
    if (held.get(message)!()) held.delete(message);
  };
  const finish = (message: string) => {
    const next = held.get(message)!;
    while (!next());
    held.delete(message);
  };

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-parallel-"));
    stub = createServer((req, res) => {
      if (!req.url?.includes("chat/completions")) return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [] }));
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const parsed = JSON.parse(body) as { stream?: boolean; messages: { content: string }[] };
        const message = parsed.messages[0]!.content.split("\n").at(-1)!;
        const delta = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
        if (parsed.stream) {
          res.writeHead(200, { "Content-Type": "text/event-stream" }).flushHeaders();
          const parts = [() => res.write(delta(`Answer to ${message}:`)), () => res.end(delta(" done.") + "data: [DONE]\n\n")];
          held.set(message, () => (parts.shift()!(), parts.length === 0));
        } else {
          held.set(message, () => (res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: `Answer to ${message}: done.` } }] })), true));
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
    browser = await launchChromium();
  });

  after(async () => {
    for (const message of [...held.keys()]) finish(message);
    await browser?.close();
    app?.kill();
    await new Promise<void>((r) => (stub ? stub.close(() => r()) : r()));
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  const makeBot = async (name: string) => {
    const made = await call("POST", "/api/bots", { name, instructions: "Reply.", providerId, model: "stub/model", tools: [], skills: [] });
    assert.equal(made.status, 201);
    return (made.json as { id: string }).id;
  };
  const sendFromPage = async (page: Page, text: string) => {
    await page.locator("#input").fill(text);
    await page.locator("#send").click();
    await until(`the model to be asked "${text}"`, () => held.has(text));
  };
  /** The page's messages as [role, text], with a running reply shown as "(writing)". */
  const thread = (page: Page) =>
    page.locator("#log .msg").evaluateAll((rows) =>
      rows.map((r) => [r.classList.contains("user") ? "user" : "bot", r.classList.contains("live") ? "(writing)" : r.querySelector(".body")?.textContent ?? ""]),
    );

  test("three messages run at once, each answer lands under its own message, and Stop on one leaves the others", async () => {
    const botId = await makeBot("Chief");
    const otherId = await makeBot("Helper");
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.goto(`${base}/?bot=${botId}`);
    await page.waitForFunction(() => !(document.querySelector("#input") as HTMLTextAreaElement).disabled);

    await sendFromPage(page, "one");
    assert.equal(await page.locator("#input").isDisabled(), false, "the box stays open while a reply is written");
    await sendFromPage(page, "two");
    await sendFromPage(page, "three");
    await page.waitForFunction(() => document.querySelectorAll(".msg.live").length === 3 && document.querySelectorAll(".msg.user[data-id]").length === 3);
    assert.deepEqual(await thread(page), [
      ["user", "one"], ["bot", "(writing)"],
      ["user", "two"], ["bot", "(writing)"],
      ["user", "three"], ["bot", "(writing)"],
    ]);
    assert.deepEqual(await page.locator(".msg.live .thinking").allInnerTexts(), ["Thinking…", "Thinking…", "Thinking…"]);
    assert.equal(await page.locator(".msg.live .thinking svg.avatar").count(), 3, "each waiting reply shows the bot's face");
    assert.equal(await page.locator("#running").count(), 0, "there is no Running now list");
    assert.equal(await page.locator(".bot-row", { hasText: "Chief" }).locator(".preview").textContent(), "Thinking…", "the bot's row says it is thinking");

    // Stop "two" from its own bubble, the one right under it. The other two keep going.
    await page.locator('.msg.user:has-text("two") + .msg.live').getByRole("button", { name: "Stop this reply" }).click();
    await page.waitForFunction(() => document.querySelectorAll(".msg.live").length === 2);
    assert.equal(held.has("two"), true, "the stand-in never answered two");

    // Leave for another bot, let "three" finish while away, then come back: "one" is still being written.
    await page.locator(".bot-row", { hasText: "Helper" }).locator(".bot-open").click();
    await page.waitForFunction((id) => new URL(location.href).searchParams.get("bot") === id || document.querySelector("#chat-name")?.textContent === "Helper", otherId);
    finish("three");
    await page.locator(".bot-row", { hasText: "Chief" }).locator(".bot-open").click();
    await page.locator("#chat-name", { hasText: "Chief" }).waitFor();
    await page.locator('.msg.user:has-text("one") + .msg.live').waitFor();
    assert.equal(await page.locator(".msg.live").count(), 1, "three finished while the page was on another bot");
    speak("one");
    await page.locator('.msg.user:has-text("one") + .msg.live .body', { hasText: /^Answer to one:$/ }).waitFor();
    assert.equal(held.has("one"), true, "the first words show while the stand-in still holds the last ones");
    finish("one");
    await page.locator(".msg.live").waitFor({ state: "detached" });
    assert.deepEqual(await thread(page), [
      ["user", "one"], ["bot", "Answer to one: done."],
      ["user", "two"],
      ["user", "three"], ["bot", "Answer to three: done."],
    ], "two was stopped before it said anything, so it has no reply");
    assert.equal(await page.locator(".bot-row", { hasText: "Chief" }).locator(".preview").textContent(), "Answer to three: done.", "the row no longer says it is writing");
    await page.context().close();
  });

  test("a reply keeps going through a page reload, and the eleventh message at once comes back to the box", async () => {
    const botId = await makeBot("Busy");
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.goto(`${base}/?bot=${botId}`);
    await page.waitForFunction(() => !(document.querySelector("#input") as HTMLTextAreaElement).disabled);
    for (let i = 1; i <= 10; i++) await sendFromPage(page, `task ${i}`);

    await page.locator("#input").fill("task 11");
    await page.locator("#send").click();
    await page.locator("#toast", { hasText: "10 replies are already being written" }).waitFor();
    await page.waitForFunction(() => (document.querySelector("#input") as HTMLTextAreaElement).value === "task 11");

    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll(".msg.user[data-id] + .msg.live").length === 10);
    for (let i = 1; i <= 10; i++) finish(`task ${i}`);
    await page.waitForFunction(() => document.querySelectorAll(".msg.live").length === 0 && document.querySelectorAll(".msg.assistant").length === 10);
    // The body alone, matched whole: a row's text also holds its time, so "task 1" sent at 10:17 reads "task 110:17".
    assert.equal(await page.locator(".msg.user .body", { hasText: /^task 11$/ }).count(), 0, "the refused message was never stored");
    await page.context().close();
  });
});
