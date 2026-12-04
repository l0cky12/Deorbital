// Test helper: a small seeded generator for the invariant tests, so a failing run can be replayed. No dependency.
// The seed is fixed (CI runs the same cases every time). Set DEORBITAL_TEST_SEED to try other cases.

export type Rng = {
  /** A float in [0, 1). */
  next(): number;
  /** An integer in [0, n). */
  int(n: number): number;
  /** An integer in [lo, hi]. */
  between(lo: number, hi: number): number;
  pick<T>(items: readonly T[]): T;
  chance(p: number): boolean;
};

const DEFAULT_SEED = 356;

export const baseSeed = (): number => {
  const set = process.env.DEORBITAL_TEST_SEED;
  const n = set === undefined ? DEFAULT_SEED : Number(set);
  if (!Number.isInteger(n)) throw new Error(`DEORBITAL_TEST_SEED must be an integer, got ${set}`);
  return n;
};

/** mulberry32: 32 bits of state, enough for a test generator. */
export function rng(seed: number): Rng {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number): number => Math.floor(next() * n);
  return {
    next,
    int,
    between: (lo, hi) => lo + int(hi - lo + 1),
    pick: (items) => items[int(items.length)]!,
    chance: (p) => next() < p,
  };
}

/** Run `body` with the generator for `seed`. A failure is rethrown with the seed, so the case can be replayed. */
export async function withSeed(seed: number, body: (r: Rng, seed: number) => void | Promise<void>): Promise<void> {
  try {
    await body(rng(seed), seed);
  } catch (err) {
    const cause = err instanceof Error ? err : new Error(String(err));
    throw new Error(`seed ${seed} (replay: DEORBITAL_TEST_SEED=${seed} DEORBITAL_TEST_CASES=1): ${cause.message}`, { cause });
  }
}

/**
 * Run `body` once per case, each with its own seed, starting at the base seed. `DEORBITAL_TEST_SEED=<seed>
 * DEORBITAL_TEST_CASES=1` replays one case alone.
 */
export async function eachCase(cases: number, body: (r: Rng, seed: number) => void | Promise<void>): Promise<void> {
  const first = baseSeed();
  const count = process.env.DEORBITAL_TEST_CASES === undefined ? cases : Number(process.env.DEORBITAL_TEST_CASES);
  for (let i = 0; i < count; i++) await withSeed(first + i, body);
}
