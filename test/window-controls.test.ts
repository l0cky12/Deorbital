import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { Browser, Page } from "playwright";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { browserMissing, launchChromium } from "./browser.ts";

// The desktop window has no frame: three buttons float over the page's top-right corner (desktop/src/controls.rs), and the
// shell runs desktop/src/controls.js on every page to say how much room they take. This runs that real script, then checks
// that no control on a page, in a drawer, or in a dialog sits under the buttons.

const RUST = readFileSync(join(import.meta.dirname, "..", "desktop", "src", "controls.rs"), "utf8");
const SCRIPT = readFileSync(join(import.meta.dirname, "..", "desktop", "src", "controls.js"), "utf8");
const size = (name: string) => Number(new RegExp(`const ${name}: u32 = (\\d+);`).exec(RUST)?.[1]);
const [BUTTON, GAP, MARGIN] = [size("BUTTON"), size("GAP"), size("MARGIN")];
const WIDTH = 3 * BUTTON + 2 * GAP + MARGIN + 8;
const HEIGHT = MARGIN + BUTTON + 8;
const PAGE_SCRIPT = SCRIPT.replaceAll("__WIDTH__", String(WIDTH)).replaceAll("__HEIGHT__", String(HEIGHT));

test("the shell reserves room for three buttons, a gap between each and a margin, and says so to the page", () => {
  assert.match(RUST, /pub const RESERVED_WIDTH: u32 = 3 \* BUTTON \+ 2 \* GAP \+ MARGIN \+ 8;/, "this test computes the width the same way");
  assert.match(RUST, /pub const RESERVED_HEIGHT: u32 = MARGIN \+ BUTTON \+ 8;/, "and the height");
  assert.deepEqual([BUTTON, GAP, MARGIN], [28, 6, 8]);
  assert.match(SCRIPT, /--window-controls: __WIDTH__px; --window-controls-h: __HEIGHT__px/);
});

