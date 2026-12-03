import { InvalidAction, parseAppRules, type AppRule } from "../devices/actions.ts";
import { InvalidBot, MAX_DESCRIPTION, type Bot, type BotColor, type BotId, type BotPatch, type Bots, type ComputerSettings, type NewBot } from "../bots/bots.ts";
import { TOOLS, type ToolName } from "../bots/tools.ts";
import type { OwnerId } from "../db/owner.ts";
import type { DeviceId } from "../devices/devices.ts";
import { KeyRejected } from "../providers/openrouter.ts";
import type { Providers } from "../providers/providers.ts";
import { isRecord, type ModelInfo, type ModelSelection } from "../providers/types.ts";
import type { Skills, SkillSummary } from "../skills/skills.ts";
import type { Starter } from "../bots/starter.ts";
import { PROVIDER_KINDS, ProviderIsDefault, type NewProvider, type Provider, type ProviderId, type ProviderKind, type Vault } from "../vault/vault.ts";
import { HttpError } from "./http.ts";

/** What the page sees of a provider. There is no secret in it, only whether one is stored. `enabled` is false for a provider turned off; `isDefault` marks the one new bots start on. */
export type ProviderView = { id: ProviderId; name: string; kind: ProviderKind; createdAt: string; hasKey: boolean; usedBy: string[]; enabled: boolean; isDefault: boolean };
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
  skills: string[];
  workspacePath: string;
  /** The laptop it drives with the computer tool, and the limits on one run. */
  computer: ComputerSettings;
  /** The bot's chat color, or null for None. */
  color: BotColor | null;
  createdAt: string;
};
/** A provider just added, and the name of the starter bot made with it, if one was. */
export type AddedProviderView = ProviderView & { starterBot: string | null };
/** The owner's fallback, or null when it is off. */
export type FallbackView = { fallback: ModelSelection | null };

export type SettingsDeps = {
  vault: Pick<Vault, "add" | "get" | "list" | "remove" | "states" | "setEnabled" | "setDefault">;
  bots: Pick<Bots, "create" | "get" | "list" | "update" | "remove">;
  providers: Pick<Providers, "listModels" | "verifyKey" | "getFallback" | "setFallback">;
  /** The shared skills folder. Left out, there are no skills to switch on. */
  skills?: Pick<Skills, "dir" | "list">;
  /** Makes the owner's starter bot when they add their first provider. Left out, none is made. */
  starter?: Pick<Starter, "offer">;
};

const text = (value: unknown, what: string, max: number): string => {
  if (typeof value !== "string") throw new HttpError(400, `${what} must be text`);
  if (value.length > max) throw new HttpError(400, `${what} is at most ${max} characters`);
  return value;
};

function parseNewProvider(body: unknown): NewProvider {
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
  if (body.apiKey !== undefined && body.apiKey !== "") throw new HttpError(400, `${kind} uses its own login and takes no API key`);
  return { name, kind };
}

function parseTools(value: unknown): ToolName[] {
  if (!Array.isArray(value) || !value.every((t) => typeof t === "string")) throw new HttpError(400, "tools must be a list of names");
  return value as ToolName[]; // the bots module rejects names it does not know
}

function parseColor(value: unknown): BotColor | null {
  if (value !== null && typeof value !== "string") throw new HttpError(400, "color must be a color name or null");
  return value as BotColor | null; // the bots module rejects names it does not know
}

function parseSkillNames(value: unknown, known: readonly SkillSummary[]): string[] {
  if (!Array.isArray(value) || !value.every((t) => typeof t === "string")) throw new HttpError(400, "skills must be a list of names");
  const unknown = value.filter((name) => !known.some((s) => s.name === name));
  if (unknown.length > 0) throw new HttpError(400, `no such skill in the skills folder: ${unknown.join(", ")}`);
  return value;
}

