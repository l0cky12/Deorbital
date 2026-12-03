import { createHmac, timingSafeEqual } from "node:crypto";

// The link's wire format, shared by the server and the laptop client (`client/`). It uses node:crypto only, so the
// client imports it without pulling in the server.

export type LinkDirection = "to-server" | "to-laptop";

/** What a signature covers besides the body. `timestamp` is whole seconds since 1970, as text. */
export type LinkEnvelope = { direction: LinkDirection; deviceId: string; seq: number; timestamp: string };

/** The headers on each request a laptop signs. The stream's request also carries the hello. */
export const TIMESTAMP_HEADER = "x-deorbital-timestamp";
export const SIGNATURE_HEADER = "x-deorbital-signature";
export const SEQUENCE_HEADER = "x-deorbital-sequence";
export const HELLO_HEADER = "x-deorbital-hello";

/** How far a signed timestamp may be from the receiver's clock, either way. */
export const TIMESTAMP_TOLERANCE_MS = 5 * 60_000;

/**
 * The signature on one link message: `sha256=` and the hex HMAC-SHA256, under the laptop's key, of
 * `deorbital-link/1\n<direction>\n<deviceId>\n<seq>\n<timestamp>\n` and then the body. The direction stops a message
 * being sent back to its sender, the device id stops it being used on another laptop, and the sequence number stops a
 * replay.
 */
export function signLink(secret: string, e: LinkEnvelope, body: Buffer | string): string {
  return "sha256=" + createHmac("sha256", secret).update(`deorbital-link/1\n${e.direction}\n${e.deviceId}\n${e.seq}\n${e.timestamp}\n`).update(body).digest("hex");
}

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

/** One message from the server to a laptop, as the stream carries it. `body` is JSON text, and the signature covers its bytes. */
export type LinkFrame = { seq: number; timestamp: string; body: string; signature: string };

export function signedFrame(secret: string, deviceId: string, seq: number, timestamp: string, body: string): LinkFrame {
  return { seq, timestamp, body, signature: signLink(secret, { direction: "to-laptop", deviceId, seq, timestamp }, body) };
}

/**
 * The headers a laptop sends with a request it signed, direction `to-server`. The stream's request has no body, so it
 * signs its hello (see `HELLO_HEADER`) as the body.
 */
export function linkHeaders(secret: string, deviceId: string, seq: number, timestamp: string, body: Buffer | string): Record<string, string> {
  return {
    [TIMESTAMP_HEADER]: timestamp,
    [SEQUENCE_HEADER]: String(seq),
    [SIGNATURE_HEADER]: signLink(secret, { direction: "to-server", deviceId, seq, timestamp }, body),
  };
}

/**
 * What a frame from the server says, or undefined unless the server signed it for this laptop. The laptop must still
 * refuse a `seq` that is not above the last one it took, and a `timestamp` that is not fresh.
 */
export function readFrame(secret: string, deviceId: string, frame: LinkFrame): unknown {
  const { seq, timestamp, body, signature } = frame;
  if (!signaturesMatch(signature, signLink(secret, { direction: "to-laptop", deviceId, seq, timestamp }, body))) return undefined;
  return JSON.parse(body);
}

/** What a laptop says about itself when it opens its stream. `scale` is the display scale, 1.5 at 150%, for a laptop that has one. */
export type Hello = { platform: string; screen: { width: number; height: number }; scale?: number };

const MAX_PLATFORM = 40;
const MAX_SIDE = 32_767; // the largest X11 screen side
const MIN_SCALE = 0.5;
const MAX_SCALE = 8;

/** The hello a laptop sent, or a description of what is wrong with it. */
export function parseHello(text: string): Hello | { invalid: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { invalid: "the hello is not JSON" };
  }
  const v = value as Partial<Hello> | null;
  const side = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= MAX_SIDE;
  if (typeof v !== "object" || v === null || !["platform,screen", "platform,scale,screen"].includes(Object.keys(v).sort().join())) {
    return { invalid: 'send {"platform", "screen"}, and "scale" if the laptop has one, and nothing else' };
  }
  if (typeof v.platform !== "string" || v.platform.trim() === "" || v.platform.length > MAX_PLATFORM || /\p{Cc}/u.test(v.platform)) {
    return { invalid: `the platform must be text of 1 to ${MAX_PLATFORM} characters` };
  }
  const s = v.screen;
  if (typeof s !== "object" || s === null || Object.keys(s).sort().join() !== "height,width" || !side(s.width) || !side(s.height)) {
    return { invalid: `the screen must be {"width", "height"}, whole numbers from 1 to ${MAX_SIDE}` };
  }
  if (v.scale === undefined) return { platform: v.platform, screen: { width: s.width, height: s.height } };
  if (typeof v.scale !== "number" || !Number.isFinite(v.scale) || v.scale < MIN_SCALE || v.scale > MAX_SCALE) return { invalid: `the scale must be a number from ${MIN_SCALE} to ${MAX_SCALE}` };
  return { platform: v.platform, screen: { width: s.width, height: s.height }, scale: v.scale };
}
