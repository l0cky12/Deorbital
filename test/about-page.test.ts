import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { about, type InstallFacts } from "../src/web/about.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import { browserMissing, launchChromium } from "./browser.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

// Settings > About in a real browser: the project link, and the uninstall plan the server builds, shown and copied as it is.

let tmp: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-about-page-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

async function app(facts: InstallFacts) {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const server: Server = createWebServer({ owner: LOCAL_OWNER, assets: loadAssets(), allowedHosts: ["127.0.0.1"], auth: noSignIn(db), about: () => about("0.3.1", facts), settings: { listProviders: () => [], getFallback: () => ({ provider: null, model: null }) } } as unknown as WebDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function open(base: string, width: number, fn: (page: import("playwright").Page) => Promise<void>) {
  const browser = await launchChromium();
  try {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
    const page = await context.newPage();
    await page.goto(`${base}/settings#/settings/about`);
    await fn(page);
  } finally {
    await browser.close();
  }
}

const service = { name: "deorbital.service", user: false, file: "/etc/systemd/system/deorbital.service" };

test("About shows the version, links to the project, and copies the plan for the data choice", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const facts: InstallFacts = { root: "/opt/Deorbital", dataDir: "/opt/Deorbital/data", home: "/home/me", dataHome: "/home/me/.local/share", configHome: "/home/me/.config", homeExists: true, user: "deorbital", service, desktop: false, dataEntries: ["app.db"], writable: () => true, container: false, keptTaken: false, pid: 999_999_999, strays: [], oldData: null, dataMount: false, innerMounts: [], checkout: true };
  const base = await app(facts);
  await open(base, 1000, async (page) => {
    await page.locator("#rm-command").waitFor();
    assert.equal(await page.locator("#update-version").innerText(), "Version 0.3.1", "the version shows without the update check");
    assert.equal(await page.locator("#update-check").isVisible(), false, "no Check button on a server that cannot check");
    const repo = page.getByRole("link", { name: /Source code on GitHub/ });
    assert.equal(await repo.getAttribute("href"), "https://github.com/l0cky12/Deorbital");
    assert.equal(await repo.getAttribute("target"), "_blank");
    assert.equal(await page.locator("#about-repo-url").innerText(), "https://github.com/l0cky12/Deorbital", "a plain address for the desktop app, which opens no outside links");
    assert.equal(await page.title(), "About · Settings · Deorbital");

    const keep = about("0.3.1", facts).keep;
    assert.match(await page.locator("#rm-steps li").first().innerText(), /^Stop deorbital\.service/, "the command stops the service itself");
    assert.deepEqual(await page.locator("#rm-steps li").allInnerTexts(), keep.steps.map((s) => (s.path ? `${s.say} ${s.path}` : s.say)));
    assert.equal(await page.locator("#rm-warn").isVisible(), false);
    assert.match(await page.locator("#rm-data-help").innerText(), /in \/opt\/Deorbital\/data\./);
    assert.match(await page.locator(".card-note", { hasText: "Nothing is removed" }).innerText(), /as a user who may use sudo \(the files belong to deorbital\),/, "a system service is stopped with sudo");

    assert.equal(await page.locator("#rm-command").innerText(), keep.command, "the shown command is the command, line for line, so selecting it copies the same");
    await page.getByRole("button", { name: "Copy command" }).click();
    await page.getByText("Copied the Keep it command. Paste it into a terminal on the machine that runs Deorbital.").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), keep.command, "the clipboard has the command exactly");

    await page.getByText("Delete it", { exact: true }).click();
    assert.equal(await page.locator("#rm-warn").isVisible(), true, "deleting the data warns first");
    assert.match(await page.locator("#rm-warn").innerText(), /choose Keep it instead/);
    assert.match(await page.locator("#rm-steps").innerText(), /Delete the app folder and your data inside it/);
    await page.getByRole("button", { name: "Copy command" }).click();
    await page.getByText("Copied the Delete it command. It deletes your data too.").waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), about("0.3.1", facts).wipe.command);
  });
});

