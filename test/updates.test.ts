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
import type { Journal } from "../src/updates/journal.ts";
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
  const src = await releaseSource({ body: { tag_name: "v0.2.0", html_url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0", body: "- faster search\r\n- one-click updates\r\n" } });
  assert.deepEqual(await fetchLatestRelease(src.url), { version: "v0.2.0", url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0", notes: "- faster search\n- one-click updates" });

  src.reply.body = { tag_name: "v0.2.0", html_url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0" };
  assert.equal((await fetchLatestRelease(src.url)).notes, "", "a release with no description has no notes");
  src.reply.body = { tag_name: "v0.2.0", body: "x".repeat(50_000) };
  assert.equal((await fetchLatestRelease(src.url)).notes.length, 20_000, "a very long description is cut");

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
    createUpdatesApi({ current: "0.1.0", latest: async () => (release instanceof Error ? Promise.reject(release) : release), onError: (m) => errors.push(m), now: () => 42 }).status();
  const page = "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0";

  const found = await status({ version: "v0.2.0", url: page, notes: "- one-click updates" });
  assert.equal(found.checkedAt, 42);
  assert.deepEqual({ ...found, checkedAt: 0 }, { current: "0.1.0", available: true, latest: "0.2.0", url: page, notes: "- one-click updates", checkedAt: 0, checkFailed: false });
  const hidden = { current: "0.1.0", available: false, latest: null, url: null, notes: null, checkedAt: found.checkedAt, checkFailed: false };
  assert.deepEqual(await status({ version: "0.1.0", url: page, notes: "" }), hidden, "equal");
  assert.deepEqual(await status({ version: "0.0.9", url: page, notes: "" }), hidden, "older");
  assert.deepEqual(errors, [], "an up-to-date server logs nothing");

  assert.deepEqual(await status({ version: "0.2.0-beta", url: page, notes: "" }), { ...hidden, checkFailed: true }, "invalid");
  assert.deepEqual(await status(new Error("the release source answered HTTP 403")), { ...hidden, checkFailed: true }, "failed");
  assert.equal(errors.length, 2);
  assert.match(errors[0]!, /0\.2\.0-beta/);
  assert.match(errors[1]!, /HTTP 403/);
});

test("a bad version in package.json stops the start", () => {
  assert.throws(() => createUpdatesApi({ current: "dev", latest: async () => ({ version: "0.1.0", url: RELEASES_PAGE, notes: "" }) }), InvalidVersion);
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
  next = { version: "0.2.0", url: RELEASES_PAGE, notes: "" };
  clock = 999;
  assert.equal((await api.status()).available, false, "the failure is kept until the window ends");
  assert.equal(calls, 1);
  clock = 1000;
  assert.equal((await api.status()).available, true);
  assert.equal(calls, 2);
});

test("GET /api/update answers from a stubbed release source, with the release notes and when it was checked", async () => {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const src = await releaseSource({ body: { tag_name: "v0.2.0", html_url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0", body: "- one-click updates" } });
  const base = await web({ auth: noSignIn(db), updates: createUpdatesApi({ current: "0.1.0", latest: () => fetchLatestRelease(src.url), onError: () => {}, now: () => 1234 }) });

  const res = await fetch(`${base}/api/update`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { current: "0.1.0", available: true, latest: "0.2.0", url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.2.0", notes: "- one-click updates", checkedAt: 1234, checkFailed: false });

  // Up to date: the same route says so, from a fresh server so the cache does not answer.
  src.reply.body = { tag_name: "v0.1.0", html_url: "https://github.com/l0cky12/Deorbital/releases/tag/v0.1.0" };
  const upToDate = await web({ auth: noSignIn(db), updates: createUpdatesApi({ current: "0.1.0", latest: () => fetchLatestRelease(src.url), now: () => 1234 }) });
  assert.deepEqual(await (await fetch(`${upToDate}/api/update`)).json(), { current: "0.1.0", available: false, latest: null, url: null, notes: null, checkedAt: 1234, checkFailed: false });
  assert.equal(src.seen.calls, 2);
});

test("GET /api/update needs a session, and is not served without the updates check", async () => {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  let asked = 0;
  const updates = createUpdatesApi({ current: "0.1.0", latest: async () => (asked++, { version: "0.2.0", url: RELEASES_PAGE, notes: "" }) });
  const signedOut = await web({ auth: createAuthApi({ auth: createAuth(db, { required: true }), owner: LOCAL_OWNER }), updates });
  for (const [method, path] of [["GET", "/api/update"], ["POST", "/api/update/check"], ["GET", "/api/update/progress"]] as const) {
    assert.equal((await fetch(`${signedOut}${path}`, { method })).status, 401, path);
  }
  assert.equal(asked, 0, "a signed-out request never reaches the release source");

  const without = await web({ auth: noSignIn(db) });
  assert.equal((await fetch(`${without}/api/update`)).status, 404);
  assert.equal((await fetch(`${without}/api/update/check`, { method: "POST" })).status, 404);
});

test("Check for updates asks the source again inside the 6 hour cache, but not twice within a few seconds", async () => {
  let clock = 10_000;
  let calls = 0;
  let next: Release = { version: "0.1.0", url: RELEASES_PAGE, notes: "" };
  const api = createUpdatesApi({ current: "0.1.0", latest: async () => (calls++, next), now: () => clock, forceGapMs: 5000 });
  assert.equal((await api.status()).available, false);
  assert.equal(calls, 1);

  next = { version: "0.2.0", url: RELEASES_PAGE, notes: "- new" };
  clock += 1000;
  assert.equal((await api.status()).available, false, "a plain status read keeps the cached answer");
  assert.equal((await api.check()).available, false, "a second press right away is the same answer: the source is not hammered");
  assert.equal(calls, 1);

  clock += 4000;
  const forced = await api.check();
  assert.equal(calls, 2, "past the gap, Check asks again although the cache window is hours");
  assert.deepEqual([forced.available, forced.notes, forced.checkedAt], [true, "- new", clock]);
  assert.equal((await api.status()).checkedAt, clock, "and what the page reads next is that answer");
});

test("a Check that gets no answer says so, and the page can tell the last check failed", async () => {
  const errors: string[] = [];
  const api = createUpdatesApi({ current: "0.1.0", latest: async () => Promise.reject(new Error("the release source answered HTTP 503")), onError: (m) => errors.push(m), forceGapMs: 0, now: () => 7 });
  const status = await api.check();
  assert.deepEqual([status.available, status.checkFailed, status.checkedAt], [false, true, 7]);
  assert.match(errors[0]!, /HTTP 503/);
});

test("the server checks at launch and again every cache window, until it is stopped", async () => {
  let calls = 0;
  const api = createUpdatesApi({ current: "0.1.0", latest: async () => (calls++, { version: "0.1.0", url: RELEASES_PAGE, notes: "" }), cacheMs: 20 });
  const stop = api.schedule();
  assert.equal(calls, 1, "the launch check starts at once");
  while (calls < 3) await new Promise((r) => setTimeout(r, 5));
  stop();
  const seen = calls;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls, seen, "stopped means stopped");
});

test("POST /api/update/check forces a fresh check and answers with the status", async () => {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const src = await releaseSource({ body: { tag_name: "v0.1.0" } });
  const base = await web({ auth: noSignIn(db), updates: createUpdatesApi({ current: "0.1.0", latest: () => fetchLatestRelease(src.url), forceGapMs: 0 }) });
  assert.equal(((await (await fetch(`${base}/api/update`)).json()) as { available: boolean }).available, false);
  assert.equal(src.seen.calls, 1);
  src.reply.body = { tag_name: "v0.3.0", body: "- a fix" };
  const res = await fetch(`${base}/api/update/check`, { method: "POST" });
  assert.equal(res.status, 200);
  const status = (await res.json()) as { available: boolean; latest: string; notes: string };
  assert.deepEqual([status.available, status.latest, status.notes], [true, "0.3.0", "- a fix"]);
  assert.equal(src.seen.calls, 2);
});

// Installing the release (#133, #403). The runner is a stub here: these tests are about when the server will and will not run it.

const NEWER: Release = { version: "v0.2.0", url: RELEASES_PAGE, notes: "- one-click updates" };
const post = (base: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  fetch(`${base}/api/update`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal });

type Start = NonNullable<Parameters<typeof createUpdatesApi>[0]["start"]>;

async function updater(over: { start?: Start; blocked?: string; latest?: () => Promise<Release>; progress?: () => Journal | null } = {}) {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const seen = { started: [] as string[], errors: [] as string[] };
  const updates = createUpdatesApi({
    current: "0.1.0",
    latest: over.latest ?? (async () => NEWER),
    onError: (m) => seen.errors.push(m),
    start: over.start ?? (async (tag) => (seen.started.push(tag), { finished: Promise.resolve() })),
    blocked: over.blocked,
    progress: over.progress,
  });
  const base = await web({ auth: noSignIn(db), updates });
  return { base, seen };
}

test("a GET never installs anything, however many times Settings asks", async () => {
  const { base, seen } = await updater();
  for (let i = 0; i < 3; i++) assert.equal((await fetch(`${base}/api/update`)).status, 200);
  assert.equal((await fetch(`${base}/api/update?confirm=true&version=0.2.0`)).status, 200);
  assert.equal((await fetch(`${base}/api/update/progress`)).status, 200);
  assert.deepEqual(seen, { started: [], errors: [] });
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
  assert.deepEqual(seen, { started: [], errors: [] });
});

test("an update needs a session and an origin the app trusts", async () => {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const seen = { started: 0 };
  const updates = createUpdatesApi({ current: "0.1.0", latest: async () => NEWER, start: async () => (seen.started++, { finished: Promise.resolve() }) });
  const signedOut = await web({ auth: createAuthApi({ auth: createAuth(db, { required: true }), owner: LOCAL_OWNER }), updates });
  assert.equal((await post(signedOut, { confirm: true, version: "0.2.0" })).status, 401);

  const open = await web({ auth: noSignIn(db), updates });
  const hostile: Record<string, string>[] = [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }];
  for (const headers of hostile) {
    assert.equal((await post(open, { confirm: true, version: "0.2.0" }, headers)).status, 403, JSON.stringify(headers));
  }
  assert.equal(seen.started, 0);
});

test("a host that cannot restart itself is refused up front with the reason, and nothing runs", async () => {
  const { base, seen } = await updater({ blocked: "this server is not running under systemd" });
  const res = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "this server is not running under systemd" });
  assert.deepEqual(seen, { started: [], errors: [] });
});

test("a refused update answers with the reason, and the server keeps working and can be asked again", async () => {
  const { base } = await updater({
    start: async () => {
      throw new UpdateRefused("this checkout has changes that are not committed, so it was left alone");
    },
  });
  const res = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "this checkout has changes that are not committed, so it was left alone" });
  assert.equal((await fetch(`${base}/api/update`)).status, 200, "the old version is still serving");
  assert.equal((await post(base, { confirm: true, version: "0.2.0" })).status, 409, "a refusal does not lock the button");
});

test("an unexpected failure answers 500 without the detail and logs it", async () => {
  const { base, seen } = await updater({
    start: async () => {
      throw new Error("EACCES: /srv/deorbital/node_modules");
    },
  });
  const res = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(res.status, 500);
  assert.doesNotMatch(JSON.stringify(await res.json()), /EACCES|srv/);
  assert.match(seen.errors.join("\n"), /update to v0\.2\.0 failed: EACCES/);
});

test("a confirmed update starts the tag the notice named and answers 202 while the steps are still running", async () => {
  let finish!: () => void;
  const finished = new Promise<void>((r) => (finish = r));
  const { base, seen } = await updater({ start: async (tag) => (seen.started.push(tag), { finished }) });
  const res = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { started: "0.2.0" });
  assert.deepEqual(seen.started, ["v0.2.0"]);

  const second = await post(base, { confirm: true, version: "0.2.0" });
  assert.equal(second.status, 409, "a second click while it runs does not start another");
  assert.match(((await second.json()) as { error: string }).error, /already running/);

  finish();
  while ((await post(base, { confirm: true, version: "0.2.0" })).status !== 202) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(seen.started, ["v0.2.0", "v0.2.0"], "once the run is over, a failed update can be tried again");
});

test("a run whose steps end in an error is logged and does not lock the button for good", async () => {
  const { base, seen } = await updater({ start: async () => ({ finished: Promise.reject(new Error("the journal could not be written")) }) });
  assert.equal((await post(base, { confirm: true, version: "0.2.0" })).status, 202);
  while (seen.errors.length === 0) await new Promise((r) => setTimeout(r, 5));
  assert.match(seen.errors[0]!, /update to v0\.2\.0 failed: the journal could not be written/);
});

test("two confirmations that arrive while the release lookup is still running start one update", async () => {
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
  assert.deepEqual(results.sort(), [202, 409]);
  assert.deepEqual(seen.started, ["v0.2.0"]);
});

test("GET /api/update/progress answers with the journal, or with no run", async () => {
  const journal = { tag: "v0.2.0", outcome: "restarting", steps: [{ id: "fetch", label: "Fetch the release", state: "done" }], log: [], notices: [] } as unknown as Journal;
  const none = await updater();
  assert.deepEqual(await (await fetch(`${none.base}/api/update/progress`)).json(), { run: null });
  const some = await updater({ progress: () => journal });
  assert.deepEqual(await (await fetch(`${some.base}/api/update/progress`)).json(), { run: journal });
});
