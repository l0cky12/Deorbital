import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserMissing, launchChromium } from "./browser.ts";

// Settings > Fallback model and MCP servers, in the headless Chromium that test/browser.ts launches, with OpenRouter stubbed
// on a local port: a fallback is set, changed and turned off, and a server goes from the empty list to a row and out again.

const KEY = "sk-or-v1-FALLBACK-TEST-KEY-0123456789abcdef";
const STEP = "stepfun/step-5";

test("the Fallback page sets and turns off a fallback, and the MCP page goes from empty to a row and back", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-fallback-page-"));
  const stub: Server = createServer((req, res) => {
    if (req.url === "/key") res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { label: "ok" } }));
    else if (req.url === "/models") res.writeHead(200, { "Content-Type": "application/json" }).end(readFileSync(join(import.meta.dirname, "fixtures", "openrouter-models.json"), "utf8"));
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_ALLOW_PRIVATE_NETWORKS: "1", DEORBITAL_OPENROUTER_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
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
    const call = (method: string, path: string, body?: unknown) =>
      fetch(base + path, { method, headers: { "Content-Type": "application/json", Origin: base }, body: body === undefined ? undefined : JSON.stringify(body) });
    const created = await call("POST", "/api/providers", { name: "main", kind: "openrouter", apiKey: KEY });
    const text = await created.text();
    assert.equal(created.status, 201, text);
    const { id } = JSON.parse(text) as { id: string };
    assert.equal((await call("PUT", `/api/providers/${id}/default-model`, { model: STEP })).status, 200);

    const browser = await launchChromium();
    try {
      const page = await (await browser.newContext({ viewport: { width: 1000, height: 800 } })).newPage();
      const noSideScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

      // Fallback: none is set, so the card shows one muted line and no Turn off button.
      await page.goto(`${base}/settings#/settings/fallback`);
      const current = page.locator("#fallback-current");
      await current.getByText("No fallback is set.").waitFor();
      assert.equal(await page.locator("#fallback-off").isVisible(), false);
      assert.equal(await current.locator(".mark").count(), 0);

      // The model starts on the provider's default, and Save is the one primary on the card.
      await page.locator("#fallback-model").waitFor();
      assert.equal(await page.locator("#fallback-model").inputValue(), STEP);
      assert.equal(await page.locator("#fallback-form .primary").count(), 1);
      await page.locator("#fallback-save").click();
      await page.locator("#fallback-status", { hasText: "Fallback saved." }).waitFor();
      assert.equal(await current.locator(".prov-name").innerText(), "main");
      assert.equal(await current.locator("code").innerText(), STEP);
      assert.equal(await current.locator(".mark").count(), 1, "the provider's mark is on the row");
      assert.equal(await page.locator("#fallback-off").isVisible(), true);
      assert.equal((await (await fetch(`${base}/api/fallback`)).json() as { fallback: { model: string } }).fallback.model, STEP);

      // Turn off: the row goes back to the muted line, and the page and the server agree.
      await page.locator("#fallback-off").click();
      await page.locator("#fallback-status", { hasText: "Turned off." }).waitFor();
      await current.getByText("No fallback is set.").waitFor();
      assert.equal(await page.locator("#fallback-off").isVisible(), false);
      assert.deepEqual(await (await fetch(`${base}/api/fallback`)).json(), { fallback: null });

      // Under 720px the card keeps the page from scrolling sideways and Save is 44px tall.
      await page.setViewportSize({ width: 390, height: 800 });
      await page.locator("#fallback-model").selectOption({ index: 1 });
      assert.equal(await noSideScroll(), true);
      assert.ok((await page.locator("#fallback-save").boundingBox())!.height >= 44 - 0.5);

      // MCP servers: the empty list points at the add form, then a row appears and Delete takes it away.
      await page.setViewportSize({ width: 1000, height: 800 });
      await page.goto(`${base}/settings#/settings/servers`);
      await page.locator("#srv-list").getByText("No server yet.").waitFor();
      assert.equal(await page.locator("#srv-add").isDisabled(), true, "Add server is quiet until the form is touched");
      await page.locator("#srv-name").fill("notes");
      await page.locator("#srv-url").fill("http://127.0.0.1:1/mcp");
      await page.locator("#srv-add").click();
      await page.locator("#srv-form-status", { hasText: "Added notes." }).waitFor();
      const row = page.locator("#srv-list > li", { hasText: "notes" });
      await row.waitFor();
      assert.equal(await page.locator("#srv-list").getByText("No server yet.").count(), 0);
      assert.equal(await row.locator(".badge").count(), 1);
      assert.deepEqual(await row.locator(".row-actions button").allInnerTexts(), ["Connect", "Delete"]);

      await page.setViewportSize({ width: 390, height: 800 });
      assert.equal(await noSideScroll(), true);
      for (const button of await row.locator(".row-actions button").all()) assert.ok((await button.boundingBox())!.height >= 44 - 0.5, "row actions are 44px under 720px");

      await row.locator(".danger").click();
      await row.locator(".danger", { hasText: "Click again to delete" }).click();
      await page.locator("#srv-status", { hasText: "Deleted notes." }).waitFor();
      await page.locator("#srv-list").getByText("No server yet.").waitFor();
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
