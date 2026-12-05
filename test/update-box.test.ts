import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { Page } from "playwright";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import type { Journal } from "../src/updates/journal.ts";
import { fetchLatestRelease, RELEASES_PAGE } from "../src/updates/updates.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import { createUpdatesApi } from "../src/web/updates.ts";
import { browserMissing, launchChromium } from "./browser.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

// The version box on Settings > About (it began in the sidebar, #403), in a real browser: the page reads the update status and the journal from a
// real web server whose release source is a stub and whose update run is a fake the test steps through.

let tmp: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-update-box-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

const listen = async (server: Server): Promise<string> => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const journal = (over: Partial<Journal> = {}): Journal => ({
  tag: "v0.2.0", fromVersion: "0.1.0", toVersion: "0.2.0", from: "a".repeat(40), to: "b".repeat(40), startedAt: Date.now(), finishedAt: null, restartedAt: null,
  outcome: "running", step: "install", failedStep: null, message: null, dbSnapshot: null, rolledBack: false, log: [], notices: [],
  steps: [["record", "done"], ["fetch", "done"], ["install", "running"], ["switch", "pending"], ["typecheck", "pending"], ["desktop", "pending"], ["backup", "pending"], ["restart", "pending"], ["confirm", "pending"]]
    .map(([id, state]) => ({ id: id!, label: { record: "Record the current version", fetch: "Fetch the release", install: "Install dependencies", switch: "Switch to the new version", typecheck: "Check the code", desktop: "Rebuild the desktop app", backup: "Back up the database", restart: "Restart", confirm: "Confirm the new version is healthy" }[id!]!, state: state as Journal["steps"][number]["state"] })),
  ...over,
});

/** The real Settings page served by the real web server, with `current` as the running version and `release` as what the source says. */
async function app({ current = "0.1.0", release = { tag_name: "v0.1.0" } as Record<string, unknown>, run = null as Journal | null } = {}) {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const state = { release, run, started: [] as string[], asked: 0 };
  const source = createServer((req, res) => {
    req.resume();
    state.asked++;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(state.release));
  });
  const sourceUrl = `${await listen(source)}/releases/latest`;
  const updates = createUpdatesApi({
    current,
    latest: () => fetchLatestRelease(sourceUrl),
    onError: () => {},
    forceGapMs: 0,
    start: async (tag) => {
      state.started.push(tag);
      return { finished: new Promise<void>(() => {}) };
    },
    progress: () => state.run,
  });
  const base = await listen(createWebServer({ owner: LOCAL_OWNER, assets: loadAssets(), allowedHosts: ["127.0.0.1"], auth: noSignIn(db), updates, settings: { listProviders: () => [], getFallback: () => ({ provider: null, model: null }) } } as unknown as WebDeps));
  return { base, state };
}

async function open(base: string, fn: (page: Page) => Promise<void>) {
  const browser = await launchChromium();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1000, height: 900 } })).newPage();
    await page.goto(`${base}/settings#/settings/about`);
    await fn(page);
  } finally {
    await browser.close();
  }
}

const text = (page: Page, id: string) => page.locator(`#${id}`).innerText();

test("with no update the box shows the version, the last-checked time and a Check button that asks the source again", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const { base, state } = await app();
  await open(base, async (page) => {
    await page.locator("#update-check").waitFor(); // shown once the status has loaded
    assert.equal(await text(page, "update-version"), "Version 0.1.0");
    assert.match(await text(page, "update-checked"), /^Checked .+\d/);
    assert.equal(await page.locator("#about-badge").isVisible(), false, "no Update badge in the nav");
    await page.getByText(/^Could not load the uninstall command: not found\./).waitFor(); // this server has no /api/about
    assert.equal(await page.locator("#rm-note").isVisible(), false, "no note about a command that never came");
    assert.equal(await page.locator("#rm-steps").isVisible(), false);
    assert.equal(await page.locator("#update").isVisible(), false);
    assert.equal(await page.locator("#update-apply").isVisible(), false);
    assert.equal(await page.locator("#update-steps").isVisible(), false);
    const before = state.asked;

    state.release = { tag_name: "v0.2.0", html_url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0", body: '<img src=x onerror="window.pwned=1">\n- search is faster\n- one-click updates' };
    await page.locator("#update-check").click();
    await page.locator("#update").waitFor();
    assert.equal(state.asked, before + 1, "Check forced a fresh ask, though the cache window is hours");
    assert.equal(await text(page, "update-text"), "New version available: 0.2.0");
    assert.equal(await text(page, "update"), "Release page");
    assert.equal(await page.locator("#about-badge").isVisible(), true, "the nav's About row says there is one");
    assert.equal(await page.getByRole("link", { name: "About, update available" }).count(), 1, "and its name says so to a screen reader");
    assert.equal(await page.locator("#update-apply").innerText(), "Update to 0.2.0");

    await page.locator("#update-notes-box summary").click();
    assert.match(await text(page, "update-notes"), /^<img src=x onerror="window\.pwned=1">\n- search is faster\n- one-click updates$/, "the notes are text");
    assert.equal(await page.locator("#update-notes img").count(), 0, "never HTML");
    assert.equal(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned), undefined);
  });
});

