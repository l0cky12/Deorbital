import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { RUNTIME_VERSION } from "../src/speech/catalog.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { browserMissing } from "./browser.ts";

// The mic in the chat box, in a real Chromium with its fake microphone playing a 440 Hz tone, against the real app. The speech
// runtime is a small shell script standing in for sherpa-onnx's tool: it logs its arguments, keeps the WAV it was given so the test
// can check what the page recorded, and prints one piece of text. So the page, the route, the command and the runner are all real.
// One more run, off unless SPEECH_REAL_ROOT is set, uses the real runtime and Moonshine Tiny on a known sentence.

const MODEL = "moonshine-tiny";
const TONE_HZ = 440;
const TONE_RATE = 48_000;
const WORDS = "spoken words from the fake runtime";

/** A mono 16-bit WAV of a sine at `hz`. */
function tone(seconds: number, hz: number, rate: number): Buffer {
  const n = Math.round(seconds * rate);
  const body = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) body.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 0.5 * 32767), i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(36 + body.length, 4);
  head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(body.length, 40);
  return Buffer.concat([head, body]);
}

/** What a WAV from the page holds: its format, length, and the pitch of a sine in it, counted from rising zero crossings. */
function describeWav(wav: Buffer) {
  assert.equal(wav.toString("latin1", 0, 4), "RIFF");
  assert.equal(wav.toString("latin1", 8, 12), "WAVE");
  const rate = wav.readUInt32LE(24);
  const data = wav.subarray(44);
  const n = data.length / 2;
  // The pitch between the first and last rising crossing, so quiet at either end (the device warming up) does not count.
  let crossings = 0;
  let first = -1;
  let last = -1;
  for (let i = 1; i < n; i++) {
    if (data.readInt16LE((i - 1) * 2) < 0 && data.readInt16LE(i * 2) >= 0) {
      if (first < 0) first = i;
      last = i;
      crossings++;
    }
  }
  return { format: wav.readUInt16LE(20), channels: wav.readUInt16LE(22), rate, bits: wav.readUInt16LE(34), declared: wav.readUInt32LE(40), bytes: data.length, seconds: n / rate, hz: ((crossings - 1) * rate) / (last - first) };
}

type Run = { tmp: string; base: string; botId: string; app: ChildProcess; stub: Server };

/** The app on a throwaway data folder, with a provider and a bot, and `speech` staged as its speech folder. */
async function startApp(prefix: string, stageSpeech: (speechRoot: string, tmp: string) => void): Promise<Run> {
  const tmp = mkdtempSync(join(tmpdir(), prefix));
  const stub = createServer((_req, res) => void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [] })));
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  const db = openDb(join(tmp, "app.db"));
  const providerId = createVault(db, loadMasterKey(join(tmp, "vault.key"))).add(LOCAL_OWNER, { name: "stub", kind: "openrouter", apiKey: "k" }).id;
  db.close();
  stageSpeech(join(tmp, "speech"), tmp);
  const app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: tmp, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", DEORBITAL_OPENROUTER_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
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
  const res = await fetch(`${base}/api/bots`, {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: base },
    body: JSON.stringify({ name: "Talker", instructions: "Reply.", providerId, model: "stub/model", tools: [], skills: [] }),
  });
  assert.equal(res.status, 201);
  return { tmp, base, botId: ((await res.json()) as { id: string }).id, app, stub };
}

async function stopApp(run: Run | undefined) {
  if (!run) return;
  run.app.kill();
  await new Promise<void>((r) => run.stub.close(() => r()));
  rmSync(run.tmp, { recursive: true, force: true });
}

const useModel = async (run: Run) => {
  const res = await fetch(`${run.base}/api/speech/model`, { method: "PUT", headers: { "Content-Type": "application/json", origin: run.base }, body: JSON.stringify({ id: MODEL }) });
  assert.equal(res.status, 200);
};

/** Counts the page's getUserMedia calls and keeps the last stream, so a test can see the microphone was let go. */
const WATCH_MIC = () => {
  const media = navigator.mediaDevices;
  const w = window as unknown as { __gum: { calls: number; stream: MediaStream | null } };
  w.__gum = { calls: 0, stream: null };
  const real = media?.getUserMedia?.bind(media);
  if (real) {
    media.getUserMedia = async (c) => {
      w.__gum.calls++;
      return (w.__gum.stream = await real(c));
    };
  }
};
const gum = (page: Page) => page.evaluate(() => (window as unknown as { __gum: { calls: number; stream: MediaStream | null } }).__gum.calls);
const micLive = (page: Page) => page.evaluate(() => (window as unknown as { __gum: { stream: MediaStream | null } }).__gum.stream?.getTracks().some((t) => t.readyState === "live") ?? false);