test("Copy writes the chosen command at once, then names it even when the choice changes while it checks the plan is current", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const base = await app({ root: "/opt/Deorbital", dataDir: "/var/lib/deorbital", home: "/home/me", dataHome: "/home/me/.local/share", configHome: "/home/me/.config", homeExists: true, user: "me", service, desktop: false, dataEntries: ["app.db"], writable: () => true, container: false, keptTaken: false, pid: 999_999_999, strays: [], oldData: null, dataMount: false, innerMounts: [], checkout: true });
  await open(base, 1000, async (page) => {
    await page.locator("#rm-command").waitFor();
    await page.evaluate(() => navigator.clipboard.writeText("before"));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    await page.route("**/api/about", async (route) => { await held; await route.continue(); });
    await page.getByRole("button", { name: "Copy command" }).click(); // for Keep
    await page.getByText("Delete it", { exact: true }).click();
    assert.equal(await page.locator("#rm-copy").isDisabled(), true, "no second copy while the first one checks");
    release();
    await page.getByText("Copied the Keep it command.", { exact: false }).waitFor();
    const keep = about("0.3.1", { root: "/opt/Deorbital", dataDir: "/var/lib/deorbital", home: "/home/me", dataHome: "/home/me/.local/share", configHome: "/home/me/.config", homeExists: true, user: "me", service, desktop: false, dataEntries: ["app.db"], writable: () => true, container: false, keptTaken: false, pid: 999_999_999, strays: [], oldData: null, dataMount: false, innerMounts: [], checkout: true }).keep.command;
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), keep, "the clipboard holds the command the click was for");
    assert.equal(await page.locator("#rm-copy").isDisabled(), false);
  });
});

test("when the plan stops applying between page load and Copy, the page says not to run what was copied", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const base = await app({ root: "/opt/Deorbital", dataDir: "/var/lib/deorbital", home: "/home/me", dataHome: "/home/me/.local/share", configHome: "/home/me/.config", homeExists: true, user: "me", service, desktop: false, dataEntries: ["app.db"], writable: () => true, container: false, keptTaken: false, pid: 999_999_999, strays: [], oldData: null, dataMount: false, innerMounts: [], checkout: true });
  await open(base, 1000, async (page) => {
    await page.locator("#rm-command").waitFor();
    await page.route("**/api/about", async (route) => {
      const info = await (await route.fetch()).json();
      info.keep = { steps: [], command: null, refused: "Something changed.", sudo: false };
      await route.fulfill({ json: info });
    });
    await page.getByRole("button", { name: "Copy command" }).click();
    await page.getByText("this plan no longer applies. Do not run the command you copied.", { exact: false }).waitFor();
    assert.equal(await page.locator("#rm-refused").innerText(), "Something changed.");
    await page.getByText("Delete it", { exact: true }).click();
    await page.locator("#rm-steps", { hasText: "Delete your data folder" }).waitFor(); // the Delete plan is on screen
    assert.match(await page.locator("#rm-status").innerText(), /no longer applies/, "it stays through a switch");
    await page.getByRole("link", { name: "Appearance" }).click();
    const refreshed = page.waitForResponse("**/api/about");
    await page.getByRole("link", { name: "About" }).click();
    await refreshed;
    await page.locator("#rm-steps", { hasText: "Delete your data folder" }).waitFor();
    assert.match(await page.locator("#rm-status").innerText(), /no longer applies/, "and through leaving About and coming back, which refreshes the plan");
    await page.unroute("**/api/about");
    await page.route("**/api/about", (route) => route.abort()); // a refresh that fails on the way back in keeps the clipboard warning
    await page.getByRole("link", { name: "Appearance" }).click();
    const failed = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/api/about"));
    await page.getByRole("link", { name: "About" }).click();
    await failed;
    await page.waitForTimeout(200); // the page handles the failure
    assert.match(await page.locator("#rm-status").innerText(), /no longer applies/);
    assert.doesNotMatch(await page.locator("#rm-status").innerText(), /Could not refresh the plan/);
    await page.unroute("**/api/about");
    await page.getByRole("button", { name: "Copy command" }).click(); // a copy that checks out clears it
    await page.getByText("Copied the Delete it command.", { exact: false }).waitFor();
  });
});

test("when the plan cannot be checked again after Copy, the page says so instead of reporting success", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const base = await app({ root: "/opt/Deorbital", dataDir: "/var/lib/deorbital", home: "/home/me", dataHome: "/home/me/.local/share", configHome: "/home/me/.config", homeExists: true, user: "me", service, desktop: false, dataEntries: ["app.db"], writable: () => true, container: false, keptTaken: false, pid: 999_999_999, strays: [], oldData: null, dataMount: false, innerMounts: [], checkout: true });
  await open(base, 1000, async (page) => {
    await page.locator("#rm-command").waitFor();
    await page.route("**/api/about", (route) => route.abort());
    await page.getByRole("button", { name: "Copy command" }).click();
    await page.getByText("Copied, but the page could not check the command is still current.", { exact: false }).waitFor();
    assert.notEqual(await page.locator("#rm-copy span").innerText(), "Copied");
  });
});

