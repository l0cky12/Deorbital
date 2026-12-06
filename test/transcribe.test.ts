import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, test } from "node:test";
import { createAuth } from "../src/auth/auth.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createSpeechPrefs } from "../src/speech/prefs.ts";
import { createTranscriber, MAX_WAV_BYTES, NotWav, textOf, wavStart, type TranscriberDeps } from "../src/speech/transcribe.ts";
import { createAuthApi } from "../src/web/auth.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import { createSpeechApi, type SpeechDeps } from "../src/web/speech.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

// POST /api/transcribe over the real server and transcriber, with a shell script standing in for sherpa-onnx. The script records
// its arguments and the WAV it was given, so the tests see what the real program would run on. Every recording is made up here.

let tmp: string;
let dir: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-transcribe-"));
  dir = join(tmp, "program");
  mkdirSync(dir);
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

/** A WAV header and `seconds` of silence. */
function wav({ rate = 16_000, channels = 1, bits = 16, seconds = 1, list = false } = {}): Buffer {
  const data = Buffer.alloc(Math.round(rate * channels * (bits / 8) * seconds));
  const extra = list ? Buffer.concat([Buffer.from("LIST"), Buffer.from([4, 0, 0, 0]), Buffer.from("INFO")]) : Buffer.alloc(0);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + extra.length + data.length, 4);
  head.write("WAVE", 8);
  head.write("fmt ", 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * channels * (bits / 8), 28);
  head.writeUInt16LE(channels * (bits / 8), 32);
  head.writeUInt16LE(bits, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head.subarray(0, 36), extra, head.subarray(36), data]);
}

/** A stand-in for sherpa-onnx-vad-with-offline-asr: it saves its pid, arguments and WAV in `dir`, then runs `body`. */
function program(body: string): string {
  const path = join(dir, "sherpa");
  writeFileSync(path, `#!/bin/sh\necho $$ > "${dir}/pid"\nfor a; do echo "$a"; wav=$a; done > "${dir}/args"\ncp "$wav" "${dir}/seen.wav"\nenv > "${dir}/env"\n${body}\n`, { mode: 0o755 });
  return path;
}

const once = async function* (chunk: Buffer) {
  yield chunk;
};

