import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createAuth } from "../src/auth/auth.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { compareVersions, fetchLatestRelease, InvalidVersion, RELEASES_PAGE, type Release } from "../src/updates/updates.ts";
import { createAuthApi } from "../src/web/auth.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import { createUpdatesApi } from "../src/web/updates.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

// The "New version available" notice in Settings (part of #133). The server compares its own version with the newest
// published release and only reports it. These tests never reach GitHub: the release source is a local stub.

let tmp: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-updates-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

/** A stand-in for GitHub's "latest release" API. It answers with `reply` and counts the calls. */
async function releaseSource(reply: { status?: number; body?: unknown }) {
  const seen = { calls: 0 };
  const server: Server = createServer((req, res) => {
    req.resume();
    seen.calls++;
    res.writeHead(reply.status ?? 200, { "content-type": "application/json" }).end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases/latest`, seen, reply };
}

async function web(deps: Partial<WebDeps>) {
  const server = createWebServer({ owner: LOCAL_OWNER, assets: {}, allowedHosts: ["127.0.0.1"], ...deps } as unknown as WebDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("compareVersions: older, equal and newer releases", () => {
  assert.equal(compareVersions("0.1.0", "0.2.0"), -1);
  assert.equal(compareVersions("0.1.0", "0.1.0"), 0);
  assert.equal(compareVersions("0.2.0", "0.1.0"), 1);
  assert.equal(compareVersions("1.0.0", "0.9.9"), 1, "major beats minor and patch");
  assert.equal(compareVersions("0.1.9", "0.1.10"), -1, "parts compare as numbers, not text");
  assert.equal(compareVersions("0.10.0", "0.9.0"), 1, "parts compare as numbers, not text");
  assert.equal(compareVersions("v0.2.0", "0.2.0"), 0, "a tag's leading v is allowed");
});

test("compareVersions: anything that is not a plain release number is refused", () => {
  for (const bad of ["", "latest", "1.2", "1.2.3.4", "01.2.3", "1.2.3-beta", "v", "1.x.0"]) {
    assert.throws(() => compareVersions(bad, "0.1.0"), InvalidVersion, bad);
    assert.throws(() => compareVersions("0.1.0", bad), InvalidVersion, bad);
  }
});

test("fetchLatestRelease reads the tag and page, keeps only https pages, and throws on an error answer", async () => {
  const src = await releaseSource({ body: { tag_name: "v0.2.0", html_url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0" } });
  assert.deepEqual(await fetchLatestRelease(src.url), { version: "v0.2.0", url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0" });

  src.reply.body = { tag_name: "v0.2.0", html_url: "javascript:alert(1)" };
  assert.equal((await fetchLatestRelease(src.url)).url, RELEASES_PAGE, "a page that is not https is never linked");

  src.reply.body = { message: "Not Found" };
  src.reply.status = 404;
  await assert.rejects(fetchLatestRelease(src.url), /HTTP 404/);

  src.reply.status = 200;
  await assert.rejects(fetchLatestRelease(src.url), /no tag_name/);
});

test("the notice shows only for a newer release; equal, older, invalid and failed checks hide it", async () => {
  const errors: string[] = [];
  const status = (release: Release | Error) =>
    createUpdatesApi({ current: "0.1.0", latest: async () => (release instanceof Error ? Promise.reject(release) : release), onError: (m) => errors.push(m) }).status();
  const page = "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0";

  assert.deepEqual(await status({ version: "v0.2.0", url: page }), { current: "0.1.0", available: true, latest: "0.2.0", url: page });
  const hidden = { current: "0.1.0", available: false, latest: null, url: null };
  assert.deepEqual(await status({ version: "0.1.0", url: page }), hidden, "equal");
  assert.deepEqual(await status({ version: "0.0.9", url: page }), hidden, "older");
  assert.deepEqual(errors, [], "an up-to-date server logs nothing");

  assert.deepEqual(await status({ version: "0.2.0-beta", url: page }), hidden, "invalid");
  assert.deepEqual(await status(new Error("the release source answered HTTP 403")), hidden, "failed");
  assert.equal(errors.length, 2);
  assert.match(errors[0]!, /0\.2\.0-beta/);
  assert.match(errors[1]!, /HTTP 403/);
});

test("a bad version in package.json stops the start", () => {
  assert.throws(() => createUpdatesApi({ current: "dev", latest: async () => ({ version: "0.1.0", url: RELEASES_PAGE }) }), InvalidVersion);
});

test("the release source is asked at most once per cache window, failures included", async () => {
  let clock = 0;
  let calls = 0;
  let next: Release | Error = new Error("offline");
  const api = createUpdatesApi({
    current: "0.1.0",
    latest: async () => {
      calls++;
      if (next instanceof Error) throw next;
      return next;
    },
    cacheMs: 1000,
    now: () => clock,
  });
  assert.equal((await api.status()).available, false);
  next = { version: "0.2.0", url: RELEASES_PAGE };
  clock = 999;
  assert.equal((await api.status()).available, false, "the failure is kept until the window ends");
  assert.equal(calls, 1);
  clock = 1000;
  assert.equal((await api.status()).available, true);
  assert.equal(calls, 2);
});

test("GET /api/update answers from a stubbed release source", async () => {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const src = await releaseSource({ body: { tag_name: "v0.2.0", html_url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0" } });
  const base = await web({ auth: noSignIn(db), updates: createUpdatesApi({ current: "0.1.0", latest: () => fetchLatestRelease(src.url), onError: () => {} }) });

  const res = await fetch(`${base}/api/update`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { current: "0.1.0", available: true, latest: "0.2.0", url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0" });

  // Up to date: the same route says so, from a fresh server so the cache does not answer.
  src.reply.body = { tag_name: "v0.1.0", html_url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.1.0" };
  const upToDate = await web({ auth: noSignIn(db), updates: createUpdatesApi({ current: "0.1.0", latest: () => fetchLatestRelease(src.url) }) });
  assert.deepEqual(await (await fetch(`${upToDate}/api/update`)).json(), { current: "0.1.0", available: false, latest: null, url: null });
  assert.equal(src.seen.calls, 2);
});

test("GET /api/update needs a session, and is not served without the updates check", async () => {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  let asked = 0;
  const updates = createUpdatesApi({ current: "0.1.0", latest: async () => (asked++, { version: "0.2.0", url: RELEASES_PAGE }) });
  const signedOut = await web({ auth: createAuthApi({ auth: createAuth(db, { required: true }), owner: LOCAL_OWNER }), updates });
  assert.equal((await fetch(`${signedOut}/api/update`)).status, 401);
  assert.equal(asked, 0, "a signed-out request never reaches the release source");

  const without = await web({ auth: noSignIn(db) });
  assert.equal((await fetch(`${without}/api/update`)).status, 404);
});

test("the Settings page keeps the notice hidden until the server reports a newer release", () => {
  const page = readFileSync(join(import.meta.dirname, "..", "src", "web", "settings.html"), "utf8");
  assert.match(page, /<a id="update" class="update"[^>]* rel="noopener noreferrer" hidden>/);
  assert.match(page, /if \(!update\.available\) return;/);
  assert.doesNotMatch(page, /\.update \+ \.side-foot/, "a hidden notice must not pull the footer up under the nav");
});
