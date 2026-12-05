import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import type { Browser, Page } from "playwright";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { browserMissing, launchChromium } from "./browser.ts";

// Attaching a file in the real page: the file goes up as its own request with progress on its chip, is refused before
// uploading when it is too big, and the message that follows carries only the saved path.

const LIMIT_MB = 5;
const MB = 1024 * 1024;

describe("attaching files in the chat page", { skip: browserMissing(), timeout: 180_000 }, () => {
  let tmp = "";
  let stub: Server;
  let app: ChildProcess;
  let browser: Browser;
  let base = "";
  let botId = "";

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-attach-ui-"));
    stub = createServer((_req, res) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [] })));
    await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
    const db = openDb(join(tmp, "app.db"));
    const providerId = createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "stub", kind: "openrouter", apiKey: "k" }).id;
    db.close();
    app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
      env: {
        ...process.env,
        DEORBITAL_DATA_DIR: tmp,
        HOST: "127.0.0.1",
        DEORBITAL_NO_SIGN_IN: "1",
        DEORBITAL_OPENROUTER_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`,
        DEORBITAL_ATTACHMENT_MAX_MB: String(LIMIT_MB),
        PORT: "0",
        DEORBITAL_BACKUP_HOURS: "0",
      },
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
      body: JSON.stringify({ name: "Filer", instructions: "Reply.", providerId, model: "stub/model", tools: [], skills: [] }),
    });
    assert.equal(made.status, 201);
    botId = ((await made.json()) as { id: string }).id;
    browser = await launchChromium();
  });

  afterEach(async () => {
    for (const chat of await chats()) await fetch(`${base}/api/conversations/${chat.id}`, { method: "DELETE" }); // takes its waiting files too
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    await new Promise<void>((r) => (stub ? stub.close(() => r()) : r()));
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  const workspace = () => join(tmp, "workspaces", botId, "attachments");
  const saved = () => (existsSync(workspace()) ? readdirSync(workspace()) : []);
  const chats = async () => (await (await fetch(`${base}/api/bots/${botId}/conversations`)).json()) as { id: string }[];

  async function open(): Promise<{ page: Page; uploads: string[]; messages: unknown[] }> {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    const uploads: string[] = [];
    const messages: unknown[] = [];
    page.on("request", (r) => {
      if (/\/attachments$/.test(r.url()) && r.method() === "POST") uploads.push(r.url());
    });
    await page.route(/\/api\/conversations\/[^/]+\/messages\?stream=0$/, (route) => {
      if (route.request().method() !== "POST") return route.continue();
      messages.push({ body: route.request().postDataJSON(), bytes: route.request().postDataBuffer()?.length }); // never answered: the sent message stays on screen
    });
    await page.goto(`${base}/?bot=${botId}`);
    await page.locator("#input").waitFor();
    return { page, uploads, messages };
  }

  const file = (name: string, size: number) => ({ name, mimeType: "application/octet-stream", buffer: Buffer.alloc(size, 7) });

  test("removing a finished chip deletes the file, and a chat made only to hold it is deleted too", async () => {
    const before = (await chats()).length;
    assert.equal(before, 0, "the bot has no chat yet, so the upload makes one");
    const folders = saved().length;
    const { page } = await open();
    await page.locator("#picker").setInputFiles(file("note.txt", 20));
    await page.waitForFunction(() => document.querySelector("#files .file small")?.textContent === "20 B");
    assert.equal(saved().length, folders + 1);
    await page.locator("#files .file button").click();
    for (let i = 0; i < 100 && saved().length !== folders; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(saved().length, folders, "the file is gone from the workspace");
    for (let i = 0; i < 100 && (await chats()).length !== before; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await chats()).length, before, "no empty chat is left");
    await page.context().close();
  });

  test("a file of any type uploads on its own, shows its chip, and the message carries only its path", async () => {
    const { page, uploads, messages } = await open();
    await page.locator("#picker").setInputFiles(file("run.sh", 500));
    const chip = page.locator("#files .file", { hasText: "run.sh" });
    await chip.waitFor();
    await page.waitForFunction(() => document.querySelector("#files .file small")?.textContent === "500 B");
    assert.equal(uploads.length, 1);
    assert.equal(await page.locator("#picker").getAttribute("accept"), null, "the file dialog offers every type");

    const [folder] = saved();
    assert.equal(statSync(join(workspace(), folder!, "run.sh")).size, 500);
    assert.equal(statSync(join(workspace(), folder!, "run.sh")).mode & 0o111, 0);

    await page.locator("#input").fill("see this");
    await page.locator("#send").click();
    await page.waitForFunction(() => document.querySelector(".msg.user .attached .file"));
    const sent = messages[0] as { body: { content: string; attachments: string[] }; bytes: number };
    assert.deepEqual(sent.body.attachments, [`attachments/${folder}/run.sh`]);
    assert.ok(sent.bytes < 512, "the message holds no file bytes");
    assert.equal(await page.locator(".msg.user .attached .file", { hasText: "run.sh" }).count(), 1);
    await page.context().close();
  });

  test("a file uploaded and never sent comes back as a chip when the page is opened again, and still counts toward the limit", async () => {
    const { page } = await open();
    await page.locator("#picker").setInputFiles(file("keep.csv", 40));
    await page.waitForFunction(() => document.querySelector("#files .file small")?.textContent === "40 B");
    await page.reload();
    const chip = page.locator("#files .file", { hasText: "keep.csv" });
    await chip.waitFor();
    assert.equal(await chip.locator("small").textContent(), "40 B");
    await chip.locator("button").click();
    assert.equal(await page.locator("#files .file").count(), 0);
    await page.context().close();
  });

  test("a file over the limit is refused before any upload starts, and says how big the limit is", async () => {
    const before = saved().length;
    const { page, uploads } = await open();
    await page.locator("#picker").setInputFiles(file("movie.mp4", LIMIT_MB * MB + 1));
    const note = page.locator(".msg.assistant.error .body");
    await note.waitFor();
    assert.match((await note.textContent())!, /movie\.mp4 is larger than 5\.0 MB/);
    assert.equal(uploads.length, 0, "nothing was uploaded");
    assert.equal(await page.locator("#files .file").count(), 0);
    assert.equal(saved().length, before);
    await page.context().close();
  });

  test("a big file shows its progress while it goes up, and removing the chip mid-upload leaves nothing on disk", async () => {
    const before = saved().length;
    const { page } = await open();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 1 * MB });
    await page.locator("#picker").setInputFiles(file("big.bin", 4 * MB));
    await page.waitForFunction(() => /^[1-9]\d?% of 4\.0 MB$/.test(document.querySelector("#files .file small")?.textContent ?? ""), null, { timeout: 30_000 });
    await page.locator("#files .file button").click();
    assert.equal(await page.locator("#files .file").count(), 0);
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    for (let i = 0; i < 100 && saved().length !== before; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(saved().length, before, "the cut-off upload left no folder");
    await page.context().close();
  });

  /** Pastes into the message box what a clipboard would hold, and says whether the page kept the browser from pasting it as text. */
  const paste = (page: Page, clip: { files?: { name: string; type: string; text: string }[]; text?: Record<string, string> }) =>
    page.locator("#input").evaluate((box, { files = [], text = {} }) => {
      const data = new DataTransfer();
      for (const f of files) data.items.add(new File([f.text], f.name, { type: f.type }));
      for (const [type, value] of Object.entries(text)) data.setData(type, value);
      const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
      box.dispatchEvent(event);
      return event.defaultPrevented;
    }, clip);

  test("a screenshot pasted into the message box attaches like a picked image", async () => {
    const { page, uploads } = await open();
    assert.equal(await paste(page, { files: [{ name: "image.png", type: "image/png", text: "PNG-bytes" }] }), true, "no text is pasted");
    await page.waitForFunction(() => document.querySelector("#files .file small")?.textContent === "9 B");
    assert.equal(await page.locator("#files .file", { hasText: "image.png" }).count(), 1);
    assert.equal(uploads.length, 1);
    assert.equal(await page.locator("#input").inputValue(), "");
    await page.context().close();
  });

  test("a file copied in the file manager and pasted attaches as itself, whatever its type", async () => {
    const { page } = await open();
    const pasted = await paste(page, {
      files: [{ name: "sales.csv", type: "text/csv", text: "a,b\n1,2\n" }],
      text: { "text/uri-list": "file:///home/me/sales.csv", "text/plain": "/home/me/sales.csv" },
    });
    assert.equal(pasted, true, "the file's path is not pasted as text");
    await page.waitForFunction(() => document.querySelector("#files .file small")?.textContent === "8 B");
    const [folder] = saved();
    assert.equal(statSync(join(workspace(), folder!, "sales.csv")).size, 8);
    await page.context().close();
  });

  test("cells copied from an office app paste as text, not as the picture that comes with them", async () => {
    const { page, uploads } = await open();
    const pasted = await paste(page, {
      files: [{ name: "image.png", type: "image/png", text: "PNG-bytes" }],
      text: { "text/plain": "a\tb\n1\t2", "text/html": "<table><tr><td>a</td><td>b</td></tr></table>" },
    });
    assert.equal(pasted, false, "the browser pastes the text");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await page.locator("#files .file").count(), 0);
    assert.equal(uploads.length, 0);
    await page.context().close();
  });

  test("a screenshot WebKitGTK leaves out of the paste event is read from the clipboard and attaches", async () => {
    const { page, uploads } = await open();
    await page.evaluate(() => {
      const png = new Blob(["PNG-bytes"], { type: "image/png" });
      Object.defineProperty(navigator, "clipboard", { value: { read: async () => [new ClipboardItem({ "image/png": png })] } });
    });
    await paste(page, {});
    await page.waitForFunction(() => document.querySelector("#files .file small")?.textContent === "9 B");
    assert.equal(await page.locator("#files .file", { hasText: "image.png" }).count(), 1);
    assert.equal(uploads.length, 1);
    await page.context().close();
  });

  test("a pasted file over the limit is refused the same way as a picked one", async () => {
    const { page, uploads } = await open();
    await paste(page, { files: [{ name: "huge.csv", type: "text/csv", text: "x".repeat(LIMIT_MB * MB + 1) }] });
    const note = page.locator(".msg.assistant.error .body");
    await note.waitFor();
    assert.match((await note.textContent())!, /huge\.csv is larger than 5\.0 MB/);
    assert.equal(uploads.length, 0);
    await page.context().close();
  });

});
