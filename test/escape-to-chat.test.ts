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

// Escape on Settings and the Marketplace steps back one level and ends at the chat, in a real Chromium against a throwaway app.
// Whatever already owns Escape (a dialog, a search with words in it, a field being typed in) keeps it for its first press.

describe("Escape leaves Settings and the Marketplace for the chat, one level at a time", { skip: browserMissing(), timeout: 240_000 }, () => {
  let tmp = "";
  let app: ChildProcess;
  let browser: Browser;
  let base = "";
  let providerId = "";

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-escape-"));
    const db = openDb(join(tmp, "app.db"));
    providerId = createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "alpha", kind: "openrouter", apiKey: "alpha" }).id;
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
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  async function visit(path: string, width = 1280): Promise<Page> {
    const page = await (await browser.newContext({ viewport: { width, height: 800 } })).newPage();
    await page.goto(base + path);
    return page;
  }
  const path = (page: Page) => new URL(page.url()).pathname;
  const onChat = (page: Page) => page.waitForURL((u) => u.pathname === "/");

  test("Settings: Escape goes back to the chat", async () => {
    const page = await visit("/settings#/settings/about");
    await page.locator("#side .back").waitFor();
    await page.keyboard.press("Escape");
    await onChat(page);
    assert.equal(path(page), "/");
  });

  test("Settings: Escape in a provider's page returns to the providers, and a second one goes to the chat", async () => {
    const page = await visit(`/settings#/settings/providers/${providerId}`);
    await page.locator("#provider-page").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await page.locator("#providers-view").waitFor({ state: "visible" });
    assert.equal(path(page), "/settings");
    await page.keyboard.press("Escape");
    await onChat(page);
  });

  test("Settings: a search with words in it clears first, then gives up focus, then Escape leaves", async () => {
    const page = await visit("/settings");
    await page.locator("#nav-search").fill("about");
    await page.locator("#nav-search").press("Escape");
    assert.equal(await page.locator("#nav-search").inputValue(), "");
    assert.equal(path(page), "/settings");
    await page.locator("#nav-search").press("Escape");
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true, "the field gave up focus");
    assert.equal(path(page), "/settings");
    await page.keyboard.press("Escape");
    await onChat(page);
  });

  test("Settings: an open dialog is closed by Escape and the page stays", async () => {
    const page = await visit("/settings#/settings/providers");
    await page.locator("#add-provider-open, [data-add-provider], button:has-text('Add provider')").first().click();
    await page.locator("#add-provider[open]").waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog[open]"));
    assert.equal(path(page), "/settings");
    await page.keyboard.press("Escape");
    await onChat(page);
  });

  test("Settings: on a phone Escape closes the nav drawer first", async () => {
    const page = await visit("/settings", 600);
    await page.locator("#open-nav").click();
    await page.locator("body.nav-open").waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.body.classList.contains("nav-open"));
    assert.equal(path(page), "/settings");
    await page.keyboard.press("Escape");
    await onChat(page);
  });

  test("Marketplace: Escape goes back to the chat", async () => {
    const page = await visit("/marketplace");
    await page.locator(".item").first().waitFor();
    await page.keyboard.press("Escape");
    await onChat(page);
  });

  test("Marketplace: Escape on an app's page returns to the Marketplace, and a second one goes to the chat", async () => {
    const page = await visit("/marketplace");
    await page.locator(".item-open", { hasText: "Google Calendar" }).first().click();
    await page.locator("#d-title").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#home").waitFor({ state: "visible" });
    assert.equal(path(page), "/marketplace");
    await page.keyboard.press("Escape");
    await onChat(page);
  });

  test("Marketplace: a search clears first, then gives up focus, then Escape leaves", async () => {
    const page = await visit("/marketplace");
    await page.locator(".item").first().waitFor();
    await page.locator("#q").fill("cal");
    await page.locator("#q").press("Escape");
    assert.equal(await page.locator("#q").inputValue(), "");
    await page.locator("#q").press("Escape");
    assert.equal(await page.evaluate(() => document.activeElement === document.body), true, "the field gave up focus");
    assert.equal(path(page), "/marketplace");
    await page.keyboard.press("Escape");
    await onChat(page);
  });

  test("Marketplace: an open dialog is closed by Escape and the page stays", async () => {
    const page = await visit("/marketplace");
    await page.locator("#add-custom").click();
    await page.locator("#custom[open]").waitFor();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("dialog[open]"));
    assert.equal(path(page), "/marketplace");
    await page.keyboard.press("Escape");
    await onChat(page);
  });

  test("Escape with a modifier held does not leave", async () => {
    const page = await visit("/marketplace");
    await page.locator(".item").first().waitFor();
    await page.keyboard.press("Shift+Escape");
    await page.waitForTimeout(300);
    assert.equal(path(page), "/marketplace");
  });
});