test("the plan is read when About opens, not on every Settings page", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const base = await app({ root: "/opt/Deorbital", dataDir: "/var/lib/deorbital", home: "/home/me", dataHome: "/home/me/.local/share", configHome: "/home/me/.config", homeExists: true, user: "me", service, desktop: false, dataEntries: ["app.db"], writable: () => true, container: false, keptTaken: false, pid: 999_999_999, strays: [], oldData: null, dataMount: false, innerMounts: [], checkout: true });
  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    let asked = 0;
    page.on("request", (r) => { if (r.url().endsWith("/api/about")) asked++; });
    await page.goto(`${base}/settings#/settings/appearance`);
    await page.locator("#look-title").waitFor();
    await page.waitForTimeout(300);
    assert.equal(asked, 0, "Appearance does not read the checkout");
    await page.getByRole("link", { name: "About" }).click();
    await page.locator("#rm-command").waitFor();
    assert.equal(asked, 1);
  } finally {
    await browser.close();
  }
});

test("the warning that the plan could not be checked stays through Keep/Delete switches", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const base = await app({ root: "/opt/Deorbital", dataDir: "/var/lib/deorbital", home: "/home/me", dataHome: "/home/me/.local/share", configHome: "/home/me/.config", homeExists: true, user: "me", service, desktop: false, dataEntries: ["app.db"], writable: () => true, container: false, keptTaken: false, pid: 999_999_999, strays: [], oldData: null, dataMount: false, innerMounts: [], checkout: true });
  await open(base, 1000, async (page) => {
    await page.locator("#rm-command").waitFor();
    await page.route("**/api/about", (route) => route.abort());
    await page.getByRole("button", { name: "Copy command" }).click();
    await page.getByText("Copied, but the page could not check", { exact: false }).waitFor();
    await page.getByText("Delete it", { exact: true }).click();
    await page.getByText("Keep it", { exact: true }).click();
    assert.match(await page.locator("#rm-status").innerText(), /could not check the command is still current/);
  });
});

test("with no service the page says to stop Deorbital first, and a plan that is not safe shows why instead of a command", { skip: browserMissing(), timeout: 60_000 }, async () => {
  // The default ./data, with something already where Keep would move it: Keep is refused, Delete is not.
  const base = await app({ root: "/opt/Deorbital", dataDir: "/opt/Deorbital/data", home: "/home/me", dataHome: "/home/me/.local/share", configHome: "/home/me/.config", homeExists: true, user: "me", service: null, desktop: true, dataEntries: ["app.db", "vault.key", "backups"], writable: () => true, container: false, keptTaken: true, pid: 999_999_999, strays: [], oldData: null, dataMount: false, innerMounts: [], checkout: true });
  await open(base, 390, async (page) => {
    await page.locator("#rm-refused").waitFor();
    assert.match(await page.locator("#rm-refused").innerText(), /\/home\/me\/deorbital-data, and something is already there/, "Keep says why it cannot move the data");
    assert.equal(await page.locator("#rm-steps").isVisible(), false, "a reason is no numbered step");
    assert.equal(await page.locator("#rm-note").isVisible(), false, "and no note about a command that is not there");
    assert.equal(await page.locator("#rm-command").isVisible(), false);
    assert.equal(await page.locator("#rm-copy").isVisible(), false);

    await page.getByText("Delete it", { exact: true }).click();
    assert.match(await page.locator("#rm-steps li").first().innerText(), /^Stop Deorbital: press Ctrl\+C/, "with no service, stopping it is the first step");
    assert.match(await page.locator(".card-note", { hasText: "Nothing is removed" }).innerText(), /signed in as me,/, "no step needs sudo here");
    assert.match(await page.locator("#rm-command").innerText(), /rm -rf '\/opt\/Deorbital'$/);
    assert.match(await page.locator("#rm-warn").innerText(), /copy \/opt\/Deorbital\/data somewhere safe first/, "Keep is refused here, so the warning does not point at it");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no sideways scroll on a phone");
  });
});
