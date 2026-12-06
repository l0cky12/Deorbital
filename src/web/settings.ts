import { BotChanged, InvalidBot, MAX_DESCRIPTION, type Bot, type BotColor, type BotId, type BotPatch, type Bots, type NewBot, type SetupState } from "../bots/bots.ts";
import { InvalidPicture, type PicturePreset } from "../bots/picture.ts";
import type { ToolName } from "../bots/tools.ts";
import type { OwnerId } from "../db/owner.ts";
import { ACP_PRESETS, launchOf, presetById, type AcpPreset } from "../providers/acp-presets.ts";
import { splitCommandLine } from "../providers/acp-command.ts";
import type { Registry, RegistryAgent } from "../providers/acp-registry.ts";
import { KeyRejected } from "../providers/openrouter.ts";
import type { Providers } from "../providers/providers.ts";
import { isRecord, type ModelInfo, type ModelSelection } from "../providers/types.ts";
import type { Skills, SkillSummary } from "../skills/skills.ts";
import type { Starter } from "../bots/starter.ts";
import { PROVIDER_KINDS, ProviderIsDefault, type AcpLaunch, type NewProvider, type Provider, type ProviderId, type ProviderKind, type Vault } from "../vault/vault.ts";
import { HttpError } from "./http.ts";

/** What the page sees of a provider. There is no secret in it, only whether one is stored and its last four characters, when they were kept. `enabled` is false for a provider turned off; `isDefault` marks the one new bots start on; `defaultModel` is the model a new bot on it starts with, or null. */
export type ProviderView = { id: ProviderId; name: string; kind: ProviderKind; createdAt: string; acp: AcpLaunch | null; hasKey: boolean; keyLast4: string | null; usedBy: string[]; enabled: boolean; isDefault: boolean; defaultModel: string | null };
/** What the page sees of a bot's own mark: a preset to draw, or the address of the stored picture. Null leaves the mark the page deals. */
export type PictureView = ({ kind: "preset" } & PicturePreset) | { kind: "upload"; url: string };
export type BotView = {
  id: BotId;
  name: string;
  description: string;
  instructions: string;
  providerId: ProviderId;
  model: string;
  /** The bot's own backup model. Both null, or both set. */
  backupProviderId: ProviderId | null;
  backupModel: string | null;
  tools: ToolName[];
  /** The tools the bot may use: null for every tool, an empty list for none. */
  toolScope: ToolName[] | null;
  skills: string[];
  workspacePath: string;
  /** The bot's chat color, or null for None. */
  color: BotColor | null;
  /** The bot's picture, apart from the chat color. */
  picture: PictureView | null;
  /** The reasoning effort chosen for the model, or null for its default. A save names `effortSeq` as the count it saw. */
  effort: string | null;
  effortSeq: number;
  /** `pending` while the bot's first chat is the setup interview. The chat page shows its Skip link and welcome only then. */
  setupState: SetupState;
  createdAt: string;
};
/** A provider just added, and the name of the starter bot made with it, if one was. */
export type AddedProviderView = ProviderView & { starterBot: string | null };
/** The owner's fallback, or null when it is off. */
export type FallbackView = { fallback: ModelSelection | null };

export type SettingsDeps = {
  vault: Pick<Vault, "add" | "get" | "list" | "remove" | "states" | "keys" | "setSecret" | "clearSecret" | "setEnabled" | "setDefault" | "setDefaultModel">;
  bots: Pick<Bots, "create" | "get" | "list" | "update" | "remove" | "setEffort" | "setPictureUpload" | "readPicture">;
  providers: Pick<Providers, "listModels" | "verifyKey" | "getFallback" | "setFallback">;
  /** The shared skills folder, to check the skill names a bot is saved with. Left out, no name is known. */
  skills?: Pick<Skills, "list">;
  /** Makes the owner's starter bot when they add their first provider. Left out, none is made. */
  starter?: Pick<Starter, "offer">;
  /** The ACP registry, for adding an agent from it. Left out, the registry is not offered. */
  registry?: Pick<Registry, "get" | "search">;
};

