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

// The desktop window has no frame: three buttons float over the page's top-right corner (desktop/src/controls.rs) and the
// shell sets --window-controls on the page to the room they take. This checks the page keeps every control out from under them.

const RUST = readFileSync(join(import.meta.dirname, "..", "desktop", "src", "controls.rs"), "utf8");
const RESERVED = Number(/const RESERVED_WIDTH: u32 = (\d+);/.exec(RUST)?.[1]);
const SCRIPT = /pub fn page_script\(\)[\s\S]*?--window-controls: \{RESERVED_WIDTH\}px/.test(RUST);

test("the shell hands the page the width it reserves, as --window-controls", () => {
  assert.ok(RESERVED >= 104, `the buttons need 3 x 28 + 2 x 6 + an 8px margin, got ${RESERVED}`);
  assert.ok(SCRIPT, "page_script sets --window-controls to RESERVED_WIDTH");
});

describe("the page under the floating window buttons", { skip: browserMissing(), timeout: 240_000 }, () => {
  let tmp = "";
  let app: ChildProcess;
  let browser: Browser;
  let base = "";
  let botId = "";

  before(async () => {
    tmp = mkdtempSync(join(tmpdir(), "deorbital-window-controls-"));
    const db = openDb(join(tmp, "app.db"));
    const providerId = createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "alpha", kind: "openrouter", apiKey: "alpha" }).id;
    db.close();
    app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
      env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", PORT: "0", DEORBITAL_NO_SIGN_IN: "1" },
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
    const long = "W".repeat(79);
    const res = await fetch(`${base}/api/bots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: long, instructions: "Help.", providerId, model: "stepfun/step-5", tools: [], skills: [] }),
    });
    const made = (await res.json()) as { id: string };
    assert.equal(res.status, 201, JSON.stringify(made));
    botId = made.id;
    browser = await launchChromium();
  });

  after(async () => {
    await browser?.close();
    app?.kill();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  const pages = ["/", "/?bot=BOT", "/settings", "/settings#/settings/providers", "/login"];
  const widths = [400, 719, 720, 999, 1000, 1023, 1280, 2560];

  const under = (page: Page) =>
    page.evaluate((reserved) => {
      const found: string[] = [];
      for (const el of document.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, summary, [role='button'], [tabindex]:not([tabindex='-1'])")) {
        if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right > innerWidth - reserved && r.left < innerWidth && r.bottom > 0 && r.top < 44) {
          found.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""} at ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
      }
      return found;
    }, RESERVED);

  for (const path of pages) {
    test(`${path} keeps every control out from under the buttons at ${widths.join(", ")} px wide`, async () => {
      for (const width of widths) {
        const context = await browser.newContext({ viewport: { width, height: 700 } });
        await context.addInitScript(`(() => { const s = new CSSStyleSheet(); s.replaceSync(":root { --window-controls: ${RESERVED}px; }"); document.adoptedStyleSheets = [...document.adoptedStyleSheets, s]; })();`);
        const page = await context.newPage();
        await page.goto(base + path.replace("BOT", botId));
        await page.waitForLoadState("networkidle");
        await page.evaluate(() => document.fonts.ready);
        assert.deepEqual(await under(page), [], `${path} at ${width}px has controls under the window buttons`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${path} at ${width}px scrolls sideways`);
        if (path.includes("bot=")) {
          await page.locator("#panel-toggle").click();
          await page.waitForTimeout(350);
          assert.deepEqual(await under(page), [], `${path} at ${width}px, with the panel toggled, has controls under the window buttons`);
        }
        await context.close();
      }
    });
  }
});
