import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SANDBOX } from "./hyprland.ts";

/**
 * What the owner chose for the Hyprland client, from `hyprland.json` in the client's home, with environment variables
 * over it. Nothing about any particular desktop is built in: the monitor, the sandbox workspace and the panels that
 * never take the keyboard are all the owner's.
 */
export interface HyprlandConfig {
  /** The monitor to capture. Without one, the focused monitor when the client starts. */
  monitor?: string;
  /** The workspace the bot may use. */
  sandbox: string;
  /**
   * Namespaces of the top and overlay layer surfaces (bar, notifications) the owner has said never take the keyboard.
   * Undefined means the owner has not chosen yet, and all input is refused. An empty list is a choice: no panel is known to
   * be safe, so any top or overlay layer that is up refuses input. That is right for a desktop with no bar.
   */
  allowedLayers: string[] | undefined;
}

export const hyprlandConfigFile = (home: string): string => join(home, "hyprland.json");

const asString = (v: unknown, what: string, file: string): string | undefined => {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.trim() === "") throw new Error(`${what} in ${file} must be a name in quotes.`);
  return v.trim();
};

/** Reads `hyprland.json`, then `DEORBITAL_MONITOR`, `DEORBITAL_SANDBOX` and `DEORBITAL_ALLOWED_LAYERS` (names separated by commas; empty means no panel is known to be safe). */
export function readHyprlandConfig(home: string, env: NodeJS.ProcessEnv = process.env): HyprlandConfig {
  const file = hyprlandConfigFile(home);
  let raw: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
    raw = parsed as Record<string, unknown>;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // A file that is not there is no choice made yet. One that cannot be read says why, and is not called damaged.
    if (code === "ENOENT") raw = {};
    else if (code !== undefined) throw new Error(`${file} cannot be read (${code}). Fix its permissions, then run the client again.`);
    else throw new Error(`${file} is damaged. Fix it or delete it, then choose the panels again.`);
  }
  const config: HyprlandConfig = { sandbox: asString(raw.sandbox, "sandbox", file) ?? DEFAULT_SANDBOX, allowedLayers: undefined };
  const monitor = asString(raw.monitor, "monitor", file);
  if (monitor !== undefined) config.monitor = monitor;
  if (raw.allowedLayers !== undefined) {
    if (!Array.isArray(raw.allowedLayers) || raw.allowedLayers.some((n) => typeof n !== "string")) throw new Error(`allowedLayers in ${file} must be a list of names in quotes.`);
    config.allowedLayers = (raw.allowedLayers as string[]).map((n) => n.trim()).filter((n) => n !== "");
  }
  if (env.DEORBITAL_MONITOR?.trim()) config.monitor = env.DEORBITAL_MONITOR.trim();
  if (env.DEORBITAL_SANDBOX?.trim()) config.sandbox = env.DEORBITAL_SANDBOX.trim();
  if (env.DEORBITAL_ALLOWED_LAYERS !== undefined) {
    config.allowedLayers = env.DEORBITAL_ALLOWED_LAYERS.split(",").map((n) => n.trim()).filter((n) => n !== "");
  }
  return config;
}
