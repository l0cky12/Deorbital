/** The longest wait, in seconds. An address whose last failure is older than this starts over. */
export const MAX_WAIT_S = 900;
const MAX_ADDRESSES = 10_000;

type Entry = { failures: number; until: number };

/**
 * Wrong-password attempts per address. After n failures in a row the address waits min(2^(n-1), 900) seconds
 * before the next try counts. Held in memory: a restart forgets it, which costs an attacker a restart they cannot cause.
 */
export function createLimiter(opts: { now?: () => number; maxAddresses?: number } = {}) {
  const now = opts.now ?? Date.now;
  const max = opts.maxAddresses ?? MAX_ADDRESSES;
  const entries = new Map<string, Entry>();

  const stale = (e: Entry, t: number): boolean => e.until + MAX_WAIT_S * 1000 <= t;

  return {
    /** Whole seconds `address` must still wait, or 0 when it may try now. */
    wait(address: string): number {
      const e = entries.get(address);
      return e ? Math.max(0, Math.ceil((e.until - now()) / 1000)) : 0;
    },

    fail(address: string): void {
      const t = now();
      const prev = entries.get(address);
      const failures = prev && !stale(prev, t) ? prev.failures + 1 : 1;
      entries.delete(address); // re-inserted at the end, so the map's order is oldest failure first
      if (entries.size >= max) {
        for (const [key, e] of entries) if (stale(e, t)) entries.delete(key);
        if (entries.size >= max) entries.delete(entries.keys().next().value!);
      }
      entries.set(address, { failures, until: t + Math.min(2 ** (failures - 1), MAX_WAIT_S) * 1000 });
    },

    succeed(address: string): void {
      entries.delete(address);
    },

    /** How many addresses are remembered. For tests. */
    get size(): number {
      return entries.size;
    },
  };
}

export type Limiter = ReturnType<typeof createLimiter>;
