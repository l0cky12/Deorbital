import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, existsSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, open, rename, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { MODELS, RUNTIMES, RUNTIME_VERSION, VAD, type Archive, type SpeechModel } from "./catalog.ts";

/**
 * What one row of Settings > Transcription shows. `got` and `total` count bytes of the file being fetched, which is the runtime
 * while `step` is "runtime". A failed row with `got` above 0 still has its partial file, and a new download resumes from it.
 */
export type ModelView = Omit<SpeechModel, "url" | "sha256" | "files" | "file"> & {
  state: "none" | "downloading" | "unpacking" | "ready" | "failed";
  step: "runtime" | "model" | null;
  got: number;
  total: number;
  error: string | null;
};

/** What runs a recording: the program, the folder of libraries it loads, and its arguments, the last of which is the WAV file. */
export type SpeechCommand = { file: string; libDir: string; args: string[] };

export class SpeechUnsupported extends Error {}
/** The runtime or the model's folder is not on disk, so there is nothing to run. */
export class NotDownloaded extends Error {}
export class UnknownModel extends Error {}
export class DownloadFailed extends Error {}
/** A part's body ended before its last byte. Like a network error, the part tries again from where it stopped. */
class Dropped extends DownloadFailed {}
/** GitHub answered 429 or 5xx, which a moment later it may not. The part tries again. */
class Busy extends DownloadFailed {}
/** The server sent more than a part asked for. The partial file is thrown away. */
class TooBig extends DownloadFailed {}
/** The server answered a Range request with the whole file, so the download falls back to one connection from the start. */
class RangeIgnored extends DownloadFailed {}

export type SpeechStoreDeps = {
  /** The speech folder in the data folder. It holds runtime/<version>, models/<id> and tmp. */
  root: string;
  /** `${process.platform}-${process.arch}`, which picks the runtime build. */
  platform?: string;
  fetch?: typeof globalThis.fetch;
  runtimes?: Readonly<Record<string, Archive>>;
  models?: readonly SpeechModel[];
  /** The Silero VAD file fetched beside the runtime, or null for none. */
  vad?: Archive | null;
  /** Unpacks a checked .tar.bz2 into an empty folder, dropping its one top folder. Stops when `signal` aborts. */
  unpack?: (file: string, into: string, signal: AbortSignal) => Promise<void>;
  /** Bytes free on the disk that holds `root`. */
  freeBytes?: (dir: string) => number;
  /** How many Range requests run at once for one file. GitHub's release CDN caps each one at a few hundred KB/s. */
  connections?: number;
  /**
   * The most bytes one part asks for. A file splits into `connections` parts, or more when they would be bigger than this. GitHub's
   * CDN sends a stretch it has cached at several MB/s and one it must fetch first at about 110 KB/s, so small parts keep every
   * connection busy to the end instead of leaving one slow part to finish alone.
   */
  partBytes?: number;
  /** The wait before a dropped part tries again, times the try. */
  retryMs?: number;
};

/** How often a part whose connection drops, or whose server is busy, tries again before the download fails, counted from its last progress. */
const RETRIES = 3;

/**
 * Which bytes of a partial file are real. The file splits into parts of `part` bytes (the last one shorter), and `done[i]` bytes
 * from the start of part i are on disk. It lives in tmp/<name>.parts beside tmp/<name>.partial, and is written before any byte
 * lands in the partial, so a partial with no record is one the one-connection downloads of 0.2.0 left: a run from the start.
 */
type Parts = { bytes: number; part: number; done: number[] };

const partLen = (p: Parts, i: number) => Math.min(p.part, p.bytes - i * p.part);
const sum = (done: readonly number[]) => done.reduce((a, b) => a + b, 0);

/** A record whose shape fits `bytes`, so a damaged or foreign file is never trusted. */
function fits(p: unknown, bytes: number): p is Parts {
  const q = p as Parts;
  if (!q || q.bytes !== bytes || !Number.isInteger(q.part) || q.part <= 0 || !Array.isArray(q.done)) return false;
  if (q.done.length !== Math.ceil(bytes / q.part)) return false;
  return q.done.every((d, i) => Number.isInteger(d) && d >= 0 && d <= partLen(q, i));
}

/** Parts with `prefix` bytes on disk from the start of the file. */
function layout(bytes: number, part: number, prefix: number): Parts {
  const done = Array.from({ length: Math.ceil(bytes / part) }, (_, i) => Math.max(0, Math.min(part, bytes - i * part, prefix - i * part)));
  return { bytes, part, done };
}

