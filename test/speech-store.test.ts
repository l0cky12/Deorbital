import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { MODELS, RUNTIMES, VAD, type Archive, type SpeechModel } from "../src/speech/catalog.ts";
import { createSpeechPrefs } from "../src/speech/prefs.ts";
import { createSpeechStore, NotDownloaded, SpeechUnsupported, UnknownModel, type SpeechStoreDeps } from "../src/speech/store.ts";
import { createSpeechApi } from "../src/web/speech.ts";
import { HttpError } from "../src/web/http.ts";

// The speech store against a fake GitHub that serves small real .tar.bz2 files: a whole download in parallel parts, a bad checksum,
// a part that drops and tries again, a cut connection and its resume, a restart in the middle, a server that ignores Range, Cancel
// and Delete. The disk is the record, so most checks look at the folder, and the fake counts every byte it sends, so a resume that
// fetched a byte twice shows up.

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

type Served = { status?: number; cutAfter?: number; slow?: boolean | number; ignoreRange?: boolean };
/**
 * A fetch that serves the archives by URL and honours Range (bytes=a- and bytes=a-b) unless told to ignore it. It can cut a body
 * after some bytes or trickle it out (`slow` is the wait per 256 bytes, 20 ms for true). `sent` counts the bytes each URL sent, and
 * `bodies` how many bodies are open now and the most that were open at once.
 */
function fakeGitHub(files: Record<string, Buffer>, plan: (url: string, range: string | null) => Served = () => ({})) {
  const asked: { url: string; range: string | null }[] = [];
  const sent: Record<string, number> = {};
  const bodies = { open: 0, most: 0 };
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const range = new Headers(init?.headers).get("range");
    asked.push({ url, range });
    const { status, cutAfter, slow, ignoreRange } = plan(url, range);
    if (status) return new Response("nope", { status });
    const whole = files[url];
    if (!whole) return new Response("not found", { status: 404 });
    const asks = range && !ignoreRange ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
    const from = asks ? Number(asks[1]) : 0;
    const body = whole.subarray(from, asks?.[2] ? Number(asks[2]) + 1 : whole.length);
    const signal = init?.signal;
    const wait = slow === true ? 20 : slow || 0;
    let at = 0;
    let open = true;
    const close = () => {
      if (open) (open = false), bodies.open--;
    };
    bodies.open++;
    bodies.most = Math.max(bodies.most, bodies.open);
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (signal?.aborted) return close(), controller.error(signal.reason);
        if (at >= body.length) return close(), controller.close();
        if (cutAfter !== undefined && at >= cutAfter) return close(), controller.error(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
        if (wait) await new Promise((r) => setTimeout(r, wait));
        const piece = body.subarray(at, Math.min(at + 256, body.length));
        controller.enqueue(piece);
        at += piece.length;
        sent[url] = (sent[url] ?? 0) + piece.length;
      },
      cancel: close,
    }, { highWaterMark: 0 });
    return new Response(stream, { status: asks ? 206 : 200 });
  }) as typeof globalThis.fetch;
  return { fetch, asked, sent, bodies };
}

/** The byte ranges asked of `url`, as [from, last] pairs in order. */
const rangesOf = (asked: { url: string; range: string | null }[], url: string) =>
  asked.filter((a) => a.url === url).map((a) => /^bytes=(\d+)-(\d+)$/.exec(a.range ?? "")!.slice(1).map(Number) as [number, number]).sort((a, b) => a[0] - b[0]);