const SPEAKS = 'echo "Creating recognizer ..." >&2\necho "0.070 -- 1.000: hello there"\necho "1.500 -- 2.000:  world "';
const recordings = () => (existsSync(join(tmp, "speech-tmp")) ? readdirSync(join(tmp, "speech-tmp")) : []);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function app({ body = SPEAKS, model = "moonshine-tiny" as string | null, signIn = false, ...over }: { body?: string; model?: string | null; signIn?: boolean } & Partial<TranscriberDeps> = {}) {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const prefs = createSpeechPrefs(db);
  if (model) prefs.setModel(LOCAL_OWNER, model);
  const store = { supported: true, list: () => [], isReady: (id: string) => id === "moonshine-tiny", download: () => null, cancel: () => null, remove: () => null, diskBytes: () => 0 } as unknown as SpeechDeps["store"];
  const transcriber = createTranscriber({ tmp: join(tmp, "speech-tmp"), engine: async () => ({ bin: program(body), vad: "/speech/vad/silero_vad.onnx", asr: ["--tokens=/speech/models/moonshine-tiny/tokens.txt"] }), ...over });
  const speech = createSpeechApi({ store, prefs, transcriber });
  const auth = signIn ? createAuthApi({ auth: createAuth(db, { required: true }), owner: LOCAL_OWNER }) : noSignIn(db);
  const server: Server = createWebServer({ owner: LOCAL_OWNER, assets: {}, allowedHosts: ["127.0.0.1"], auth, speech, settings: {} } as unknown as WebDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/transcribe`;
}

const send = async (url: string, body: Buffer, init: RequestInit = {}) => {
  const res = await fetch(url, { method: "POST", body: new Blob([new Uint8Array(body)]), ...init });
  return { status: res.status, body: (await res.json()) as { text?: string; error?: string } };
};

test("a recording comes back as its pieces joined by a space, and its temporary file is gone", async (t) => {
  process.env.SPEECH_TEST_KEY = "sk-not-for-the-speech-program";
  t.after(() => delete process.env.SPEECH_TEST_KEY);
  const url = await app();
  const audio = wav({ seconds: 2 });
  assert.deepEqual(await send(url, audio, { headers: { "content-type": "audio/wav" } }), { status: 200, body: { text: "hello there world" } });
  const args = readFileSync(join(dir, "args"), "utf8").trim().split("\n");
  assert.deepEqual(args.slice(0, 2), ["--silero-vad-model=/speech/vad/silero_vad.onnx", "--tokens=/speech/models/moonshine-tiny/tokens.txt"]);
  assert.match(args[2]!, /^--num-threads=[1-4]$/);
  assert.match(args[3]!, /speech-tmp\/transcribe-[0-9a-f-]{36}\.wav$/);
  assert.deepEqual(readFileSync(join(dir, "seen.wav")), audio, "the program reads the WAV as it was sent");
  assert.ok(!existsSync(args[3]!));
  assert.deepEqual(recordings(), []);
  assert.doesNotMatch(readFileSync(join(dir, "env"), "utf8"), /SPEECH_TEST_KEY/, "the program gets none of the server's environment");
});

test("a header written before the recording ended gets its real sizes, and a WAV with extra chunks is read", async () => {
  const url = await app();
  const audio = wav({ seconds: 1, list: true });
  const unsized = Buffer.from(audio);
  unsized.writeUInt32LE(0xffffffff, 4);
  unsized.writeUInt32LE(0xffffffff, unsized.indexOf("data") + 4);
  assert.equal((await send(url, unsized)).status, 200);
  assert.deepEqual(readFileSync(join(dir, "seen.wav")), audio);
});

test("no model in use is a 409 that says to download one, and nothing runs", async () => {
  const url = await app({ model: null });
  assert.deepEqual(await send(url, wav()), { status: 409, body: { error: "Download a speech model in Settings > Transcription first" } });
  assert.ok(!existsSync(join(dir, "pid")));
});

test("anything but a 16 kHz mono 16-bit PCM WAV is a 400 that says what it expects, and leaves no file", async () => {
  const url = await app();
  const cases: [Buffer, RegExp][] = [
    [wav({ rate: 44_100, channels: 2 }), /this one is PCM, stereo, 44.1 kHz, 16-bit$/],
    [wav({ bits: 8 }), /this one is PCM, mono, 16 kHz, 8-bit$/],
    [Buffer.from("ID3 not a wav at all, an mp3 maybe"), /this is not a WAV file$/],
    [Buffer.alloc(0), /the request was empty$/],
    [wav({ seconds: 0 }), /this WAV has no audio$/],
  ];
  for (const [body, says] of cases) {
    const res = await send(url, body);
    assert.equal(res.status, 400);
    assert.match(res.body.error!, /^send a WAV of 16 kHz mono 16-bit PCM audio; /);
    assert.match(res.body.error!, says);
  }
  assert.ok(!existsSync(join(dir, "pid")));
  assert.deepEqual(recordings(), []);
});

test("over 30 minutes is a 413, by Content-Length up front or counted as it streams in", async () => {
  const url = await app();
  const big = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { "content-length": String(MAX_WAV_BYTES + 1) } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c)).on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.write(wav().subarray(0, 44));
  });
  assert.equal(big.status, 413);
  assert.equal(JSON.parse(big.body).error, "a recording can be up to 30 minutes long");

  const streamed = await new Promise<number>((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { "transfer-encoding": "chunked" } }, (res) => (res.resume(), resolve(res.statusCode!)));
    req.on("error", (err) => ((err as NodeJS.ErrnoException).code === "EPIPE" || (err as NodeJS.ErrnoException).code === "ECONNRESET" ? undefined : reject(err)));
    req.write(wav().subarray(0, 44));
    const mb = Buffer.alloc(1024 * 1024);
    const pump = (left: number): void => {
      if (left <= 0 || req.destroyed) return void req.end();
      if (req.write(mb)) pump(left - 1);
      else req.once("drain", () => pump(left - 1));
    };
    pump(Math.ceil(MAX_WAV_BYTES / mb.length) + 1);
  });
  assert.equal(streamed, 413);
  for (let i = 0; i < 100 && recordings().length; i++) await sleep(10);
  assert.deepEqual(recordings(), []);
  assert.ok(!existsSync(join(dir, "pid")));
});

test("a second recording while one runs is a 409 busy, and the first still finishes", async () => {
  const url = await app({ body: `while [ ! -f "${dir}/go" ]; do sleep 0.02; done\n${SPEAKS}` });
  const first = send(url, wav());
  for (let i = 0; i < 300 && !existsSync(join(dir, "pid")); i++) await sleep(10);
  assert.deepEqual(await send(url, wav()), { status: 409, body: { error: "busy with another recording; try again when it finishes" } });
  writeFileSync(join(dir, "go"), "");
  assert.deepEqual(await first, { status: 200, body: { text: "hello there world" } });
  assert.deepEqual(recordings(), []);
  assert.equal((await send(url, wav())).status, 200, "the next one runs once the first is done");
});

test("a program that runs past its time limit is killed, answers 504, and its recording is deleted", async () => {
  const limits: number[] = [];
  const url = await app({ body: "exec sleep 30", timeLimitMs: (seconds) => (limits.push(seconds), 300) });
  assert.deepEqual(await send(url, wav({ seconds: 3 })), { status: 504, body: { error: "writing out the recording ran past its time limit, so it was stopped" } });
  assert.deepEqual(limits, [3], "the limit is worked out from the recording's length");
  assert.ok(!alive(Number(readFileSync(join(dir, "pid"), "utf8"))), "the program is gone");
  assert.deepEqual(recordings(), []);
});

test("the default time limit is twice the recording, and at least a minute", async () => {
  let limit = 0;
  const transcriber = createTranscriber({ tmp: join(tmp, "speech-tmp"), engine: async () => ({ bin: "x", vad: "v", asr: [] }), run: async (_b, _a, o) => ((limit = o.timeoutMs), "") });
  await transcriber.transcribe("m", once(wav({ seconds: 10 })), NaN, new AbortController().signal);
  assert.equal(limit, 60_000);
  await transcriber.transcribe("m", once(wav({ seconds: 45 })), NaN, new AbortController().signal);
  assert.equal(limit, 90_000);
});

test("a program that fails answers 500 with its last line, and its recording is deleted", async () => {
  const url = await app({ body: 'echo "loading" >&2\necho "Failed to load model" >&2\nexit 1' });
  assert.deepEqual(await send(url, wav()), { status: 500, body: { error: "the speech model failed (Failed to load model)" } });
  assert.deepEqual(recordings(), []);
});

test("leaving mid-run stops the program, deletes the recording, and frees the machine for the next one", async () => {
  const url = await app({ body: `if [ ! -f "${dir}/slept" ]; then touch "${dir}/slept"; exec sleep 30; fi\n${SPEAKS}` });
  const leave = new AbortController();
  const gone = fetch(url, { method: "POST", body: new Blob([new Uint8Array(wav())]), signal: leave.signal }).catch(() => null);
  for (let i = 0; i < 300 && !existsSync(join(dir, "pid")); i++) await sleep(10);
  const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
  leave.abort();
  await gone;
  for (let i = 0; i < 300 && (alive(pid) || recordings().length); i++) await sleep(10);
  assert.ok(!alive(pid));
  assert.deepEqual(recordings(), []);
  assert.deepEqual(await send(url, wav()), { status: 200, body: { text: "hello there world" } });
});

test("the route needs a session and refuses another site, like every /api route", async () => {
  const url = await app({ signIn: true });
  assert.deepEqual(await send(url, wav()), { status: 401, body: { error: "sign in required" } });
  const open = await app();
  assert.equal((await send(open, wav(), { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await send(open, wav(), { headers: { origin: "https://evil.test" } })).status, 403);
  assert.ok(!existsSync(join(dir, "pid")));
});

test("a recording a crash left behind is deleted at start", () => {
  const folder = join(tmp, "speech-tmp");
  mkdirSync(folder);
  writeFileSync(join(folder, "transcribe-left.wav"), "x");
  writeFileSync(join(folder, "runtime-2.0.3.partial"), "kept");
  createTranscriber({ tmp: folder, engine: async () => ({ bin: "x", vad: "v", asr: [] }) });
  assert.deepEqual(readdirSync(folder), ["runtime-2.0.3.partial"]);
});

test("the header check and the output reader", () => {
  assert.equal(wavStart(wav()), 44);
  assert.equal(wavStart(wav({ list: true })), 56);
  assert.equal(wavStart(wav().subarray(0, 30)), null, "more bytes are needed");
  assert.throws(() => wavStart(Buffer.from("RIFF\0\0\0\0WAVEdata\0\0\0\0")), NotWav);
  assert.equal(textOf("Started\n0.070 -- 3.840: Ask not.\n4.0 -- 5.5: \n6.000 -- 7.000:  Ask what. \nElapsed seconds: 0.07\n"), "Ask not. Ask what.");
  assert.equal(textOf(""), "");
});
