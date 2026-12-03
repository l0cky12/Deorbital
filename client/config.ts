import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where this laptop keeps its pairing and its never-capture list: `%APPDATA%` on Windows. `DEORBITAL_CLIENT_HOME` moves it, for tests. */
export function clientHome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.DEORBITAL_CLIENT_HOME) return env.DEORBITAL_CLIENT_HOME;
  const config = platform === "win32" ? env.APPDATA || join(homedir(), "AppData", "Roaming") : env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(config, "deorbital-client");
}

/**
 * This laptop's pairing, written once by `pair` and then by the link as it numbers messages. The sequence numbers are
 * kept here because the server refuses a number it has seen, also after a restart of either side.
 */
export type Pairing = {
  server: string;
  deviceId: string;
  name: string;
  secret: string;
  /** The last number this laptop signed a request with. */
  sentSeq: number;
  /** The last number of a server message this laptop took. */
  takenSeq: number;
};

const pairingFile = (home: string): string => join(home, "device.json");
export const neverCaptureFile = (home: string): string => join(home, "never-capture.txt");

export function readPairing(home: string): Pairing | undefined {
  let text: string;
  try {
    text = readFileSync(pairingFile(home), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return JSON.parse(text) as Pairing;
  } catch {
    throw new Error(`${pairingFile(home)} is damaged. Pair this laptop again to replace it.`);
  }
}

/** Saves the pairing readable by this user only. The write replaces the file whole, so a crash leaves the old one. */
export function writePairing(home: string, pairing: Pairing): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const tmp = pairingFile(home) + ".tmp";
  writeFileSync(tmp, JSON.stringify(pairing, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, pairingFile(home));
}

const NEVER_CAPTURE_TEMPLATE = `# Windows this laptop never shows to the bot, one per line.
# A line matches a window whose title, class or program name contains it, ignoring case.
# The client paints a matching window black in every screenshot, and refuses clicks on it and typing into it.
# Changes apply to the next action. Lines starting with # are ignored.
`;

/** The owner's never-capture list: one text per line, matched against window titles, classes and program names. */
export function readNeverCapture(home: string): string[] {
  let text: string;
  try {
    text = readFileSync(neverCaptureFile(home), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

/** Writes the commented, empty never-capture list unless the owner already has one. */
export function ensureNeverCapture(home: string): void {
  try {
    writeFileSync(neverCaptureFile(home), NEVER_CAPTURE_TEMPLATE, { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
}
