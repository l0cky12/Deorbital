import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inTransaction } from "../db/transaction.ts";
import type { OwnerId } from "../db/owner.ts";
import type { ModelSelection } from "../providers/types.ts";
import type { ProviderId, Vault } from "../vault/vault.ts";
import { SKILL_NAME } from "../skills/skills.ts";
import { TOOLS, type ToolName } from "./tools.ts";

export type BotId = string & { readonly __brand: "BotId" };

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
  /** The reasoning effort the person chose for `selection`, or null for the model's own default. */
  effort: string | null;
  /** Counts every change to `effort`, including the reset a model switch makes. A save names the count it saw. */
  effortSeq: number;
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
  effort: string | null;
  effort_seq: number;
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
    if (bot.color != null && !BOT_COLORS.includes(bot.color)) throw new InvalidBot(`color must be one of ${BOT_COLORS.join(", ")}, or none`);
    const badSkill = (bot.skills ?? []).find((s) => !SKILL_NAME.test(s));
    if (badSkill !== undefined) throw new InvalidBot(`not a skill name: ${badSkill}`);
    const taken = db.prepare("SELECT id FROM bots WHERE owner_id = ? AND name = ?").get(owner, name) as { id: string } | undefined;
    if (taken && taken.id !== own?.id) throw new InvalidBot(`you already have a bot named "${name}"`);
    return { name, tools: TOOLS.filter((t) => bot.tools.includes(t)), skills: [...new Set(bot.skills ?? [])].sort() };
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
    const backupRows = db.prepare("SELECT bot_id, provider_id, model FROM bot_backups WHERE owner_id = ?").all(owner) as {
      bot_id: string;
      provider_id: string;
      model: string;
    }[];
    return rows.map((r) => {
      const backup = backupRows.find((b) => b.bot_id === r.id);
      const granted = toolRows.filter((t) => t.bot_id === r.id).map((t) => t.tool);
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
        color: r.color as BotColor | null,
        effort: r.effort,
        effortSeq: r.effort_seq,
        createdAt: r.created_at,
      };
    });
  }

  const COLUMNS = "id, name, description, instructions, provider_id, model, workspace_path, color, effort, effort_seq, created_at";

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
        mkdirSync(workspacePath, { recursive: true });
        return get(owner, id)!;
      });
    },

    /**
     * Change any of name, description, instructions, provider and model, backup, tools, skills, or color. Switching the model is an update of
     * `selection`. The workspace cannot change. Returns undefined if `owner` has no such bot.
     */
    update(owner: OwnerId, id: BotId, patch: BotPatch): Bot | undefined {
      return inTransaction(db, () => {
        const current = get(owner, id);
        if (!current) return undefined;
        const next: NewBot = { ...current, ...patch };
        const { name, tools, skills } = validate(owner, next, current);
        const model = next.selection.model.trim();
        const switched = next.selection.providerId !== current.selection.providerId || model !== current.selection.model;
        db.prepare(
          `UPDATE bots SET name = ?, description = ?, instructions = ?, provider_id = ?, model = ?, color = ?,
             effort = CASE WHEN ? THEN NULL ELSE effort END, effort_seq = effort_seq + ?
           WHERE owner_id = ? AND id = ?`,
        ).run(name, next.description ?? "", next.instructions, next.selection.providerId, model, next.color ?? null, switched ? 1 : 0, switched ? 1 : 0, owner, id);
        setTools(owner, id, tools);
        setSkills(owner, id, skills);
        if (patch.backup !== undefined) setBackup(owner, id, patch.backup);
        return get(owner, id);
      });
    },

    /**
     * Save the bot's effort, or null to go back to the model's default. `expect` is the `effortSeq` the caller last saw: if the bot has moved on
     * (another save, or a model switch that reset the effort) nothing is written and the current count comes back. Returns undefined if `owner` has no such bot.
     */
    setEffort(owner: OwnerId, id: BotId, effort: string | null, expect: number): { bot: Bot } | { conflict: number } | undefined {
      return inTransaction(db, () => {
        const current = get(owner, id);
        if (!current) return undefined;
        if (current.effortSeq !== expect) return { conflict: current.effortSeq };
        db.prepare("UPDATE bots SET effort = ?, effort_seq = effort_seq + 1 WHERE owner_id = ? AND id = ?").run(effort, owner, id);
        return { bot: get(owner, id)! };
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