/** Room a download needs on disk besides what it has fetched already: the rest of the file and its unpacked copy. */
const roomFor = (archive: Archive, have: number) => archive.bytes - have + Math.ceil(archive.bytes * 1.5);

const mb = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

function tarUnpack(file: string, into: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("tar", ["-xjf", file, "-C", into, "--strip-components=1", "--no-same-owner"], { timeout: 10 * 60 * 1000, signal }, (err, _out, stderr) => {
      if (!err) return resolve();
      if (signal.aborted) return reject(signal.reason);
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return reject(new DownloadFailed("unpacking needs the tar command, and this machine has none"));
      const line = stderr.trim().split("\n").at(-1);
      reject(new DownloadFailed(`tar could not unpack it${line ? ` (${line})` : ""}`));
    });
  });
}

const diskFree = (dir: string): number => {
  const s = statfsSync(dir);
  return s.bavail * s.bsize;
};

const sizeOf = (file: string): number => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

function folderBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += folderBytes(path);
    else if (entry.isFile()) total += sizeOf(path);
  }
  return total;
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

const NETWORK = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

const codeOf = (err: unknown) => {
  const e = err as { cause?: { code?: string }; code?: string };
  return e?.cause?.code ?? e?.code;
};

/** A connection that dropped or never came, or a busy server, which is worth another try. */
function transient(err: unknown): boolean {
  if (err instanceof Dropped || err instanceof Busy) return true;
  if (err instanceof DownloadFailed) return false;
  const code = codeOf(err);
  return (code !== undefined && NETWORK.has(code)) || (err instanceof TypeError && err.message === "fetch failed");
}

/** The words a failed row shows after "stopped at 62 MB:" or "failed:". */
function reason(err: unknown): string {
  if (err instanceof DownloadFailed) return err.message;
  const code = codeOf(err);
  if (code === "ENOSPC") return "the disk is full";
  if (code === "EACCES" || code === "EPERM") return "Deorbital may not write to its speech folder";
  if (transient(err)) return "the connection dropped";
  return `something went wrong (${(err as { message?: string })?.message ?? String(err)})`;
}

/**
 * The speech runtime and models on this machine. A model counts as downloaded only when models/<id> exists, and that folder appears
 * only by a rename after its file matched its pinned SHA-256 and unpacked whole. So the disk is the one record of what is here:
 * a crash or a restart leaves at most a partial file in tmp, which the next download resumes, or a half-unpacked folder in tmp,
 * which is cleared at start. Downloads run in the background; list() says how each is going.
 */
