import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { MODELS, RUNTIMES, type Archive, type SpeechModel } from "../src/speech/catalog.ts";
import { createSpeechPrefs } from "../src/speech/prefs.ts";
import { createSpeechStore, SpeechUnsupported, type SpeechStoreDeps } from "../src/speech/store.ts";
import { createSpeechApi } from "../src/web/speech.ts";
import { HttpError } from "../src/web/http.ts";

// The speech store against a fake GitHub that serves small real .tar.bz2 files: a whole download, a bad checksum, a cut connection
// and its resume, a restart in the middle, Cancel and Delete. The disk is the record, so most checks look at the folder.

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-speech-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** A .tar.bz2 with one top folder holding `files`, and its pin. */
function archive(name: string, files: Record<string, string>): { bytes: Buffer; pin: Archive } {
  const src = join(tmp, "src-" + name);
  mkdirSync(join(src, "top"), { recursive: true });
  for (const [file, text] of Object.entries(files)) writeFileSync(join(src, "top", file), text);
  const out = join(tmp, name + ".tar.bz2");
  execFileSync("tar", ["-cjf", out, "-C", src, "top"]);
  const bytes = readFileSync(out);
  return { bytes, pin: { url: `https://files.test/${name}.tar.bz2`, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } };
}

const noise = (n: number) => Array.from({ length: n }, (_, i) => String((i * 7919) % 104729)).join(" ");

type Served = { status?: number; cutAfter?: number; slow?: boolean };
/** A fetch that serves the archives by URL, honours Range, and can cut the body after some bytes or trickle it out. */
function fakeGitHub(files: Record<string, Buffer>, plan: (url: string) => Served = () => ({})) {
  const asked: { url: string; range: string | null }[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const range = new Headers(init?.headers).get("range");
    asked.push({ url, range });
    const { status, cutAfter, slow } = plan(url);
    if (status) return new Response("nope", { status });
    const whole = files[url];
    if (!whole) return new Response("not found", { status: 404 });
    const from = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
    const body = whole.subarray(from);
    const signal = init?.signal;
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (signal?.aborted) return controller.error(signal.reason);
        if (cutAfter !== undefined && at >= cutAfter) return controller.error(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
        if (at >= body.length) return controller.close();
        if (slow) await new Promise((r) => setTimeout(r, 20));
        controller.enqueue(body.subarray(at, Math.min(at + 256, body.length)));
        at += 256;
      },
    }, { highWaterMark: 0 });
    return new Response(stream, { status: range ? 206 : 200 });
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}

function setup(over: Partial<SpeechStoreDeps> & { plan?: (url: string) => Served; tamper?: boolean } = {}) {
  const runtime = archive("runtime", { "sherpa-onnx-offline": "#!/bin/sh\necho runtime\n" });
  const model = archive("model", { "tokens.txt": "a b c\n", "encoder.onnx": noise(4000) });
  const pin: SpeechModel = { id: "tiny", name: "Tiny", tag: "", description: "A test model.", languages: "English", multilingual: false, ...model.pin };
  const served = Buffer.from(model.bytes);
  if (over.tamper) served[served.length >> 1]! ^= 0xff;
  const github = fakeGitHub({ [runtime.pin.url]: runtime.bytes, [model.pin.url]: served }, over.plan);
  const root = join(tmp, "data", "speech");
  const deps: SpeechStoreDeps = { root, platform: "linux-x64", fetch: github.fetch, runtimes: { "linux-x64": runtime.pin }, models: [pin], freeBytes: () => 10e9, ...over };
  return { store: createSpeechStore(deps), deps, root, pin, github, model };
}

