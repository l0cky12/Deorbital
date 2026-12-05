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

// "Review my work" in the bot panel (#399), in a real Chromium against a throwaway app and a stand-in OpenRouter. What the server
// stores and refuses is in improve.test.ts.

const INSTRUCTIONS = "You are Scout.\nAnswer in short sentences.\nBe kind.\nSign off with your name.";
const IMPROVED = "You are Scout.\nAnswer in short sentences.\nBe kind.\nNever open pricing pages.\nSign off with your name.";

describe("the Review my work page shows proposals as diffs and only Accept changes the bot", { skip: browserMissing(), timeout: 240_000 }, () => {
  let tmp = "";
  let app: ChildProcess;
  let browser: Browser;
  let stub: Server;
  let base = "";
  let botId = "";
  let reply = "";
  const prompts: string[] = [];

  const api = async (path: string, init?: RequestInit): Promise<any> => (await fetch(base + path, init)).json();
  const reviewReply = (...proposals: unknown[]): void => void (reply = JSON.stringify({ proposals }));

  before(async () => {
    stub = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        if (req.method !== "POST") return void res.writeHead(200, { "Content-Type": "application/json" }).end('{"data":[]}');
        prompts.push((JSON.parse(body) as { messages: { content: string }[] }).messages.at(-1)!.content);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply } }] }));
      });
    });
    await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
    tmp = mkdtempSync(join(tmpdir(), "deorbital-review-page-"));
    const db = openDb(join(tmp, "app.db"));
    const provider = createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "alpha", kind: "openrouter", apiKey: "alpha" }).id;
    db.close();
    app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
      env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0", DEORBITAL_OPENROUTER_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}` },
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
    const res = await fetch(`${base}/api/bots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Scout", instructions: INSTRUCTIONS, providerId: provider, model: "acme/model", tools: [], skills: [] }),
    });
    assert.equal(res.status, 201);
    botId = ((await res.json()) as { id: string }).id;
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    stub?.closeAllConnections();
    stub?.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  async function openReview(): Promise<Page> {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.goto(`${base}/?bot=${botId}`);
    await page.locator('.prow[data-open="review"]').click();
    await page.getByRole("button", { name: "Review my work", exact: true }).waitFor();
    return page;
  }
  const instructions = async (): Promise<string> => (await api(`/api/bots/${botId}`)).instructions;

  test("a review shows a diff and a routine idea, changes nothing, and the cards are still there after a reload", async () => {
    reviewReply(
      { kind: "instructions", text: IMPROVED, reason: "You denied a pricing page and said never to open those." },
      { kind: "routine", text: "Every Monday at 9, summarise last week's mail.", reason: "You asked for a mail summary three Mondays running." },
    );
    const page = await openReview();
    await page.locator("#review-run").click();
    await page.locator(".proposal").first().waitFor();
    assert.equal(await page.locator(".proposal").count(), 2);

    const diff = page.locator(".proposal .diff");
    assert.deepEqual(await diff.locator(".line.add").allTextContents(), ["+ Never open pricing pages."]);
    assert.deepEqual(await diff.locator(".line.del").allTextContents(), []);
    assert.deepEqual(await diff.locator(".line:not(.add):not(.del)").allTextContents(), ["  … 1 unchanged line", "  Answer in short sentences.", "  Be kind.", "  Sign off with your name."], "two unchanged lines each side give the change context, and the rest folds");
    assert.match((await page.locator(".proposal .reason").first().textContent())!, /^Why: You denied a pricing page/);
    const routine = page.locator(".proposal", { hasText: "Routine idea" });
    assert.equal(await routine.locator(".suggestion").textContent(), "Every Monday at 9, summarise last week's mail.");
    assert.equal(await routine.locator(".diff").count(), 0, "a routine suggestion is text, not a diff");
    for (const card of await page.locator(".proposal").all()) {
      assert.deepEqual(await card.getByRole("button").allTextContents(), ["Accept", "Edit", "Reject"]);
    }
    assert.equal(await instructions(), INSTRUCTIONS, "showing proposals changed nothing");
    assert.equal(await page.locator("#review-run").isEnabled(), true);
    assert.match(prompts.at(-1)!, /Current instructions:\nYou are Scout\./);

    await page.goto(`${base}/?bot=${botId}`);
    await page.locator('.prow[data-open="review"]').waitFor();
    assert.equal(await page.locator("#panel-review-value").textContent(), "2 waiting", "the row counts what is waiting");
    await page.locator('.prow[data-open="review"]').click();
    await page.locator(".proposal").first().waitFor();
    assert.equal(await page.locator(".proposal").count(), 2, "a reload loses nothing");
    assert.equal(await instructions(), INSTRUCTIONS);
  });

  test("a second review waits until the first proposals are answered, and says why", async () => {
    const page = await openReview();
    await page.locator("#review-run").click();
    await page.getByText("Answer the proposals you already have before asking for more").waitFor();
  });

  test("Reject discards, Edit then Accept writes the owner's words, and Accept is refused while the panel has unsaved edits", async () => {
    const page = await openReview();
    await page.locator(".proposal").first().waitFor();

    await page.locator(".proposal", { hasText: "Routine idea" }).getByRole("button", { name: "Reject" }).click();
    await page.getByText("Rejected. Nothing changed.").waitFor();
    assert.equal(await page.locator(".proposal").count(), 1);
    assert.equal(await instructions(), INSTRUCTIONS);

    const card = page.locator(".proposal");
    await card.getByRole("button", { name: "Edit" }).click();
    const box = card.getByLabel(/new instructions/);
    assert.equal(await box.inputValue(), IMPROVED);
    await box.fill(`${IMPROVED}\nBe brief.`);
    await card.getByRole("button", { name: "Cancel" }).click();
    assert.deepEqual(await card.locator(".line.add").allTextContents(), ["+ Never open pricing pages."], "cancel leaves the proposal as it was");
    await card.getByRole("button", { name: "Edit" }).click();
    await card.getByLabel(/new instructions/).fill(`${IMPROVED}\nBe brief.`);
    await card.getByRole("button", { name: "Save edit" }).click();
    await card.locator(".line.add", { hasText: "Be brief." }).waitFor();
    assert.equal(await instructions(), INSTRUCTIONS, "an edit is not an accept");

    await page.getByRole("button", { name: "Back to the bot's settings" }).click();
    await page.locator('.prow[data-open="description"]').click();
    await page.locator("#panel-description").fill("Edited but not saved");
    await page.getByRole("button", { name: "Back to the bot's settings" }).click();
    await page.locator('.prow[data-open="review"]').click();
    await card.getByRole("button", { name: "Accept" }).click();
    await page.getByText("You have unsaved changes to this bot").waitFor();
    assert.equal(await instructions(), INSTRUCTIONS, "refused, so nothing was written");

    await page.getByRole("button", { name: "Back to the bot's settings" }).click();
    await page.locator('.prow[data-open="description"]').click();
    await page.locator("#panel-description").fill("");
    await page.getByRole("button", { name: "Back to the bot's settings" }).click();
    await page.locator('.prow[data-open="review"]').click();
    await card.getByRole("button", { name: "Accept" }).click();
    await page.getByText("Accepted. The instructions are updated.").waitFor();
    assert.equal(await instructions(), `${IMPROVED}\nBe brief.`);
    assert.equal(await page.locator(".proposal").count(), 0);
    await page.getByRole("button", { name: "Back to the bot's settings" }).click();
    assert.match((await page.locator("#panel-instructions-value").textContent())!, /^You are Scout\./);
    assert.equal(await page.locator("#panel-review-value").textContent(), "");
  });

  test("a review with nothing to suggest says so, and a failed one shows the reason", async () => {
    const page = await openReview();
    reviewReply();
    await page.locator("#review-run").click();
    await page.getByText("Nothing to change.").waitFor();
    assert.equal(await page.locator(".proposal").count(), 0);
    reply = "I could not decide.";
    await page.locator("#review-run").click();
    await page.getByText("the review reply was not in the expected form").waitFor();
    assert.equal(await page.locator("#review-run").isEnabled(), true, "it can be tried again");
  });
});