export function createSpeechStore({
  root,
  platform = `${process.platform}-${process.arch}`,
  fetch: fetchFn = globalThis.fetch,
  runtimes = RUNTIMES,
  models = MODELS,
  vad = VAD,
  unpack = tarUnpack,
  freeBytes = diskFree,
  connections = 8,
  partBytes = 1024 * 1024,
  retryMs = 1000,
}: SpeechStoreDeps) {
  const runtime = runtimes[platform];
  const tmp = join(root, "tmp");
  const runtimeDir = join(root, "runtime", RUNTIME_VERSION);
  const vadDir = join(root, "vad");
  const vadFile = vad?.file ? join(vadDir, vad.file) : null;
  const modelDir = (id: string) => join(root, "models", id);
  const partialOf = (name: string) => join(tmp, `${name}.partial`);
  const partsOf = (name: string) => join(tmp, `${name}.parts`);

  if (existsSync(tmp)) {
    for (const name of readdirSync(tmp)) if (name.endsWith(".unpack") || name.endsWith(".parts.tmp")) rmSync(join(tmp, name), { recursive: true, force: true });
  }

  /** What of `archive` is on disk: its record, or a run from the start for a partial with none, or nothing. */
  function loadParts(name: string, archive: Archive): Parts {
    const fresh = () => layout(archive.bytes, Math.min(partBytes, Math.ceil(archive.bytes / connections)), 0);
    if (!existsSync(partialOf(name))) return fresh();
    let text: string;
    try {
      text = readFileSync(partsOf(name), "utf8");
    } catch {
      const prefix = sizeOf(partialOf(name));
      return prefix > archive.bytes ? fresh() : layout(archive.bytes, fresh().part, prefix);
    }
    try {
      const p: unknown = JSON.parse(text);
      return fits(p, archive.bytes) ? p : fresh();
    } catch {
      return fresh();
    }
  }

  /** Bytes of `archive` on disk to resume from. */
  const kept = (name: string, archive: Archive) => sum(loadParts(name, archive).done);

  /** Throws away a partial file and its record. */
  const discard = (name: string) => {
    rmSync(partialOf(name), { force: true });
    rmSync(partsOf(name), { force: true });
  };

  type Job = { controller: AbortController; state: "downloading" | "unpacking"; step: "runtime" | "model"; got: number; total: number };
  const jobs = new Map<string, Job>();
  const failures = new Map<string, string>();
  /** Disk room each running install still needs, so two downloads at once cannot each count the same free space. */
  const reserved = new Map<string, number>();
  let fetchingRuntime: Promise<void> | null = null;
  /** Writes one running download's record now. Each fetch adds its own while it runs. */
  const savers = new Set<() => void>();

  const model = (id: string): SpeechModel => {
    const found = models.find((m) => m.id === id);
    if (!found) throw new UnknownModel(`no speech model "${id}"`);
    return found;
  };

  /** Fetches `archive` into its partial file, resuming what is there, checks it, unpacks it and renames it to `final`. */
  async function install(name: string, archive: Archive, final: string, signal: AbortSignal, progress: (got: number) => void, unpacking: () => void): Promise<void> {
    try {
      await fetchCheckUnpack(name, archive, final, signal, progress, unpacking);
    } finally {
      reserved.delete(name);
    }
  }

  async function fetchCheckUnpack(name: string, archive: Archive, final: string, signal: AbortSignal, progress: (got: number) => void, unpacking: () => void): Promise<void> {
    const partial = partialOf(name);
    let parts = loadParts(name, archive);
    const have = sum(parts.done);
    if (have === 0) discard(name); // nothing worth keeping, so no stray bytes from an older file stay in it
    if (have < archive.bytes) {
      const need = roomFor(archive, have);
      await mkdir(tmp, { recursive: true });
      let free = freeBytes(root);
      for (const [other, bytes] of reserved) if (other !== name) free -= bytes;
      if (free < need) throw new DownloadFailed(`it needs about ${mb(need)} free, and the disk has ${mb(Math.max(0, free))} to spare`);
      reserved.set(name, need);
      try {
        await fetchParts(name, archive, parts, signal, progress);
      } catch (err) {
        if (!(err instanceof RangeIgnored)) throw err;
        parts = layout(archive.bytes, archive.bytes, 0); // one part, the whole file, which a server that ignores Range sends
        await fetchParts(name, archive, parts, signal, progress);
      }
    }
    unpacking();
    const hash = await sha256Of(partial);
    signal.throwIfAborted(); // after Cancel the partial file may already be a new download's
    if (hash !== archive.sha256) {
      discard(name);
      throw new DownloadFailed("the file did not match its checksum, so it was thrown away");
    }
    const staging = join(tmp, `${name}.${randomUUID().slice(0, 8)}.unpack`); // its own, so a run that is winding down never empties a new one's
    await mkdir(staging, { recursive: true });
    try {
      if (archive.file) await copyFile(partial, join(staging, archive.file));
      else await unpack(partial, staging, signal);
      signal.throwIfAborted();
      await mkdir(join(final, ".."), { recursive: true });
      if (existsSync(final)) await rm(staging, { recursive: true, force: true });
      else await rename(staging, final);
      if (signal.aborted) {
        await rm(final, { recursive: true, force: true }); // Delete or Cancel came during the rename: the model stays gone
        signal.throwIfAborted();
      }
    } catch (err) {
      await rm(staging, { recursive: true, force: true });
      throw err;
    }
    await rm(partial, { force: true });
    await rm(partsOf(name), { force: true });
  }

  /**
   * Fetches the parts of `archive` still missing, `connections` at a time, each with its own Range request, into their places in
   * the partial file. Each piece is on disk before `parts` counts it, and `parts` is saved now and then, so a dropped connection or
   * a restart keeps everything that came. A dropped part, or one GitHub was too busy for, tries again where it stopped; any other
   * failure stops every part.
   */
  async function fetchParts(name: string, archive: Archive, parts: Parts, signal: AbortSignal, progress: (got: number) => void): Promise<void> {
    const record = partsOf(name);
    let have = sum(parts.done);
    let savedAt = 0;
    const save = (now: boolean) => {
      if (signal.aborted) return; // Cancel threw these files away, and a new download may own the names by now
      if (!now && Date.now() - savedAt < 500) return;
      savedAt = Date.now();
      writeFileSync(`${record}.tmp`, JSON.stringify(parts));
      renameSync(`${record}.tmp`, record);
    };
    signal.throwIfAborted();
    save(true);
    const saveNow = () => save(true);
    savers.add(saveNow);
    progress(have);
    const file = await open(partialOf(name), constants.O_RDWR | constants.O_CREAT); // never truncates: the parts on disk stay
    const stop = new AbortController();
    const onAbort = () => stop.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) stop.abort(signal.reason);
    const queue = parts.done.flatMap((d, i) => (d < partLen(parts, i) ? [i] : []));
    let failure: unknown = null;

    const fetchPart = async (i: number) => {
      const start = i * parts.part;
      const end = start + partLen(parts, i);
      const from = start + parts.done[i]!;
      const res = await fetchFn(archive.url, { headers: { "user-agent": "deorbital", range: `bytes=${from}-${end - 1}` }, signal: stop.signal, redirect: "follow" });
      const whole = res.status === 200 && from === 0 && end === archive.bytes;
      if (res.status !== 206 && !whole) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 200) throw new RangeIgnored("the connection dropped");
        if (res.status === 429 || res.status >= 500) throw new Busy(`GitHub answered ${res.status}`);
        throw new DownloadFailed(`GitHub answered ${res.status}`);
      }
      if (!res.body) throw new DownloadFailed("GitHub sent no file");
      let at = from;
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        if (at + chunk.length > end) throw new TooBig("the file is bigger than it should be, so it was thrown away");
        await file.write(chunk, 0, chunk.length, at);
        at += chunk.length;
        parts.done[i]! += chunk.length;
        have += chunk.length;
        progress(have);
        save(false);
      }
      if (at < end) throw new Dropped("the connection dropped");
    };

    const worker = async () => {
      for (let i = queue.shift(); i !== undefined && !stop.signal.aborted; i = queue.shift()) {
        for (let tries = 0; ; tries++) {
          const before = parts.done[i]!;
          try {
            await fetchPart(i);
            break;
          } catch (err) {
            if (parts.done[i]! > before) tries = 0;
            if (stop.signal.aborted || tries >= RETRIES || !transient(err)) throw err;
            save(true);
            await sleep(retryMs * (tries + 1), undefined, { signal: stop.signal });
          }
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(connections, queue.length) }, () => worker().catch((err: unknown) => {
        failure ??= err;
        stop.abort(err);
      })));
    } finally {
      savers.delete(saveNow);
      signal.removeEventListener("abort", onAbort);
      await file.close();
      save(true);
    }
    signal.throwIfAborted();
    if (failure instanceof TooBig) discard(name);
    if (failure) throw failure;
  }

  /** One fetch of the runtime however many models wait for it. A model's Cancel stops its wait, not the runtime's download. */
  function ensureRuntime(job: Job): Promise<void> {
    if (existsSync(runtimeDir)) return Promise.resolve();
    const archive = runtime!;
    job.step = "runtime";
    job.total = archive.bytes;
    job.got = kept(`runtime-${RUNTIME_VERSION}`, archive);
    fetchingRuntime ??= install(`runtime-${RUNTIME_VERSION}`, archive, runtimeDir, new AbortController().signal, (got) => {
      for (const j of jobs.values()) if (j.step === "runtime") j.got = got;
    }, () => {}).finally(() => {
      fetchingRuntime = null;
    });
    const waiting = fetchingRuntime;
    return new Promise((resolve, reject) => {
      const stop = () => reject(job.controller.signal.reason);
      job.controller.signal.addEventListener("abort", stop, { once: true });
      waiting.then(resolve, reject).finally(() => job.controller.signal.removeEventListener("abort", stop));
    });
  }

  /** One fetch of the VAD file, which is small enough that nothing waits on it with a Cancel of its own. */
  let fetchingVad: Promise<void> | null = null;
  function ensureVad(): Promise<void> {
    if (!vad || existsSync(vadDir)) return Promise.resolve();
    fetchingVad ??= install("vad", vad, vadDir, new AbortController().signal, () => {}, () => {}).finally(() => {
      fetchingVad = null;
    });
    return fetchingVad;
  }

  async function run(m: SpeechModel, job: Job): Promise<void> {
    try {
      await ensureRuntime(job);
      if (vad && !existsSync(vadDir)) {
        job.step = "runtime";
        job.total = vad.bytes;
        job.got = 0;
        await ensureVad();
      }
      job.step = "model";
      job.total = m.bytes;
      job.got = kept(m.id, m);
      await install(m.id, m, modelDir(m.id), job.controller.signal, (got) => (job.got = got), () => (job.state = "unpacking"));
    } catch (err) {
      if (!job.controller.signal.aborted) failures.set(m.id, reason(err));
    } finally {
      if (jobs.get(m.id) === job) jobs.delete(m.id); // a Download after Cancel has its own job, which this one must not end
    }
  }

  function stop(m: SpeechModel, andModel: boolean): ModelView {
    jobs.get(m.id)?.controller.abort();
    jobs.delete(m.id);
    failures.delete(m.id);
    discard(m.id);
    if (andModel) rmSync(modelDir(m.id), { recursive: true, force: true });
    return view(m);
  }

  function view(m: SpeechModel): ModelView {
    const { url: _url, sha256: _sha, files: _files, file: _file, ...shown } = m;
    const job = jobs.get(m.id);
    if (job) return { ...shown, state: job.state, step: job.step, got: job.got, total: job.total, error: null };
    if (existsSync(modelDir(m.id))) return { ...shown, state: "ready", step: null, got: 0, total: 0, error: null };
    const got = kept(m.id, m);
    const error = failures.get(m.id) ?? (got > 0 ? "it stopped when Deorbital closed" : null);
    return { ...shown, state: error ? "failed" : "none", step: null, got, total: m.bytes, error };
  }

  return {
    /** Whether this machine has a runtime build to download. Without one, nothing here downloads. */
    supported: runtime !== undefined,
    list: (): ModelView[] => models.map(view),
    /** Whether the model is downloaded and unpacked. */
    isReady: (id: string): boolean => models.some((m) => m.id === id) && !jobs.has(id) && existsSync(modelDir(id)),
    /** Starts a download in the background, resuming a partial one. Asking again while one runs, or for a model already here, does nothing. */
    download(id: string): ModelView {
      const m = model(id);
      if (!runtime) throw new SpeechUnsupported(`there is no speech runtime for ${platform}`);
      if (!jobs.has(id) && !existsSync(modelDir(id))) {
        failures.delete(id);
        const job: Job = { controller: new AbortController(), state: "downloading", step: "model", got: kept(id, m), total: m.bytes };
        jobs.set(id, job);
        void run(m, job);
      }
      return view(m);
    },
    /** Stops a download and throws away what it fetched, or what a failed one left to resume from. */
    cancel: (id: string): ModelView => stop(model(id), false),
    /** Deletes a downloaded model, or stops and throws away one on its way. */
    remove: (id: string): ModelView => stop(model(id), true),
    /**
     * Writes every running download's record now, so a quit keeps all the bytes already on disk instead of those up to the last
     * half-second save. For the quit handler: it never throws, and a record it cannot write only costs that part a refetch.
     */
    saveProgress(): void {
      for (const saveNow of savers) {
        try {
          saveNow();
        } catch {
          // the next start trusts the older record, which never counts a byte that is not on disk
        }
      }
    },
    /**
     * The command that writes out the WAV file `wav` with a downloaded model: the runtime's VAD tool cuts it at pauses and the model
     * reads each piece. A VAD file that is missing, as on a machine whose runtime came before it, is fetched first.
     */
    async command(id: string, wav: string): Promise<SpeechCommand> {
      const m = model(id);
      if (!runtime) throw new SpeechUnsupported(`there is no speech runtime for ${platform}`);
      if (!existsSync(runtimeDir) || !existsSync(modelDir(id))) throw new NotDownloaded(`${m.name} is not downloaded`);
      if (!vadFile) throw new SpeechUnsupported("this store has no VAD file");
      await ensureVad();
      const flags = Object.entries(m.files).map(([flag, file]) => `${flag}=${join(modelDir(id), file)}`);
      const threads = Math.max(1, Math.min(4, availableParallelism() - 1));
      return {
        file: join(runtimeDir, "bin", "sherpa-onnx-vad-with-offline-asr"),
        libDir: join(runtimeDir, "lib"),
        args: [`--silero-vad-model=${vadFile}`, ...flags, `--num-threads=${threads}`, wav],
      };
    },
    /** Bytes the runtime and the downloaded models take on disk. */
    diskBytes(): number {
      let total = (existsSync(runtimeDir) ? folderBytes(runtimeDir) : 0) + (existsSync(vadDir) ? folderBytes(vadDir) : 0);
      for (const m of models) if (existsSync(modelDir(m.id))) total += folderBytes(modelDir(m.id));
      return total;
    },
  };
}

export type SpeechStore = ReturnType<typeof createSpeechStore>;