function setup(over: Partial<SpeechStoreDeps> & { plan?: (url: string, range: string | null) => Served; tamper?: boolean; extra?: Record<string, Buffer> } = {}) {
  const runtime = archive("runtime", { "sherpa-onnx-offline": "#!/bin/sh\necho runtime\n" });
  const model = archive("model", { "tokens.txt": "a b c\n", "encoder.onnx": noise(4000) });
  const pin: SpeechModel = { id: "tiny", name: "Tiny", tag: "", description: "A test model.", languages: "English", multilingual: false, files: { "--tokens": "tokens.txt", "--encoder": "encoder.onnx" }, ...model.pin };
  const served = Buffer.from(model.bytes);
  if (over.tamper) served[served.length >> 1]! ^= 0xff;
  const github = fakeGitHub({ [runtime.pin.url]: runtime.bytes, [model.pin.url]: served, ...over.extra }, over.plan);
  const root = join(tmp, "data", "speech");
  const { plan: _plan, tamper: _tamper, extra: _extra, ...storeOver } = over;
  const deps: SpeechStoreDeps = { root, platform: "linux-x64", fetch: github.fetch, runtimes: { "linux-x64": runtime.pin }, models: [pin], vad: null, freeBytes: () => 10e9, retryMs: 1, ...storeOver };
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
  const { store, root, github, pin } = setup();
  assert.equal(store.list()[0]!.state, "none");
  assert.ok(!existsSync(root), "nothing is written until the first download");
  assert.equal(store.download("tiny").state, "downloading");
  const row = await settled(store);
  assert.equal(row.state, "ready", row.error ?? "");
  assert.equal(readFileSync(join(root, "models", "tiny", "tokens.txt"), "utf8"), "a b c\n");
  assert.ok(existsSync(join(root, "runtime", "2.0.3", "sherpa-onnx-offline")));
  assert.deepEqual(readdirSync(join(root, "tmp")), []);
  const part = Math.ceil(pin.bytes / 8);
  assert.deepEqual(rangesOf(github.asked, pin.url), Array.from({ length: 8 }, (_, i) => [i * part, Math.min(pin.bytes, (i + 1) * part) - 1]), "eight parts that tile the file once");
  assert.equal(github.sent[pin.url], pin.bytes);
  assert.ok(store.isReady("tiny"));
  assert.ok(store.diskBytes() > 0);

  const asked = github.asked.length;
  store.download("tiny");
  assert.equal(github.asked.length, asked, "asking again for a model already here fetches nothing");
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

test("the parts download at once, and progress counts every part as it comes", async () => {
  const { store, github, pin } = setup({ plan: (url) => (url.includes("model") ? { slow: true } : {}) });
  store.download("tiny");
  const seen: number[] = [];
  for (let i = 0; i < 500; i++) {
    const row = store.list()[0]!;
    if (row.state !== "downloading") break;
    if (row.step === "model") seen.push(row.got);
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal((await settled(store)).state, "ready");
  assert.ok(github.bodies.most > 1 && github.bodies.most <= 8, `${github.bodies.most} bodies open at once`);
  assert.ok(seen.some((got) => got > 0 && got < pin.bytes), "the row showed a download partway");
  assert.deepEqual(seen, [...seen].sort((x, y) => x - y), "got never goes back");
  assert.ok(seen.every((got) => got <= pin.bytes));
});

test("a part whose connection drops tries again from where it stopped, and the download finishes in one go", async () => {
  let part = 0; // set from this setup's own archive: tar stamps mtimes, so another build of it can differ by a byte
  let cut = true;
  const { store, github, pin } = setup({
    plan: (url, range) => (url.includes("model") && range === `bytes=${2 * part}-${3 * part - 1}` && cut ? ((cut = false), { cutAfter: 512 }) : {}),
  });
  part = Math.ceil(pin.bytes / 8);
  assert.ok(part > 512, "the test model is big enough to cut a part partway");
  store.download("tiny");
  const row = await settled(store);
  assert.equal(row.state, "ready", row.error ?? "");
  assert.equal(cut, false, "the part was cut");
  assert.ok(github.asked.some((a) => a.range === `bytes=${2 * part + 512}-${3 * part - 1}`), "the part asked only for the rest");
  assert.equal(github.sent[pin.url], pin.bytes, "no byte came twice");
});

test("a part GitHub is too busy for tries again, and the download finishes", async () => {
  let busy = 2;
  const { store, root, github, pin } = setup({ plan: (url, range) => (url.includes("model") && range?.startsWith("bytes=0-") && busy-- > 0 ? { status: 503 } : {}) });
  store.download("tiny");
  const row = await settled(store);
  assert.equal(row.state, "ready", row.error ?? "");
  assert.equal(github.asked.filter((a) => a.url === pin.url && a.range?.startsWith("bytes=0-")).length, 3, "the first part asked three times");
  assert.ok(existsSync(join(root, "models", "tiny", "encoder.onnx")));
});

test("a part GitHub refuses fails the download without asking again", async () => {
  const { store, github, pin } = setup({ plan: (url, range) => (url.includes("model") && range?.startsWith("bytes=0-") ? { status: 404 } : {}) });
  store.download("tiny");
  assert.equal((await settled(store)).error, "GitHub answered 404");
  assert.equal(github.asked.filter((a) => a.url === pin.url && a.range?.startsWith("bytes=0-")).length, 1);
});

/** A plan that lets about 3000 bytes of the model through, in pieces of 512 or less, then drops every connection at once. */
function dropsAfter3000() {
  const state = { budget: 3000, cut: true };
  const plan = (url: string): Served => {
    if (!url.includes("model") || !state.cut) return {};
    const grant = Math.min(state.budget, 512);
    state.budget -= grant;
    return { cutAfter: grant };
  };
  return { state, plan };
}

test("a cut connection keeps what came, and Try again asks each part for the rest and finishes", async () => {
  const drops = dropsAfter3000();
  const { store, root, github, pin } = setup({ plan: drops.plan });
  store.download("tiny");
  const failed = await settled(store);
  assert.equal(failed.state, "failed");
  assert.equal(failed.error, "the connection dropped");
  assert.ok(failed.got > 0 && failed.got < pin.bytes, `kept ${failed.got} bytes`);
  assert.equal(failed.got, github.sent[pin.url], "every byte that came is kept");
  assert.ok(existsSync(join(root, "tmp", "tiny.parts")), "a record of which bytes are real");

  drops.state.cut = false;
  const asked = github.asked.length;
  store.download("tiny");
  const row = await settled(store);
  assert.equal(row.state, "ready", row.error ?? "");
  assert.equal(github.sent[pin.url], pin.bytes, "the second run fetched only what was missing");
  assert.ok(github.asked.slice(asked).every((a) => !a.range?.startsWith("bytes=0-") || failed.got < 512), "nothing starts over from the top");
  assert.ok(existsSync(join(root, "models", "tiny", "encoder.onnx")));
  assert.deepEqual(readdirSync(join(root, "tmp")), []);
});

test("after a restart partway through, the row shows as stopped, a half-unpacked folder is cleared, and Try again resumes", async () => {
  const { store, root, pin, deps, model } = setup({ plan: (url) => (url.includes("model") ? { slow: 400 } : {}) });
  store.download("tiny");
  for (let i = 0; i < 300 && !(store.list()[0]!.step === "model" && store.list()[0]!.got > 0); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 700));
  // The process dies here: what is on disk this moment is all the next start has. A copy is that disk; the first store just stops.
  const after = join(tmp, "after-restart");
  cpSync(root, after, { recursive: true });
  store.cancel("tiny");
  mkdirSync(join(after, "tmp", "tiny.1a2b3c4d.unpack"), { recursive: true });

  const github = fakeGitHub({ [pin.url]: model.bytes });
  const again = createSpeechStore({ ...deps, root: after, fetch: github.fetch });
  const row = again.list()[0]!;
  assert.equal(row.state, "failed");
  assert.equal(row.error, "it stopped when Deorbital closed");
  assert.ok(row.got > 0 && row.got < pin.bytes, `kept ${row.got} bytes`);
  assert.ok(!existsSync(join(after, "tmp", "tiny.1a2b3c4d.unpack")), "the new store cleared it at start");

  again.download("tiny");
  const done = await settled(again);
  assert.equal(done.state, "ready", done.error ?? "");
  assert.equal(github.sent[pin.url], pin.bytes - row.got, "only the bytes the record did not have came again");
});

test("saveProgress on quit records every byte on disk, so the next start keeps exactly what the row showed", async () => {
  const { store, root, pin, deps, model } = setup({ plan: (url) => (url.includes("model") ? { slow: 40 } : {}) });
  store.download("tiny");
  for (let i = 0; i < 300 && !(store.list()[0]!.step === "model" && store.list()[0]!.got > 2048); i++) await new Promise((r) => setTimeout(r, 10));
  // Under the half-second save, the record lags what came. saveProgress and the copy run in one go, as a quit does before exit.
  const showed = store.list()[0]!.got;
  store.saveProgress();
  const after = join(tmp, "after-quit");
  cpSync(root, after, { recursive: true });
  store.cancel("tiny");
  assert.ok(showed > 0 && showed < pin.bytes, `showed ${showed} bytes`);

  const github = fakeGitHub({ [pin.url]: model.bytes });
  const again = createSpeechStore({ ...deps, root: after, fetch: github.fetch });
  assert.equal(again.list()[0]!.got, showed, "the next start keeps what the row showed");
  again.download("tiny");
  assert.equal((await settled(again)).state, "ready");
  assert.equal(github.sent[pin.url], pin.bytes - showed);
});

test("a partial file from the one-connection downloads of 0.2.0 resumes from its end", async () => {
  const { store, root, github, pin, model } = setup();
  mkdirSync(join(root, "tmp"), { recursive: true });
  const kept = Math.floor(pin.bytes / 3);
  writeFileSync(join(root, "tmp", "tiny.partial"), model.bytes.subarray(0, kept));
  assert.equal(store.list()[0]!.got, kept);
  store.download("tiny");
  const row = await settled(store);
  assert.equal(row.state, "ready", row.error ?? "");
  assert.equal(github.sent[pin.url], pin.bytes - kept);
});

test("a server that ignores Range gets one connection for the whole file", async () => {
  const { store, github, pin } = setup({ plan: (url) => (url.includes("model") ? { ignoreRange: true } : {}) });
  store.download("tiny");
  const row = await settled(store);
  assert.equal(row.state, "ready", row.error ?? "");
  assert.equal(github.asked.filter((a) => a.url === pin.url).at(-1)!.range, `bytes=0-${pin.bytes - 1}`);
});

test("Cancel stops every part's connection and throws away what it fetched; Delete removes a model", async () => {
  const { store, root, github } = setup({ plan: (url) => (url.includes("model") ? { slow: 50 } : {}) });
  store.download("tiny");
  for (let i = 0; i < 200 && store.list()[0]!.step !== "model"; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(github.bodies.open > 1, "several parts were on their way");
  assert.equal(store.cancel("tiny").state, "none");
  const asked = github.asked.length;
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(github.bodies.open, 0, "every connection closed");
  assert.equal(github.asked.length, asked, "a cancelled run asks for nothing more");
  assert.equal(store.list()[0]!.state, "none", "a cancelled download does not come back as failed");
  assert.equal(store.list()[0]!.got, 0);
  assert.deepEqual(readdirSync(join(root, "tmp")).filter((n) => n.startsWith("tiny")), [], "no partial file and no record");

  const done = setup();
  done.store.download("tiny");
  assert.equal((await settled(done.store)).state, "ready");
  assert.equal(done.store.remove("tiny").state, "none");
  assert.ok(!existsSync(join(done.root, "models", "tiny")));
});

test("Download right after Cancel is not undone by the cancelled run finishing", async () => {
  const { store, root } = setup({ plan: (url) => (url.includes("model") ? { slow: 50 } : {}) });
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
  let started = false; // the fake tar is running and listening for the stop; the state says "unpacking" a little earlier, during the checksum
  const { store, root } = setup({
    unpack: (file, into, signal) => basename(into).startsWith("runtime-")
      ? Promise.resolve(execFileSync("tar", ["-xjf", file, "-C", into, "--strip-components=1"])).then(() => {})
      : new Promise((_resolve, reject) => (started = true, signal.addEventListener("abort", () => (stopped = true, reject(signal.reason)), { once: true }))),
  });
  store.download("tiny");
  for (let i = 0; i < 1000 && !started; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(started, "tar started");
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
  const pin = (id: string, x: { pin: Archive }): SpeechModel => ({ id, name: id, tag: "", description: "", languages: "English", multilingual: false, files: {}, ...x.pin });
  const room = (x: { pin: Archive }) => x.pin.bytes + Math.ceil(x.pin.bytes * 1.5);
  const github = fakeGitHub({ [runtime.pin.url]: runtime.bytes, [a.pin.url]: a.bytes, [b.pin.url]: b.bytes }, () => ({ slow: true }));
  const store = createSpeechStore({
    root: join(tmp, "speech2"), platform: "linux-x64", fetch: github.fetch, runtimes: { "linux-x64": runtime.pin }, models: [pin("a", a), pin("b", b)], vad: null,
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

/** A pinned single file, as the Silero VAD is. */
function vadFile(text = "silero bytes"): { bytes: Buffer; pin: Archive } {
  const bytes = Buffer.from(text);
  return { bytes, pin: { url: "https://files.test/silero_vad.onnx", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), file: "silero_vad.onnx" } };
}

test("a download fetches the VAD file with the runtime, once, and keeps it whole in vad/", async () => {
  const vad = vadFile();
  const { store, root, github, deps } = setup({ vad: vad.pin, extra: { [vad.pin.url]: vad.bytes } });
  store.download("tiny");
  assert.equal((await settled(store)).state, "ready");
  assert.deepEqual(readFileSync(join(root, "vad", "silero_vad.onnx")), vad.bytes);
  assert.equal(github.sent[vad.pin.url], vad.bytes.length);
  assert.deepEqual(readdirSync(join(root, "tmp")), [], "tmp is empty");
  // A second model reuses it.
  const again = createSpeechStore({ ...deps, models: [...deps.models!, { ...deps.models![0]!, id: "tiny2" }] });
  again.download("tiny2");
  await settled(again, "tiny2");
  assert.equal(github.sent[vad.pin.url], vad.bytes.length, "not fetched a second time");
});

test("a VAD file that does not match its checksum fails the download and is not kept", async () => {
  const vad = vadFile();
  const { store, root } = setup({ vad: vad.pin, extra: { [vad.pin.url]: Buffer.from("silero bytez") } });
  store.download("tiny");
  const row = await settled(store);
  assert.equal(row.state, "failed");
  assert.match(row.error!, /did not match its checksum/);
  assert.ok(!existsSync(join(root, "vad")));
});

test("command() is the VAD tool run on the model's files, with the WAV last", async () => {
  const vad = vadFile();
  const { store, root } = setup({ vad: vad.pin, extra: { [vad.pin.url]: vad.bytes } });
  await assert.rejects(store.command("tiny", "/tmp/a.wav"), NotDownloaded);
  await assert.rejects(store.command("nope", "/tmp/a.wav"), UnknownModel);
  store.download("tiny");
  await settled(store);
  const command = await store.command("tiny", "/tmp/a.wav");
  assert.equal(command.file, join(root, "runtime", "2.0.3", "bin", "sherpa-onnx-vad-with-offline-asr"));
  assert.equal(command.libDir, join(root, "runtime", "2.0.3", "lib"));
  assert.deepEqual(command.args.slice(0, 3), [`--silero-vad-model=${join(root, "vad", "silero_vad.onnx")}`, `--tokens=${join(root, "models", "tiny", "tokens.txt")}`, `--encoder=${join(root, "models", "tiny", "encoder.onnx")}`]);
  assert.match(command.args[3]!, /^--num-threads=[1-4]$/);
  assert.equal(command.args.at(-1), "/tmp/a.wav");
  assert.equal(command.args.length, 5);
});

test("a machine whose runtime came before the VAD file fetches it on the first recording", async () => {
  const vad = vadFile();
  const { store, deps, root, github } = setup({ extra: { [vad.pin.url]: vad.bytes } });
  store.download("tiny");
  await settled(store);
  assert.ok(!existsSync(join(root, "vad")), "this install has no VAD file");
  const later = createSpeechStore({ ...deps, vad: vad.pin });
  const command = await later.command("tiny", "/tmp/a.wav");
  assert.deepEqual(readFileSync(join(root, "vad", "silero_vad.onnx")), vad.bytes);
  assert.match(command.args[0]!, /^--silero-vad-model=.*silero_vad\.onnx$/);
  assert.equal(github.sent[vad.pin.url], vad.bytes.length);
});

test("the list sent to the page names no file paths or flags", () => {
  const { store } = setup();
  for (const row of store.list()) assert.deepEqual(Object.keys(row).filter((k) => ["url", "sha256", "files", "file"].includes(k)), []);
});

test("every runtime and model is pinned to a real SHA-256 and size, from GitHub over https, with a unique id", () => {
  assert.match(VAD.sha256, /^[0-9a-f]{64}$/);
  assert.match(VAD.url, /^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/asr-models\/silero_vad\.onnx$/);
  assert.equal(VAD.file, "silero_vad.onnx");
  for (const m of MODELS) {
    assert.ok(Object.keys(m.files).length >= 2, `${m.id} has its flags`);
    for (const [flag, file] of Object.entries(m.files)) {
      assert.match(flag, /^--[a-z-]+$/, m.id);
      assert.match(file, /^[\w.-]+$/, `${m.id} ${flag} stays inside the model's folder`);
    }
    assert.ok("--tokens" in m.files, `${m.id} names its tokens file`);
  }
  for (const pin of [...Object.values(RUNTIMES), ...MODELS]) {
    assert.match(pin.sha256, /^[0-9a-f]{64}$/, pin.url);
    assert.ok(Number.isInteger(pin.bytes) && pin.bytes > 0, pin.url);
    assert.match(pin.url, /^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/[^/]+\/[\w.-]+\.tar\.bz2$/);
  }
  assert.equal(new Set(MODELS.map((m) => m.id)).size, MODELS.length);
  for (const m of MODELS) assert.match(m.id, /^[a-z0-9-]{1,40}$/, "ids fit the route pattern in server.ts");
});
