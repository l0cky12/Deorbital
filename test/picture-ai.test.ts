import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { PICTURE_IMAGE_MODEL } from "../src/providers/openrouter-image.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { HttpError } from "../src/web/http.ts";
import { createPictureAiApi } from "../src/web/picture-ai.ts";

const BOB = "bob" as OwnerId;
const BASE = "https://openrouter.test/api/v1";
const KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
const OTHER_KEY = "sk-or-v1-fedcba9876543210fedcba9876543210";

/** The first bytes of a PNG are all the server looks at, and the page decodes the rest. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("not decoded here")]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-picture-ai-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

type Call = { url: string; method: string; auth: string | null; body: any };
type Handler = (call: Call) => Response | Promise<Response>;

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const image = (bytes: Buffer = PNG): Response => json({ data: [{ b64_json: bytes.toString("base64"), media_type: "image/png" }], usage: { cost: 0.007 } });
const PRICE_ROW = { id: PICTURE_IMAGE_MODEL, endpoints: [{ provider_slug: "recraft", pricing: [{ billable: "output_image", unit: "image", cost_usd: 0.007 }] }] };

function setup(handler: Handler = (call) => (call.url.endsWith("/images") ? image() : json(PRICE_ROW))) {
  const dir = mkdtempSync(join(tmp, "case-"));
  const db = openDb(join(dir, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, BOB);
  const vault = createVault(db, loadMasterKey(join(dir, "vault.key")));
  const calls: Call[] = [];
  const fetchStub: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    const call: Call = { url: String(input), method: init?.method ?? "GET", auth: headers.get("Authorization"), body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const answer = Promise.resolve(handler(call));
    const signal = init?.signal;
    if (!signal) return answer;
    return Promise.race([answer, new Promise<never>((_, no) => signal.addEventListener("abort", () => no(signal.reason), { once: true }))]);
  };
  const api = createPictureAiApi({ vault, openRouter: { baseUrl: BASE, fetch: fetchStub } });
  const generations = () => calls.filter((c) => c.method === "POST");
  return { db, vault, api, calls, generations };
}
const rejectsWith = (status: number, message?: RegExp) => (e: unknown) => e instanceof HttpError && e.status === status && (message?.test(e.message) ?? true);

test("with no OpenRouter provider, or one with no stored key, the option is not offered and the provider is never called", async () => {
  const { db, vault, api, calls } = setup();
  try {
    assert.deepEqual(await api.status(LOCAL_OWNER), { available: false }, "no provider at all");
    vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
    vault.add(LOCAL_OWNER, { name: "codex", kind: "codex_cli" });
    assert.deepEqual(await api.status(LOCAL_OWNER), { available: false }, "command-line tools make no pictures");
    const router = vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
    assert.equal((await api.status(LOCAL_OWNER)).available, true);
    vault.clearSecret(LOCAL_OWNER, router.id);
    assert.deepEqual(await api.status(LOCAL_OWNER), { available: false }, "a provider whose key was removed");
    await assert.rejects(api.generate(LOCAL_OWNER, { prompt: "a fox" }), rejectsWith(409, /OpenRouter key/));
    assert.equal(calls.filter((c) => c.url.endsWith("/images")).length, 0, "no key, no call to the image endpoint");
    assert.equal(calls.length, 1, "the only call was the public price lookup made while a key existed");
  } finally {
    db.close();
  }
});

test("a key belongs to its owner: another owner's key is never used", async () => {
  const { db, vault, api, calls } = setup();
  try {
    vault.add(BOB, { name: "router", kind: "openrouter", apiKey: OTHER_KEY });
    assert.deepEqual(await api.status(LOCAL_OWNER), { available: false });
    await assert.rejects(api.generate(LOCAL_OWNER, { prompt: "a fox" }), rejectsWith(409));
    assert.deepEqual(calls, []);
    assert.equal((await api.status(BOB)).available, true);
  } finally {
    db.close();
  }
});

test("status names the model and the price OpenRouter lists, and says nothing about a price it does not list", async () => {
  const { db, vault, api } = setup();
  try {
    vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
    assert.deepEqual(await api.status(LOCAL_OWNER), { available: true, model: PICTURE_IMAGE_MODEL, costUsd: 0.007 });
  } finally {
    db.close();
  }
  const lists: [string, () => Response][] = [
    ["a price per token only", () => json({ endpoints: [{ pricing: [{ billable: "output_image", unit: "token", cost_usd: 0.0000016 }] }] })],
    ["a price per size tier only", () => json({ endpoints: [{ pricing: [{ billable: "output_image", unit: "image", cost_usd: 0.01, variant: "2k" }] }] })],
    ["a price of zero", () => json({ endpoints: [{ pricing: [{ billable: "output_image", unit: "image", cost_usd: 0 }] }] })],
    ["no endpoints", () => json({ endpoints: [] })],
    ["a page that is not JSON", () => new Response("<html>", { status: 200 })],
    ["an error", () => json({ error: { message: "gone" } }, 404)],
  ];
  for (const [what, answer] of lists) {
    const t = setup(() => answer());
    try {
      t.vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
      assert.deepEqual(await t.api.status(LOCAL_OWNER), { available: true, model: PICTURE_IMAGE_MODEL, costUsd: null }, what);
    } finally {
      t.db.close();
    }
  }
});

test("the price lookup is public: it sends no key, and one answer is kept for the next look", async () => {
  const { db, vault, api, calls } = setup();
  try {
    vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
    await api.status(LOCAL_OWNER);
    await api.status(LOCAL_OWNER);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `${BASE}/images/models/${PICTURE_IMAGE_MODEL}/endpoints`);
    assert.equal(calls[0]!.auth, null);
  } finally {
    db.close();
  }
});

test("one generate is one provider call for one square picture, and the page gets the image to crop", async () => {
  const { db, vault, api, calls, generations } = setup();
  try {
    vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
    const made = await api.generate(LOCAL_OWNER, { prompt: "  a calm fox  " });
    assert.deepEqual(made, { mediaType: "image/png", data: PNG.toString("base64") });
    assert.equal(calls.length, 1);
    const [call] = generations();
    assert.equal(call!.url, `${BASE}/images`);
    assert.equal(call!.auth, `Bearer ${KEY}`);
    assert.deepEqual(call!.body, { model: PICTURE_IMAGE_MODEL, prompt: "a calm fox", aspect_ratio: "1:1", n: 1 });
    const jpeg = setup(() => image(JPEG));
    try {
      jpeg.vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
      assert.equal((await jpeg.api.generate(LOCAL_OWNER, { prompt: "a fox" })).mediaType, "image/jpeg");
    } finally {
      jpeg.db.close();
    }
  } finally {
    db.close();
  }
});

test("a failed call is not retried, says why in plain words, and never carries the key", async () => {
  const cases: [string, Handler, RegExp][] = [
    ["a server error", () => json({ error: { message: "upstream broke" } }, 500), /answered 500: upstream broke/],
    ["no credit", () => json({ error: { message: "insufficient credits" } }, 402), /no credit left/],
    ["a key OpenRouter refuses", () => json({ error: { message: "bad key" } }, 401), /did not accept the stored key/],
    ["an error that repeats the key back", () => json({ error: { message: `key ${KEY} is not allowed` } }, 400), /answered 400: key \[key hidden\] is not allowed/],
    ["a network failure that names the key", () => Promise.reject(new TypeError(`fetch failed for ${KEY}`)), /Could not make a picture: fetch failed for \[key hidden\]/],
    ["an answer with no picture", () => json({ data: [] }), /sent no picture/],
    ["a picture that is not an image", () => image(Buffer.from("<svg></svg>")), /not a PNG, JPEG or WebP/],
    ["a picture that is far too large", () => json({ data: [{ b64_json: "A".repeat(12 * 1024 * 1024) }] }), /too large/],
    ["a URL in place of the image", () => json({ data: [{ url: "https://example.test/x.png" }] }), /sent no picture/],
  ];
  for (const [what, handler, message] of cases) {
    const { db, vault, api, generations } = setup((call) => (call.method === "POST" ? handler(call) : json(PRICE_ROW)));
    try {
      vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
      await assert.rejects(api.generate(LOCAL_OWNER, { prompt: "a fox" }), (e) => {
        assert.ok(e instanceof HttpError && e.status === 502, what);
        assert.match(e.message, message, what);
        assert.ok(!e.message.includes(KEY) && !String(e.stack).includes(KEY), `${what}: the key is not in the error`);
        return true;
      });
      assert.equal(generations().length, 1, `${what}: one call, no retry`);
    } finally {
      db.close();
    }
  }
});

test("a reply that never ends is cut off at the limit and the stream is cancelled, so it cannot fill memory", async () => {
  let pulled = 0;
  let cancelled = false;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(1024 * 1024).fill(0x41));
    },
    cancel() {
      cancelled = true;
    },
  });
  const { db, vault, api } = setup((call) => (call.method === "POST" ? new Response(endless, { status: 200, headers: { "Content-Type": "application/json" } }) : json(PRICE_ROW)));
  try {
    vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
    await assert.rejects(api.generate(LOCAL_OWNER, { prompt: "a fox" }), rejectsWith(502, /too large/));
    assert.equal(cancelled, true);
    assert.ok(pulled < 30, `read ${pulled} MB before stopping`);
  } finally {
    db.close();
  }
  const big = setup((call) => (call.method === "POST" ? json({ error: { message: "x".repeat(200_000) } }, 500) : json(PRICE_ROW)));
  try {
    big.vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
    await assert.rejects(big.api.generate(LOCAL_OWNER, { prompt: "a fox" }), rejectsWith(502, /answered 500: no reason given/), "an oversized error reply is not read in full, and still fails plainly");
  } finally {
    big.db.close();
  }
});

test("a prompt that is empty, not text, or too long is refused before any call", async () => {
  const { db, vault, api, calls } = setup();
  try {
    vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
    for (const bad of [{ prompt: "" }, { prompt: "   " }, { prompt: 3 }, {}, null, "a fox", { prompt: "x".repeat(501) }]) {
      await assert.rejects(api.generate(LOCAL_OWNER, bad), rejectsWith(400), JSON.stringify(bad)?.slice(0, 40));
    }
    assert.deepEqual(calls, []);
    assert.equal((await api.generate(LOCAL_OWNER, { prompt: "x".repeat(500) })).mediaType, "image/png", "500 is allowed");
  } finally {
    db.close();
  }
});

test("while one picture is being made a second request is refused and costs nothing, and the next one works after", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { db, vault, api, generations } = setup(async (call) => {
    if (call.method === "POST") await gate;
    return call.method === "POST" ? image() : json(PRICE_ROW);
  });
  try {
    vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
    const first = api.generate(LOCAL_OWNER, { prompt: "a fox" });
    await assert.rejects(api.generate(LOCAL_OWNER, { prompt: "a fox" }), rejectsWith(409, /already being made/));
    assert.equal(generations().length, 1);
    release();
    await first;
    await api.generate(LOCAL_OWNER, { prompt: "a fox again" });
    assert.equal(generations().length, 2, "a person's own second click is a second call");
  } finally {
    db.close();
  }
});

test("a caller that goes away cancels the call, and the next request is not blocked by it", async () => {
  const { db, vault, api } = setup((call) => (call.method === "POST" ? new Promise<Response>(() => {}) : json(PRICE_ROW)));
  try {
    vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY });
    for (let i = 0; i < 2; i++) {
      const gone = new AbortController();
      const waiting = api.generate(LOCAL_OWNER, { prompt: "a fox" }, gone.signal);
      gone.abort();
      await assert.rejects(waiting, rejectsWith(499), `try ${i + 1} ends as cancelled, not as "already being made"`);
    }
  } finally {
    db.close();
  }
});

test("the owner's default OpenRouter provider is the one used, else the oldest that has a key", async () => {
  const { db, vault, api, generations } = setup();
  try {
    const withoutKey = vault.add(LOCAL_OWNER, { name: "a", kind: "openrouter", apiKey: "sk-or-v1-0000000000000000000000000000" });
    vault.clearSecret(LOCAL_OWNER, withoutKey.id); // the default, but with no key
    vault.add(LOCAL_OWNER, { name: "b", kind: "openrouter", apiKey: KEY });
    vault.add(LOCAL_OWNER, { name: "c", kind: "openrouter", apiKey: OTHER_KEY });
    await api.generate(LOCAL_OWNER, { prompt: "a fox" });
    assert.equal(generations().at(-1)!.auth, `Bearer ${KEY}`, "the default has no key, so the oldest with a key");
    const c = vault.list(LOCAL_OWNER).find((p) => p.name === "c")!;
    vault.setDefault(LOCAL_OWNER, c.id);
    await api.generate(LOCAL_OWNER, { prompt: "a fox" });
    assert.equal(generations().at(-1)!.auth, `Bearer ${OTHER_KEY}`, "the default with a key wins");
    const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
    vault.setDefault(LOCAL_OWNER, claude.id);
    await api.generate(LOCAL_OWNER, { prompt: "a fox" });
    assert.equal(generations().at(-1)!.auth, `Bearer ${KEY}`, "a default that is not OpenRouter gives way to the oldest OpenRouter provider with a key");
  } finally {
    db.close();
  }
});

// --- the routes, in the running app, against a stand-in for OpenRouter ---

type Fake = { base: string; seen: { method: string; url: string; auth: string | undefined }[]; server: Server };
async function fakeOpenRouter(answer: (url: string) => { status: number; body: unknown }): Promise<Fake> {
  const seen: Fake["seen"] = [];
  const server = createServer((req, res) => {
    req.resume();
    seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization });
    const { status, body } = answer(req.url ?? "");
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server };
}

async function startApp(dir: string, openRouterUrl: string): Promise<{ app: ChildProcess; base: string }> {
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: dir, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0", DEORBITAL_OPENROUTER_URL: openRouterUrl },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const base = await new Promise<string>((resolve, reject) => {
    let out = "";
    app.stdout!.on("data", (d) => {
      out += d;
      const m = /running at (http:\/\/[^\s]+)/.exec(out);
      if (m) resolve(m[1]!);
    });
    app.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
  });
  return { app, base };
}

async function withApp(seed: (vault: ReturnType<typeof createVault>) => void, fake: Fake, run: (call: (method: string, body?: unknown) => Promise<{ status: number; text: string }>) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmp, "app-"));
  const db = openDb(join(dir, "app.db"));
  seed(createVault(db, loadMasterKey(join(dir, "vault.key"))));
  db.close();
  const { app, base } = await startApp(dir, fake.base);
  try {
    await run(async (method, body) => {
      const res = await fetch(`${base}/api/picture-generator`, { method, headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, text: await res.text() };
    });
  } finally {
    app.kill("SIGKILL");
    fake.server.close();
  }
}

test("the app offers the picture generator only with a key, makes one picture per POST, and never sends the key back", { timeout: 120_000 }, async () => {
  const none = await fakeOpenRouter(() => ({ status: 200, body: PRICE_ROW }));
  await withApp((vault) => void vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" }), none, async (call) => {
    assert.deepEqual(JSON.parse((await call("GET")).text), { available: false });
    assert.equal((await call("POST", { prompt: "a fox" })).status, 409);
    assert.deepEqual(none.seen, [], "no key, so OpenRouter was never called");
  });

  const keyed = await fakeOpenRouter((url) => (url.endsWith("/images") ? { status: 200, body: { data: [{ b64_json: PNG.toString("base64") }] } } : { status: 200, body: PRICE_ROW }));
  await withApp((vault) => void vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY }), keyed, async (call) => {
    assert.deepEqual(JSON.parse((await call("GET")).text), { available: true, model: PICTURE_IMAGE_MODEL, costUsd: 0.007 });
    const made = await call("POST", { prompt: "a calm fox" });
    assert.equal(made.status, 200);
    assert.deepEqual(JSON.parse(made.text), { mediaType: "image/png", data: PNG.toString("base64") });
    assert.ok(!made.text.includes(KEY));
    assert.equal((await call("POST", { prompt: "" })).status, 400);
    assert.equal(keyed.seen.filter((c) => c.method === "POST").length, 1, "one POST made one provider call, and the empty prompt made none");
    assert.equal(keyed.seen.find((c) => c.method === "POST")!.auth, `Bearer ${KEY}`);
  });

  const failing = await fakeOpenRouter((url) => (url.endsWith("/images") ? { status: 500, body: { error: { message: `broke for ${KEY}` } } } : { status: 200, body: PRICE_ROW }));
  await withApp((vault) => void vault.add(LOCAL_OWNER, { name: "router", kind: "openrouter", apiKey: KEY }), failing, async (call) => {
    const failed = await call("POST", { prompt: "a fox" });
    assert.equal(failed.status, 502);
    assert.match(failed.text, /broke for \[key hidden\]/);
    assert.ok(!failed.text.includes(KEY), "the error body does not carry the key");
    assert.equal(failing.seen.filter((c) => c.method === "POST").length, 1, "and was not retried");
  });
});
