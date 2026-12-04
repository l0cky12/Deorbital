import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inTransaction } from "../db/transaction.ts";
import type { OwnerId } from "../db/owner.ts";
import { InvalidAction, parseAppRules, type AppRule } from "../devices/actions.ts";
import type { DeviceId } from "../devices/devices.ts";
import type { ModelSelection } from "../providers/types.ts";
import type { ProviderId, Vault } from "../vault/vault.ts";
import { SKILL_NAME } from "../skills/skills.ts";
import { TOOLS, type ToolName } from "./tools.ts";

export type BotId = string & { readonly __brand: "BotId" };

/**
 * The laptop a bot with the computer tool drives, the limits on one run of it, and the apps it may act in. With no
 * allowed apps it can look at the screen but not click or type.
 */
export type ComputerSettings = { deviceId: DeviceId | null; maxSteps: number; maxMinutes: number; maxSpendUsd: number; allowedApps: AppRule[] };

export const DEFAULT_COMPUTER: ComputerSettings = { deviceId: null, maxSteps: 30, maxMinutes: 15, maxSpendUsd: 0.25, allowedApps: [] };

/** The lowest and highest value of each limit. The migration checks the same bounds. */
export const COMPUTER_BOUNDS = { maxSteps: [1, 200], maxMinutes: [1, 240], maxSpendUsd: [0.01, 100] } as const;

/** The chat colors, in the order of the `--bot-1` to `--bot-8` tokens of app.css. Migration 0023 checks the same list. */
export const BOT_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "violet", "pink"] as const;
export type BotColor = (typeof BOT_COLORS)[number];

export type Bot = {
  id: BotId;
  name: string;
  /** A note for the person on what the bot does. Never sent to the model. */
  description: string;
  instructions: string;
  /** Pass straight to `providers.run`. */
  selection: ModelSelection;
  /** The bot's own backup model, or null for none. */
  backup: ModelSelection | null;
  tools: ToolName[];
  /** Names of skills stored for this bot, sorted. Kept as data only: every bot gets every skill in the folder. */
  skills: string[];
  /** A plain directory the server created for this bot. It never changes. */
  workspacePath: string;
  /** Used only while `tools` has `computer`. */
  computer: ComputerSettings;
  /** The person's pick for the bot's mark and chat header. None (null) leaves the color the page deals from the bot's place in the list. */
  color: BotColor | null;
  createdAt: string;
};

export type NewBot = Pick<Bot, "name" | "instructions" | "selection"> & {
  /** Left out, a new bot has none and an update keeps what the bot had. */
  description?: string;
  tools: readonly ToolName[];
  skills?: readonly string[];
  /** Left out, a new bot has none and an update keeps what the bot had. Null clears it. */
  backup?: ModelSelection | null;
  /** Left out, a new bot gets `DEFAULT_COMPUTER` and an update keeps what the bot had. */
  computer?: ComputerSettings;
  /** Left out, a new bot has none and an update keeps what the bot had. */
  color?: BotColor | null;
};
export type BotPatch = Partial<NewBot>;

/** The caller sent something wrong. Callers can show the message; anything else thrown is a bug. */
export class InvalidBot extends Error {}

const MAX_NAME = 80;
export const MAX_DESCRIPTION = 2000;

type BotRow = {
  id: string;
  name: string;
  description: string;
  instructions: string;
  provider_id: string;
  model: string;
  workspace_path: string;
  color: string | null;
  created_at: string;
};

