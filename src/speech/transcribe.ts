import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpeechCommand, SpeechStore } from "./store.ts";

/** The one audio format the server takes. The browser makes it, so the server needs no ffmpeg. */
export const SAMPLE_RATE = 16_000;
export const MAX_SECONDS = 30 * 60;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
/** The largest upload: 30 minutes of samples, the header, and a little room for chunks a tool adds. */
export const MAX_WAV_BYTES = MAX_SECONDS * BYTES_PER_SECOND + 4096;

export const WAV_RULE = "Send a 16 kHz mono 16-bit PCM WAV file that is at most 30 minutes long.";

/** The upload is not a WAV file the server can read. The message says what it takes. */
export class BadAudio extends Error {}
/** Another recording is being written out, and this machine runs one at a time. */
export class Busy extends Error {}
/** The speech runtime ran and failed, or ran past its time limit. */
export class RunFailed extends Error {
  timedOut: boolean;
  constructor(message: string, timedOut = false) {
    super(message);
    this.timedOut = timedOut;
  }
}

/** The samples of a 16 kHz mono 16-bit PCM WAV, counted in bytes. Throws BadAudio for anything else. */
export function checkWav(wav: Buffer): { dataBytes: number } {
  if (wav.length < 12 || wav.toString("latin1", 0, 4) !== "RIFF" || wav.toString("latin1", 8, 12) !== "WAVE") throw new BadAudio(`That is not a WAV file. ${WAV_RULE}`);
  let fmt = false;
  for (let at = 12; at + 8 <= wav.length; ) {
    const id = wav.toString("latin1", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > wav.length) throw new BadAudio(`The WAV header is cut short. ${WAV_RULE}`);
      const [format, channels, rate, bits] = [wav.readUInt16LE(body), wav.readUInt16LE(body + 2), wav.readUInt32LE(body + 4), wav.readUInt16LE(body + 14)];
      if (format !== 1 || channels !== 1 || rate !== SAMPLE_RATE || bits !== 16) throw new BadAudio(`That WAV is not 16 kHz mono 16-bit PCM. ${WAV_RULE}`);
      fmt = true;
    } else if (id === "data") {
      if (!fmt) throw new BadAudio(`The WAV has no format header before its audio. ${WAV_RULE}`);
      const dataBytes = Math.min(size, wav.length - body) & ~1; // a header that claims more than came, or a streamed one, counts what is there
      if (dataBytes > MAX_SECONDS * BYTES_PER_SECOND) throw new BadAudio(`That recording is longer than 30 minutes. ${WAV_RULE}`);
      return { dataBytes };
    }
    at = body + size + (size & 1);
  }
  throw new BadAudio(`The WAV has no audio in it. ${WAV_RULE}`);
}

/** The words in what the runtime printed. Each piece it wrote out is a line `0.07 -- 3.84: the words`; its logs are other lines. */
export function wordsOf(output: string): string {
  const words: string[] = [];
  for (const line of output.split("\n")) {
    const piece = /^\d+(?:\.\d+)? -- \d+(?:\.\d+)?: (.*)$/.exec(line.trim())?.[1]?.replace(/\s+/g, " ").trim();
    if (piece) words.push(piece);
  }
  return words.join(" ");
}

/** Runs a command and returns what it printed, or throws RunFailed. `limitMs` is how long it may take before it is killed. */
export type SpeechRunner = (command: SpeechCommand, limitMs: number) => Promise<string>;

export const runSherpa: SpeechRunner = ({ file, libDir, args }, limitMs) =>
  new Promise((resolve, reject) => {
    // Only what the program needs: nothing of the app's own environment, such as provider keys, reaches it.
    const env = { PATH: process.env.PATH ?? "", LD_LIBRARY_PATH: libDir, DYLD_LIBRARY_PATH: libDir };
    execFile(file, args, { env, timeout: limitMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (!err) return resolve(stdout);
      const e = err as NodeJS.ErrnoException & { killed?: boolean };
      if (e.killed) return reject(new RunFailed("Speech to text took too long and was stopped.", true));
      if (e.code === "ENOENT") return reject(new RunFailed("The speech runtime is missing its program. Delete the model in Settings > Transcription and download it again."));
      reject(new RunFailed(`The speech runtime stopped with ${typeof e.code === "number" ? `code ${e.code}` : "an error"}.`));
    });
  });

export type TranscriberDeps = {
  store: Pick<SpeechStore, "command">;
  run?: SpeechRunner;
  /** How long a clip of this many seconds may take. The default is a minute plus twice its length, which a slow CPU with a big model still meets. */
  limitMs?: (seconds: number) => number;
  /** Where the temporary WAV goes. */
  tmp?: string;
};

/**
 * Writes out finished recordings with a downloaded model. One runs at a time on this machine; the audio sits in a private
 * temporary folder only while the runtime reads it, and that folder is deleted whether the run works or fails.
 */
export function createTranscriber({ store, run = runSherpa, limitMs = (seconds) => 60_000 + seconds * 2000, tmp = tmpdir() }: TranscriberDeps) {
  let busy = false;
  return {
    get busy(): boolean {
      return busy;
    },
    /** The words in `wav`, spoken in the language `modelId` hears, with the pieces joined by a space. */
    async transcribe(modelId: string, wav: Buffer): Promise<string> {
      const { dataBytes } = checkWav(wav);
      if (busy) throw new Busy("Another recording is being written out. Try again in a moment.");
      busy = true;
      let dir: string | null = null;
      try {
        if (dataBytes === 0) return "";
        dir = await mkdtemp(join(tmp, "deorbital-speech-"));
        const file = join(dir, "recording.wav");
        await writeFile(file, wav, { mode: 0o600 });
        return wordsOf(await run(await store.command(modelId, file), Math.ceil(limitMs(dataBytes / BYTES_PER_SECOND))));
      } finally {
        if (dir) await rm(dir, { recursive: true, force: true });
        busy = false;
      }
    },
  };
}

export type Transcriber = ReturnType<typeof createTranscriber>;
