import { createHmac } from "node:crypto";

export type LinkDirection = "to-server" | "to-laptop";

/** What a signature covers besides the body. `timestamp` is whole seconds since 1970, as text. */
export type LinkEnvelope = { direction: LinkDirection; deviceId: string; seq: number; timestamp: string };

/**
 * The signature on one link message: `sha256=` and the hex HMAC-SHA256, under the laptop's key, of
 * `deorbital-link/1\n<direction>\n<deviceId>\n<seq>\n<timestamp>\n` and then the body. The direction stops a message
 * being sent back to its sender, the device id stops it being used on another laptop, and the sequence number stops a
 * replay.
 */
export function signLink(secret: string, e: LinkEnvelope, body: Buffer | string): string {
  return "sha256=" + createHmac("sha256", secret).update(`deorbital-link/1\n${e.direction}\n${e.deviceId}\n${e.seq}\n${e.timestamp}\n`).update(body).digest("hex");
}

/** One message from the server to a laptop, as the stream carries it. `body` is JSON text, and the signature covers its bytes. */
export type LinkFrame = { seq: number; timestamp: string; body: string; signature: string };

export function signedFrame(secret: string, deviceId: string, seq: number, timestamp: string, body: string): LinkFrame {
  return { seq, timestamp, body, signature: signLink(secret, { direction: "to-laptop", deviceId, seq, timestamp }, body) };
}