const FAKE_MIC = (wav: string) => ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`];

/** `refuse` makes getUserMedia fail the way a browser does when the person said no ("NotAllowedError") or there is no microphone ("NotFoundError"). */
async function openChat(browser: Browser, run: Run, options: Parameters<Browser["newContext"]>[0] = { viewport: { width: 1000, height: 800 } }, refuse?: string) {
  const context = await browser.newContext(options);
  await context.addInitScript(WATCH_MIC);
  if (refuse) await context.addInitScript((name) => void (navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("refused", name))), refuse);
  const page = await context.newPage();
  await page.goto(`${run.base}/?bot=${run.botId}`);
  await page.waitForFunction(() => !(document.querySelector("#input") as HTMLTextAreaElement).disabled);
  return { page, context };
}

describe("the mic in the chat box", { skip: browserMissing(), timeout: 180_000 }, () => {
  let run: Run;
  let browser: Browser;
  let log = "";
  let kept = "";
  let fail = "";
  let toneFile = "";

  const runs = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);

  before(async () => {
    run = await startApp("deorbital-mic-", (root, tmp) => {
      const fake = join(tmp, "fake");
      mkdirSync(fake, { recursive: true });
      log = join(fake, "runs.log");
      kept = join(fake, "last.wav");
      fail = join(fake, "fail");
      toneFile = join(fake, "tone.wav");
      writeFileSync(toneFile, tone(3, TONE_HZ, TONE_RATE));
      const runtime = join(root, "runtime", RUNTIME_VERSION);
      mkdirSync(join(runtime, "bin"), { recursive: true });
      mkdirSync(join(runtime, "lib"));
      const program = join(runtime, "bin", "sherpa-onnx-vad-with-offline-asr");
      writeFileSync(program, `#!/bin/sh\necho "$*" >> "${log}"\nfor last; do :; done\ncp "$last" "${kept}"\n[ -e "${fail}" ] && exit 3\nsleep 0.8\necho "Started"\necho "0.10 -- 1.00: ${WORDS}"\n`);
      chmodSync(program, 0o755);
      mkdirSync(join(root, "models", MODEL), { recursive: true });
      mkdirSync(join(root, "vad"));
      writeFileSync(join(root, "vad", "silero_vad.onnx"), "");
    });
    browser = await chromium.launch({ args: FAKE_MIC(toneFile) });
  });
  after(async () => {
    await browser?.close();
    await stopApp(run);
  });

  test("with no model in use the mic opens a popover that leads to Settings, and never asks for the microphone", async () => {
    const { page, context } = await openChat(browser, run);
    assert.equal(await page.locator("#mic").isEnabled(), true);
    await page.locator("#mic").click();
    const pop = page.locator("#mic-pop");
    await pop.waitFor();
    assert.match(await pop.innerText(), /Speech to text needs a model first/);
    assert.equal(await pop.getByRole("link", { name: "Open Settings" }).getAttribute("href"), "/settings#/settings/transcription");
    assert.equal(await page.locator("#rec").isVisible(), false);
    assert.equal(await gum(page), 0, "the microphone was not asked for");
    await page.keyboard.press("Escape");
    await pop.waitFor({ state: "hidden" });
    await context.close();
  });

  test("click the mic, talk, press Enter: the words land after what was typed, unsent", async () => {
    await useModel(run);
    const { page, context } = await openChat(browser, run);
    const send = page.locator("#send");
    await page.locator("#input").fill("hello");
    assert.equal(await send.isEnabled(), true);
    await page.locator("#mic").click();

    // The pill takes the mic's place: X, a dot, the time, a waveform and the check. Send waits.
    await page.locator("#rec").waitFor();
    assert.equal(await page.locator("#mic").isVisible(), false);
    assert.equal(await page.locator("#rec-cancel").getAttribute("aria-label"), "Throw the recording away");
    assert.equal(await page.locator("#rec-done").getAttribute("aria-label"), "Done: write out what I said");
    assert.equal(await send.isDisabled(), true, "Send is greyed out while recording");
    assert.equal(await page.locator("#input").inputValue(), "hello", "the message box stays as it was");
    await page.waitForFunction(() => /^0:0[2-9]$/.test(document.querySelector("#rec-time")!.textContent!), null, { timeout: 15_000 });
    assert.ok(await page.locator("#rec-wave rect").evaluateAll((bars) => bars.some((b) => Number(b.getAttribute("height")) > 6)), "the waveform moves with the sound");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    // Enter finishes, from the message box too.
    await page.locator("#input").focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("#rec")?.getAttribute("data-phase") === "finishing" && document.querySelector("#rec-time")!.textContent === "Finishing");
    assert.equal(await send.isDisabled(), true, "Send waits while the words are written out");
    await page.waitForFunction(() => (document.querySelector("#input") as HTMLTextAreaElement).value !== "hello", null, { timeout: 15_000 });
    assert.equal(await page.locator("#input").inputValue(), `hello ${WORDS}`);
    assert.equal(await page.locator("#rec").isVisible(), false);
    assert.equal(await page.locator("#mic").isVisible(), true);
    assert.equal(await send.isEnabled(), true);
    assert.equal(await page.locator(".msg.user").count(), 0, "nothing was sent");
    assert.equal(await micLive(page), false, "the microphone is let go");

    // The server ran the real command with this model's files, on a WAV the page made.
    assert.equal(runs().length, 1);
    assert.match(runs()[0]!, /--silero-vad-model=\S+silero_vad\.onnx .*--tokens=\S+tokens\.txt --moonshine-encoder=\S+encoder_model\.ort --moonshine-merged-decoder=\S+decoder_model_merged\.ort --num-threads=\d \S+recording\.wav$/);
    const wav = describeWav(readFileSync(kept));
    assert.deepEqual({ format: wav.format, channels: wav.channels, rate: wav.rate, bits: wav.bits }, { format: 1, channels: 1, rate: 16000, bits: 16 });
    assert.equal(wav.declared, wav.bytes);
    assert.ok(wav.seconds >= 2 && wav.seconds <= 20, `about as long as the recording: ${wav.seconds}s`);
    assert.ok(Math.abs(wav.hz - TONE_HZ) < 8, `the tone survives the move to 16 kHz: ${wav.hz} Hz`);
    await context.close();
  });

  test("Escape throws the recording away: the message box is as it was, the microphone is let go, nothing reaches the server", async () => {
    const before = runs().length;
    const { page, context } = await openChat(browser, run);
    await page.locator("#input").fill("keep me");
    await page.locator("#mic").click();
    await page.locator("#rec").waitFor();
    await page.waitForFunction(() => /^0:0[1-9]$/.test(document.querySelector("#rec-time")!.textContent!), null, { timeout: 15_000 });
    await page.locator("#input").focus();
    await page.keyboard.press("Escape");
    await page.locator("#rec").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#input").inputValue(), "keep me");
    assert.equal(await page.locator("#mic").isVisible(), true);
    assert.equal(await page.locator("#send").isEnabled(), true);
    assert.equal(await micLive(page), false);
    // X does the same.
    await page.locator("#mic").click();
    await page.locator("#rec").waitFor();
    await page.locator("#rec-cancel").click();
    await page.locator("#rec").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#input").inputValue(), "keep me");
    assert.equal(runs().length, before, "no recording was written out");
    await context.close();
  });

  test("when the server fails, a toast says what went wrong and the typed text stays", async () => {
    writeFileSync(fail, "");
    try {
      const { page, context } = await openChat(browser, run);
      await page.locator("#input").fill("typed first");
      await page.locator("#mic").click();
      await page.locator("#rec").waitFor();
      await page.waitForFunction(() => /^0:0[1-9]$/.test(document.querySelector("#rec-time")!.textContent!), null, { timeout: 15_000 });
      await page.locator("#rec-done").click();
      await page.locator("#toast").getByText(/stopped with code 3/).waitFor({ timeout: 15_000 });
      assert.equal(await page.locator("#input").inputValue(), "typed first");
      assert.equal(await page.locator("#rec").isVisible(), false);
      assert.equal(await page.locator("#mic").isEnabled(), true, "the mic is ready for another try");
      await context.close();
    } finally {
      rmSync(fail, { force: true });
    }
  });

  test("a recording that reaches 30 minutes stops by itself, and the last minute shows the time left", async () => {
    const { page, context } = await openChat(browser, run);
    await page.locator("#mic").click();
    await page.locator("#rec").waitFor();
    // 29:12 of samples at once, as if the time had gone by.
    await page.evaluate(() => {
      const w = window as unknown as { micFeed(s: Int16Array, level: number): void; micTick(): void };
      w.micFeed(new Int16Array(16000 * (29 * 60 + 12)), 0.1);
      w.micTick();
    });
    await page.waitForFunction(() => /^0:(4[5-9]|50) left$/.test(document.querySelector("#rec-time")!.textContent!));
    await page.evaluate(() => (window as unknown as { micFeed(s: Int16Array, level: number): void }).micFeed(new Int16Array(16000 * 120), 0.1));
    await page.waitForFunction(() => document.querySelector("#rec")?.getAttribute("data-phase") === "finishing" || (document.querySelector("#rec") as HTMLElement).hidden);
    await page.locator("#rec").waitFor({ state: "hidden", timeout: 60_000 });
    assert.match(await page.locator("#input").inputValue(), new RegExp(WORDS));
    const wav = readFileSync(kept);
    assert.equal(wav.length, 44 + 30 * 60 * 32000, "exactly 30 minutes reached the server");
    await context.close();
  });

  test("on a phone the pill fits the composer and its buttons are 44px", async () => {
    const { page, context } = await openChat(browser, run, { viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
    await page.locator("#input").fill("on my phone");
    await page.locator("#mic").tap();
    await page.locator("#rec").waitFor();
    const box = (sel: string) => page.locator(sel).evaluate((e) => {
      const r = e.getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width, height: r.height };
    });
    const [cancel, done, send, composer, field] = [await box("#rec-cancel"), await box("#rec-done"), await box("#send"), await box("#composer"), await box("#field")];
    for (const b of [cancel, done, send]) assert.ok(b.width >= 44 && b.height >= 44, `a button is ${b.width}x${b.height}`);
    assert.ok(done.right <= send.left + 1 && cancel.left >= field.right - 1, "the pill sits between the message box and Send");
    assert.ok(send.right <= composer.right && composer.right <= 390);
    assert.ok(field.width >= 60, `the message box keeps some room: ${field.width}px`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "the page does not scroll sideways");
    await page.locator("#rec-cancel").tap();
    await page.locator("#rec").waitFor({ state: "hidden" });
    const idle = await box("#mic");
    assert.ok(idle.width >= 44 && idle.height >= 44, `the mic is ${idle.width}x${idle.height}`);
    await context.close();
  });
});

