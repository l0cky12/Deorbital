import { setTimeout as delay } from "node:timers/promises";
import type { Driver } from "./types.ts";

/**
 * A provider gave out: it is rate limited or down, and waiting here will not fix it soon. `run` swaps to the
 * owner's fallback only for this error. Anything else (a bad key, a bad request) would fail the same way again.
 */
export class Exhausted extends Error {
  /** How long the provider asked us to wait, if it said. */
  retryAfterMs: number | undefined;
  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

/*
 * Invariants, checked on random policies and provider answers in test/providers-model.test.ts ("retries stop at the
 * policy's cap"):
 *
 * 1. A request is sent at most `maxRetries + 1` times.
 * 2. No wait is longer than `maxWaitMs`. A longer ask is `Exhausted` at once, without sleeping.
 * 3. A valid `Retry-After` is the wait, to the millisecond. With no usable header the wait is `baseDelayMs`
 *    doubled for each retry.
 * 4. `Exhausted` names the status and, when retries ran out, how many were made. `retryAfterMs` is what the
 *    provider asked for, if it said.
 * 5. An answer that is not rate limited or unavailable goes back to the caller untouched.
 */
export type RetryPolicy = {
  /** Retries after the first try. */
  maxRetries: number;
  /** The wait when the provider gives no header. It doubles each retry. */
  baseDelayMs: number;
  /** A longer wait than this is not worth holding the request for. The provider counts as exhausted at once. */
  maxWaitMs: number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
};

export const DEFAULT_RETRY: RetryPolicy = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxWaitMs: 30_000,
  sleep: (ms, signal) => delay(ms, undefined, { signal }),
  now: Date.now,
};

/** Rate limited, bad gateway, unavailable, gateway timeout. The same request may work a moment later. */
const RETRYABLE = new Set([429, 502, 503, 504]);

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/** "1.5", "6m0s", "20ms" as milliseconds. Undefined for anything else. */
function durationMs(text: string): number | undefined {
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)];
  if (parts.length === 0 || parts.map((p) => p[0]).join("") !== text) return undefined;
  return parts.reduce((sum, [, n, unit]) => sum + Number(n) * UNITS[unit!]!, 0);
}

/**
 * `x-ratelimit-reset` is an epoch in milliseconds (OpenRouter), an epoch in seconds (GitHub style), or
 * seconds from now. The size of the number says which. The `-requests` and `-tokens` variants are
 * durations like "6m0s".
 */
function resetMs(text: string, now: number): number | undefined {
  const n = Number(text);
  if (text.trim() !== "" && Number.isFinite(n)) {
    if (n >= 1e12) return n - now;
    if (n >= 1e9) return n * 1000 - now;
  }
  return durationMs(text);
}

/**
 * How long the provider says to wait, in milliseconds, or undefined if its headers say nothing usable.
 * `Retry-After` wins when present. Otherwise the longest `x-ratelimit-reset*` wins, because every limit
 * that was hit has to clear.
 */
export function waitFromHeaders(headers: Headers, now: number): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null) {
    const seconds = durationMs(retryAfter.trim());
    if (seconds !== undefined) return seconds;
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  const waits = ["x-ratelimit-reset", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"].flatMap((name) => {
    const value = headers.get(name);
    const ms = value === null ? undefined : resetMs(value.trim(), now);
    return ms === undefined ? [] : [Math.max(0, ms)];
  });
  return waits.length === 0 ? undefined : Math.max(...waits);
}

const seconds = (ms: number): string => `${Math.ceil(ms / 1000)}s`;

/**
 * A `fetch` that retries rate-limited and unavailable answers. It waits as long as the provider's headers
 * ask, or backs off 1s, 2s, 4s without them. It throws Exhausted when retries run out or the wait is too long.
 * Only the request is repeated, so a streamed reply that has begun is never replayed. Every other status,
 * success or failure, goes back to the caller untouched.
 */
export function retryingFetch(base: typeof fetch, overrides: Partial<RetryPolicy> = {}): typeof fetch {
  const policy = { ...DEFAULT_RETRY, ...overrides };
  return async (input, init) => {
    for (let retries = 0; ; retries++) {
      const res = await base(input, init);
      if (!RETRYABLE.has(res.status)) return res;
      await res.body?.cancel();
      const asked = waitFromHeaders(res.headers, policy.now());
      const wait = asked ?? policy.baseDelayMs * 2 ** retries;
      if (wait > policy.maxWaitMs) {
        throw new Exhausted(`answered ${res.status} and asked for a ${seconds(wait)} wait, longer than the ${seconds(policy.maxWaitMs)} we hold a request`, asked);
      }
      if (retries >= policy.maxRetries) throw new Exhausted(`still answering ${res.status} after ${retries} retries`, asked);
      await policy.sleep(wait, init?.signal ?? undefined);
    }
  };
}

/** What a CLI prints when its account is out of quota or the model is busy. The CLIs keep their own retries. */
const LIMIT_MESSAGE = /rate.?limit|usage limit|too many requests|overloaded|\b(429|529)\b/i;

/**
 * The CLI drivers have no headers to read, and they already retry inside the CLI, so a limit message from
 * one means it gave up. Turn that into Exhausted so the owner's fallback can take over.
 */
export function rateLimitAware(driver: Driver): Driver {
  return {
    ...driver,
    run: (req) =>
      driver.run(req).catch((err: unknown) => {
        throw err instanceof Error && !(err instanceof Exhausted) && LIMIT_MESSAGE.test(err.message) ? new Exhausted(err.message) : err;
      }),
  };
}