async function settled(store: ReturnType<typeof createSpeechStore>, id = "tiny") {
  for (let i = 0; i < 500; i++) {
    const row = store.list().find((m) => m.id === id)!;
    if (row.state !== "downloading" && row.state !== "unpacking") return row;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("the download never settled");
}

test("a download fetches the runtime once, checks the model, unpacks it without its top folder, and leaves tmp empty", async () => {
  const { store, root, github } = setup();
  assert.equal(store.list()[0]!.state, "none");
  assert.ok(!existsSync(root), "nothing is written until the first download");
  assert.equal(store.download("tiny").state, "downloading");
  const row = await settled(store);
  assert.equal(row.state, "ready", row.error ?? "");
  assert.equal(readFileSync(join(root, "models", "tiny", "tokens.txt"), "utf8"), "a b c\n");
  assert.ok(existsSync(join(root, "runtime", "2.0.3", "sherpa-onnx-offline")));
  assert.deepEqual(readdirSync(join(root, "tmp")), []);
  assert.equal(github.asked.length, 2, "one fetch for the runtime, one for the model");
  assert.ok(store.isReady("tiny"));
  assert.ok(store.diskBytes() > 0);

  store.download("tiny");
  assert.equal(github.asked.length, 2, "asking again for a model already here fetches nothing");
});

test("a file that does not match its checksum is thrown away, and no model folder appears", async () => {
  const { store, root } = setup({ tamper: true });
  store.download("tiny");
  const row = await settled(store);
  assert.equal(row.state, "failed");
  assert.equal(row.error, "the file did not match its checksum, so it was thrown away");
  assert.equal(row.got, 0, "nothing is kept to resume from");
  assert.ok(!existsSync(join(root, "models", "tiny")));
  assert.deepEqual(readdirSync(join(root, "tmp")), []);
});

test("a cut connection keeps what came, and Try again asks for the rest with Range and finishes", async () => {
  let cut = true;
  const { store, root, github, pin } = setup({ plan: (url) => (url.includes("model") && cut ? { cutAfter: 4096 } : {}) });
  store.download("tiny");
  const failed = await settled(store);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "the connection dropped");
  assert.ok(failed.got >= 4096 && failed.got < pin.bytes, `kept ${failed.got} bytes`);

  cut = false;
  store.download("tiny");
  const row = await settled(store);
  assert.equal(row.state, "ready", row.error ?? "");
  assert.equal(github.asked.at(-1)!.range, `bytes=${failed.got}-`, "the second ask resumes where the first stopped");
  assert.ok(existsSync(join(root, "models", "tiny", "encoder.onnx")));
});

test("after a restart, a partial file shows as stopped and a half-unpacked folder is cleared", async () => {
  const { store, deps, root } = setup({ plan: (url) => (url.includes("model") ? { cutAfter: 2048 } : {}) });
  store.download("tiny");
  await settled(store);
  mkdirSync(join(root, "tmp", "tiny.1a2b3c4d.unpack"), { recursive: true });
  const again = createSpeechStore({ ...deps, fetch: fakeGitHub({}).fetch });
  const row = again.list()[0]!;
  assert.equal(row.state, "failed");
  assert.equal(row.error, "it stopped when Deorbital closed");
  assert.ok(row.got > 0);
  assert.ok(!existsSync(join(root, "tmp", "tiny.1a2b3c4d.unpack")), "the new store cleared it at start");
});

test("Cancel stops a download and throws away what it fetched; Delete removes a model", async () => {
  const { store, root } = setup({ plan: (url) => (url.includes("model") ? { slow: true } : {}) });
  store.download("tiny");
  for (let i = 0; i < 200 && store.list()[0]!.step !== "model"; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(store.cancel("tiny").state, "none");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(store.list()[0]!.state, "none", "a cancelled download does not come back as failed");
  assert.ok(!existsSync(join(root, "tmp", "tiny.partial")));

  const done = setup();
  done.store.download("tiny");
  assert.equal((await settled(done.store)).state, "ready");
  assert.equal(done.store.remove("tiny").state, "none");
  assert.ok(!existsSync(join(done.root, "models", "tiny")));
});

test("Download right after Cancel is not undone by the cancelled run finishing", async () => {
  const { store, root } = setup({ plan: (url) => (url.includes("model") ? { slow: true } : {}) });
  store.download("tiny");
  for (let i = 0; i < 200 && store.list()[0]!.step !== "model"; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 60));
  store.cancel("tiny");
  store.download("tiny");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(store.list()[0]!.state, "downloading", "the new download is still tracked after the old one wound down");
  const row = await settled(store);
  assert.equal(row.state, "ready", row.error ?? "");
  assert.ok(existsSync(join(root, "models", "tiny", "encoder.onnx")));
});

test("Delete while a model unpacks stops tar, and the model does not come back", async () => {
  // The runtime unpacks at once. The model's tar runs until it is stopped, so the test does not race a timer on a busy machine.
  let stopped = false;
  const { store, root } = setup({
    unpack: (file, into, signal) => basename(into).startsWith("runtime-")
      ? Promise.resolve(execFileSync("tar", ["-xjf", file, "-C", into, "--strip-components=1"])).then(() => {})
      : new Promise((_resolve, reject) => signal.addEventListener("abort", () => (stopped = true, reject(signal.reason)), { once: true })),
  });
  store.download("tiny");
  for (let i = 0; i < 1000 && store.list()[0]!.state !== "unpacking"; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.list()[0]!.state, "unpacking");
  assert.equal(store.remove("tiny").state, "none");
  assert.ok(stopped, "Delete stops tar");
  const leftovers = () => readdirSync(join(root, "tmp")).filter((n) => n.startsWith("tiny"));
  for (let i = 0; i < 500 && leftovers().length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.list()[0]!.state, "none");
  assert.ok(!existsSync(join(root, "models", "tiny")));
  assert.deepEqual(leftovers(), []);
});