describe("a microphone the page cannot use", { skip: browserMissing(), timeout: 120_000 }, () => {
  let run: Run;
  let browser: Browser;
  before(async () => {
    run = await startApp("deorbital-mic-blocked-", (root) => {
      const runtime = join(root, "runtime", RUNTIME_VERSION);
      mkdirSync(join(runtime, "bin"), { recursive: true });
      mkdirSync(join(root, "models", MODEL), { recursive: true });
      mkdirSync(join(root, "vad"));
      writeFileSync(join(root, "vad", "silero_vad.onnx"), "");
    });
    await useModel(run);
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    await stopApp(run);
  });

  for (const [refuse, toast] of [["NotAllowedError", /microphone is blocked.*site settings/], ["NotFoundError", /No microphone was found/]] as const) {
    test(`${refuse}: a toast says what to do, and the box and the mic are left as they were`, async () => {
      const { page, context } = await openChat(browser, run, undefined, refuse);
      await page.locator("#input").fill("still here");
      await page.locator("#mic").click();
      await page.locator("#toast").getByText(toast).waitFor({ timeout: 15_000 });
      assert.equal(await page.locator("#rec").isVisible(), false);
      assert.equal(await page.locator("#input").inputValue(), "still here");
      assert.equal(await page.locator("#mic").isEnabled(), true);
      await context.close();
    });
  }
});

