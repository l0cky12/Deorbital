import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { MODELS } from "../src/speech/catalog.ts";
import { createSpeechPrefs } from "../src/speech/prefs.ts";
import type { SpeechCommand } from "../src/speech/store.ts";
import { BadAudio, Busy, checkWav, createTranscriber, MAX_WAV_BYTES, RunFailed, runSherpa, wordsOf, type SpeechRunner } from "../src/speech/transcribe.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import { createSpeechApi } from "../src/web/speech.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

// POST /api/transcribe and the code behind it, with a fake speech runner: the WAV format it takes, the answers for no model and a
// busy machine, the time limit, and the temporary WAV, which must be gone after every run however it ended.

let tmp: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-transcribe-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

/** A WAV file of silence: `seconds` long, in the format the server takes unless `over` changes it. */
function wav(seconds: number, over: { rate?: number; channels?: number; bits?: number; format?: number; dataSize?: number } = {}): Buffer {
  const { rate = 16000, channels = 1, bits = 16, format = 1 } = over;
  const data = Math.round(seconds * rate) * channels * (bits / 8);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(36 + data, 4);
  head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(format, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE((rate * channels * bits) / 8, 28);
  head.writeUInt16LE((channels * bits) / 8, 32);
  head.writeUInt16LE(bits, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(over.dataSize ?? data, 40);
  return Buffer.concat([head, Buffer.alloc(data)]);
}

const command = (file: string): SpeechCommand => ({ file: "/bin/true", libDir: "/lib", args: ["--model=x", file] });
const fileOf = (c: SpeechCommand) => c.args.at(-1)!;
const leftovers = () => readdirSync(tmp).filter((n) => n.startsWith("deorbital-speech-"));

test("checkWav takes 16 kHz mono 16-bit PCM and says what it wants otherwise", () => {
  assert.equal(checkWav(wav(1.5)).dataBytes, 48000);
  assert.equal(checkWav(wav(0)).dataBytes, 0);
  assert.equal(checkWav(wav(2, { dataSize: 0xffffffff })).dataBytes, 64000, "a streamed header that claims more than came counts what is there");
  const bad: [string, Buffer, RegExp][] = [
    ["not a WAV", Buffer.from("hello there, this is not audio"), /not a WAV file/],
    ["empty", Buffer.alloc(0), /not a WAV file/],
    ["44.1 kHz", wav(1, { rate: 44100 }), /not 16 kHz mono 16-bit PCM/],
    ["stereo", wav(1, { channels: 2 }), /not 16 kHz mono 16-bit PCM/],
    ["8-bit", wav(1, { bits: 8 }), /not 16 kHz mono 16-bit PCM/],
    ["float", wav(1, { format: 3 }), /not 16 kHz mono 16-bit PCM/],
    ["no audio chunk", wav(1).subarray(0, 36), /no audio/],
    ["cut inside the header", wav(1).subarray(0, 30), /cut short/],
  ];
  for (const [name, body, message] of bad) {
    assert.throws(() => checkWav(body), (err) => err instanceof BadAudio && message.test(err.message) && /16 kHz mono 16-bit PCM WAV/.test(err.message), name);
  }
});

test("a recording over 30 minutes is refused, and 30 minutes exactly is taken", () => {
  assert.doesNotThrow(() => checkWav(wav(30 * 60)));
  assert.throws(() => checkWav(wav(30 * 60 + 1)), (err) => err instanceof BadAudio && /longer than 30 minutes/.test(err.message));
  assert.ok(MAX_WAV_BYTES > wav(30 * 60).length, "the upload limit has room for the longest recording and its header");
});

test("wordsOf keeps the spoken pieces and drops the runtime's own log lines", () => {
  const out = [
    "VadModelConfig(silero_vad=...)", "Creating recognizer ...", "Started", "Reading: /tmp/x/recording.wav", "num threads: 2",
    "0.070 -- 3.840:  Ask not what your country can do for you.", "4.5 -- 6.0: Ask   what you can do.", "Elapsed seconds: 0.070 s", "",
  ].join("\n");
  assert.equal(wordsOf(out), "Ask not what your country can do for you. Ask what you can do.");
  assert.equal(wordsOf("Started\nnothing said"), "");
});

test("the transcriber hands the runner the recording in a private temporary file, joins the pieces, and deletes the file", async () => {
  const body = wav(2);
  const seen = { path: "", same: false, mode: 0, limit: 0 };
  const run: SpeechRunner = async (c, limit) => {
    const path = fileOf(c);
    Object.assign(seen, { path, same: readFileSync(path).equals(body), mode: statSync(path).mode & 0o777, limit });
    return "0.1 -- 1.0: hello there\n1.2 -- 1.9: how are you\n";
  };
  const t = createTranscriber({ store: { command: async (_id, file) => command(file) }, run, tmp, limitMs: (s) => 1000 + s * 10.5 });
  assert.equal(await t.transcribe("m", body), "hello there how are you");
  assert.deepEqual({ same: seen.same, mode: seen.mode, limit: seen.limit }, { same: true, mode: 0o600, limit: 1021 });
  assert.ok(seen.path !== "" && !existsSync(seen.path), "the WAV is gone");
  assert.deepEqual(leftovers(), []);
});

test("the temporary WAV is deleted when the runner fails, when it times out, and when the model is missing", async () => {
  const dirs: string[] = [];
  const failing = (error: Error): SpeechRunner => async (c) => {
    dirs.push(fileOf(c));
    throw error;
  };
  const store = { command: async (_id: string, file: string) => command(file) };
  await assert.rejects(createTranscriber({ store, run: failing(new RunFailed("boom")), tmp }).transcribe("m", wav(1)), RunFailed);
  await assert.rejects(createTranscriber({ store, run: failing(new RunFailed("slow", true)), tmp }).transcribe("m", wav(1)), (e) => e instanceof RunFailed && e.timedOut);
  await assert.rejects(createTranscriber({ store: { command: async () => { throw new Error("no model here"); } }, run: async () => "", tmp }).transcribe("m", wav(1)), /no model here/);
  assert.equal(dirs.length, 2);
  for (const file of dirs) assert.ok(!existsSync(file));
  assert.deepEqual(leftovers(), []);
});

test("a second recording while one runs is refused, and the machine is free again once it ends", async () => {
  let release!: () => void;
  let started!: () => void;
  const running = new Promise<void>((r) => (started = r));
  const run: SpeechRunner = async () => {
    started();
    await new Promise<void>((r) => (release = r));
    return "0 -- 1: first";
  };
  const t = createTranscriber({ store: { command: async (_id, file) => command(file) }, run, tmp });
  const first = t.transcribe("m", wav(1));
  await running;
  assert.equal(t.busy, true);
  await assert.rejects(t.transcribe("m", wav(1)), Busy);
  release();
  assert.equal(await first, "first");
  assert.equal(t.busy, false);
  const again = createTranscriber({ store: { command: async (_id, file) => command(file) }, run: async () => "0 -- 1: second", tmp });
  assert.equal(await again.transcribe("m", wav(1)), "second");
  assert.deepEqual(leftovers(), []);
});

test("a recording with no sound in it comes back empty without running the runtime", async () => {
  const t = createTranscriber({ store: { command: async () => { throw new Error("must not run"); } }, run: async () => { throw new Error("must not run"); }, tmp });
  assert.equal(await t.transcribe("m", wav(0)), "");
  assert.equal(t.busy, false);
});

test("the real runner passes only what the program needs, kills it at the time limit, and reports a failing exit", async () => {
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  const script = (name: string, body: string) => {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  process.env.DEORBITAL_TEST_SECRET = "sk-should-not-leak";
  try {
    const env = script("env.sh", 'echo "0 -- 1: secret=[$DEORBITAL_TEST_SECRET] lib=[$LD_LIBRARY_PATH] arg=[$1]"');
    const out = await runSherpa({ file: env, libDir: "/the/lib", args: ["a.wav"] }, 5000);
    assert.equal(wordsOf(out), "secret=[] lib=[/the/lib] arg=[a.wav]");
  } finally {
    delete process.env.DEORBITAL_TEST_SECRET;
  }
  const started = Date.now();
  await assert.rejects(runSherpa({ file: script("slow.sh", "exec sleep 30"), libDir: "/x", args: [] }, 150), (e) => e instanceof RunFailed && e.timedOut && /took too long/.test(e.message));
  assert.ok(Date.now() - started < 5000, "the program was killed, not waited for");
  await assert.rejects(runSherpa({ file: script("fail.sh", "exit 3"), libDir: "/x", args: [] }, 5000), (e) => e instanceof RunFailed && !e.timedOut && /code 3/.test(e.message));
  await assert.rejects(runSherpa({ file: join(bin, "missing"), libDir: "/x", args: [] }, 5000), (e) => e instanceof RunFailed && /missing its program/.test(e.message));
});

// ---- the route ----

const MODEL = MODELS[3]!.id; // Moonshine Tiny

async function app(over: { ready?: boolean; run?: SpeechRunner; use?: boolean } = {}) {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const prefs = createSpeechPrefs(db);
  if (over.use !== false) prefs.setModel(LOCAL_OWNER, MODEL);
  const store = {
    supported: true,
    list: () => [],
    isReady: (id: string) => over.ready !== false && id === MODEL,
    download: () => { throw new Error("unused"); },
    cancel: () => { throw new Error("unused"); },
    remove: () => { throw new Error("unused"); },
    diskBytes: () => 0,
    command: async (_id: string, file: string) => command(file),
  };
  const transcriber = createTranscriber({ store, run: over.run ?? (async () => "0 -- 1: hello from the fake runner"), tmp, limitMs: () => 5000 });
  const speech = createSpeechApi({ store: store as never, prefs, transcriber });
  const server: Server = createWebServer({ owner: LOCAL_OWNER, assets: loadAssets(), allowedHosts: ["127.0.0.1"], auth: noSignIn(db), speech, settings: { listProviders: () => [], getFallback: () => ({ provider: null, model: null }) } } as unknown as WebDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const post = (base: string, body: Buffer | string, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/transcribe`, { method: "POST", headers: { "content-type": "audio/wav", ...headers }, body: body as BodyInit });

test("POST /api/transcribe writes out a WAV with the model in use and returns its words", async () => {
  const base = await app();
  const res = await post(base, wav(1));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { text: "hello from the fake runner" });
  assert.deepEqual(leftovers(), []);
});

test("with no model in use, or one that is no longer downloaded, the answer is a 409 that says where to get one", async () => {
  for (const over of [{ use: false }, { ready: false }]) {
    const res = await post(await app(over), wav(1));
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: "Download a speech model in Settings > Transcription first." });
    rmSync(join(tmp, "app.db"), { force: true });
  }
});

test("anything but 16 kHz mono 16-bit PCM WAV gets a 400 that says what it wants", async () => {
  const base = await app();
  for (const body of [Buffer.from("not audio"), wav(1, { rate: 48000 }), wav(1, { channels: 2 })]) {
    const res = await post(base, body);
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /16 kHz mono 16-bit PCM WAV/);
  }
  assert.deepEqual(leftovers(), []);
});

test("a second recording while one runs gets a 409 busy, before its upload is read", async () => {
  let release!: () => void;
  let started!: () => void;
  const running = new Promise<void>((r) => (started = r));
  let calls = 0;
  const base = await app({
    run: async () => {
      if (++calls > 1) return "0 -- 1: later one";
      started();
      await new Promise<void>((r) => (release = r));
      return "0 -- 1: first one";
    },
  });
  const first = post(base, wav(1));
  await running;
  const second = await post(base, wav(1));
  assert.equal(second.status, 409);
  assert.match(((await second.json()) as { error: string }).error, /Another recording/);
  release();
  assert.deepEqual(await (await first).json(), { text: "first one" });
  assert.equal((await post(base, wav(1))).status, 200, "free again");
});

test("a run that fails is a 502 and one that runs out of time is a 504, and neither leaves audio behind", async () => {
  const failed = await post(await app({ run: async () => { throw new RunFailed("The speech runtime stopped with code 1."); } }), wav(1));
  assert.equal(failed.status, 502);
  assert.match(((await failed.json()) as { error: string }).error, /stopped with code 1/);
  rmSync(join(tmp, "app.db"), { force: true });
  const slow = await post(await app({ run: async () => { throw new RunFailed("Speech to text took too long and was stopped.", true); } }), wav(1));
  assert.equal(slow.status, 504);
  assert.deepEqual(leftovers(), []);
});

test("an upload over the limit is a 413, and the route is behind the same origin check as every other", async () => {
  const base = await app();
  const big = await post(base, Buffer.alloc(MAX_WAV_BYTES + 1));
  assert.equal(big.status, 413);
  const evil = await post(base, wav(1), { origin: "http://evil.test" });
  assert.equal(evil.status, 403);
  const quiet = await fetch(`${base}/api/transcribe`, { method: "GET" });
  assert.notEqual(quiet.status, 200);
});
