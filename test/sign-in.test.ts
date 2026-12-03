import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createAuth, SESSION_MS, type Auth } from "../src/auth/auth.ts";
import { createLimiter } from "../src/auth/limiter.ts";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createDevices, type Devices } from "../src/devices/devices.ts";
import { createLink } from "../src/devices/link.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSearch } from "../src/search/search.ts";
import { createTransfer } from "../src/transfer/transfer.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createAuthApi, SESSION_COOKIE } from "../src/web/auth.ts";
import { createDevicesApi } from "../src/web/devices.ts";
import { createLinkApi } from "../src/web/link.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { createUsageApi } from "../src/web/usage.ts";
import { createTriggers } from "../src/triggers/triggers.ts";
import { createTriggersApi, githubSignature, GITHUB_SIGNATURE_HEADER } from "../src/web/triggers.ts";
import { createWakeApi, signWake, SIGNATURE_HEADER, TIMESTAMP_HEADER } from "../src/web/wake.ts";

const PASSWORD = "correct horse battery";
const SETUP_CODE = "ABCDE-FGHJK";
const SECRET = "s".repeat(32);
const SRC = join(import.meta.dirname, "..", "src", "web");

let tmp: string;
let db: ReturnType<typeof openDb>;
let bot: Bot;
let server: Server;
let base: string;
/** The session clock and the limiter's clock, moved by the tests. */
let clock: Date;
let limiterMs: number;
/** How many times a password was checked, which is the only place scrypt runs on sign-in. */
let signInCalls: number;
let auth: Auth;
let triggers: ReturnType<typeof createTriggers>;
let devices: Devices;