describe("the page under the floating window buttons", { skip: browserMissing(), timeout: 480_000 }, () => {
  const apps: { child: ChildProcess; dir: string }[] = [];
  let browser: Browser;
  let empty = ""; // no sign-in and no bots: the welcome page
  let signIn = ""; // sign-in on: the sign-in page
  let busy = ""; // no sign-in and one bot with a long name: the chat and the settings
  let botId = "";

  async function boot(env: Record<string, string>, seed?: (dir: string) => string): Promise<{ base: string; providerId: string }> {
    const dir = mkdtempSync(join(tmpdir(), "deorbital-window-controls-"));
    const providerId = seed?.(dir) ?? "";
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
      env: { ...process.env, DEORBITAL_DATA_DIR: dir, HOST: "127.0.0.1", PORT: "0", DEORBITAL_RELEASES_URL: "http://127.0.0.1:9/releases", ...env }, // no live release lookup
      stdio: ["ignore", "pipe", "inherit"],
    });
    apps.push({ child, dir });
    const base = await new Promise<string>((resolve, reject) => {
      let out = "";
      child.stdout!.on("data", (d) => {
        out += d;
        const m = /running at (http:\/\/[^\s]+)/.exec(out);
        if (m) resolve(m[1]!);
      });
      child.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
    });
    return { base, providerId };
  }

  before(async () => {
    empty = (await boot({ DEORBITAL_NO_SIGN_IN: "1" })).base;
    signIn = (await boot({ DEORBITAL_NO_SIGN_IN: "0" })).base;
    const made = await boot({ DEORBITAL_NO_SIGN_IN: "1" }, (dir) => {
      const db = openDb(join(dir, "app.db"));
      const id = createVault(db, loadMasterKey(join(dir, "vault.key"))).add(LOCAL_OWNER, { name: "alpha", kind: "openrouter", apiKey: "alpha" }).id;
      db.close();
      return id;
    });
    busy = made.base;
    const res = await fetch(`${busy}/api/bots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "W".repeat(79), instructions: "Help.", providerId: made.providerId, model: "stepfun/step-5", tools: [], skills: [] }),
    });
    const bot = (await res.json()) as { id: string };
    assert.equal(res.status, 201, JSON.stringify(bot));
    botId = bot.id;
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    for (const app of apps) {
      app.child.kill();
      rmSync(app.dir, { recursive: true, force: true });
    }
  });

  async function open(url: string, width: number, height: number): Promise<Page> {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
    await context.addInitScript(PAGE_SCRIPT);
    const page = await context.newPage();
    await page.goto(url);
    await page.waitForLoadState("networkidle");
    await page.evaluate(() => document.fonts.ready);
    return page;
  }

  // Every visible control inside `scope` (the whole page when it is empty) that overlaps the corner the buttons take.
  const under = (page: Page, scope = "") =>
    page.evaluate(
      ([scope, width, height]) => {
        const found: string[] = [];
        const root = scope ? document.querySelector(scope)! : document;
        for (const el of root.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, summary, [role='button'], [tabindex]:not([tabindex='-1'])")) {
          if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.right > innerWidth - Number(width) && r.left < innerWidth && r.bottom > 0 && r.top < Number(height)) {
            found.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""} at ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`);
          }
        }
        return found;
      },
      [scope, WIDTH, HEIGHT] as const,
    );

  const widths = [400, 500, 719, 720, 999, 1000, 1023, 1280, 2560];
  const clear = async (page: Page, what: string, scope = "") => assert.deepEqual(await under(page, scope), [], `${what} has controls under the window buttons`);
  const closeDialog = (page: Page, id: string) => page.evaluate((id) => (document.getElementById(id) as HTMLDialogElement).close(), id);

  test("the script puts the reserved size on the page as two CSS variables", async () => {
    const page = await open(`${busy}/`, 800, 600);
    const read = (name: string) => page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
    assert.equal(await read("--window-controls"), `${WIDTH}px`);
    assert.equal(await read("--window-controls-h"), `${HEIGHT}px`);
    await page.context().close();
  });

  test("the welcome page, with no bots yet, keeps its Settings link out from under the buttons", async () => {
    for (const width of widths) {
      const page = await open(`${empty}/`, width, 700);
      assert.equal(await page.locator("#welcome").isVisible(), true, "the welcome page is what loaded");
      await clear(page, `the welcome page at ${width}px`);
      await page.context().close();
    }
  });

  test("the page that loads without a session (a first run shows the password form) keeps clear of the buttons", async () => {
    for (const width of widths) {
      const page = await open(`${signIn}/login`, width, 700);
      assert.equal((await page.locator("form:visible").count()) > 0, true, "a form is showing");
      await clear(page, `the sign-in page at ${width}px`);
      await page.context().close();
    }
  });

  test("the chat keeps clear of the buttons with the bot panel open, collapsed and as a drawer, and never scrolls sideways", async () => {
    for (const width of widths) {
      const page = await open(`${busy}/?bot=${botId}`, width, 700);
      assert.equal(await page.locator("#chat-name").textContent(), "W".repeat(79), "the bot is open");
      await clear(page, `the chat at ${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `the chat at ${width}px scrolls sideways`);
      await page.locator("#panel-toggle").click();
      await clear(page, `the chat at ${width}px with the panel toggled`);
      await page.context().close();
    }
  });

  test("the bot list drawer, the new bot dialog and the other chat dialogs stay clear at the window's smallest height", async () => {
    for (const width of widths) {
      const page = await open(`${busy}/?bot=${botId}`, width, 500);
      if (width < 720) {
        await page.locator("#open-nav").click();
        await clear(page, `the bot list drawer at ${width}px`, "#sidebar");
      }
      await page.locator("#new").click();
      await page.locator("#bot-dialog[open]").waitFor();
      await clear(page, `the new bot dialog at ${width}px`, "#bot-dialog");
      await closeDialog(page, "bot-dialog");
      for (const id of ["palette", "activity", "ask"]) {
        await page.evaluate((id) => (document.getElementById(id) as HTMLDialogElement).showModal(), id);
        await clear(page, `the ${id} dialog at ${width}px`, `#${id}`);
        await closeDialog(page, id);
      }
      await page.context().close();
    }
  });

  test("settings keeps clear of the buttons, in its list drawer, its add provider dialog and its unsaved changes banner", async () => {
    for (const width of widths) {
      const page = await open(`${busy}/settings#/settings/providers`, width, 500);
      await clear(page, `settings at ${width}px`);
      if (width < 720) {
        await page.locator("#open-nav").click();
        await clear(page, `the settings list drawer at ${width}px`, "#side");
        await page.keyboard.press("Escape");
      }
      await page.locator("#provider-add-open").click();
      await page.locator("#add-provider[open]").waitFor();
      await clear(page, `the add provider dialog at ${width}px`, "#add-provider");
      await closeDialog(page, "add-provider");
      await page.evaluate(() => {
        document.getElementById("leave")!.hidden = false;
        document.getElementById("leave-text")!.textContent = "You have unsaved changes to this section.";
        document.body.style.minHeight = "4000px";
        document.getElementById("pane")!.style.minHeight = "4000px"; // tall enough that the sticky banner sticks, as it does over a long section
        for (const el of [document.scrollingElement, document.getElementById("pane")]) if (el) el.scrollTop = 600;
      });
      await clear(page, `the unsaved changes banner at ${width}px`, "#leave");
      await page.context().close();
    }
  });
});
