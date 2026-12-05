import { basename } from "node:path";
import { CommandNotFound, runProcess } from "./process.ts";
import type { ModelInfo, Runtime } from "./types.ts";

/** A provider's models, and for a command-line provider its runtime. */
export type Catalog = { models: ModelInfo[]; runtime: Runtime | null };

/**
 * The models could not be listed. `code` says why in a word the page can act on, and `runtime` is what the probe learned
 * about the tool before it failed (null when it learned nothing, as with an OpenRouter provider).
 */
export class CatalogUnavailable extends Error {
  code: "not-installed" | "failed";
  runtime: Runtime | null;
  constructor(message: string, code: "not-installed" | "failed", runtime: Runtime | null, cause?: unknown) {
    super(message, { cause });
    this.code = code;
    this.runtime = runtime;
  }
}

export type ProbeOptions = { timeoutMs?: number; ttlMs?: number; now?: () => number };

const TIMEOUT_MS = 30_000;
const TTL_MS = 60_000;

type Slot = { generation: number; inflight?: Promise<Catalog>; cached?: { at: number; catalog: Catalog } };

async function readRuntime(command: string, signal: AbortSignal): Promise<Runtime> {
  try {
    const { stdout } = await runProcess(command, ["--version"], { signal });
    return { installed: true, version: stdout.split("\n")[0]!.trim() || null };
  } catch (err) {
    if (err instanceof CommandNotFound) throw err;
    return { installed: true, version: null };
  }
}

function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  });
}

/**
 * Lists a command-line provider's models and reads its version, under `timeoutMs` and not the caller's `signal`: a
 * caller that aborts stops waiting and the probe runs on. Each key has one probe in flight, which callers join; `fresh`
 * starts a new one and drops the cache. Only the newest probe's success is cached, for `ttlMs`. `version: false` skips
 * `--version`, which an ACP agent does not promise to answer: the model list is the whole probe.
 */
export function createProbe({ timeoutMs = TIMEOUT_MS, ttlMs = TTL_MS, now = Date.now }: ProbeOptions = {}) {
  const slots = new Map<string, Slot>();

  function probe(command: string, list: (signal: AbortSignal) => Promise<ModelInfo[]>, version: boolean): Promise<Catalog> {
    const signal = AbortSignal.timeout(timeoutMs);
    let runtime: Runtime | null = null;
    const unavailable = (err: unknown): CatalogUnavailable => {
      if (err instanceof CommandNotFound) return new CatalogUnavailable(err.message, "not-installed", { installed: false, version: null }, err);
      if (signal.aborted) return new CatalogUnavailable(`The ${basename(command)} command did not answer within ${timeoutMs / 1000} seconds.`, "failed", runtime ?? { installed: true, version: null }, err);
      return new CatalogUnavailable(err instanceof Error ? err.message : String(err), "failed", runtime, err);
    };
    const work = (async (): Promise<Catalog> => {
      if (version) {
        runtime = await readRuntime(command, signal);
        signal.throwIfAborted();
        return { models: await list(signal), runtime };
      }
      const models = await list(signal);
      return { models, runtime: { installed: true, version: null } };
    })().catch((err: unknown) => {
      throw unavailable(err);
    });
    // A CLI that ignores SIGTERM keeps `work` waiting up to five seconds, so the answer does not wait for it.
    const timedOut = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(unavailable(signal.reason)), { once: true }));
    return Promise.race([work, timedOut]);
  }

  function begin(slot: Slot, start: () => Promise<Catalog>): Promise<Catalog> {
    const generation = ++slot.generation;
    const inflight = start().then((catalog) => {
      if (slot.generation === generation) slot.cached = { at: now(), catalog };
      return catalog;
    });
    const settled = (): void => {
      if (slot.inflight === inflight) slot.inflight = undefined;
    };
    inflight.then(settled, settled);
    return (slot.inflight = inflight);
  }

  return {
    get(key: string, command: string, list: (signal: AbortSignal) => Promise<ModelInfo[]>, opts: { fresh?: boolean; signal?: AbortSignal; version?: boolean } = {}): Promise<Catalog> {
      let slot = slots.get(key);
      if (!slot) slots.set(key, (slot = { generation: 0 }));
      if (opts.fresh) slot.cached = undefined;
      const usable = !opts.fresh && slot.cached && now() - slot.cached.at < ttlMs ? slot.cached.catalog : undefined;
      const answer = usable ? Promise.resolve(usable) : !opts.fresh && slot.inflight ? slot.inflight : begin(slot, () => probe(command, list, opts.version ?? true));
      return waitFor(answer, opts.signal);
    },
  };
}