export function createBots(db: DatabaseSync, vault: Vault, opts: { workspacesRoot: string }) {
  if (!isAbsolute(opts.workspacesRoot)) throw new Error("workspacesRoot must be an absolute path");

  /** Check a full bot definition. Throws InvalidBot; the database is untouched. A bot keeps a name that was saved before the length limit, until it is renamed. */
  function validate(owner: OwnerId, bot: NewBot, own?: Pick<Bot, "id" | "name">): { tools: ToolName[]; skills: string[]; name: string } {
    const name = bot.name.trim();
    if (name === "") throw new InvalidBot("a bot needs a name");
    if (name.length > MAX_NAME && name !== own?.name) throw new InvalidBot(`a bot name is at most ${MAX_NAME} characters`);
    if ((bot.description ?? "").length > MAX_DESCRIPTION) throw new InvalidBot("a description is at most 2000 characters");
    if (bot.selection.model.trim() === "") throw new InvalidBot("a bot needs a model");
    if (!vault.get(owner, bot.selection.providerId)) throw new InvalidBot("that provider is not in your vault");
    if (bot.backup) {
      if (bot.backup.model.trim() === "") throw new InvalidBot("a backup needs a model");
      if (!vault.get(owner, bot.backup.providerId)) throw new InvalidBot("the backup provider is not in your vault");
    }
    const unknown = bot.tools.filter((t) => !TOOLS.includes(t));
    if (unknown.length > 0) throw new InvalidBot(`unknown tool: ${unknown.join(", ")}`);
    if (bot.computer) validComputer(owner, bot.computer);
    if (bot.color != null && !BOT_COLORS.includes(bot.color)) throw new InvalidBot(`color must be one of ${BOT_COLORS.join(", ")}, or none`);
    const badSkill = (bot.skills ?? []).find((s) => !SKILL_NAME.test(s));
    if (badSkill !== undefined) throw new InvalidBot(`not a skill name: ${badSkill}`);
    const taken = db.prepare("SELECT id FROM bots WHERE owner_id = ? AND name = ?").get(owner, name) as { id: string } | undefined;
    if (taken && taken.id !== own?.id) throw new InvalidBot(`you already have a bot named "${name}"`);
    return { name, tools: TOOLS.filter((t) => bot.tools.includes(t)), skills: [...new Set(bot.skills ?? [])].sort() };
  }

  function validComputer(owner: OwnerId, c: ComputerSettings): void {
    for (const key of ["maxSteps", "maxMinutes", "maxSpendUsd"] as const) {
      const [min, max] = COMPUTER_BOUNDS[key];
      const v = c[key];
      if (!Number.isFinite(v) || v < min || v > max || (key !== "maxSpendUsd" && !Number.isInteger(v))) {
        throw new InvalidBot(`${key} must be ${key === "maxSpendUsd" ? "a number" : "a whole number"} from ${min} to ${max}`);
      }
    }
    try {
      parseAppRules(c.allowedApps);
    } catch (err) {
      if (err instanceof InvalidAction) throw new InvalidBot(err.message);
      throw err;
    }
    if (c.deviceId !== null && !db.prepare("SELECT 1 FROM devices WHERE id = ? AND owner_id = ? AND status = 'active'").get(c.deviceId, owner)) {
      throw new InvalidBot("that laptop is not one of your paired laptops");
    }
  }

  function setComputer(owner: OwnerId, id: BotId, c: ComputerSettings): void {
    db.prepare(
      `INSERT INTO bot_computer (owner_id, bot_id, device_id, max_steps, max_minutes, max_spend_usd, allowed_apps) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bot_id) DO UPDATE SET device_id = excluded.device_id, max_steps = excluded.max_steps,
         max_minutes = excluded.max_minutes, max_spend_usd = excluded.max_spend_usd, allowed_apps = excluded.allowed_apps`,
    ).run(owner, id, c.deviceId, c.maxSteps, c.maxMinutes, c.maxSpendUsd, JSON.stringify(parseAppRules(c.allowedApps)));
  }

  function setBackup(owner: OwnerId, id: BotId, backup: ModelSelection | null): void {
    if (backup === null) {
      db.prepare("DELETE FROM bot_backups WHERE owner_id = ? AND bot_id = ?").run(owner, id);
      return;
    }
    db.prepare(
      `INSERT INTO bot_backups (owner_id, bot_id, provider_id, model) VALUES (?, ?, ?, ?)
       ON CONFLICT (bot_id) DO UPDATE SET provider_id = excluded.provider_id, model = excluded.model`,
    ).run(owner, id, backup.providerId, backup.model.trim());
  }

  function setTools(owner: OwnerId, id: BotId, tools: ToolName[]): void {
    db.prepare("DELETE FROM bot_tools WHERE owner_id = ? AND bot_id = ?").run(owner, id);
    const insert = db.prepare("INSERT INTO bot_tools (owner_id, bot_id, tool) VALUES (?, ?, ?)");
    for (const tool of tools) insert.run(owner, id, tool);
  }

  function setSkills(owner: OwnerId, id: BotId, skills: string[]): void {
    db.prepare("DELETE FROM bot_skills WHERE owner_id = ? AND bot_id = ?").run(owner, id);
    const insert = db.prepare("INSERT INTO bot_skills (owner_id, bot_id, skill) VALUES (?, ?, ?)");
    for (const skill of skills) insert.run(owner, id, skill);
  }

  function toBots(owner: OwnerId, rows: BotRow[]): Bot[] {
    const toolRows = db.prepare("SELECT bot_id, tool FROM bot_tools WHERE owner_id = ?").all(owner) as { bot_id: string; tool: string }[];
    const skillRows = db.prepare("SELECT bot_id, skill FROM bot_skills WHERE owner_id = ? ORDER BY skill").all(owner) as { bot_id: string; skill: string }[];
    const computerRows = db
      .prepare("SELECT bot_id, device_id, max_steps, max_minutes, max_spend_usd, allowed_apps FROM bot_computer WHERE owner_id = ?")
      .all(owner) as { bot_id: string; device_id: string | null; max_steps: number; max_minutes: number; max_spend_usd: number; allowed_apps: string }[];
    const backupRows = db.prepare("SELECT bot_id, provider_id, model FROM bot_backups WHERE owner_id = ?").all(owner) as {
      bot_id: string;
      provider_id: string;
      model: string;
    }[];
    return rows.map((r) => {
      const backup = backupRows.find((b) => b.bot_id === r.id);
      const granted = toolRows.filter((t) => t.bot_id === r.id).map((t) => t.tool);
      const c = computerRows.find((k) => k.bot_id === r.id);
      return {
        id: r.id as BotId,
        name: r.name,
        description: r.description,
        instructions: r.instructions,
        selection: { providerId: r.provider_id as ProviderId, model: r.model },
        backup: backup ? { providerId: backup.provider_id as ProviderId, model: backup.model } : null,
        tools: TOOLS.filter((t) => granted.includes(t)),
        skills: skillRows.filter((k) => k.bot_id === r.id).map((k) => k.skill),
        workspacePath: r.workspace_path,
        computer: c
          ? {
              deviceId: c.device_id as DeviceId | null,
              maxSteps: c.max_steps,
              maxMinutes: c.max_minutes,
              maxSpendUsd: c.max_spend_usd,
              allowedApps: parseAppRules(JSON.parse(c.allowed_apps)),
            }
          : DEFAULT_COMPUTER,
        color: r.color as BotColor | null,
        createdAt: r.created_at,
      };
    });
  }

  const COLUMNS = "id, name, description, instructions, provider_id, model, workspace_path, color, created_at";

  function get(owner: OwnerId, id: BotId): Bot | undefined {
    const row = db.prepare(`SELECT ${COLUMNS} FROM bots WHERE owner_id = ? AND id = ?`).get(owner, id) as BotRow | undefined;
    return row && toBots(owner, [row])[0];
  }

  return {
    get,

    list(owner: OwnerId): Bot[] {
      return toBots(owner, db.prepare(`SELECT ${COLUMNS} FROM bots WHERE owner_id = ? ORDER BY created_at, name`).all(owner) as BotRow[]);
    },

    /** Creates the bot and its workspace directory together. If either fails, neither is kept. */
    create(owner: OwnerId, input: NewBot): Bot {
      return inTransaction(db, () => {
        const { name, tools, skills } = validate(owner, input);
        const id = randomUUID() as BotId;
        const workspacePath = join(opts.workspacesRoot, id);
        db.prepare(
          "INSERT INTO bots (id, owner_id, name, description, instructions, provider_id, model, workspace_path, color) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(id, owner, name, input.description ?? "", input.instructions, input.selection.providerId, input.selection.model.trim(), workspacePath, input.color ?? null);
        setTools(owner, id, tools);
        setSkills(owner, id, skills);
        if (input.backup) setBackup(owner, id, input.backup);
        if (input.computer) setComputer(owner, id, input.computer);
        mkdirSync(workspacePath, { recursive: true });
        return get(owner, id)!;
      });
    },

    /**
     * Change any of name, description, instructions, provider and model, backup, tools, skills, computer settings, or color. Switching the model is an update of
     * `selection`. The workspace cannot change. Returns undefined if `owner` has no such bot.
     */
    update(owner: OwnerId, id: BotId, patch: BotPatch): Bot | undefined {
      return inTransaction(db, () => {
        const current = get(owner, id);
        if (!current) return undefined;
        const next: NewBot = { ...current, ...patch, computer: patch.computer }; // a laptop revoked since is no reason to refuse an edit that leaves it alone
        const { name, tools, skills } = validate(owner, next, current);
        db.prepare("UPDATE bots SET name = ?, description = ?, instructions = ?, provider_id = ?, model = ?, color = ? WHERE owner_id = ? AND id = ?").run(
          name,
          next.description ?? "",
          next.instructions,
          next.selection.providerId,
          next.selection.model.trim(),
          next.color ?? null,
          owner,
          id,
        );
        setTools(owner, id, tools);
        setSkills(owner, id, skills);
        if (patch.backup !== undefined) setBackup(owner, id, patch.backup);
        if (patch.computer) setComputer(owner, id, patch.computer);
        return get(owner, id);
      });
    },

    /**
     * Deletes the bot and its tool grants. The workspace folder is left on disk: it holds the bot's work,
     * and deleting files cannot be undone. Returns the bot that was removed, or undefined.
     */
    remove(owner: OwnerId, id: BotId): Bot | undefined {
      return inTransaction(db, () => {
        const bot = get(owner, id);
        if (bot) db.prepare("DELETE FROM bots WHERE owner_id = ? AND id = ?").run(owner, id);
        return bot;
      });
    },
  };
}

export type Bots = ReturnType<typeof createBots>;
