import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startHttpFixture } from "./fixtures/mcp-http-server.ts";

// An open Settings tab reads the MCP servers again when the person comes back to it (#312), without wiping a typed client
// id or a Delete waiting for its second click. Uses the headless browser from the verify-deorbital cache, as
// touch-targets.test.ts does, and skips without it. Headless Chromium never hides a page, so the test hides and shows it.

const TOOLS = join(homedir(), ".cache", "verify-deorbital", "tools", "node_modules", "playwright-core", "index.mjs");
const SHELLS = join(homedir(), ".cache", "ms-playwright");
const shell = existsSync(SHELLS)
  ? readdirSync(SHELLS).filter((d) => d.startsWith("chromium_headless_shell-")).sort().map((d) => join(SHELLS, d, "chrome-headless-shell-linux64", "chrome-headless-shell")).filter(existsSync).at(-1)
  : undefined;

test("Settings reads the servers again when the tab comes back or the section opens, and keeps what the person is doing", { skip: !existsSync(TOOLS) || !shell, timeout: 120_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-srv-refresh-"));
  const remote = await startHttpFixture();
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_ALLOW_PRIVATE_NETWORKS: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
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
    // What another tab does: the API, behind this page's back.
    const elsewhere = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, { method, headers: { "content-type": "application/json", origin: base }, body: body === undefined ? undefined : JSON.stringify(body) });
      assert.ok(res.ok, `${method} ${path}: HTTP ${res.status}`);
      return res.json() as Promise<{ id: string }>;
    };

    const { chromium } = (await import(TOOLS)) as { chromium: { launch(o: object): Promise<any> } };
    const browser = await chromium.launch({ executablePath: shell });
    try {
      const page = await (await browser.newContext()).newPage();
      const list = page.locator("#srv-list");
      const comeBack = () =>
        page.evaluate(() => {
          for (const state of ["hidden", "visible"]) {
            Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
            document.dispatchEvent(new Event("visibilitychange"));
          }
        });

      // The page opens just after a sign-in to `down` that its server still refuses.
      await elsewhere("POST", "/api/mcp-servers", { name: "down", url: "http://127.0.0.1:1/mcp" });
      await page.route("**/api/mcp/sign-in/result", (route: any) => route.fulfill({ contentType: "application/json", body: JSON.stringify({ result: { ok: true, message: "Signed in.", serverUrl: "http://127.0.0.1:1/mcp" } }) }), { times: 1 });
      await page.goto(`${base}/settings#/settings/servers`);
      await list.getByText(/^Signed in, but the server still says/).waitFor();

      const notes = await elsewhere("POST", "/api/mcp-servers", { name: "notes", url: remote.url });
      await page.waitForTimeout(300);
      assert.equal(await list.getByText("notes", { exact: true }).count(), 0, "nothing reads the list while the person stays on it");
      await comeBack();
      await list.getByText("notes", { exact: true }).waitFor();
      assert.equal(await list.getByText(/^Signed in/).count(), 0, "the sign-in note was for then; the fresh state says what it is now");

      // A server that needs a typed client id: the box the person types in must survive the next read.
      await page.route("**/api/mcp/sign-in", (route: any) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "a client id is needed", code: "client-id-needed" }) }));
      await list.getByRole("button", { name: "Connect", exact: true }).click();
      const box = list.getByLabel("Client id");
      await box.fill("typed-client-id");
      await page.locator("#srv-title").focus();

      await elsewhere("POST", "/api/mcp-servers", { name: "third", url: "http://127.0.0.1:2/mcp" });
      await comeBack();
      await list.getByText("third", { exact: true }).waitFor();
      assert.equal(await box.inputValue(), "typed-client-id", "a read keeps the typed client id");

      // While a Delete waits for its second click, coming back changes nothing under the person's pointer.
      const del = list.locator("li", { hasText: "notes" }).getByRole("button", { name: "Delete" });
      await del.click();
      await elsewhere("DELETE", `/api/mcp-servers/${notes.id}`);
      await comeBack();
      await page.waitForTimeout(300);
      assert.equal(await list.getByRole("button", { name: "Click again to delete" }).count(), 1, "the armed Delete is still there");

      // Opening the section again is a real navigation, and it reads the list.
      await page.waitForTimeout(4200); // the armed Delete runs out
      await page.goto(`${base}/settings#/settings/about`);
      await page.goto(`${base}/settings#/settings/servers`);
      await list.getByText("notes", { exact: true }).waitFor({ state: "detached" });
      assert.equal(await list.getByText("third", { exact: true }).count(), 1);
    } finally {
      await browser.close();
    }
  } finally {
    app.kill("SIGKILL");
    await remote.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
