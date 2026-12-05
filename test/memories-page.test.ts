import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser, Page } from "playwright";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { browserMissing, launchChromium } from "./browser.ts";

// The Memories page in the bot panel, in a real Chromium against a throwaway app: a bot's notes, search, edit, delete,
// switching bots, and that Settings no longer has it. What the API and the ranking do is in memory.test.ts.

describe("the Memories page in the bot panel lists, searches, edits and deletes a bot's notes", { skip: browserMissing(), timeout: 240_000 }, () => {
  let tmp = "";
  let app: ChildProcess;
  let browser: Browser;
  let base = "";
  const ids: Record<string, string> = {};

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-memories-page-"));
    const db = openDb(join(tmp, "app.db"));
    const provider = createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "alpha", kind: "openrouter", apiKey: "alpha" }).id;
    db.close();
    app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
      env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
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
    for (const name of ["Scout", "Other"]) {
      const res = await fetch(`${base}/api/bots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, instructions: "Help.", providerId: provider, model: "acme/model", tools: ["memory"], skills: [] }),
      });
      assert.equal(res.status, 201);
      ids[name] = ((await res.json()) as { id: string }).id;
    }
    // Notes are saved by a bot in a chat, which needs a model. The page only reads them, so they are put in the database as the tool would.
    const seed = openDb(join(tmp, "app.db"));
    const insert = seed.prepare("INSERT INTO memories (owner_id, bot_id, content) VALUES (?, ?, ?)");
    for (const note of ["Maya's birthday is in March", "The owner likes green tea", "Line one\nLine two of one note"]) insert.run(LOCAL_OWNER, ids.Scout!, note);
    insert.run(LOCAL_OWNER, ids.Other!, "Only Other knows this");
    seed.close();
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  async function visit(bot = ids.Scout!): Promise<Page> {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.goto(`${base}/?bot=${bot}`);
    await page.locator('.prow[data-open="memories"]').click();
    await page.locator("#pm-list .pm-text").first().waitFor();
    return page;
  }
  const texts = (page: Page) => page.locator("#pm-list .pm-text").allTextContents();

  test("the Memories row opens the bot's notes in the panel, newest first, with how much of the bot's room is used", async () => {
    const page = await visit();
    assert.equal(await page.locator("#panel-title").textContent(), "Memories");
    assert.equal(await page.locator("#panel-back").isVisible(), true);
    assert.deepEqual(await texts(page), ["Line one\nLine two of one note", "The owner likes green tea", "Maya's birthday is in March"]);
    assert.match((await page.locator("#pm-count").textContent())!, /^3 notes\. \d+ of 20,000 characters used\.$/);
    assert.equal(await page.locator("#pm-list .pm-text").first().evaluate((e) => getComputedStyle(e).whiteSpace), "pre-wrap", "a note keeps its line breaks");
    assert.equal(await page.locator("#pm-search").evaluate((e) => e === document.activeElement), true, "focus lands on the search box");
    await page.locator("#panel-back").click();
    assert.equal(await page.locator("#panel-title").textContent(), "Bot settings");
  });

  test("each bot's panel shows its own notes, and a search finds notes by words, best match first", async () => {
    const other = await visit(ids.Other);
    assert.deepEqual(await texts(other), ["Only Other knows this"]);

    await other.locator("#pm-search").fill("only");
    await other.locator("#bots").getByText("Scout", { exact: true }).click();
    await other.locator("#panel-title", { hasText: "Bot settings" }).waitFor();
    await other.locator('.prow[data-open="memories"]').click();
    await other.getByText("3 notes.").waitFor();
    assert.equal(await other.locator("#pm-search").inputValue(), "", "another bot starts with an empty search");
    assert.equal((await texts(other)).includes("Only Other knows this"), false);

    const page = await visit();
    await page.locator("#pm-search").fill("birthday march");
    await page.getByText("1 note matches").waitFor();
    assert.deepEqual(await texts(page), ["Maya's birthday is in March"]);
    await page.locator("#pm-search").press("Enter");
    assert.equal(await page.locator("#panel-title").textContent(), "Memories", "Enter in the search box does not submit the bot's form");
    await page.locator("#pm-search").fill('"; DROP AND NEAR(');
    await page.getByText(/^No notes match/).waitFor();
    await page.locator("#pm-search").fill("");
    await page.getByText("3 notes.").waitFor();
  });

  test("Edit turns a note into a box capped at 2000 characters, Cancel leaves it, Save keeps the new text", async () => {
    const page = await visit();
    const row = page.locator("#pm-list li", { hasText: "green tea" });
    await row.getByRole("button", { name: "Edit" }).click();
    const box = page.getByLabel("Edit this note");
    assert.equal(await box.getAttribute("maxlength"), "2000");
    assert.equal(await page.getByRole("button", { name: "Save" }).isDisabled(), true, "nothing to save until the text changes");
    await box.fill("The owner likes green tea and honey");
    await page.getByRole("button", { name: "Cancel" }).click();
    await page.getByText("The owner likes green tea", { exact: true }).waitFor();

    await row.getByRole("button", { name: "Edit" }).click();
    await box.fill("The owner likes green tea and honey");
    assert.match((await page.locator(".pm-row .bf-count").textContent())!, /^35 \/ 2,000$/);
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("The owner likes green tea and honey", { exact: true }).waitFor();
    assert.equal(await page.locator("#pm-status").textContent(), "Saved.");
    await page.reload();
    await page.locator('.prow[data-open="memories"]').click();
    await page.getByText("The owner likes green tea and honey", { exact: true }).waitFor();
    await page.locator("#pm-search").fill("honey");
    await page.getByText("1 note matches").waitFor();
  });

  test("Delete asks twice, then the note is gone for good", async () => {
    const page = await visit();
    const row = page.locator("#pm-list li", { hasText: "Maya's birthday" });
    await row.getByRole("button", { name: "Delete" }).click();
    assert.equal(await texts(page).then((t) => t.length), 3, "one click only arms it");
    await page.getByRole("button", { name: "Delete for good?" }).click();
    await page.getByText("Maya's birthday is in March").waitFor({ state: "detached" });
    assert.equal(await page.locator("#pm-status").textContent(), "Deleted.");
    await page.reload();
    await page.locator('.prow[data-open="memories"]').click();
    await page.locator("#pm-list .pm-text").first().waitFor();
    assert.equal((await texts(page)).length, 2);
  });

  test("Escape in an edit box cancels the edit and stays on the page; Escape after that goes back to the list", async () => {
    const page = await visit();
    await page.locator("#pm-list li", { hasText: "Line one" }).getByRole("button", { name: "Edit" }).click();
    await page.getByLabel("Edit this note").press("Escape");
    await page.getByLabel("Edit this note").waitFor({ state: "detached" });
    assert.equal(await page.locator("#panel-title").textContent(), "Memories");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#panel-title").textContent(), "Bot settings");
  });

  test("Settings has no Memories section any more", async () => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.goto(`${base}/settings#/settings/memories`);
    await page.locator('.nav-row[aria-current="page"]').waitFor();
    assert.equal(await page.locator('.nav-row[data-slug="memories"]').count(), 0);
    assert.equal(await page.locator("#mem-list").count(), 0);
  });
});