async function serve(required: boolean, limiter: ReturnType<typeof createLimiter> = createLimiter({ now: () => limiterMs })): Promise<void> {
  const real = createAuth(db, { required, now: () => clock });
  auth = { ...real, signIn: (owner, password) => (signInCalls++, real.signIn(owner, password)) };
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  bot = bots.create(LOCAL_OWNER, { name: "Helper", instructions: "", selection: { providerId: provider.id, model: "m" }, tools: [] });
  const unused = (): never => {
    throw new Error("not used by these tests");
  };
  const providers = createProviders(db, vault);
  const chat = createChat(db, bots, { run: unused });
  const queue = createQueue(db);
  triggers = createTriggers(db, { key: loadMasterKey(join(tmp, "vault.key")), queue, bots });
  devices = createDevices(db, { key: loadMasterKey(join(tmp, "vault.key")) });
  const link = createLink(db, { devices });
  server = createWebServer({
    owner: LOCAL_OWNER,
    auth: createAuthApi({ auth, owner: LOCAL_OWNER, setupCode: SETUP_CODE, limiter }),
    bots,
    chat,
    settings: createSettingsApi({ vault, bots, providers }),
    schedules: createSchedulesApi({ scheduler: createScheduler(db, queue, bots) }),
    approvals: createApprovalsApi({ db, bots, key: Buffer.alloc(32) }),
    search: createSearch(db),
    usage: createUsageApi({ db, bots }),
    memories: createMemoriesApi({ memories: createMemories(db), bots }),
    aboutMe: createAboutMe(db),
    transfer: createTransfer({ db, vault, bots, providers }),
    wake: createWakeApi({ secret: SECRET, db, bots, chat, queue }),
    triggers: createTriggersApi({ triggers }),
    devices: createDevicesApi({ devices, link, secrets: { names: () => [], set() {}, remove: () => false }, limiter: createLimiter({ now: () => limiterMs }) }),
    link: createLinkApi({ db, devices, link }),
    assets: loadAssets(),
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-sign-in-"));
  db = openDb(join(tmp, "app.db"));
  clock = new Date("2026-12-01T12:00:00Z");
  limiterMs = 0;
  signInCalls = 0;
});
afterEach(async () => {
  if (server?.listening) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const send = (method: string, path: string, opts: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) =>
  fetch(base + path, {
    method,
    redirect: "manual",
    headers: {
      ...(opts.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });

/** Sign in over HTTP and return the cookie to send back. */
async function signIn(password = PASSWORD): Promise<string> {
  const res = await send("POST", "/api/auth/login", { body: { password } });
  assert.equal(res.status, 200, await res.clone().text());
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

// ---- The route table, read from the server's source, so a new route cannot skip the check. ----

type Route = { method: string; path: string };
const UUID = "00000000-0000-4000-8000-000000000000";

/** Every route server.ts dispatches, with its pattern turned into a concrete path. Throws on a pattern it cannot fill in. */
function routesFromSource(): Route[] {
  const server = readFileSync(join(SRC, "server.ts"), "utf8");
  const calls = [...server.matchAll(/\bat\(\s*"([A-Z]+)",\s*(?:"([^"]*)"|`([^`]*)`)\s*\)/g)];
  const everyAt = server.match(/\bat\(/g)?.length ?? 0;
  assert.equal(calls.length, everyAt, "every at(...) call in server.ts has a literal method and path this test can read");
  const routes = calls.map(([, method, plain, template]) => {
    const path = (plain ?? template!).replaceAll("${ID}", UUID).replaceAll("([0-9]+)", "1").replaceAll("([a-z_]+)", "web").replaceAll("([^/]+)", "name");
    if (/[()[\]{}$\\*+?|^]/.test(path)) throw new Error(`cannot turn ${method} ${plain ?? template} into a path: teach this test its pattern`);
    return { method: method!, path };
  });
  const assets = readFileSync(join(SRC, "assets.ts"), "utf8");
  const pages = [...assets.matchAll(/^\s*"(\/[^"]*)":\s*\{/gm)].map((m) => ({ method: "GET", path: m[1]! }));
  assert.ok(pages.length >= 5, "found the served pages");
  return [...pages, ...routes];
}

const PUBLIC = new Set(["GET /login", "GET /app.css", "GET /api/auth/status", "POST /api/auth/login", "POST /api/auth/setup", `POST /api/bots/${UUID}/wake`, `POST /api/triggers/${UUID}/event`, "POST /api/devices/claim", `GET /api/devices/${UUID}/link`, `POST /api/devices/${UUID}/link`]);

test("with no session every route except the public ones answers 401, and with one none does", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const routes = routesFromSource();
  assert.ok(routes.length > 50, `read ${routes.length} routes`);
  for (const key of PUBLIC) assert.ok(routes.some((r) => `${r.method} ${r.path}` === key), `${key} is still a route`);
  const protectedRoutes = routes.filter((r) => !PUBLIC.has(`${r.method} ${r.path}`));
  const call = (r: Route, cookie?: string) => send(r.method, r.path, { cookie, body: r.method === "GET" || r.method === "DELETE" ? undefined : {} });

  for (const r of protectedRoutes) {
    const res = await call(r);
    assert.equal(res.status, 401, `${r.method} ${r.path} without a session`);
    await res.body?.cancel();
  }

  // Sign-out ends the session it runs in, so those go last, each with a fresh one.
  const last = (r: Route) => (r.path.startsWith("/api/auth/logout") ? 1 : 0);
  let cookie = await signIn();
  for (const r of [...protectedRoutes].sort((a, b) => last(a) - last(b))) {
    const res = await call(r, cookie);
    assert.notEqual(res.status, 401, `${r.method} ${r.path} with a session: ${await res.text()}`);
    if (last(r)) cookie = await signIn();
  }
});

test("unknown paths and the pages need a session; the public routes do not", async () => {
  await serve(true);
  for (const path of ["/", "/settings", "/usage", "/nope", "/login/extra", "/app.css.map"]) {
    const res = await send("GET", path);
    assert.equal(res.status, 401, path);
    const body = await res.text();
    assert.match(body, /url=\/login/, "a browser is sent on to the sign-in page");
    assert.match(body, /href="\/login"/);
  }
  for (const [method, path] of [["GET", "/api/nope"], ["POST", "/api/nope"], ["DELETE", "/api/bots"], ["GET", "/api/auth/logout"]] as const) {
    const res = await send(method, path, { body: method === "GET" ? undefined : {} });
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.deepEqual(await res.json(), { error: "sign in required" });
  }

  const login = await send("GET", "/login");
  assert.equal(login.status, 200);
  assert.match(await login.text(), /<form/);
  assert.equal((await send("GET", "/app.css")).status, 200);
  assert.deepEqual(await (await send("GET", "/api/auth/status")).json(), { signInRequired: true, setupNeeded: true, signedIn: false });
  assert.equal((await send("POST", "/api/auth/login", { body: { password: PASSWORD } })).status, 409, "no password yet");
  assert.equal((await send("POST", "/api/auth/setup", { body: {} })).status, 400);
});

test("the wake route works with its signature and no session, and still refuses a bad one", async () => {
  await serve(true);
  const path = `/api/bots/${bot.id}/wake`;
  const body = JSON.stringify({ message: "hello" });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signed = (signature: string) =>
    fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", [TIMESTAMP_HEADER]: timestamp, [SIGNATURE_HEADER]: signature }, body });

  const ok = await signed(signWake(SECRET, timestamp, path, body));
  assert.equal(ok.status, 202, await ok.clone().text());
  assert.ok(((await ok.json()) as { conversationId: string }).conversationId);
  const bad = await signed(signWake("x".repeat(32), timestamp, path, body));
  assert.equal(bad.status, 401);
  assert.deepEqual(await bad.json(), { error: "bad signature" });
});

test("a trigger's event route works with its own signature and no session, and its other routes still need one", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const { trigger, secret } = triggers.create(LOCAL_OWNER, { botId: bot.id, name: "PRs", source: "github", prompt: "Look.", filter: { event: "push" } });
  const body = JSON.stringify({ ref: "refs/heads/main" });
  const event = (signature: string) =>
    fetch(`${base}/api/triggers/${trigger.id}/event`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-GitHub-Event": "push", "X-GitHub-Delivery": "d1", [GITHUB_SIGNATURE_HEADER]: signature },
      body,
    });

  assert.equal((await event(githubSignature(secret, body))).status, 202);
  assert.equal((await event(githubSignature("x".repeat(64), body))).status, 401);
  for (const [method, path] of [["GET", `/api/bots/${bot.id}/triggers`], ["POST", `/api/bots/${bot.id}/triggers`], ["PATCH", `/api/triggers/${trigger.id}`], ["DELETE", `/api/triggers/${trigger.id}`]] as const) {
    assert.equal((await send(method, path, { body: method === "GET" || method === "DELETE" ? undefined : {} })).status, 401, `${method} ${path}`);
  }
});

test("a laptop claims its pairing code with no session, and every other device route needs one", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  for (const [method, path] of [["GET", "/api/devices"], ["POST", "/api/devices/pairing-code"], ["PATCH", `/api/devices/${UUID}`], ["POST", `/api/devices/${UUID}/revoke`]] as const) {
    const res = await send(method, path, { body: method === "GET" ? undefined : {} });
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.deepEqual(await res.json(), { error: "sign in required" });
  }

  const cookie = await signIn();
  const started = await send("POST", "/api/devices/pairing-code", { cookie });
  assert.equal(started.status, 201);
  const { code } = (await started.json()) as { code: string };

  const claimed = await send("POST", "/api/devices/claim", { body: { code, name: "Work laptop", platform: "macOS 15.2" } });
  assert.equal(claimed.status, 201, await claimed.clone().text());
  const { device, secret } = (await claimed.json()) as { device: { id: string; status: string }; secret: string };
  assert.equal(device.status, "active");
  assert.equal(devices.credentials(device.id)?.secret, secret);
  assert.equal((await send("POST", "/api/devices/claim", { body: { code, name: "Work laptop", platform: "macOS 15.2" } })).status, 401, "the code works once");

  const listed = await (await send("GET", "/api/devices", { cookie })).text();
  assert.match(listed, /"name":"Work laptop"/);
  assert.equal(listed.includes(secret), false, "the list never holds the key");
  const renamed = await send("PATCH", `/api/devices/${device.id}`, { cookie, body: { name: "Home laptop" } });
  assert.equal(((await renamed.json()) as { name: string }).name, "Home laptop");
  const revoked = await send("POST", `/api/devices/${device.id}/revoke`, { cookie });
  assert.equal(((await revoked.json()) as { status: string }).status, "revoked");
  assert.equal(devices.credentials(device.id), undefined);
  assert.equal((await send("POST", `/api/devices/${UUID}/revoke`, { cookie })).status, 404);
});

test("wrong pairing codes hold the address back, and do not slow the owner's sign-in", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const { code } = devices.startPairing(LOCAL_OWNER);
  const claim = (c: string, name = "Laptop") => send("POST", "/api/devices/claim", { body: { code: c, name, platform: "Linux" } });

  for (const blank of ["", "  "]) assert.equal((await claim("BBBB-BBBB", blank)).status, 400, "a bad name is not a guess");
  const wrong = await claim("BBBB-BBBB");
  assert.equal(wrong.status, 401);
  assert.deepEqual(await wrong.json(), { error: "wrong or expired pairing code" });
  const held = await claim(code);
  assert.equal(held.status, 429, "even the right code waits");
  assert.equal(held.headers.get("retry-after"), "1");
  await signIn();

  limiterMs += 1000;
  assert.equal((await claim(code)).status, 201);
  assert.equal((await claim("BBBB-BBBB")).status, 401, "the right code cleared the wait");
});

test("a wrong password is refused, then the address waits without any hashing, and success clears it", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);

  const wrong = await send("POST", "/api/auth/login", { body: { password: "not the password" } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("set-cookie"), null);
  assert.equal(signInCalls, 1);

  for (const password of ["not the password", PASSWORD]) {
    const held = await send("POST", "/api/auth/login", { body: { password } });
    assert.equal(held.status, 429, "even the right password waits");
    assert.equal(held.headers.get("retry-after"), "1");
    assert.match(((await held.json()) as { error: string }).error, /Try again in 1 second\./);
  }
  assert.equal(signInCalls, 1, "no password was checked during the wait");

  limiterMs += 1000;
  assert.equal((await send("POST", "/api/auth/login", { body: { password: "still wrong" } })).status, 401);
  const second = await send("POST", "/api/auth/login", { body: { password: PASSWORD } });
  assert.equal(second.status, 429);
  assert.equal(second.headers.get("retry-after"), "2", "the wait doubles");

  limiterMs += 2000;
  await signIn();
  assert.equal((await send("POST", "/api/auth/login", { body: { password: "wrong again" } })).status, 401);
  limiterMs += 1000;
  assert.equal((await send("POST", "/api/auth/login", { body: { password: "wrong again" } })).status, 401, "success started the count over: one second was enough");
});

test("a burst of parallel wrong passwords is held back after the first, so guesses cannot outrun the wait", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const burst = await Promise.all(Array.from({ length: 20 }, (_, i) => send("POST", "/api/auth/login", { body: { password: `guess number ${i}` } })));
  const statuses = burst.map((r) => r.status).sort();
  assert.deepEqual(statuses, [401, ...Array(19).fill(429)], "one guess was checked, the rest waited");
  assert.equal(signInCalls, 1);
  const setupBurst = await Promise.all(Array.from({ length: 20 }, () => send("POST", "/api/auth/setup", { body: { code: "ZZZZZ-ZZZZZ", password: PASSWORD } })));
  assert.ok(setupBurst.every((r) => r.status === 409), "setup is closed once a password exists");
});

test("password checks from many addresses at once are capped, so they cannot pile up on scrypt", async () => {
  const noLimit = { wait: () => 0, fail() {}, succeed() {}, size: 0 } as ReturnType<typeof createLimiter>;
  await serve(true, noLimit);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const burst = await Promise.all(Array.from({ length: 12 }, (_, i) => send("POST", "/api/auth/login", { body: { password: `guess number ${i}` } })));
  const statuses = burst.map((r) => r.status);
  assert.ok(statuses.every((s) => s === 401 || s === 503), statuses.join());
  assert.ok(statuses.includes(503), "the excess was refused before it was queued");
  assert.ok(signInCalls <= 4, `${signInCalls} checks ran at once`);
});

test("every response, public or not, says it must not be stored by a cache", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const cookie = await signIn();
  for (const [path, c] of [["/api/bots", cookie], ["/api/bots", undefined], ["/", undefined], ["/api/auth/status", undefined], ["/login", undefined]] as const) {
    const res = await send("GET", path, { cookie: c });
    assert.equal(res.headers.get("cache-control"), "no-store", `${path} ${res.status}`);
  }
});

test("a write from another port or site is refused, a write from the app itself and from a plain client is not", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const cookie = await signIn();
  for (const site of ["same-site", "cross-site"]) {
    const res = await send("POST", "/api/auth/logout-all", { cookie, headers: { "Sec-Fetch-Site": site } });
    assert.equal(res.status, 403, site);
  }
  assert.equal((await send("GET", "/api/bots", { cookie, headers: { "Sec-Fetch-Site": "same-site" } })).status, 200, "reads are not writes");
  assert.equal((await send("POST", "/api/auth/logout-all", { cookie, headers: { "Sec-Fetch-Site": "same-origin" } })).status, 200);
});

