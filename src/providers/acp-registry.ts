import { isRecord } from "./types.ts";
import type { AcpLaunch } from "../vault/vault.ts";

/** The public list of agents that speak the Agent Client Protocol, maintained at agentclientprotocol.com. */
export const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

/** An agent from the registry, with the command Deorbital would run for it on this machine. `launch` is null when the registry gives no way to run it here. */
export type RegistryAgent = {
  id: string;
  name: string;
  version: string;
  description: string;
  website: string | null;
  how: "npx" | "uvx" | null;
  launch: AcpLaunch | null;
};

export type RegistryOptions = { url?: string; fetch?: typeof fetch; ttlMs?: number; now?: () => number };

const MAX_BYTES = 1_048_576;
const TIMEOUT_MS = 30_000;
const TTL_MS = 300_000;
const LIMIT = 20;

const ID = /^[a-z0-9][a-z0-9._-]*$/;
const VERSION = "v?[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?";
const NPX_PACKAGE = new RegExp(`^(?:@[^/@\\s]+/[^@\\s]+|[a-z0-9][a-z0-9._-]*)@${VERSION}$`, "i");
const UVX_PACKAGE = new RegExp(`^[a-z0-9][a-z0-9._-]*(?:@|==)${VERSION}$`, "i");

const short = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const argList = (v: unknown): string[] | undefined => (v === undefined ? [] : Array.isArray(v) && v.length <= 64 && v.every((a) => short(a, 1024)) ? (v as string[]) : undefined);

function httpsUrl(v: unknown): string | null {
  if (!short(v, 2048)) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && u.username === "" && u.password === "" ? v : null;
  } catch {
    return null;
  }
}

/**
 * Read one registry entry, or undefined when it is malformed. The registry is data from the internet, so an entry has to fit a
 * strict shape before it can become a command: a plain id, a package pinned to an exact version, and arguments that are short strings.
 * Deorbital runs no shell, so an argument is never interpreted, only handed to the program. An entry that is only a downloadable binary
 * has no launch: the registry would name a program to run from PATH, and an entry must not choose that. The tools worth running that
 * way have presets, and any other can be added by typing its command.
 */
export function readAgent(entry: unknown): RegistryAgent | undefined {
  if (!isRecord(entry) || !short(entry.id, 128) || !ID.test(entry.id) || !short(entry.name, 160) || !short(entry.version, 128)) return undefined;
  const dist = isRecord(entry.distribution) ? entry.distribution : {};
  const base = { id: entry.id, name: entry.name, version: entry.version, description: typeof entry.description === "string" ? entry.description.slice(0, 1024) : "", website: httpsUrl(entry.website) };
  const none: RegistryAgent = { ...base, how: null, launch: null };

  const npx = isRecord(dist.npx) ? dist.npx : undefined;
  const npxArgs = npx && argList(npx.args);
  if (npx && npxArgs && short(npx.package, 256) && NPX_PACKAGE.test(npx.package)) return { ...base, how: "npx", launch: { command: "npx", args: ["-y", npx.package, ...npxArgs], keyEnv: null } };

  const uvx = isRecord(dist.uvx) ? dist.uvx : undefined;
  const uvxArgs = uvx && argList(uvx.args);
  if (uvx && uvxArgs && short(uvx.package, 256) && UVX_PACKAGE.test(uvx.package)) return { ...base, how: "uvx", launch: { command: "uvx", args: [uvx.package, ...uvxArgs], keyEnv: null } };

  return none;
}

/** The response text, read only as far as the limit: a longer body is refused before the rest of it is held in memory. */
async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    bytes += part.value.byteLength;
    if (bytes > MAX_BYTES) {
      await reader.cancel();
      throw new Error("The ACP registry answer is larger than Deorbital reads.");
    }
    text += decoder.decode(part.value, { stream: true });
  }
  return text + decoder.decode();
}

/** Searches the registry. The list is fetched when it is first asked for and kept for five minutes. */
export function createRegistry({ url = ACP_REGISTRY_URL, fetch: doFetch = fetch, ttlMs = TTL_MS, now = Date.now }: RegistryOptions = {}) {
  let cached: { at: number; agents: RegistryAgent[] } | undefined;
  let inflight: Promise<RegistryAgent[]> | undefined;

  async function download(): Promise<RegistryAgent[]> {
    const res = await doFetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json" } });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`The ACP registry answered ${res.status}.`);
    }
    const parsed: unknown = JSON.parse(await readCapped(res));
    if (!isRecord(parsed) || !Array.isArray(parsed.agents)) throw new Error("The ACP registry answer has no agents list.");
    return parsed.agents.slice(0, 512).flatMap((e) => readAgent(e) ?? []);
  }

  async function agents(): Promise<RegistryAgent[]> {
    if (cached && now() - cached.at < ttlMs) return cached.agents;
    inflight ??= download()
      .then((list) => (cached = { at: now(), agents: list }).agents)
      .finally(() => (inflight = undefined));
    return inflight;
  }

  return {
    /** Agents whose id, name or description holds every word of `query`, those Deorbital can run here first. An empty query lists them all, up to the limit. */
    async search(query: string): Promise<RegistryAgent[]> {
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = (await agents()).filter((a) => words.every((w) => `${a.id} ${a.name} ${a.description}`.toLowerCase().includes(w)));
      return [...hits.filter((a) => a.launch), ...hits.filter((a) => !a.launch)].slice(0, LIMIT);
    },
    async get(id: string): Promise<RegistryAgent | undefined> {
      return (await agents()).find((a) => a.id === id);
    },
  };
}
export type Registry = ReturnType<typeof createRegistry>;
