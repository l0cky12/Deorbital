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

export type Bot = {
  id: BotId;
  name: string;
  instructions: string;
  /** Pass straight to `providers.run`. */
  selection: ModelSelection;
  tools: ToolName[];
  /** Names of the shared skills this bot has switched on, sorted. A name may no longer be on disk. */
  skills: string[];
  /** A plain directory the server created for this bot. It never changes. */
  workspacePath: string;
  createdAt: string;
};

export type NewBot = Pick<Bot, "name" | "instructions" | "selection"> & { tools: readonly ToolName[]; skills?: readonly string[] };
export type BotPatch = Partial<NewBot>;

/** The caller sent something wrong. Callers can show the message; anything else thrown is a bug. */
export class InvalidBot extends Error {}

const MAX_NAME = 80;

type BotRow = {
  id: string;
  name: string;
  instructions: string;
  provider_id: string;
  model: string;
  workspace_path: string;
  created_at: string;
};

export function createBots(db: DatabaseSync, vault: Vault, opts: { workspacesRoot: string }) {
  if (!isAbsolute(opts.workspacesRoot)) throw new Error("workspacesRoot must be an absolute path");

  /** Check a full bot definition. Throws InvalidBot; the database is untouched. */
  function validate(owner: OwnerId, bot: NewBot, ownId?: BotId): { tools: ToolName[]; skills: string[]; name: string } {
    const name = bot.name.trim();
    if (name === "") throw new InvalidBot("a bot needs a name");
    if (name.length > MAX_NAME) throw new InvalidBot(`a bot name is at most ${MAX_NAME} characters`);
    if (bot.selection.model.trim() === "") throw new InvalidBot("a bot needs a model");
    if (!vault.get(owner, bot.selection.providerId)) throw new InvalidBot("that provider is not in your vault");
    const unknown = bot.tools.filter((t) => !TOOLS.includes(t));
    if (unknown.length > 0) throw new InvalidBot(`unknown tool: ${unknown.join(", ")}`);
    const badSkill = (bot.skills ?? []).find((s) => !SKILL_NAME.test(s));
    if (badSkill !== undefined) throw new InvalidBot(`not a skill name: ${badSkill}`);
    const taken = db.prepare("SELECT id FROM bots WHERE owner_id = ? AND name = ?").get(owner, name) as { id: string } | undefined;
    if (taken && taken.id !== ownId) throw new InvalidBot(`you already have a bot named "${name}"`);
    return { name, tools: TOOLS.filter((t) => bot.tools.includes(t)), skills: [...new Set(bot.skills ?? [])].sort() };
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
    return rows.map((r) => {
      const granted = toolRows.filter((t) => t.bot_id === r.id).map((t) => t.tool);
      return {
        id: r.id as BotId,
        name: r.name,
        instructions: r.instructions,
        selection: { providerId: r.provider_id as ProviderId, model: r.model },
        tools: TOOLS.filter((t) => granted.includes(t)),
        skills: skillRows.filter((k) => k.bot_id === r.id).map((k) => k.skill),
        workspacePath: r.workspace_path,
        createdAt: r.created_at,
      };
    });
  }

  const COLUMNS = "id, name, instructions, provider_id, model, workspace_path, created_at";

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
          "INSERT INTO bots (id, owner_id, name, instructions, provider_id, model, workspace_path) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(id, owner, name, input.instructions, input.selection.providerId, input.selection.model.trim(), workspacePath);
        setTools(owner, id, tools);
        setSkills(owner, id, skills);
        mkdirSync(workspacePath, { recursive: true });
        return get(owner, id)!;
      });
    },

    /**
     * Change any of name, instructions, provider and model, tools, or skills. Switching the model is an update of
     * `selection`. The workspace cannot change. Returns undefined if `owner` has no such bot.
     */
    update(owner: OwnerId, id: BotId, patch: BotPatch): Bot | undefined {
      return inTransaction(db, () => {
        const current = get(owner, id);
        if (!current) return undefined;
        const next: NewBot = { ...current, ...patch };
        const { name, tools, skills } = validate(owner, next, id);
        db.prepare("UPDATE bots SET name = ?, instructions = ?, provider_id = ?, model = ? WHERE owner_id = ? AND id = ?").run(
          name,
          next.instructions,
          next.selection.providerId,
          next.selection.model.trim(),
          owner,
          id,
        );
        setTools(owner, id, tools);
        setSkills(owner, id, skills);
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