test("a refused or impossible attempt does not lengthen the wait: only a wrong password does", async () => {
  let charged = 0;
  const counting = { ...createLimiter({ now: () => limiterMs }), fail: () => void charged++ } as ReturnType<typeof createLimiter>;
  await serve(true, counting);
  const login = (password: string) => send("POST", "/api/auth/login", { body: { password } });
  assert.equal((await login(PASSWORD)).status, 409, "no password yet");
  assert.equal(charged, 0, "that cost the address nothing, so first-run setup is not delayed");
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  assert.equal((await login("not the password")).status, 401);
  assert.equal(charged, 1);
});

test("the session cookie is HttpOnly, SameSite=Strict, for the whole site, lasts 30 days, and is Secure over HTTPS", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const flags = async (headers: Record<string, string>) => {
    const res = await send("POST", "/api/auth/login", { body: { password: PASSWORD }, headers });
    assert.equal(res.status, 200);
    const [pair, ...rest] = res.headers.get("set-cookie")!.split(";").map((p) => p.trim());
    assert.match(pair!, new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}$`));
    return rest;
  };
  const plain = await flags({});
  assert.deepEqual(plain, ["HttpOnly", "SameSite=Strict", "Path=/", `Max-Age=${SESSION_MS / 1000}`]);
  assert.deepEqual(await flags({ "X-Forwarded-Proto": "https" }), [...plain, "Secure"]);
});

test("signing out ends that session, signing out everywhere ends them all, and an expired one is refused", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const a = await signIn();
  const b = await signIn();
  assert.equal((await send("GET", "/api/bots", { cookie: a })).status, 200);
  assert.deepEqual(await (await send("GET", "/api/auth/status", { cookie: a })).json(), { signInRequired: true, setupNeeded: false, signedIn: true });

  const out = await send("POST", "/api/auth/logout", { cookie: a });
  assert.equal(out.status, 200);
  assert.match(out.headers.get("set-cookie")!, new RegExp(`^${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`));
  assert.equal((await send("GET", "/api/bots", { cookie: a })).status, 401);
  assert.equal((await send("GET", "/api/bots", { cookie: b })).status, 200, "the other session goes on");

  const c = await signIn();
  assert.equal((await send("POST", "/api/auth/logout-all", { cookie: b })).status, 200);
  for (const cookie of [b, c]) assert.equal((await send("GET", "/api/bots", { cookie })).status, 401);

  const d = await signIn();
  const raw = d.split("=")[1]!;
  const stored = JSON.stringify(db.prepare("SELECT * FROM sessions").all());
  assert.equal(stored.includes(raw), false, "the database holds only a hash of the token");
  clock = new Date(clock.getTime() + SESSION_MS);
  assert.equal((await send("GET", "/api/bots", { cookie: d })).status, 401, "expired");
});

test("first-run setup needs the code from the terminal, is rate limited, and closes once a password is set", async () => {
  await serve(true);
  const setup = (code: string, password = PASSWORD) => send("POST", "/api/auth/setup", { body: { code, password } });

  assert.equal((await setup(SETUP_CODE, "short")).status, 400);
  const wrong = await setup("ZZZZZ-ZZZZZ");
  assert.equal(wrong.status, 401);
  const held = await setup(SETUP_CODE);
  assert.equal(held.status, 429, "even the right code waits");
  assert.equal(held.headers.get("retry-after"), "1");
  assert.equal(auth.hasPassword(LOCAL_OWNER), false);

  limiterMs += 1000;
  const ok = await setup(" abcde fghjk ");
  assert.equal(ok.status, 200, await ok.clone().text());
  const cookie = ok.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal((await send("GET", "/api/bots", { cookie })).status, 200, "setup signs the owner in");

  const again = await setup(SETUP_CODE, "another long password");
  assert.equal(again.status, 409);
  assert.equal((await send("POST", "/api/auth/login", { body: { password: "another long password" } })).status, 401, "the password did not change");
  limiterMs += 1000;
  assert.equal((await send("GET", "/api/bots", { cookie: await signIn() })).status, 200, "a second sign-in works");
});

test("with sign-in turned off every route works without a session and the status says so", async () => {
  await serve(false);
  assert.equal((await send("GET", "/")).status, 200);
  assert.equal((await send("GET", "/api/bots")).status, 200);
  assert.equal((await send("PUT", "/api/about-me", { body: { text: "hi" } })).status, 200);
  assert.deepEqual(await (await send("GET", "/api/auth/status")).json(), { signInRequired: false, setupNeeded: true, signedIn: true });
  assert.equal((await send("GET", "/api/auth/status", { cookie: `${SESSION_COOKIE}=nonsense` })).status, 200);
});

test("the app will not start with sign-in off on a HOST other than loopback", () => {
  const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(SRC, "..", "main.ts")], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "0.0.0.0", PORT: "0", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_BACKUP_HOURS: "0" },
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /DEORBITAL_NO_SIGN_IN=1 is only allowed when HOST is 127\.0\.0\.1 or ::1, got "0\.0\.0\.0"/);
});

test("an export holds neither the password hash nor the sessions", async () => {
  await serve(true);
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const cookie = await signIn();
  const res = await send("GET", "/api/export?format=json", { cookie });
  assert.equal(res.status, 200);
  const exported = await res.text();
  const secrets = [
    ...(db.prepare("SELECT hash FROM owner_passwords").all() as { hash: string }[]).map((r) => r.hash),
    ...(db.prepare("SELECT token_hash FROM sessions").all() as { token_hash: string }[]).map((r) => r.token_hash),
    cookie.split("=")[1]!,
  ];
  assert.equal(secrets.length, 3);
  for (const secret of secrets) assert.equal(exported.includes(secret), false);
  assert.doesNotMatch(exported, /scrypt\$/);
});
