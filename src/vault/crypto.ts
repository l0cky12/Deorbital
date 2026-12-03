import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Read the vault master key from `path`, creating it (mode 0600) on first use.
 * Keep this file out of backups of the database, or the encryption protects nothing.
 */
export function loadMasterKey(path: string): Buffer {
  try {
    writeFileSync(path, randomBytes(KEY_BYTES), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const key = readFileSync(path);
  if (key.length !== KEY_BYTES) {
    throw new Error(`vault key file ${path} must be exactly ${KEY_BYTES} bytes, found ${key.length}`);
  }
  return key;
}

/** Encrypt `plaintext`, text or bytes. `context` is authenticated but not stored: decrypting with another context fails. */
export function seal(key: Buffer, context: string, plaintext: string | Uint8Array): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([typeof plaintext === "string" ? cipher.update(plaintext, "utf8") : cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** Decrypt the output of `seal` to bytes. Throws if the key, the context, or the bytes are wrong. */
export function openBytes(key: Buffer, context: string, sealed: Uint8Array): Buffer {
  const buf = Buffer.from(sealed);
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, IV_BYTES));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(buf.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}

/** Decrypt the output of `seal` to text. Throws if the key, the context, or the bytes are wrong. */
export const open = (key: Buffer, context: string, sealed: Uint8Array): string => openBytes(key, context, sealed).toString("utf8");
