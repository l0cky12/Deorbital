import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { MODELS } from "../src/speech/catalog.ts";
import { createSpeechPrefs } from "../src/speech/prefs.ts";
import type { ModelView } from "../src/speech/store.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import { createSpeechApi, type SpeechDeps } from "../src/web/speech.ts";
import { browserMissing, launchChromium } from "./browser.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

// Settings > Transcription in a real browser, over the real API and a store the test moves from state to state: download with
// progress, Use, Delete, a failed download, the search and language filter, a machine with no runtime, and a phone-width page.

let tmp: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-speech-page-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

type Row = Pick<ModelView, "state" | "step" | "got" | "total" | "error">;

function fakeStore(supported = true) {
  const rows = new Map<string, Row>(MODELS.map((m) => [m.id, { state: "none", step: null, got: 0, total: m.bytes, error: null }]));
  const list = (): ModelView[] => MODELS.map(({ url: _u, sha256: _s, ...m }) => ({ ...m, ...rows.get(m.id)! }));
  const one = (id: string) => list().find((m) => m.id === id)!;
  const store = {
    supported,
    list,
    isReady: (id: string) => rows.get(id)?.state === "ready",
    download: (id: string) => (rows.set(id, { state: "downloading", step: "model", got: 10e6, total: 30e6, error: null }), one(id)),
    cancel: (id: string) => (rows.set(id, { state: "none", step: null, got: 0, total: 30e6, error: null }), one(id)),
    remove: (id: string) => (rows.set(id, { state: "none", step: null, got: 0, total: 30e6, error: null }), one(id)),
    diskBytes: () => 31e6,
  } satisfies SpeechDeps["store"];
  return { store, set: (id: string, row: Partial<Row>) => rows.set(id, { ...rows.get(id)!, ...row }) };
}

async function app(store: SpeechDeps["store"]) {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const speech = createSpeechApi({ store, prefs: createSpeechPrefs(db), transcriber: { transcribe: async () => "" } });
  const server: Server = createWebServer({ owner: LOCAL_OWNER, assets: loadAssets(), allowedHosts: ["127.0.0.1"], auth: noSignIn(db), speech, settings: { listProviders: () => [], getFallback: () => ({ provider: null, model: null }) } } as unknown as WebDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function open(base: string, width: number, fn: (page: import("playwright").Page) => Promise<void>) {
  const browser = await launchChromium();
  try {
    const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
    await page.goto(`${base}/settings#/settings/transcription`);
    await page.locator('.stt-row[data-id="moonshine-tiny"]').waitFor();
    await fn(page);
  } finally {
    await browser.close();
  }
}

test("a model downloads with progress, is put in use, and is deleted again", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const fake = fakeStore();
  const base = await app(fake.store);
  await open(base, 1000, async (page) => {
    assert.equal(await page.title(), "Transcription · Settings · Deorbital");
    assert.equal(await page.locator(".stt-row").count(), MODELS.length);
    const row = page.locator('.stt-row[data-id="moonshine-tiny"]');
    assert.match(await row.innerText(), /Moonshine Tiny\s+Smallest[\s\S]*English\s*·\s*30 MB/);

    await row.getByRole("button", { name: "Download Moonshine Tiny" }).click();
    await row.getByText("10 MB of 30 MB").waitFor();
    assert.equal(await row.locator("progress").getAttribute("aria-label"), "Downloading Moonshine Tiny");
    await row.getByRole("button", { name: "Cancel the download of Moonshine Tiny" }).focus();

    fake.set("moonshine-tiny", { got: 20e6 });
    await row.getByText("20 MB of 30 MB").waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Cancel the download of Moonshine Tiny", "progress never takes the focus away");

    fake.set("moonshine-tiny", { state: "ready", step: null, got: 0 });
    await row.getByRole("button", { name: "Use Moonshine Tiny" }).click();
    await row.getByRole("button", { name: "In use" }).waitFor();
    assert.match(await row.getAttribute("class") ?? "", /\bon\b/, "the model in use is tinted");
    assert.match(await row.innerText(), /On this machine/);
    assert.match(await page.locator("#stt-note").innerText(), /take 31 MB now/);

    const remove = row.getByRole("button", { name: "Delete Moonshine Tiny" });
    assert.equal(await remove.locator("use").getAttribute("href"), "#i-bin", "Delete is a trash icon");
    await remove.click();
    await row.getByRole("button", { name: "Click again to delete" }).waitFor();
    await remove.waitFor({ timeout: 6000 });
    assert.equal(await remove.locator("use").count(), 1, "the icon comes back when the button disarms");
    await remove.click();
    await row.getByRole("button", { name: "Click again to delete" }).click();
    await row.getByRole("button", { name: "Download Moonshine Tiny" }).waitFor();
  });
});

test("a failed download says why and whether Try again resumes; search and the language filter narrow the list", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const fake = fakeStore();
  fake.set("whisper-base", { state: "failed", got: 62e6, error: "the connection dropped" });
  fake.set("parakeet-v3", { state: "failed", got: 0, error: "the file did not match its checksum, so it was thrown away" });
  const base = await app(fake.store);
  await open(base, 1000, async (page) => {
    assert.equal(await page.locator('.stt-row[data-id="whisper-base"] .stt-err').innerText(), "The download stopped at 62 MB: the connection dropped. Try again picks up where it stopped.");
    assert.equal(await page.locator('.stt-row[data-id="parakeet-v3"] .stt-err').innerText(), "The download failed: the file did not match its checksum, so it was thrown away.");
    await page.getByRole("button", { name: "Try again to download Whisper Base" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Throw away the part of Parakeet TDT 0.6B v3 already downloaded" }).count(), 0, "nothing to discard when nothing was kept");
    await page.getByRole("button", { name: "Throw away the part of Whisper Base already downloaded" }).click();
    await page.getByRole("button", { name: "Download Whisper Base" }).waitFor();

    await page.getByRole("searchbox", { name: "Search models" }).fill("whisper");
    assert.deepEqual(await page.locator(".stt-row").evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.id)), ["whisper-small", "whisper-base", "whisper-turbo"]);
    await page.getByRole("searchbox", { name: "Search models" }).fill("");
    await page.getByRole("combobox", { name: "Languages" }).selectOption("en");
    assert.deepEqual(await page.locator(".stt-row").evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.id)), ["parakeet-v2", "moonshine-tiny"]);
    await page.getByRole("searchbox", { name: "Search models" }).fill("nothing like this");
    await page.getByText("No model matches.").waitFor();
  });
});

test("a machine with no runtime says so and offers no download; the page fits a phone", { skip: browserMissing(), timeout: 60_000 }, async () => {
  const base = await app(fakeStore(false).store);
  await open(base, 390, async (page) => {
    assert.equal(await page.locator("#stt-unsupported").isVisible(), true);
    assert.equal(await page.getByRole("button", { name: "Download Moonshine Tiny" }).isDisabled(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "no sideways scroll at 390px");
    const height = await page.getByRole("button", { name: "Download Moonshine Tiny" }).evaluate((b) => b.getBoundingClientRect().height);
    assert.ok(height >= 44, `the button is ${height}px tall on a phone`);
  });
});