test("two downloads at once cannot both count the same free disk space", async () => {
  const runtime = archive("rt2", { "sherpa-onnx-offline": "x" });
  const a = archive("a", { "m.onnx": noise(3000) });
  const b = archive("b", { "m.onnx": noise(3100) });
  const pin = (id: string, x: { pin: Archive }): SpeechModel => ({ id, name: id, tag: "", description: "", languages: "English", multilingual: false, ...x.pin });
  const room = (x: { pin: Archive }) => x.pin.bytes + Math.ceil(x.pin.bytes * 1.5);
  const github = fakeGitHub({ [runtime.pin.url]: runtime.bytes, [a.pin.url]: a.bytes, [b.pin.url]: b.bytes }, () => ({ slow: true }));
  const store = createSpeechStore({
    root: join(tmp, "speech2"), platform: "linux-x64", fetch: github.fetch, runtimes: { "linux-x64": runtime.pin }, models: [pin("a", a), pin("b", b)],
    freeBytes: () => room(runtime) + room(a) + Math.floor(room(b) / 2),
  });
  store.download("a");
  for (let i = 0; i < 300 && store.list()[0]!.step !== "model"; i++) await new Promise((r) => setTimeout(r, 10));
  store.download("b");
  const second = await settled(store, "b");
  assert.equal(second.state, "failed");
  assert.match(second.error!, /^it needs about \d+ MB free, and the disk has \d+ MB to spare$/);
  assert.equal((await settled(store, "a")).state, "ready");
});

test("an error that is not the network says what it was, instead of blaming the connection", async () => {
  const { store } = setup({ unpack: async () => { throw new Error("tar went away"); } });
  store.download("tiny");
  assert.equal((await settled(store)).error, "something went wrong (tar went away)");
});

test("a machine with no runtime build downloads nothing, and a full disk says how much room it needs", async () => {
  const { store } = setup({ platform: "win32-x64" });
  assert.equal(store.supported, false);
  assert.throws(() => store.download("tiny"), SpeechUnsupported);

  const small = setup({ freeBytes: () => 1000 });
  small.store.download("tiny");
  const row = await settled(small.store);
  assert.equal(row.state, "failed");
  assert.match(row.error!, /^it needs about \d+ MB free, and the disk has 1 MB to spare$/);
});

test("the API chooses only a downloaded model, and deleting the model in use clears the choice", async () => {
  const db = openDb(join(tmp, "app.db"));
  try {
    const { store } = setup();
    const api = createSpeechApi({ store, prefs: createSpeechPrefs(db) });
    assert.throws(() => api.use(LOCAL_OWNER, { id: "tiny" }), (e: unknown) => e instanceof HttpError && e.status === 409);
    assert.throws(() => api.download(LOCAL_OWNER, "nope"), (e: unknown) => e instanceof HttpError && e.status === 404);
    assert.throws(() => api.use(LOCAL_OWNER, { id: "nope" }), (e: unknown) => e instanceof HttpError && e.status === 404);
    api.download(LOCAL_OWNER, "tiny");
    await settled(store);
    assert.equal(api.use(LOCAL_OWNER, { id: "tiny" }).inUse, "tiny");
    assert.equal(api.view(LOCAL_OWNER).inUse, "tiny");
    assert.equal(api.remove(LOCAL_OWNER, "tiny").inUse, null);
    assert.equal(createSpeechPrefs(db).modelId(LOCAL_OWNER), null);
  } finally {
    db.close();
  }
});

test("every runtime and model is pinned to a real SHA-256 and size, from GitHub over https, with a unique id", () => {
  for (const pin of [...Object.values(RUNTIMES), ...MODELS]) {
    assert.match(pin.sha256, /^[0-9a-f]{64}$/, pin.url);
    assert.ok(Number.isInteger(pin.bytes) && pin.bytes > 0, pin.url);
    assert.match(pin.url, /^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/[^/]+\/[\w.-]+\.tar\.bz2$/);
  }
  assert.equal(new Set(MODELS.map((m) => m.id)).size, MODELS.length);
  for (const m of MODELS) assert.match(m.id, /^[a-z0-9-]{1,40}$/, "ids fit the route pattern in server.ts");
});
