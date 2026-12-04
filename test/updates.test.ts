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
import { UpdateRefused } from "../src/updates/apply.ts";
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
  assert.match(page, /<div id="update-box" class="update-box" hidden>/);
  assert.match(page, /\$\("update-box"\)\.hidden = false;/);
  assert.doesNotMatch(page, /\.update \+ \.side-foot/, "a hidden notice must not pull the footer up under the nav");
});

// Installing the release (#133). The runner is a stub here: these tests are about when the server will and will not run it.

const NEWER: Release = { version: "v0.2.0", url: RELEASES_PAGE };
const post = (base: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  fetch(`${base}/api/update`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal });

async function updater(over: { apply?: (tag: string) => Promise<unknown>; blocked?: string; latest?: () => Promise<Release> } = {}) {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const seen = { applied: [] as string[], restarts: 0, errors: [] as string[] };
  let restarted!: () => void;
  const restartedOnce = new Promise<void>((r) => (restarted = r));
  let server!: Server;
  const updates = createUpdatesApi({
    current: "0.1.0",
    latest: over.latest ?? (async () => NEWER),
    onError: (m) => seen.errors.push(m),
    apply: over.apply ?? (async (tag) => void seen.applied.push(tag)),
    blocked: over.blocked,
    // What main.ts's shutdown does: stop the listener and cut every connection.
    restart: () => (seen.restarts++, server.closeAllConnections(), restarted()),
  });
  server = createWebServer({ owner: LOCAL_OWNER, assets: {}, allowedHosts: ["127.0.0.1"], auth: noSignIn(db), updates } as unknown as WebDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, restartedOnce, db };
}

test("a GET never installs anything, however many times Settings asks", async () => {
  const { base, seen } = await updater();
  for (let i = 0; i < 3; i++) assert.equal((await fetch(`${base}/api/update`)).status, 200);
  assert.equal((await fetch(`${base}/api/update?confirm=true&version=0.2.0`)).status, 200);
  assert.deepEqual(seen, { applied: [], restarts: 0, errors: [] });
});

test("an update without the confirmation, or for a version the page did not show, changes nothing", async () => {
  const { base, seen } = await updater();
  for (const body of [{}, { version: "0.2.0" }, { confirm: "yes", version: "0.2.0" }, { confirm: false, version: "0.2.0" }, [true]]) {
    assert.equal((await post(base, body)).status, 400, JSON.stringify(body));
  }
  const stale = await post(base, { confirm: true, version: "0.1.9" });
  assert.equal(stale.status, 409);
  assert.match(((await stale.json()) as { error: string }).error, /newest release is 0\.2\.0, not 0\.1\.9/);
  assert.equal((await post(base, { confirm: true })).status, 409);
  assert.deepEqual(seen, { applied: [], restarts: 0, errors: [] });
});

test("an update needs a session and an origin the app trusts", async () => {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const seen = { applied: 0 };
  const updates = createUpdatesApi({ current: "0.1.0", latest: async () => NEWER, apply: async () => void seen.applied++, restart: () => {} });
  const signedOut = await web({ auth: createAuthApi({ auth: createAuth(db, { required: true }), owner: LOCAL_OWNER }), updates });
  assert.equal((await post(signedOut, { confirm: true, version: "0.2.0" })).status, 401);

  const open = await web({ auth: noSignIn(db), updates });
  const hostile: Record<string, string>[] = [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }];
  for (const headers of hostile) {
    assert.equal((await post(open, { confirm: true, version: "0.2.0" }, headers)).status, 403, JSON.stringify(headers));
  }
  assert.equal(seen.applied, 0);
});

test("a host that cannot restart itself is refused up front with the reason, and nothing runs", async () => {
  const { base, seen } = await updater({ blocked: "this server is not running under systemd" });
  const res = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "this server is not running under systemd" });
  assert.deepEqual(seen, { applied: [], restarts: 0, errors: [] });
});

test("a refused update answers with the reason, does not restart, and the server keeps working", async () => {
  const { base, seen } = await updater({
    apply: async () => {
      throw new UpdateRefused("this checkout has changes that are not committed, so it was left alone");
    },
  });
  const res = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "this checkout has changes that are not committed, so it was left alone" });
  assert.equal((await fetch(`${base}/api/update`)).status, 200, "the old version is still serving");
  assert.equal(seen.restarts, 0);
  const again = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(again.status, 409, "a refusal does not lock the button");
});

test("an unexpected failure answers 500 without the detail, logs it, and does not restart", async () => {
  const { base, seen } = await updater({
    apply: async () => {
      throw new Error("EACCES: /srv/deorbital/node_modules");
    },
  });
  const res = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(res.status, 500);
  assert.doesNotMatch(JSON.stringify(await res.json()), /EACCES|srv/);
  assert.match(seen.errors.join("\n"), /update to v0\.2\.0 failed: EACCES/);
  assert.equal(seen.restarts, 0);
});

test("a confirmed update installs the tag the notice named, answers, and only then restarts", async () => {
  const { base, seen, restartedOnce } = await updater();
  const res = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { updated: "0.2.0", restarting: true });
  assert.deepEqual(seen.applied, ["v0.2.0"]);
  await restartedOnce;
  assert.equal(seen.restarts, 1);
  const second = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(second.status, 409, "once installed, a second click does not install again");
  assert.deepEqual(seen.applied, ["v0.2.0"]);
});

test("two clicks at once run one update", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { base, seen } = await updater({ apply: async (tag) => (seen.applied.push(tag), gate) });
  const first = post(base, { confirm: true, version: "0.2.0" });
  while (seen.applied.length === 0) await new Promise((r) => setTimeout(r, 5));
  const second = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(second.status, 409);
  assert.match(((await second.json()) as { error: string }).error, /already running/);
  release();
  assert.equal((await first).status, 200);
  assert.deepEqual(seen.applied, ["v0.2.0"]);
});

test("two confirmations that arrive while the release lookup is still running install once", async () => {
  let answer!: (r: Release) => void;
  const lookup = new Promise<Release>((r) => (answer = r));
  const { base, seen } = await updater({ latest: () => lookup });
  const first = post(base, { confirm: true, version: "0.2.0" });
  const second = post(base, { confirm: true, version: "0.2.0" });
  const results = [] as number[];
  const done = [first, second].map((p) => p.then((r) => results.push(r.status)));
  while (results.length === 0) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(results, [409], "the second click is turned away while the first still waits");
  answer(NEWER);
  await Promise.all(done);
  assert.deepEqual(results.sort(), [200, 409]);
  assert.deepEqual(seen.applied, ["v0.2.0"]);
});

test("the restart still happens when the browser drops the connection during the install", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { base, seen, restartedOnce } = await updater({ apply: async (tag) => (seen.applied.push(tag), gate) });
  const abort = new AbortController();
  const request = post(base, { confirm: true, version: "0.2.0" }, {}, abort.signal).catch(() => {});
  while (seen.applied.length === 0) await new Promise((r) => setTimeout(r, 5));
  abort.abort();
  await request;
  await new Promise((r) => setTimeout(r, 50));
  release();
  await restartedOnce;
  assert.equal(seen.restarts, 1, "an installed update is not left waiting for a restart nobody asked for");
});