// The real thing, for a person with the runtime and Moonshine Tiny on disk: SPEECH_REAL_ROOT is a speech folder holding
// runtime/<version>, models/moonshine-tiny and vad/silero_vad.onnx, and SPEECH_REAL_WAV a WAV of a known sentence to play into the mic.
const realRoot = process.env.SPEECH_REAL_ROOT;
const realWav = process.env.SPEECH_REAL_WAV;
describe("the mic with the real speech runtime", { skip: browserMissing() || (realRoot && realWav ? false : "set SPEECH_REAL_ROOT and SPEECH_REAL_WAV to run it"), timeout: 180_000 }, () => {
  let run: Run;
  let browser: Browser;
  before(async () => {
    run = await startApp("deorbital-mic-real-", (root) => symlinkSync(realRoot!, root));
    await useModel(run);
    browser = await chromium.launch({ args: FAKE_MIC(realWav!) });
  });
  after(async () => {
    await browser?.close();
    await stopApp(run);
  });

  test("a known sentence played into the mic comes out as its words, after what was typed", async () => {
    const { page, context }: { page: Page; context: BrowserContext } = await openChat(browser, run);
    await page.locator("#input").fill("hello");
    await page.locator("#mic").click();
    await page.locator("#rec").waitFor();
    await page.waitForFunction(() => /^0:0[4-9]$/.test(document.querySelector("#rec-time")!.textContent!), null, { timeout: 20_000 }); // the sentence is 3.8 s, played in a loop
    await page.locator("#rec-done").click();
    await page.waitForFunction(() => (document.querySelector("#input") as HTMLTextAreaElement).value !== "hello", null, { timeout: 60_000 });
    const text = await page.locator("#input").inputValue();
    assert.match(text, /^hello /);
    // The fake microphone loops the file and the recording starts wherever the loop is, so the first word may be clipped.
    assert.match(text.toLowerCase(), /not what your country can do for you.*ask what you can do for your country/);
    await context.close();
  });
});