/** `{"deviceId", "maxSteps", "maxMinutes", "maxSpendUsd", "allowedApps"}`, every field given. The bots module checks the ranges and the laptop. */
function parseComputer(value: unknown): ComputerSettings {
  if (!isRecord(value)) throw new HttpError(400, "computer must be an object");
  const { deviceId, maxSteps, maxMinutes, maxSpendUsd, allowedApps } = value;
  if (deviceId !== null && typeof deviceId !== "string") throw new HttpError(400, "computer.deviceId must be a laptop's id or null");
  for (const [name, v] of Object.entries({ maxSteps, maxMinutes, maxSpendUsd })) {
    if (typeof v !== "number") throw new HttpError(400, `computer.${name} must be a number`);
  }
  let apps: AppRule[];
  try {
    apps = parseAppRules(allowedApps);
  } catch (err) {
    if (err instanceof InvalidAction) throw new HttpError(400, `computer.allowedApps: ${err.message}`);
    throw err;
  }
  return { deviceId: deviceId as DeviceId | null, maxSteps: maxSteps as number, maxMinutes: maxMinutes as number, maxSpendUsd: maxSpendUsd as number, allowedApps: apps };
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

function parseNewBot(body: unknown, known: readonly SkillSummary[]): NewBot {
  if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
  const backup = parseBackup(body);
  return {
    name: text(body.name, "name", 200),
    description: text(body.description ?? "", "description", MAX_DESCRIPTION),
    instructions: text(body.instructions ?? "", "instructions", 20_000),
    selection: { providerId: text(body.providerId, "providerId", 100) as ProviderId, model: text(body.model, "model", 200) },
    tools: parseTools(body.tools ?? []),
    skills: parseSkillNames(body.skills ?? [], known),
    ...(backup === undefined ? {} : { backup }),
    ...(body.computer === undefined ? {} : { computer: parseComputer(body.computer) }),
    ...(body.color === undefined ? {} : { color: parseColor(body.color) }),
  };
}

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
  skills: b.skills,
  workspacePath: b.workspacePath,
  computer: b.computer,
  color: b.color,
  createdAt: b.createdAt,
});

/** Run a bots-module call, turning "you sent something wrong" into a 400 and leaving real bugs alone. */
function asRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof InvalidBot) throw new HttpError(400, err.message);
    throw err;
  }
}

/**
 * The calls behind the settings page. Every one takes the owner and only ever touches that owner's records.
 * No call returns a secret: the vault has no way to hand one out except to a driver.
 */
export function createSettingsApi({ vault, bots, providers, skills, starter }: SettingsDeps) {
  const knownSkills = (): SkillSummary[] => skills?.list() ?? [];

  const usedBy = (owner: OwnerId, id: ProviderId): string[] =>
    bots.list(owner).filter((b) => b.selection.providerId === id).map((b) => b.name);

  const toProviderView = (owner: OwnerId, p: Provider, states = vault.states(owner)): ProviderView => ({
    ...p,
    hasKey: p.kind === "openrouter",
    usedBy: usedBy(owner, p.id),
    enabled: states.get(p.id)?.enabled ?? true,
    isDefault: states.get(p.id)?.isDefault ?? false,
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
    tools: (): readonly ToolName[] => TOOLS,

    /** The skills found in the shared folder: name and description only. Instructions are never sent to the page. */
    skills: (): { dir: string | null; skills: SkillSummary[] } => ({ dir: skills?.dir ?? null, skills: knownSkills() }),

    listProviders: (owner: OwnerId): ProviderView[] => {
      const states = vault.states(owner);
      return vault.list(owner).map((p) => toProviderView(owner, p, states));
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

    /** Checks an OpenRouter key with OpenRouter first, so a typo never reaches the vault. */
    async addProvider(owner: OwnerId, body: unknown, signal?: AbortSignal): Promise<AddedProviderView> {
      const input = parseNewProvider(body);
      if (vault.list(owner).some((p) => p.name === input.name)) throw new HttpError(409, `you already have a provider named "${input.name}"`);
      if (input.kind === "openrouter") {
        try {
          await providers.verifyKey(input.apiKey, signal);
        } catch (err) {
          if (err instanceof KeyRejected) throw new HttpError(400, `${err.message}. Check the key and try again. Nothing was saved.`);
          throw new HttpError(502, `Could not check the key with OpenRouter, so nothing was saved. ${err instanceof Error ? err.message : ""}`.trim());
        }
      }
      const added = vault.add(owner, input);
      const starterBot = (await starter?.offer(owner, added, signal)) ?? null;
      return { ...toProviderView(owner, added), starterBot: starterBot?.name ?? null };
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
      if (body.skills !== undefined) patch.skills = parseSkillNames(body.skills, knownSkills());
      if (body.computer !== undefined) patch.computer = parseComputer(body.computer);
      if (body.color !== undefined) patch.color = parseColor(body.color);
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

    /** Deletes the bot and its chats. Its workspace folder stays on disk, and its path is returned so the page can say so. */
    removeBot(owner: OwnerId, id: BotId): { id: BotId; name: string; workspacePath: string } {
      const bot = bots.remove(owner, id);
      if (!bot) throw new HttpError(404, "no such bot");
      return { id: bot.id, name: bot.name, workspacePath: bot.workspacePath };
    },
  };
}

export type SettingsApi = ReturnType<typeof createSettingsApi>;