const text = (value: unknown, what: string, max: number): string => {
  if (typeof value !== "string") throw new HttpError(400, `${what} must be text`);
  if (value.length > max) throw new HttpError(400, `${what} is at most ${max} characters`);
  return value;
};

/** Names an agent's key variable may take: a secret's name, never one that changes how programs load or find each other. */
const KEY_ENV = /^[A-Z][A-Z0-9_]{0,63}_(KEY|TOKEN|SECRET)$/;

function parseKeyEnv(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  const name = text(value, "keyEnv", 64).trim();
  if (!KEY_ENV.test(name)) throw new HttpError(400, "keyEnv is the name of an environment variable that ends in _KEY, _TOKEN or _SECRET, in capitals");
  return name;
}

/** The launch for an `acp` provider: one of `preset` (a name from the list), `registryId` (a tool in the ACP registry, with `expect`, the command line the person was shown) or `command`, with `args` or the arguments in the same line. */
async function parseAcp(body: Record<string, unknown>, registry: SettingsDeps["registry"]): Promise<AcpLaunch> {
  const given = ["preset", "registryId", "command"].filter((k) => body[k] !== undefined);
  if (given.length !== 1) throw new HttpError(400, "send one of preset, registryId or command to say how to start the agent");
  if (body.preset !== undefined) {
    const preset = presetById(text(body.preset, "preset", 64));
    if (!preset) throw new HttpError(400, `preset must be one of ${ACP_PRESETS.map((p) => p.id).join(", ")}`);
    return launchOf(preset);
  }
  if (body.registryId !== undefined) {
    if (!registry) throw new HttpError(404, "the ACP registry is not available");
    const id = text(body.registryId, "registryId", 128);
    let agent: RegistryAgent | undefined;
    try {
      agent = await registry.get(id);
    } catch (err) {
      throw new HttpError(502, `Could not read the ACP registry. ${err instanceof Error ? err.message : ""}`.trim());
    }
    if (!agent) throw new HttpError(400, `the ACP registry has no agent "${id}"`);
    if (!agent.launch) throw new HttpError(400, `${agent.name} has no pinned package to run in the registry. Install it yourself and add it with its command.`);
    // What the owner approved is the command the page showed. A registry that changed since the search is not run on that approval.
    const shown = [agent.launch.command, ...agent.launch.args].join(" ");
    if (body.expect !== shown) throw new HttpError(409, `The registry now starts ${agent.name} with "${shown}", which is not what was shown. Search again and check the command.`);
    return { ...agent.launch, keyEnv: parseKeyEnv(body.keyEnv) };
  }
  const line = text(body.command, "command", 2048).trim();
  const words = body.args === undefined ? splitCommandLine(line) : [line, ...parseArgs(body.args)];
  if (!words || words.length === 0) throw new HttpError(400, "the command has an unclosed quote");
  const [command, ...args] = words as [string, ...string[]];
  if (/[\0\n\r]/.test(command)) throw new HttpError(400, "the command cannot hold a line break");
  if (args.length > 64 || args.some((a) => a.length > 1024 || a.includes("\0"))) throw new HttpError(400, "an agent takes at most 64 arguments of 1,024 characters each");
  return { command, args, keyEnv: parseKeyEnv(body.keyEnv) };
}

function parseArgs(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((a) => typeof a === "string")) throw new HttpError(400, "args must be a list of text");
  return value;
}

function parseNewProvider(body: unknown): NewProvider | (Record<string, unknown> & { name: string; kind: "acp" }) {
  if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
  const name = text(body.name, "name", 80).trim();
  if (name === "") throw new HttpError(400, "a provider needs a name");
  const kind = PROVIDER_KINDS.find((k) => k === body.kind);
  if (!kind) throw new HttpError(400, `kind must be one of ${PROVIDER_KINDS.join(", ")}`);
  if (kind === "openrouter") {
    const apiKey = text(body.apiKey, "apiKey", 512).trim();
    if (apiKey === "") throw new HttpError(400, "OpenRouter needs an API key");
    return { name, kind, apiKey };
  }
  if (kind === "acp") return { ...body, name, kind };
  if (body.apiKey !== undefined && body.apiKey !== "") throw new HttpError(400, `${kind} uses its own login and takes no API key`);
  return { name, kind };
}

