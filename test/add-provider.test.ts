import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Settings > Providers has an Add provider button that opens a dialog and posts to /api/providers (#176). The page runs in the
// headless browser from the verify-deorbital cache, as touch-targets.test.ts does, and skips without it. OpenRouter is a stub
// on a local port, and the keys are made up.

const TOOLS = join(homedir(), ".cache", "verify-deorbital", "tools", "node_modules", "playwright-core", "index.mjs");
const SHELLS = join(homedir(), ".cache", "ms-playwright");
const shell = existsSync(SHELLS)
  ? readdirSync(SHELLS).filter((d) => d.startsWith("chromium_headless_shell-")).sort().map((d) => join(SHELLS, d, "chrome-headless-shell-linux64", "chrome-headless-shell")).filter(existsSync).at(-1)
  : undefined;

const GOOD_KEY = "sk-or-v1-GOOD-KEY-MARKER-0123456789abcdef";
const BAD_KEY = "sk-or-v1-BAD-KEY-MARKER-fedcba9876543210";

test("Add provider opens a dialog, shows key and name errors at their fields, and adds a provider that is on and default only when first", { skip: !existsSync(TOOLS) || !shell, timeout: 120_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-add-provider-"));
  const keysChecked: (string | undefined)[] = [];
  const stub: Server = createServer((req, res) => {
    if (req.url === "/key") {
      keysChecked.push(req.headers.authorization);
      const ok = req.headers.authorization === `Bearer ${GOOD_KEY}`;
      res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" }).end(JSON.stringify(ok ? { data: { label: "ok" } } : { error: { message: "User not found.", code: 401 } }));
    } else if (req.url === "/models") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(readFileSync(join(import.meta.dirname, "fixtures", "openrouter-models.json"), "utf8"));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_OPENROUTER_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const base = await new Promise<string>((resolve, reject) => {
      let out = "";
      app.stdout!.on("data", (d) => {
        out += d;
        const m = /running at (http:\/\/[^\s]+)/.exec(out);
        if (m) resolve(m[1]!);
      });
      app.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
    });
    const stored = async () => (await (await fetch(`${base}/api/providers`)).text());

    const { chromium } = (await import(TOOLS)) as { chromium: { launch(o: object): Promise<any> } };
    const browser = await chromium.launch({ executablePath: shell });
    try {
      const page = await (await browser.newContext({ viewport: { width: 1000, height: 800 } })).newPage();
      await page.goto(`${base}/settings#/settings/providers`);
      const open = page.locator("#provider-add-open");
      const dialog = page.locator("#add-provider");
      const name = page.locator("#provider-name");
      const key = page.locator("#provider-key");
      const kind = page.locator("#provider-kind");
      const submit = page.locator("#provider-submit");
      const on = page.locator('ul[aria-labelledby="group-On"] .prov-row');

      await page.getByText("No providers yet.").waitFor();
      const [search, button] = await Promise.all([page.locator("#provider-search").boundingBox(), open.boundingBox()]);
      assert.ok(button!.x >= search!.x + search!.width, "the button is to the right of the search field");
      assert.ok(Math.abs(button!.y + button!.height / 2 - (search!.y + search!.height / 2)) < 2, "and on its line");

      await open.click();
      assert.equal(await dialog.evaluate((d: HTMLDialogElement) => d.open), true);
      assert.deepEqual(await kind.locator("option").allTextContents(), ["OpenRouter (API key)", "Claude CLI", "Codex CLI"]);
      assert.equal(await key.isVisible(), true, "OpenRouter asks for a key");
      await kind.selectOption("claude_cli");
      assert.equal(await key.isVisible(), false, "the other kinds do not");
      await kind.selectOption("openrouter");

      // A key OpenRouter refuses is shown at the key field, nothing is saved, and the dialog stays open.
      await name.fill("main");
      await key.fill(BAD_KEY);
      await submit.click();
      await page.locator("#provider-key-error").waitFor();
      assert.match(await page.locator("#provider-key-error").innerText(), /did not accept this key/);
      assert.equal(await page.locator("#provider-name-error").count(), 0);
      assert.equal(await dialog.evaluate((d: HTMLDialogElement) => d.open), true);
      assert.deepEqual(JSON.parse(await stored()), []);

      // The right key adds it: the dialog closes, the provider is in the On group and is the default, being the first.
      await key.fill(GOOD_KEY);
      assert.equal(await page.locator("#provider-key-error").count(), 0, "typing a new key clears the error");
      await submit.click();
      await on.getByText("main").waitFor();
      assert.equal(await dialog.evaluate((d: HTMLDialogElement) => d.open), false);
      assert.equal(await on.count(), 1);
      assert.equal(await on.first().locator(".badge").innerText(), "Default");
      assert.deepEqual(keysChecked, [`Bearer ${BAD_KEY}`, `Bearer ${GOOD_KEY}`]);
      assert.ok(!(await stored()).includes(GOOD_KEY), "the key is not sent back");
      assert.ok(!(await page.content()).includes(GOOD_KEY), "and is not left on the page");

      // The dialog opens empty, so the key is not kept.
      await open.click();
      assert.equal(await key.inputValue(), "");
      assert.equal(await name.inputValue(), "");

      // A name already in use is shown at the name field.
      await name.fill("main");
      await kind.selectOption("claude_cli");
      await submit.click();
      await page.locator("#provider-name-error").waitFor();
      assert.match(await page.locator("#provider-name-error").innerText(), /already have a provider named "main"/);
      assert.equal(await page.locator("#provider-key-error").count(), 0);

      // A second provider is turned on and is not the default.
      await name.fill("claude");
      await submit.click();
      await on.getByText("claude").waitFor();
      assert.equal(await dialog.evaluate((d: HTMLDialogElement) => d.open), false);
      assert.equal(await on.count(), 2);
      assert.equal(await page.locator('ul[aria-labelledby="group-On"] .badge').count(), 1, "only the first provider is the default");
      assert.equal(await page.locator("#group-Off").count(), 0, "nothing was added turned off");
    } finally {
      await browser.close();
    }
  } finally {
    app.kill("SIGKILL");
    stub.closeAllConnections();
    await new Promise((r) => stub.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});
