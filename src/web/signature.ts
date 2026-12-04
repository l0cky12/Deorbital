import { timingSafeEqual } from "node:crypto";

// Checks that wake webhooks, triggers and the laptop link share. It imports node:crypto only, so the laptop client can
// use it without pulling in the server.

/** How far a signed timestamp may be from the receiver's clock, either way. */
export const TIMESTAMP_TOLERANCE_MS = 5 * 60_000;

/** True when two signature strings are equal. The comparison takes the same time wherever they differ. */
export function signaturesMatch(given: string, expected: string): boolean {
  const [a, b] = [Buffer.from(given), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * A signed timestamp in milliseconds, or undefined when it is not whole seconds since 1970 or is further from `now`
 * than the tolerance, either way.
 */
export function freshTimestampMs(timestamp: string, now: Date): number | undefined {
  const at = /^[0-9]{1,15}$/.test(timestamp) ? Number(timestamp) * 1000 : NaN;
  return Math.abs(now.getTime() - at) <= TIMESTAMP_TOLERANCE_MS ? at : undefined;
}
