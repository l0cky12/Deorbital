import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserMissing, launchChromium } from "./browser.ts";
import { CLIENT_ID, startOAuthFixture } from "./fixtures/mcp-oauth-server.ts";

// Connect against the real app process and a real browser (#411): the sign-in page opens in another tab, this page waits, and
// the owner's own client signs in end to end. The remote MCP server and its authorization server are a fixture on loopback;
// its token endpoint stands in for Google's.

async function startApp(dir: string): Promise<{ child: ChildProcess; base: string }> {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: dir, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0", DEORBITAL_ALLOW_PRIVATE_NETWORKS: "1", DEORBITAL_GOOGLE_CLIENT_ID: "", DEORBITAL_GOOGLE_CLIENT_SECRET: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stderr!.on("data", (d) => (out += d));
  const base = await new Promise<string>((resolve, reject) => {
    child.stdout!.on("data", (d) => {
      out += d;
      const m = /running at (http:\/\/[^\s]+)/.exec(out);
      if (m) resolve(m[1]!.replace(/\/$/, ""));
    });
    child.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
  });
  (child as ChildProcess & { log: () => string }).log = () => out;
  return { child, base };
}

test("in a browser: Add custom signs in to a server with the owner's own client, and the Marketplace waits for the other tab", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-connect-e2e-"));
  const oauth = await startOAuthFixture();
  const { child, base } = await startApp(dir);
  const browser = await launchChromium();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(base + "/marketplace");
    await page.locator(".item").first().waitFor();

    await page.locator("#add-custom").click();
    await page.locator("#c-name").fill("fixture");
    await page.locator("#c-url").fill(oauth.url);
    await page.locator("#c-client").fill(CLIENT_ID);
    const opened = ctx.waitForEvent("page");
    await page.locator("#custom-add").click();
    const tab = await opened;
    await page.locator(".waiting").waitFor({ timeout: 10_000 });
    assert.match(page.url(), /\/marketplace#\/apps\/custom-/, "the page stayed in the Marketplace");

    await tab.waitForURL(/\/marketplace(\?back=1)?$/, { timeout: 15_000 });
    await page.locator(".state.ok").waitFor({ timeout: 15_000 });
    assert.equal(await page.locator(".state.ok").textContent(), "Connected");
    assert.match((await page.locator("#d-status").textContent())!, /Signed in/);

    const exchange = oauth.seen.find((r) => r.path === "/token")!;
    assert.deepEqual([exchange.form!.grant_type, exchange.form!.client_id, exchange.form!.resource], ["authorization_code", CLIENT_ID, oauth.url]);
    assert.match(exchange.form!.redirect_uri!, new RegExp(`^${base.replace(/[.]/g, "\\.")}/api/mcp/sign-in/callback$`));
    assert.ok(exchange.form!.code_verifier, "PKCE");
    assert.ok(oauth.seen.some((r) => r.rpc === "tools/list" && r.authorization?.startsWith("Bearer FIXTURE-ACCESS-")), "the tools are listed with the new token");
    assert.deepEqual(errors, []);
    const log = (child as ChildProcess & { log: () => string }).log();
    assert.ok(!/FIXTURE-(ACCESS|REFRESH)|fixture-code/.test(log), "the app logged no token or code");
  } finally {
    await browser.close();
    child.kill();
    await oauth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in a browser: Settings' Connect opens the sign-in page in another tab and waits, and a server with no client says so and takes the owner's own", { skip: browserMissing(), timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-connect-e2e-"));
  const oauth = await startOAuthFixture();
  const { child, base } = await startApp(dir);
  const browser = await launchChromium();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 } });
    const added = await ctx.request.post(base + "/api/mcp-servers", { data: { name: "fixture", url: oauth.url } });
    assert.equal((await added.json()).state, "needs-sign-in");
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(base + "/settings#/settings/servers");
    const row = page.locator("#srv-list li", { hasText: "fixture" });
    await row.waitFor();

    await row.getByRole("button", { name: "Connect" }).click();
    await row.getByText("Sign-in did not finish:").waitFor({ timeout: 10_000 });
    assert.equal(await row.getByRole("button", { name: "Retry" }).isDisabled(), false, "a failed start leaves the button usable");
    await row.locator(".client-id input").fill(CLIENT_ID);

    const opened = ctx.waitForEvent("page");
    await row.getByRole("button", { name: "Retry" }).click();
    const tab = await opened;
    await row.getByText("Waiting for sign-in…").first().waitFor({ timeout: 10_000 });
    await tab.waitForURL(/\/settings(\?back=1)?#\/settings\/servers$/, { timeout: 15_000 });
    await row.locator(".badge", { hasText: "Connected" }).waitFor({ timeout: 15_000 });
    assert.match(page.url(), /\/settings#\/settings\/servers$/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    child.kill();
    await oauth.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
