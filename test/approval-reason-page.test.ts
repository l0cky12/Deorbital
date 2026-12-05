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

// The optional "why?" under an approval card (#399), in a real Chromium against a throwaway app. What the server does with a
// reason is in denial-lessons.test.ts.

describe("an approval card takes an optional reason that is saved as a lesson", { skip: browserMissing(), timeout: 240_000 }, () => {
  let tmp = "";
  let app: ChildProcess;
  let browser: Browser;
  let base = "";
  let botId = "";

  const ask = (summary: string): void => {
    const db = openDb(join(tmp, "app.db"));
    const now = Date.now();
    db.prepare("INSERT INTO approvals (owner_id, bot_id, tool, summary, created_at, expires_at) VALUES (?, ?, 'web_browse', ?, ?, ?)").run(
      LOCAL_OWNER,
      botId,
      summary,
      new Date(now).toISOString(),
      new Date(now + 3_600_000).toISOString(),
    );
    db.close();
  };
  const api = async (path: string): Promise<any> => (await fetch(base + path)).json();

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-approval-reason-"));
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
    const res = await fetch(`${base}/api/bots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Scout", instructions: "Help.", providerId: provider, model: "acme/model", tools: [], skills: [] }),
    });
    assert.equal(res.status, 201);
    botId = ((await res.json()) as { id: string }).id;
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  async function visit(): Promise<Page> {
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
    await page.goto(`${base}/?bot=${botId}`);
    return page;
  }

  test("Deny with the box empty denies and saves nothing; with a reason it saves a lesson the Memories page lists", async () => {
    ask("Open https://example.com/a");
    const page = await visit();
    const card = page.locator(".approval", { hasText: "example.com/a" });
    await card.waitFor();
    const field = card.getByLabel(/Why are you denying this/);
    assert.equal(await field.getAttribute("maxlength"), "500");
    const box = await field.boundingBox();
    assert.ok(box && box.width > 150 && box.height >= 24, `the box is visible and usable, not ${JSON.stringify(box)}`);
    await card.getByRole("button", { name: "Deny" }).click();
    await card.waitFor({ state: "detached" });
    assert.deepEqual((await api(`/api/bots/${botId}/memories`)).memories, [], "one click, no lesson");

    ask("Open https://example.com/pricing");
    const next = page.locator(".approval", { hasText: "example.com/pricing" });
    await next.waitFor();
    await next.getByLabel(/Why are you denying this/).fill("Never open pricing pages for me.");
    await next.getByRole("button", { name: "Deny" }).click();
    await page.getByText("Denied. Your reason is saved as a lesson.").waitFor();
    await next.waitFor({ state: "detached" });

    const { memories } = await api(`/api/bots/${botId}/memories`);
    assert.equal(memories.length, 1);
    assert.equal(memories[0].kind, "lesson");
    assert.match(memories[0].content, /Never open pricing pages for me\.$/);

    const notes = await visit();
    await notes.goto(`${base}/settings?bot=${botId}#/settings/memories`);
    await notes.locator("#mem-list .badge", { hasText: "Lesson" }).waitFor();
    assert.match((await notes.locator("#mem-list .mem-text").textContent())!, /Never open pricing pages/);
  });

  test("Enter in the box denies, and what was typed survives a new request arriving", async () => {
    ask("Open https://example.com/one");
    const page = await visit();
    const first = page.locator(".approval", { hasText: "example.com/one" });
    await first.waitFor();
    const box = first.getByLabel(/Why are you denying this/);
    await box.fill("half a rea");
    ask("Open https://example.com/two");
    await page.locator(".approval", { hasText: "example.com/two" }).waitFor();
    const same = page.locator(".approval", { hasText: "example.com/one" }).getByLabel(/Why are you denying this/);
    assert.equal(await same.inputValue(), "half a rea", "the redraw kept the text");
    assert.equal(await same.evaluate((e) => e === document.activeElement), true, "and the cursor");
    await same.pressSequentially("son");
    await same.press("Enter");
    await page.locator(".approval", { hasText: "example.com/one" }).waitFor({ state: "detached" });
    const { memories } = await api(`/api/bots/${botId}/memories`);
    assert.ok(memories.some((m: { content: string }) => m.content.endsWith("half a reason")));
  });
});