function parseTools(value: unknown): ToolName[] {
  if (!Array.isArray(value) || !value.every((t) => typeof t === "string")) throw new HttpError(400, "tools must be a list of names");
  return value as ToolName[]; // the bots module rejects names it does not know
}

function parseToolScope(value: unknown): ToolName[] | null {
  return value === null ? null : parseTools(value);
}

function parseColor(value: unknown): BotColor | null {
  if (value !== null && typeof value !== "string") throw new HttpError(400, "color must be a color name or null");
  return value as BotColor | null; // the bots module rejects names it does not know
}

/** A preset is `{ shape, color }`. The bots module rejects names it does not know. */
function parsePreset(value: unknown): PicturePreset {
  if (!isRecord(value) || typeof value.shape !== "string" || typeof value.color !== "string") throw new HttpError(400, "send a shape and a color");
  return { shape: value.shape, color: value.color } as PicturePreset;
}

function parseSkillNames(value: unknown, known: readonly SkillSummary[]): string[] {
  if (!Array.isArray(value) || !value.every((t) => typeof t === "string")) throw new HttpError(400, "skills must be a list of names");
  const unknown = value.filter((name) => !known.some((s) => s.name === name));
  if (unknown.length > 0) throw new HttpError(400, `no such skill in the skills folder: ${unknown.join(", ")}`);
  return value;
}

/** `backupProviderId` and `backupModel` go together: both text, or both null. Undefined when neither is sent. */
function parseBackup(body: Record<string, unknown>): ModelSelection | null | undefined {
  const { backupProviderId: id, backupModel: model } = body;
  if (id === undefined && model === undefined) return undefined;
  if (id === null && model === null) return null;
  if (id === undefined || model === undefined || id === null || model === null) {
    throw new HttpError(400, "backupProviderId and backupModel go together: send both, or both null to clear the backup");
  }
  const backup = { providerId: text(id, "backupProviderId", 100) as ProviderId, model: text(model, "backupModel", 200).trim() };
  if (backup.model === "") throw new HttpError(400, "a backup needs a model");
  return backup;
}

function parseFlag(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw new HttpError(400, `${what} must be true or false`);
  return value;
}

function parseNewBot(body: unknown, known: readonly SkillSummary[]): NewBot {
  if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
  const backup = parseBackup(body);
  return {
    name: text(body.name, "name", 200),
    description: text(body.description ?? "", "description", MAX_DESCRIPTION),
    instructions: text(body.instructions ?? "", "instructions", 20_000),
    selection: { providerId: text(body.providerId, "providerId", 100) as ProviderId, model: text(body.model, "model", 200) },
    tools: parseTools(body.tools ?? []),
    ...(body.toolScope === undefined ? {} : { toolScope: parseToolScope(body.toolScope) }),
    skills: parseSkillNames(body.skills ?? [], known),
    ...(backup === undefined ? {} : { backup }),
    ...(body.color === undefined ? {} : { color: parseColor(body.color) }),
    ...(body.picture === undefined ? {} : { picture: body.picture === null ? null : parsePreset(body.picture) }),
    ...(body.setup === undefined ? {} : { setup: parseFlag(body.setup, "setup") }),
  };
}

/** How the page sees `picture`. An upload is named by an address that changes with each new file, so a cached copy is never the old one. */
export const toPictureView = (b: Pick<Bot, "id" | "picture">): PictureView | null =>
  b.picture === null ? null : b.picture.kind === "preset" ? { kind: "preset", shape: b.picture.shape, color: b.picture.color } : { kind: "upload", url: `/api/bots/${b.id}/picture?v=${b.picture.file.split(".")[0]}` };

const toBotView = (b: Bot): BotView => ({
  id: b.id,
  name: b.name,
  description: b.description,
  instructions: b.instructions,
  providerId: b.selection.providerId,
  model: b.selection.model,
  backupProviderId: b.backup?.providerId ?? null,
  backupModel: b.backup?.model ?? null,
  tools: b.tools,
  toolScope: b.toolScope,
  skills: b.skills,
  workspacePath: b.workspacePath,
  color: b.color,
  picture: toPictureView(b),
  effort: b.effort,
  effortSeq: b.effortSeq,
  setupState: b.setupState,
  createdAt: b.createdAt,
});