test("a check that finds nothing says the newest version runs, and one with no answer says so", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const { base, state } = await app();
  await open(base, async (page) => {
    await page.locator("#update-check").click();
    await page.getByText("You run the newest version.").waitFor();
    state.release = { message: "Not Found" }; // no tag_name: the source gave nothing usable
    await page.locator("#update-check").click();
    await page.getByText("Could not reach the release source").waitFor();
    assert.match(await text(page, "update-checked"), /The last check failed, at/);
  });
});

test("Update asks twice, starts the version the box showed, and the steps follow the journal", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const { base, state } = await app({ release: { tag_name: "v0.2.0" } });
  await open(base, async (page) => {
    const button = page.locator("#update-apply");
    await button.waitFor();
    await button.click();
    assert.equal(await button.innerText(), "Click again to install and restart");
    assert.deepEqual(state.started, [], "the first click installs nothing");

    state.run = journal();
    await button.click();
    await page.getByText("Updating to 0.2.0…").waitFor();
    assert.deepEqual(state.started, ["v0.2.0"]);
    assert.equal(await button.isDisabled(), true, "no second install while one runs");
    assert.equal(await page.locator("#update-check").isDisabled(), true);
    const states = () => page.locator("#update-steps li").evaluateAll((lis) => lis.map((li) => (li as HTMLElement).dataset.state));
    assert.deepEqual(await states(), ["done", "done", "running", "pending", "pending", "pending", "pending", "pending", "pending"]);

    state.run = journal({ outcome: "restarting", step: "confirm", steps: journal().steps.map((s) => ({ ...s, state: s.id === "confirm" ? "running" : s.id === "desktop" ? "skipped" : "done" })) });
    await page.getByText("Restarting. This page reloads when 0.2.0 answers.").waitFor();
    assert.deepEqual(await states(), ["done", "done", "done", "done", "done", "skipped", "done", "done", "running"]);
  });
});

test("a failed update shows the step that failed, the reason and the log tail, and the buttons come back", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const failed = journal({
    outcome: "failed", step: "typecheck", failedStep: "typecheck", message: "the new version does not pass npm run typecheck", rolledBack: true, finishedAt: Date.now(),
    log: ["src/main.ts(1,1): error TS2304: Cannot find name 'boom'."],
  });
  failed.steps = failed.steps.map((s) => ({ ...s, state: ["record", "fetch", "install", "switch"].includes(s.id) ? "done" : s.id === "typecheck" ? "failed" : "pending" }));
  const { base } = await app({ release: { tag_name: "v0.2.0" }, run: failed });
  await open(base, async (page) => {
    await page.locator("#update-log").waitFor();
    const status = await text(page, "update-status");
    assert.match(status, /Updating to 0\.2\.0 failed at “Check the code”: the new version does not pass npm run typecheck\./);
    assert.match(status, /The old files were put back\. You still run 0\.1\.0\./);
    assert.match(await text(page, "update-log"), /error TS2304/);
    assert.match(await page.locator('#update-steps li[data-state="failed"]').innerText(), /Check the code/);
    assert.equal(await page.locator("#update-apply").isDisabled(), false, "the person can try again");
    assert.equal(await page.locator("#update-check").isDisabled(), false);
  });
});

test("a finished update shows 'Updated to' with its notices, and an old failure for a version already passed is not shown", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const done = journal({ outcome: "succeeded", step: "confirm", finishedAt: Date.now(), notices: ["The desktop app was rebuilt and installed. Close its window and open it again to use the new version."] });
  done.steps = done.steps.map((s) => ({ ...s, state: "done" as const }));
  const first = await app({ current: "0.2.0", run: done });
  await open(first.base, async (page) => {
    await page.getByText("Updated to 0.2.0.").waitFor();
    assert.match(await text(page, "update-status"), /Close its window and open it again/);
  });

  const old = journal({ outcome: "failed", failedStep: "install", message: "npm ci failed: network", finishedAt: Date.now() });
  const second = await app({ current: "0.2.0", run: old });
  await open(second.base, async (page) => {
    await page.locator("#update-check").waitFor(); // the status and the journal have loaded
    assert.equal(await page.locator("#update-steps").isVisible(), false);
    assert.equal(await text(page, "update-status"), "");
  });
});

test("a page opened while the server restarts keeps following the update, then reloads onto the finished one", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const run = journal({ outcome: "restarting", step: "confirm" });
  const { base, state } = await app({ current: "0.2.0", run });
  await open(base, async (page) => {
    await page.getByText("Restarting. This page reloads when 0.2.0 answers.").waitFor();
    const reloaded = page.waitForEvent("load");
    state.run = { ...run, outcome: "succeeded", finishedAt: Date.now(), steps: run.steps.map((s) => ({ ...s, state: "done" as const })) };
    await reloaded;
    await page.getByText("Updated to 0.2.0.").waitFor();
  });
});

test("the release page link only ever carries an https address", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const { base } = await app({ release: { tag_name: "v0.2.0", html_url: "javascript:alert(1)" } });
  await open(base, async (page) => {
    await page.locator("#update").waitFor();
    assert.equal(await page.locator("#update").getAttribute("href"), RELEASES_PAGE);
  });
});
