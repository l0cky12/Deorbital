import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, readdirSync, rmSync, statfsSync, statSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { MODELS, RUNTIMES, RUNTIME_VERSION, type Archive, type SpeechModel } from "./catalog.ts";

/**
 * What one row of Settings > Transcription shows. `got` and `total` count bytes of the file being fetched, which is the runtime
 * while `step` is "runtime". A failed row with `got` above 0 still has its partial file, and a new download resumes from it.
 */
export type ModelView = Omit<SpeechModel, "url" | "sha256"> & {
  state: "none" | "downloading" | "unpacking" | "ready" | "failed";
  step: "runtime" | "model" | null;
  got: number;
  total: number;
  error: string | null;
};

export class SpeechUnsupported extends Error {}
export class UnknownModel extends Error {}
export class DownloadFailed extends Error {}

export type SpeechStoreDeps = {
  /** The speech folder in the data folder. It holds runtime/<version>, models/<id> and tmp. */
  root: string;
  /** `${process.platform}-${process.arch}`, which picks the runtime build. */
  platform?: string;
  fetch?: typeof globalThis.fetch;
  runtimes?: Readonly<Record<string, Archive>>;
  models?: readonly SpeechModel[];
  /** Unpacks a checked .tar.bz2 into an empty folder, dropping its one top folder. Stops when `signal` aborts. */
  unpack?: (file: string, into: string, signal: AbortSignal) => Promise<void>;
  /** Bytes free on the disk that holds `root`. */
  freeBytes?: (dir: string) => number;
};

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

/** The words a failed row shows after "stopped at 62 MB:" or "failed:". */
function reason(err: unknown): string {
  if (err instanceof DownloadFailed) return err.message;
  const e = err as { cause?: { code?: string }; code?: string; message?: string };
  const code = e?.cause?.code ?? e?.code;
  if (code === "ENOSPC") return "the disk is full";
  if (code === "EACCES" || code === "EPERM") return "Deorbital may not write to its speech folder";
  if ((code && NETWORK.has(code)) || (err instanceof TypeError && e.message === "fetch failed")) return "the connection dropped";
  return `something went wrong (${e?.message ?? String(err)})`;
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
  unpack = tarUnpack,
  freeBytes = diskFree,
}: SpeechStoreDeps) {
  const runtime = runtimes[platform];
  const tmp = join(root, "tmp");
  const runtimeDir = join(root, "runtime", RUNTIME_VERSION);
  const modelDir = (id: string) => join(root, "models", id);
  const partialOf = (name: string) => join(tmp, `${name}.partial`);

  if (existsSync(tmp)) for (const name of readdirSync(tmp)) if (name.endsWith(".unpack")) rmSync(join(tmp, name), { recursive: true, force: true });

  type Job = { controller: AbortController; state: "downloading" | "unpacking"; step: "runtime" | "model"; got: number; total: number };
  const jobs = new Map<string, Job>();
  const failures = new Map<string, string>();
  /** Disk room each running install still needs, so two downloads at once cannot each count the same free space. */
  const reserved = new Map<string, number>();
  let fetchingRuntime: Promise<void> | null = null;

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
    let have = sizeOf(partial);
    if (have > archive.bytes) {
      rmSync(partial, { force: true });
      have = 0;
    }
    if (have < archive.bytes) {
      const need = roomFor(archive, have);
      await mkdir(tmp, { recursive: true });
      let free = freeBytes(root);
      for (const [other, bytes] of reserved) if (other !== name) free -= bytes;
      if (free < need) throw new DownloadFailed(`it needs about ${mb(need)} free, and the disk has ${mb(Math.max(0, free))} to spare`);
      reserved.set(name, need);
      const res = await fetchFn(archive.url, { headers: { "user-agent": "deorbital", ...(have > 0 ? { range: `bytes=${have}-` } : {}) }, signal, redirect: "follow" });
      if (res.status === 200) have = 0;
      else if (res.status !== 206) throw new DownloadFailed(`GitHub answered ${res.status}`);
      if (!res.body) throw new DownloadFailed("GitHub sent no file");
      progress(have);
      // Each piece is on disk before the next is read, so a dropped connection keeps everything that came and a retry resumes there.
      const file = await open(partial, have > 0 ? "a" : "w");
      try {
        for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
          have += chunk.length;
          if (have > archive.bytes) throw new DownloadFailed("the file is bigger than it should be, so it was thrown away");
          await file.write(chunk);
          progress(have);
        }
      } catch (err) {
        await file.close();
        if (err instanceof DownloadFailed && !signal.aborted) rmSync(partial, { force: true });
        throw err;
      }
      await file.close();
      if (have < archive.bytes) throw new DownloadFailed("the connection dropped");
    }
    unpacking();
    const sum = await sha256Of(partial);
    signal.throwIfAborted(); // after Cancel the partial file may already be a new download's
    if (sum !== archive.sha256) {
      rmSync(partial, { force: true });
      throw new DownloadFailed("the file did not match its checksum, so it was thrown away");
    }
    const staging = join(tmp, `${name}.${randomUUID().slice(0, 8)}.unpack`); // its own, so a run that is winding down never empties a new one's
    await mkdir(staging, { recursive: true });
    try {
      await unpack(partial, staging, signal);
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
  }

  /** One fetch of the runtime however many models wait for it. A model's Cancel stops its wait, not the runtime's download. */
  function ensureRuntime(job: Job): Promise<void> {
    if (existsSync(runtimeDir)) return Promise.resolve();
    const archive = runtime!;
    job.step = "runtime";
    job.total = archive.bytes;
    job.got = sizeOf(partialOf(`runtime-${RUNTIME_VERSION}`));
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

  async function run(m: SpeechModel, job: Job): Promise<void> {
    try {
      await ensureRuntime(job);
      job.step = "model";
      job.total = m.bytes;
      job.got = sizeOf(partialOf(m.id));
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
    rmSync(partialOf(m.id), { force: true });
    if (andModel) rmSync(modelDir(m.id), { recursive: true, force: true });
    return view(m);
  }

  function view(m: SpeechModel): ModelView {
    const { url: _url, sha256: _sha, ...shown } = m;
    const job = jobs.get(m.id);
    if (job) return { ...shown, state: job.state, step: job.step, got: job.got, total: job.total, error: null };
    if (existsSync(modelDir(m.id))) return { ...shown, state: "ready", step: null, got: 0, total: 0, error: null };
    const got = sizeOf(partialOf(m.id));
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
        const job: Job = { controller: new AbortController(), state: "downloading", step: "model", got: sizeOf(partialOf(id)), total: m.bytes };
        jobs.set(id, job);
        void run(m, job);
      }
      return view(m);
    },
    /** Stops a download and throws away what it fetched, or what a failed one left to resume from. */
    cancel: (id: string): ModelView => stop(model(id), false),
    /** Deletes a downloaded model, or stops and throws away one on its way. */
    remove: (id: string): ModelView => stop(model(id), true),
    /** Bytes the runtime and the downloaded models take on disk. */
    diskBytes(): number {
      let total = existsSync(runtimeDir) ? folderBytes(runtimeDir) : 0;
      for (const m of models) if (existsSync(modelDir(m.id))) total += folderBytes(modelDir(m.id));
      return total;
    },
  };
}

export type SpeechStore = ReturnType<typeof createSpeechStore>;
