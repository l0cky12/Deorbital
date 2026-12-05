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

// The sidebar's right edge and its collapse toggle (#380), in a real Chromium against a throwaway app: a drag, the keys, the
// rail of marks, what survives a reload, and a window too narrow for a wide sidebar. The clamping rules alone are in sidebar-layout.test.ts.

describe("the sidebar resizes and collapses in a browser", { skip: browserMissing(), timeout: 240_000 }, () => {
  let tmp = "";
  let app: ChildProcess;
  let browser: Browser;
  let base = "";
  const ids: Record<string, string> = {};
  const NAMES = ["Helper", "Coder", "A bot with a very long name that cannot fit in a narrow sidebar"];

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-sidebar-resize-"));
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
    for (const name of NAMES) {
      const res = await fetch(`${base}/api/bots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, instructions: "Help.", providerId: provider, model: "acme/model", tools: [], skills: [] }),
      });
      assert.equal(res.status, 201);
      ids[name] = ((await res.json()) as { id: string }).id;
    }
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  async function visit(size = { width: 1280, height: 800 }): Promise<Page> {
    const page = await (await browser.newContext({ viewport: size })).newPage();
    await page.goto(`${base}/?bot=${ids.Helper}`);
    await page.locator("#bots .bot-open").nth(NAMES.length - 1).waitFor();
    return page;
  }
  const width = (page: Page, selector = "#sidebar") => page.locator(selector).evaluate((e) => Math.round(e.getBoundingClientRect().width));
  const saved = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("deorbital.sidebarLayout") ?? "null"));
  async function drag(page: Page, to: number): Promise<void> {
    const edge = (await page.locator("#side-edge").boundingBox())!;
    await page.mouse.move(edge.x + edge.width / 2, 300);
    await page.mouse.down();
    await page.mouse.move(to, 300, { steps: 8 });
    await page.mouse.up();
  }

  test("the edge is a focusable separator that reports its range, and the list starts at 280px", async () => {
    const page = await visit();
    const edge = page.locator("#side-edge");
    assert.equal(await edge.getAttribute("role"), "separator");
    assert.equal(await edge.getAttribute("tabindex"), "0");
    assert.equal(await edge.getAttribute("aria-valuemin"), "240");
    assert.equal(await edge.getAttribute("aria-valuemax"), "480");
    assert.equal(await edge.getAttribute("aria-valuenow"), "280");
    assert.equal(await page.locator("#side-toggle").getAttribute("aria-expanded"), "true");
    assert.equal(await width(page), 280);
    await page.context().close();
  });

  test("dragging the edge resizes the sidebar, stays between 240 and 480px, and the thread takes the rest without overlap", async () => {
    const page = await visit();
    await drag(page, 400);
    assert.equal(await width(page), 400);
    const [side, thread] = await Promise.all([page.locator("#sidebar").boundingBox(), page.locator("#thread").boundingBox()]);
    assert.ok(side!.x + side!.width <= thread!.x + 0.5, "the thread starts where the sidebar ends");
    assert.ok(Math.abs(side!.width + thread!.width + (await page.locator("#bot-panel").evaluate((e) => e.getBoundingClientRect().width)) - 1280) <= 1);
    await drag(page, 2);
    assert.equal(await width(page), 240, "dragged to the far left it stops at the minimum");
    await drag(page, 1270);
    assert.equal(await width(page), 480, "dragged to the far right it stops at the maximum");
    assert.deepEqual(await saved(page), { collapsed: false, width: 480 });
    assert.equal(await page.locator("#side-edge").getAttribute("aria-valuenow"), "480");
    await page.context().close();
  });

  test("the width survives a reload", async () => {
    const page = await visit();
    await drag(page, 360);
    assert.equal(await width(page), 360);
    await page.reload();
    await page.locator("#bots .bot-open").first().waitFor();
    assert.equal(await width(page), 360);
    await page.context().close();
  });

  test("arrow keys resize in 16px steps (64 with Shift), Home and End go to the ends, and none passes them", async () => {
    const page = await visit();
    await page.locator("#side-edge").focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await width(page), 296);
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    assert.equal(await width(page), 264);
    await page.keyboard.press("Shift+ArrowRight");
    assert.equal(await width(page), 328);
    await page.keyboard.press("Home");
    assert.equal(await width(page), 240);
    await page.keyboard.press("ArrowLeft");
    assert.equal(await width(page), 240, "no narrower than the minimum");
    await page.keyboard.press("End");
    assert.equal(await width(page), 480);
    await page.keyboard.press("ArrowRight");
    assert.equal(await width(page), 480, "no wider than the maximum");
    assert.equal(await page.locator("#side-edge").getAttribute("aria-valuenow"), "480");
    assert.deepEqual(await saved(page), { collapsed: false, width: 480 });
    await page.context().close();
  });

  test("the toggle folds the list to a rail of marks with no names, and toggling again brings back the last width", async () => {
    const page = await visit();
    await drag(page, 420);
    const toggle = page.locator("#side-toggle");
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await width(page), 64);
    assert.equal(await page.locator("#side-edge").isVisible(), false, "no handle on the rail");
    for (const name of NAMES) {
      const mark = page.locator(`#bots .bot-open[aria-label^="${name}"]`);
      assert.equal(await mark.isVisible(), true, `${name} has a mark`);
      assert.equal(await mark.locator(".name").isVisible(), false, `${name} shows no text`);
    }
    const [rail, bots] = await Promise.all([page.locator("#sidebar").boundingBox(), page.locator("#bots .bot-open").evaluateAll((all) => all.map((e) => e.getBoundingClientRect()))]);
    for (const box of bots) assert.ok(box.x >= rail!.x && box.x + box.width <= rail!.x + rail!.width, "every mark sits inside the rail");
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.equal(await width(page), 420);
    await page.context().close();
  });

  test("a mark opens its bot, and the rail keeps search, new bot, settings and the unread badge reachable", async () => {
    const page = await visit();
    await page.evaluate((id) => localStorage.setItem("deorbital.sidebar", JSON.stringify({ unread: [id] })), ids.Coder);
    await page.reload();
    await page.locator("#bots .bot-open").first().waitFor();
    await page.locator("#side-toggle").click();
    for (const id of ["open-search", "new", "side-toggle"]) assert.equal(await page.locator(`#${id}`).isVisible(), true, `${id} shows in the rail`);
    assert.equal(await page.locator("#new").isEnabled(), true);
    assert.equal(await page.locator(".side-foot .brand-link").isVisible(), true);
    assert.equal(await page.locator(".side-foot .brand-link").getAttribute("aria-label"), "Deorbital settings");
    const coder = page.locator(`#bots .bot-open[data-bot="${ids.Coder}"]`);
    assert.equal(await coder.locator(".badge").isVisible(), true, "the unread badge is on the mark");
    assert.match((await coder.getAttribute("aria-label"))!, /^Coder.*1 unread/);
    const rail = (await page.locator("#sidebar").boundingBox())!;
    const badge = (await coder.locator(".badge").boundingBox())!;
    assert.ok(badge.x + badge.width <= rail.x + rail.width, "and fits inside the rail");
    await coder.click();
    await page.waitForFunction(() => document.querySelector("#chat-name")?.textContent === "Coder");
    await page.locator(`#bots .bot-open[data-bot="${ids.Coder}"][aria-current="true"]`).waitFor(); // the list redraws a moment after the chat opens
    assert.equal(await width(page), 64, "opening a bot leaves the rail as it was");
    await page.context().close();
  });

  test("a collapsed list survives a reload, and a mark shows its name on hover and on keyboard focus", async () => {
    const page = await visit();
    await page.locator("#side-toggle").click();
    assert.deepEqual(await saved(page), { collapsed: true, width: 280 });
    await page.reload();
    await page.locator("#bots .bot-open").first().waitFor();
    assert.equal(await width(page), 64);
    assert.equal(await page.locator("#side-toggle").getAttribute("aria-expanded"), "false");
    const tip = page.locator("#side-tip");
    assert.equal(await tip.isVisible(), false);
    await page.locator(`#bots .bot-open[data-bot="${ids.Coder}"]`).hover();
    await tip.waitFor();
    assert.equal(await tip.textContent(), "Coder");
    const [mark, box] = await Promise.all([page.locator(`#bots .bot-open[data-bot="${ids.Coder}"]`).boundingBox(), tip.boundingBox()]);
    assert.ok(box!.x >= mark!.x + mark!.width, "beside the mark, not over the chat's left edge");
    await page.mouse.move(700, 400);
    await tip.waitFor({ state: "hidden" });
    await page.locator("#side-toggle").focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-bot")), ids.Helper, "tab reaches the first mark");
    await tip.waitFor();
    assert.equal(await tip.textContent(), "Helper");
    await page.keyboard.press("Escape");
    await tip.waitFor({ state: "hidden" });
    await page.context().close();
  });

  test("Enter on the handle collapses, Enter or Space on the toggle expands, and focus is never lost", async () => {
    const page = await visit();
    await page.locator("#side-edge").focus();
    await page.keyboard.press("Enter");
    assert.equal(await width(page), 64);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "side-toggle");
    await page.keyboard.press("Space");
    assert.equal(await width(page), 280);
    await page.keyboard.press("Enter");
    assert.equal(await width(page), 64);
    await page.keyboard.press("Enter");
    assert.equal(await width(page), 280);
    await page.context().close();
  });

  test("in a window too narrow for a wide sidebar the chat keeps its room, and under 720px the drawer has no handle or toggle", async () => {
    const page = await visit({ width: 800, height: 700 });
    await page.locator("#side-edge").focus();
    await page.keyboard.press("End");
    const [side, thread] = await Promise.all([width(page), width(page, "#thread")]);
    assert.ok(side <= 320, `the sidebar takes ${side}px of 800`);
    assert.ok(thread >= 480, `the chat keeps ${thread}px`);
    await page.setViewportSize({ width: 700, height: 700 });
    assert.equal(await page.locator("#side-edge").isVisible(), false);
    assert.equal(await page.locator("#side-toggle").isVisible(), false);
    await page.locator("#sidebar").waitFor({ state: "hidden" }); // the drawer hides over a .2s transition, so it is not hidden at once
    await page.context().close();
  });

  test("a collapsed list under 720px is still the full drawer", async () => {
    const page = await visit();
    await page.locator("#side-toggle").click();
    await page.setViewportSize({ width: 600, height: 700 });
    await page.locator("#open-nav").click();
    await page.locator("#sidebar").waitFor();
    assert.ok((await width(page)) > 200, "the drawer keeps its width");
    assert.equal(await page.locator(".bot-text .name").first().isVisible(), true, "and its names");
    await page.context().close();
  });
});