/** The body of an effort save: the level (null for the model's default) and the count the page last saw. */
function parseEffortSave(body: unknown): { effort: string | null; expect: number } {
  if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
  const { effort, seq } = body;
  if (effort !== null && typeof effort !== "string") throw new HttpError(400, "effort must be a level, or null for the model's default");
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) throw new HttpError(400, "seq must be the effortSeq you last read");
  return { effort, expect: seq };
}

/** Run a bots-module call, turning "you sent something wrong" into a 400 and leaving real bugs alone. */
function asRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof InvalidBot) throw new HttpError(400, err.message);
    if (err instanceof BotChanged) throw new HttpError(409, err.message);
    throw err;
  }
}

/**
 * The calls behind the settings page. Every one takes the owner and only ever touches that owner's records.
 * No call returns a secret: the vault has no way to hand one out except to a driver.
 */
export function createSettingsApi({ vault, bots, providers, skills, starter, registry }: SettingsDeps) {
  /** The effort saves in flight, by bot. A save waits for the one before it, so its check of the count sees that save's result. */
  const effortSaves = new Map<BotId, Promise<unknown>>();
  async function oneAtATime<T>(id: BotId, save: () => Promise<T>): Promise<T> {
    const result = (effortSaves.get(id) ?? Promise.resolve()).then(save);
    const tail = result.catch(() => {});
    effortSaves.set(id, tail);
    try {
      return await result;
    } finally {
      if (effortSaves.get(id) === tail) effortSaves.delete(id);
    }
  }

  const knownSkills = (): SkillSummary[] => skills?.list() ?? [];

  const usedBy = (owner: OwnerId, id: ProviderId): string[] =>
    bots.list(owner).filter((b) => b.selection.providerId === id).map((b) => b.name);

  const toProviderView = (owner: OwnerId, p: Provider, states = vault.states(owner), keys = vault.keys(owner)): ProviderView => ({
    ...p,
    hasKey: keys.has(p.id),
    keyLast4: keys.get(p.id)?.last4 ?? null,
    usedBy: usedBy(owner, p.id),
    enabled: states.get(p.id)?.enabled ?? true,
    isDefault: states.get(p.id)?.isDefault ?? false,
    defaultModel: states.get(p.id)?.defaultModel ?? null,
  });

  function ownedProvider(owner: OwnerId, id: ProviderId): Provider {
    const provider = vault.get(owner, id);
    if (!provider) throw new HttpError(404, "no such provider");
    return provider;
  }

  /** Only a model the provider lists is taken, so a typo cannot sit unnoticed until the day it is needed. */
  async function assertListed(owner: OwnerId, { providerId, model }: ModelSelection, what: string, signal?: AbortSignal): Promise<void> {
    const provider = ownedProvider(owner, providerId);
    let models: ModelInfo[];
    try {
      models = await providers.listModels(owner, providerId, signal);
    } catch (err) {
      throw new HttpError(502, `Could not load the model list, so the ${what} was not changed. ${err instanceof Error ? err.message : ""}`.trim());
    }
    if (!models.some((m) => m.id === model)) throw new HttpError(400, `${provider.name} has no model named "${model}"`);
    ownedProvider(owner, providerId); // it may have been removed while the model list loaded
  }

  return {
    listProviders: (owner: OwnerId): ProviderView[] => {
      const states = vault.states(owner);
      const keys = vault.keys(owner);
      return vault.list(owner).map((p) => toProviderView(owner, p, states, keys));
    },

    /** Turn a provider on or off. The default cannot be turned off. Bots already on a provider keep their model either way. */
    setProviderEnabled(owner: OwnerId, id: ProviderId, body: unknown): ProviderView {
      if (!isRecord(body) || typeof body.enabled !== "boolean") throw new HttpError(400, "send { enabled: true } or { enabled: false }");
      const provider = ownedProvider(owner, id);
      try {
        if (!vault.setEnabled(owner, id, body.enabled)) throw new HttpError(404, "no such provider");
      } catch (err) {
        if (err instanceof ProviderIsDefault) throw new HttpError(400, `${provider.name} is the default for new bots. Make another provider the default before turning it off.`);
        throw err;
      }
      return toProviderView(owner, provider);
    },

    /** The provider new bots start on. It is turned on in the same write. */
    setDefaultProvider(owner: OwnerId, body: unknown): { defaultProviderId: ProviderId } {
      if (!isRecord(body) || typeof body.id !== "string") throw new HttpError(400, "send { id } with the provider's id");
      const id = body.id as ProviderId;
      ownedProvider(owner, id);
      if (!vault.setDefault(owner, id)) throw new HttpError(404, "no such provider");
      return { defaultProviderId: id };
    },

    /** `{ model }` stores the model a new bot on this provider starts with, `{ model: null }` clears it. Any id is kept, listed or not, as a typed model id is. */
    setDefaultModel(owner: OwnerId, id: ProviderId, body: unknown): ProviderView {
      if (!isRecord(body) || !("model" in body)) throw new HttpError(400, "send { model } with a model id, or { model: null } to clear it");
      const model = body.model === null ? null : text(body.model, "model", 200).trim();
      if (model === "") throw new HttpError(400, "a default model needs a model id");
      const provider = ownedProvider(owner, id);
      if (!vault.setDefaultModel(owner, id, model)) throw new HttpError(404, "no such provider");
      return toProviderView(owner, provider);
    },

    /** Checks an OpenRouter key with OpenRouter first, so a typo never reaches the vault. */
    async addProvider(owner: OwnerId, body: unknown, signal?: AbortSignal): Promise<AddedProviderView> {
      const parsed = parseNewProvider(body);
      if (vault.list(owner).some((p) => p.name === parsed.name)) throw new HttpError(409, `you already have a provider named "${parsed.name}"`);
      const input: NewProvider = parsed.kind === "acp" ? { name: parsed.name, kind: "acp", acp: await parseAcp(parsed, registry) } : (parsed as NewProvider);
      if (input.kind === "openrouter") {
        try {
          await providers.verifyKey("openrouter", input.apiKey, signal);
        } catch (err) {
          if (err instanceof KeyRejected) throw new HttpError(400, `${err.message}. Check the key and try again. Nothing was saved.`);
          throw new HttpError(502, `Could not check the key with OpenRouter, so nothing was saved. ${err instanceof Error ? err.message : ""}`.trim());
        }
      }
      const added = vault.add(owner, input);
      const starterBot = (await starter?.offer(owner, added, signal)) ?? null;
      return { ...toProviderView(owner, added), starterBot: starterBot?.name ?? null };
    },

    /**
     * Store a key for the provider, or replace the one it has. The key is checked first, so a typo never reaches the vault,
     * and the answer is the provider's view, which never holds the key.
     */
    async setProviderKey(owner: OwnerId, id: ProviderId, body: unknown, signal?: AbortSignal): Promise<ProviderView> {
      if (!isRecord(body)) throw new HttpError(400, "send { apiKey }");
      const apiKey = text(body.apiKey, "apiKey", 512).trim();
      if (apiKey === "") throw new HttpError(400, "send the API key to store");
      const provider = ownedProvider(owner, id);
      if (provider.kind === "acp" && provider.acp?.keyEnv == null) throw new HttpError(400, `${provider.name} is started without a key variable, so it signs in on its own and takes no API key`);
      try {
        await providers.verifyKey(provider.kind, apiKey, signal);
      } catch (err) {
        if (err instanceof KeyRejected) throw new HttpError(400, `${err.message}. Check the key and try again. Nothing was changed.`);
        const why = err instanceof Error ? err.message.replaceAll(apiKey, "[key hidden]") : "";
        throw new HttpError(502, `Could not check the key, so nothing was changed. ${why}`.trim());
      }
      if (!vault.setSecret(owner, id, apiKey)) throw new HttpError(404, "no such provider");
      return toProviderView(owner, provider);
    },

    /** Forget the provider's key. The provider stays, and a bot on it runs on the machine's login (Claude, Codex) or reports that it needs a key (OpenRouter). */
    clearProviderKey(owner: OwnerId, id: ProviderId): ProviderView {
      const provider = ownedProvider(owner, id);
      if (!vault.clearSecret(owner, id)) throw new HttpError(404, "no such provider");
      return toProviderView(owner, provider);
    },

    /** The agents Deorbital offers by name. */
    acpPresets: (): AcpPreset[] => [...ACP_PRESETS],

    /** Agents in the ACP registry that match `query`. */
    async searchAcpRegistry(query: string): Promise<RegistryAgent[]> {
      if (!registry) throw new HttpError(404, "the ACP registry is not available");
      try {
        return await registry.search(query);
      } catch (err) {
        throw new HttpError(502, `Could not read the ACP registry. ${err instanceof Error ? err.message : ""}`.trim());
      }
    },

    removeProvider(owner: OwnerId, id: ProviderId): void {
      ownedProvider(owner, id);
      const users = usedBy(owner, id);
      if (users.length > 0) throw new HttpError(409, `${users.join(", ")} still use${users.length === 1 ? "s" : ""} this provider. Change or delete ${users.length === 1 ? "that bot" : "those bots"} first.`);
      vault.remove(owner, id);
    },

    getFallback: (owner: OwnerId): FallbackView => ({ fallback: providers.getFallback(owner) ?? null }),

    async setFallback(owner: OwnerId, body: unknown, signal?: AbortSignal): Promise<FallbackView> {
      if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
      const providerId = text(body.providerId, "providerId", 100) as ProviderId;
      const model = text(body.model, "model", 200).trim();
      if (model === "") throw new HttpError(400, "a fallback needs a model");
      await assertListed(owner, { providerId, model }, "fallback", signal);
      providers.setFallback(owner, { providerId, model });
      return { fallback: { providerId, model } };
    },

    clearFallback(owner: OwnerId): FallbackView {
      providers.setFallback(owner, null);
      return { fallback: null };
    },

    getBot(owner: OwnerId, id: BotId): BotView {
      const bot = bots.get(owner, id);
      if (!bot) throw new HttpError(404, "no such bot");
      return toBotView(bot);
    },

    async createBot(owner: OwnerId, body: unknown, signal?: AbortSignal): Promise<BotView> {
      const input = parseNewBot(body, knownSkills());
      if (input.backup) await assertListed(owner, input.backup, "backup", signal);
      return toBotView(asRequest(() => bots.create(owner, input)));
    },

    async updateBot(owner: OwnerId, id: BotId, body: unknown, signal?: AbortSignal): Promise<BotView> {
      if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
      if (!bots.get(owner, id)) throw new HttpError(404, "no such bot");
      const patch: BotPatch = {};
      if (body.name !== undefined) patch.name = text(body.name, "name", 200);
      if (body.description !== undefined) patch.description = text(body.description, "description", MAX_DESCRIPTION);
      if (body.instructions !== undefined) patch.instructions = text(body.instructions, "instructions", 20_000);
      if (body.tools !== undefined) patch.tools = parseTools(body.tools);
      if (body.toolScope !== undefined) patch.toolScope = parseToolScope(body.toolScope);
      if (body.expectToolScope !== undefined) patch.expectToolScope = parseToolScope(body.expectToolScope);
      if (body.skills !== undefined) patch.skills = parseSkillNames(body.skills, knownSkills());
      if (body.color !== undefined) patch.color = parseColor(body.color);
      if (body.setupState !== undefined) {
        if (body.setupState !== "skipped") throw new HttpError(400, 'setupState can only be set to "skipped"');
        patch.setupState = "skipped";
      }
      const backup = parseBackup(body);
      if (backup !== undefined) patch.backup = backup;
      const providerId = body.providerId === undefined ? undefined : (text(body.providerId, "providerId", 100) as ProviderId);
      const model = body.model === undefined ? undefined : text(body.model, "model", 200);
      if (patch.backup) await assertListed(owner, patch.backup, "backup", signal);
      if (providerId !== undefined || model !== undefined) {
        // Read after the model list loads, so a field left out is the bot's current value, not one from before the wait.
        const current = bots.get(owner, id);
        if (!current) throw new HttpError(404, "no such bot");
        patch.selection = { providerId: providerId ?? current.selection.providerId, model: model ?? current.selection.model };
      }
      const updated = asRequest(() => bots.update(owner, id, patch));
      if (!updated) throw new HttpError(404, "no such bot");
      return toBotView(updated);
    },

    setBotPreset(owner: OwnerId, id: BotId, body: unknown): BotView {
      const picture = parsePreset(body);
      const updated = asRequest(() => bots.update(owner, id, { picture }));
      if (!updated) throw new HttpError(404, "no such bot");
      return toBotView(updated);
    },

    /** Keep `bytes` as the bot's picture. The page sends a square PNG or WebP of at most 256 pixels; anything else is refused with 400. */
    setBotUpload(owner: OwnerId, id: BotId, bytes: Buffer): BotView {
      try {
        const updated = bots.setPictureUpload(owner, id, bytes);
        if (!updated) throw new HttpError(404, "no such bot");
        return toBotView(updated);
      } catch (err) {
        if (err instanceof InvalidPicture) throw new HttpError(400, err.message);
        throw err;
      }
    },

    /** Take the bot's picture away, which deletes an uploaded file. The bot goes back to the mark the page deals. */
    removeBotPicture(owner: OwnerId, id: BotId): BotView {
      const updated = asRequest(() => bots.update(owner, id, { picture: null }));
      if (!updated) throw new HttpError(404, "no such bot");
      return toBotView(updated);
    },

    /** The bot's uploaded picture as stored. 404 for a bot with a preset or none. */
    readBotPicture(owner: OwnerId, id: BotId): { type: string; bytes: Buffer } {
      const picture = bots.readPicture(owner, id);
      if (!picture) throw new HttpError(404, "no such picture");
      return picture;
    },

    /**
     * Save the effort for the bot's model. The body names the `effortSeq` the page last read. If the bot has changed since, nothing is saved and
     * the answer is 409 with `expect`, the count to read the bot again for. The level must be one the model lists.
     */
    setBotEffort(owner: OwnerId, id: BotId, body: unknown, signal?: AbortSignal): Promise<BotView> {
      const { effort, expect } = parseEffortSave(body);
      return oneAtATime(id, async () => {
        const current = (): Bot => {
          const bot = bots.get(owner, id);
          if (!bot) throw new HttpError(404, "no such bot");
          return bot;
        };
        const stale = (seq: number) => new HttpError(409, "this bot's effort changed since the page loaded it", { expect: seq });
        const refuseIfStale = (bot: Bot): void => {
          if (bot.effortSeq !== expect) throw stale(bot.effortSeq);
        };
        const bot = current();
        refuseIfStale(bot);
        if (effort !== null) {
          let models: ModelInfo[] | Error;
          try {
            models = await providers.listModels(owner, bot.selection.providerId, signal);
          } catch (err) {
            models = err instanceof Error ? err : new Error(String(err));
          }
          refuseIfStale(current()); // a model switch can land while the list loads, and it moves the count: the page has to hear that, not a verdict on the old model
          if (models instanceof Error) throw new HttpError(502, `Could not load the model list, so the effort was not changed. ${models.message}`.trim());
          const efforts = models.find((m) => m.id === bot.selection.model)?.efforts ?? [];
          if (!efforts.includes(effort)) {
            throw new HttpError(400, efforts.length === 0 ? `${bot.selection.model} has no effort levels to choose from` : `effort must be one of ${efforts.join(", ")}`);
          }
        }
        const saved = bots.setEffort(owner, id, effort, expect);
        if (!saved) throw new HttpError(404, "no such bot");
        if ("conflict" in saved) throw stale(saved.conflict);
        return toBotView(saved.bot);
      });
    },

    /** Deletes the bot and its chats. Its workspace folder stays on disk, and its path is returned so the page can say so. */
    removeBot(owner: OwnerId, id: BotId): { id: BotId; name: string; workspacePath: string } {
      const bot = bots.remove(owner, id);
      if (!bot) throw new HttpError(404, "no such bot");
      return { id: bot.id, name: bot.name, workspacePath: bot.workspacePath };
    },
  };
}

export type SettingsApi = ReturnType<typeof createSettingsApi>;
