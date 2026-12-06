import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type { Engine } from "./store.ts";

const RATE = 16_000;
const BYTES_PER_SECOND = RATE * 2;
/** 30 minutes of audio and room for its header: about 58 MB. */
export const MAX_WAV_BYTES = 30 * 60 * BYTES_PER_SECOND + 4096;
/** How far into a file its audio may start. A WAV's header is 44 bytes, more with extra chunks. */
const HEADER_LIMIT = 4096;
const EXPECTED = "send a WAV of 16 kHz mono 16-bit PCM audio";
const PREFIX = "transcribe-";

export class NotWav extends Error {}
export class TooLong extends Error {}
export class TranscribeBusy extends Error {}
export class TimedOut extends Error {}
export class RunFailed extends Error {}

const describe = (format: number, channels: number, rate: number, bits: number) =>
  [format === 1 ? "PCM" : "not PCM", channels === 1 ? "mono" : channels === 2 ? "stereo" : `${channels} channels`, `${rate / 1000} kHz`, `${bits}-bit`].join(", ");

/** Where the audio starts in a WAV's first bytes, or null while more are needed. Throws NotWav for anything but 16 kHz mono 16-bit PCM. */
export function wavStart(head: Buffer): number | null {
  if (head.length < 12) return null;
  if (head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 8, 12) !== "WAVE") throw new NotWav(`${EXPECTED}; this is not a WAV file`);
  let fmt = false;
  for (let at = 12; at + 8 <= head.length; ) {
    const id = head.toString("ascii", at, at + 4);
    const size = head.readUInt32LE(at + 4);
    if (id === "data") {
      if (!fmt) throw new NotWav(`${EXPECTED}; this WAV does not say its format before its audio`);
      return at + 8;
    }
    if (id === "fmt ") {
      if (at + 24 > head.length) return null;
      const [format, channels, rate, bits] = [head.readUInt16LE(at + 8), head.readUInt16LE(at + 10), head.readUInt32LE(at + 12), head.readUInt16LE(at + 22)];
      if (format !== 1 || channels !== 1 || rate !== RATE || bits !== 16) throw new NotWav(`${EXPECTED}; this one is ${describe(format, channels, rate, bits)}`);
      fmt = true;
    }
    at += 8 + size + (size & 1);
  }
  return null;
}

/** The pieces `sherpa-onnx-vad-with-offline-asr` printed, one "0.070 -- 3.840: words" line each, joined by a space. */
export function textOf(stdout: string): string {
  return stdout
    .split("\n")
    .flatMap((line) => {
      const words = /^\s*\d+(?:\.\d+)? -- \d+(?:\.\d+)?:(.*)$/.exec(line)?.[1]?.trim();
      return words ? [words] : [];
    })
    .join(" ");
}

/** Runs the speech program and gives back what it printed. Stops it when `timeoutMs` passes or `signal` aborts. */
export type RunSpeech = (bin: string, args: readonly string[], opts: { timeoutMs: number; signal: AbortSignal }) => Promise<string>;

const runSherpa: RunSpeech = (bin, args, { timeoutMs, signal }) =>
  new Promise((resolve, reject) => {
    const env = { PATH: process.env.PATH ?? "" }; // none of the server's keys
    execFile(bin, args, { env, timeout: timeoutMs, killSignal: "SIGKILL", signal, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (signal.aborted) return reject(signal.reason);
      if ((err as { killed?: boolean }).killed) return reject(new TimedOut("writing out the recording ran past its time limit, so it was stopped"));
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return reject(new RunFailed("the speech runtime is missing its program; download a model again in Settings > Transcription"));
      const line = stderr.trim().split("\n").at(-1)?.slice(0, 300);
      reject(new RunFailed(`the speech model failed${line ? ` (${line})` : ""}`));
    });
  });

export type TranscriberDeps = {
  /** The folder a recording waits in while it is written out. Recordings a crash left there are deleted at start. */
  tmp: string;
  /** What a run with the model needs. */
  engine: (id: string) => Promise<Engine>;
  run?: RunSpeech;
  /** How long the program may take for a recording of `seconds`. */
  timeLimitMs?: (seconds: number) => number;
};

/**
 * Writes out one recording at a time with the speech model in use. The recording is on disk only while it is written out, in a
 * file only this process can read, and it is deleted when the run ends, however it ends. Nothing is sent anywhere.
 */
export function createTranscriber({ tmp, engine, run = runSherpa, timeLimitMs = (seconds) => Math.max(60_000, 2 * seconds * 1000) }: TranscriberDeps) {
  if (existsSync(tmp)) for (const name of readdirSync(tmp)) if (name.startsWith(PREFIX)) rmSync(join(tmp, name), { force: true });
  const threads = Math.max(1, Math.min(4, availableParallelism()));
  let busy = false;

  /** Streams the WAV to `file`, checking its header first and its length throughout. Gives back its length in seconds. */
  async function save(body: AsyncIterable<Uint8Array>, file: string): Promise<number> {
    const out = await open(file, "wx", 0o600);
    try {
      let head: Buffer | null = Buffer.alloc(0);
      let start = 0;
      let total = 0;
      for await (const chunk of body) {
        total += chunk.length;
        if (total > MAX_WAV_BYTES) throw new TooLong("a recording can be up to 30 minutes long");
        if (!head) {
          await out.write(chunk);
          continue;
        }
        head = Buffer.concat([head, chunk]);
        const found = wavStart(head);
        if (found === null) {
          if (head.length > HEADER_LIMIT) throw new NotWav(`${EXPECTED}; no audio was found in this WAV`);
          continue;
        }
        start = found;
        await out.write(head);
        head = null;
      }
      if (head) throw new NotWav(head.length === 0 ? `${EXPECTED}; the request was empty` : `${EXPECTED}; this is not a WAV file`);
      const audio = total - start;
      if (audio < 2) throw new NotWav(`${EXPECTED}; this WAV has no audio`);
      // The sizes as received, so a header written before the recording ended still reads right.
      const size = Buffer.alloc(4);
      size.writeUInt32LE(total - 8);
      await out.write(size, 0, 4, 4);
      size.writeUInt32LE(audio);
      await out.write(size, 0, 4, start - 4);
      return audio / BYTES_PER_SECOND;
    } finally {
      await out.close();
    }
  }

  return {
    /** The words in a 16 kHz mono 16-bit PCM WAV, read from `body`. `declaredBytes` is its Content-Length, NaN when there is none. */
    async transcribe(id: string, body: AsyncIterable<Uint8Array>, declaredBytes: number, signal: AbortSignal): Promise<string> {
      if (busy) throw new TranscribeBusy("busy with another recording; try again when it finishes");
      if (declaredBytes > MAX_WAV_BYTES) throw new TooLong("a recording can be up to 30 minutes long");
      busy = true;
      const file = join(tmp, `${PREFIX}${randomUUID()}.wav`);
      try {
        const { bin, vad, asr } = await engine(id);
        await mkdir(tmp, { recursive: true });
        const seconds = await save(body, file);
        const stdout = await run(bin, [`--silero-vad-model=${vad}`, ...asr, `--num-threads=${threads}`, file], { timeoutMs: timeLimitMs(seconds), signal });
        return textOf(stdout);
      } finally {
        await rm(file, { force: true });
        busy = false;
      }
    },
  };
}

export type Transcriber = ReturnType<typeof createTranscriber>;
