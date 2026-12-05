import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { cancelPendingDrafts } from "../approvals/questions.ts";
import { inTransaction } from "../db/transaction.ts";
import type { OwnerId } from "../db/owner.ts";
import type { ModelSelection } from "../providers/types.ts";
import type { ProviderId, Vault } from "../vault/vault.ts";
import { SKILL_NAME } from "../skills/skills.ts";
import { checkPicture, PICTURE_COLORS, PICTURE_SHAPES, type PictureColor, type PicturePreset, type PictureShape, type PictureType } from "./picture.ts";
import { TOOLS, toolsInScope, type ToolName } from "./tools.ts";

const sameScope = (a: readonly ToolName[] | null, b: readonly ToolName[] | null): boolean => toolsInScope(a).join() === toolsInScope(b).join();

export type BotId = string & { readonly __brand: "BotId" };

/** The chat colors, in the order of the `--bot-1` to `--bot-8` tokens of app.css. Migration 0023 checks the same list. */
export const BOT_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "violet", "pink"] as const;
export type BotColor = (typeof BOT_COLORS)[number];

/** A bot's own mark: a preset the page draws, or the name of a picture file in the pictures folder. A bot with neither (null) gets the mark the page deals it. */
export type BotPicture = ({ kind: "preset" } & PicturePreset) | { kind: "upload"; file: string };

/** Where a bot is in its first-chat interview: `pending` while the owner is being asked, `done` once they confirmed a draft, `skipped` once they wrote instructions themselves. */
export type SetupState = "pending" | "done" | "skipped";

/** The most characters a bot's instructions hold, and so the most a saved draft may. */
export const MAX_INSTRUCTIONS = 20_000;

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
  /** The tools the toolbox offers this bot. Null is every tool; an empty list is none. Apart from `tools`, which the toolbox does not read. */
  toolScope: ToolName[] | null;
  /** Names of skills stored for this bot, sorted. Kept as data only: every bot gets every skill in the folder. */
  skills: string[];
  /** A plain directory the server created for this bot. It never changes. */
  workspacePath: string;
  /** The reasoning effort the person chose for `selection`, or null for the model's own default. */
  effort: string | null;
  /** Counts every change to `effort`, including the reset a model switch makes. A save names the count it saw. */
  effortSeq: number;
  /** Whether the bot's first chat is still an interview. Only `pending` bots have empty instructions that the interview is about to fill. */
  setupState: SetupState;
  /** The person's pick for the bot's mark and chat header. None (null) leaves the color the page deals from the bot's place in the list. */
  color: BotColor | null;
  /** The person's pick for the bot's mark, apart from `color`. None (null) leaves the mark the page deals. */
  picture: BotPicture | null;
  createdAt: string;
};

export type NewBot = Pick<Bot, "name" | "instructions" | "selection"> & {
  /** Left out, a new bot has none and an update keeps what the bot had. */
  description?: string;
  tools: readonly ToolName[];
  /** Left out, a new bot has every tool and an update keeps what the bot had. Null gives every tool; an empty list gives none. */
  toolScope?: readonly ToolName[] | null;
  skills?: readonly string[];
  /** Left out, a new bot has none and an update keeps what the bot had. Null clears it. */
  backup?: ModelSelection | null;
  /** Left out, a new bot has none and an update keeps what the bot had. */
  color?: BotColor | null;
  /** Left out, a new bot has none and an update keeps what the bot had. Null clears it, and deletes an uploaded file. */
  picture?: PicturePreset | null;
  /** Only a create reads this: true starts the bot's first chat as an interview, if its instructions are empty. Left out, the bot has none. */
  setup?: boolean;
};
/** `expectToolScope` is the scope the caller last saw. If the bot's scope is no longer that, nothing is written and BotChanged is thrown. */
export type BotPatch = Partial<NewBot> & {
  expectToolScope?: readonly ToolName[] | null;
  /** The only state a caller may set. Skipping a bot that is not `pending` changes nothing. */
  setupState?: "skipped";
};

/** The caller sent something wrong. Callers can show the message; anything else thrown is a bug. */
export class InvalidBot extends Error {}

/** A save was made from a stale copy of the bot's tool scope: another save changed it first. */
export class BotChanged extends Error {}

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
  tool_scope: string | null;
  setup_state: SetupState;
  created_at: string;
};

/** The name of a stored picture: a UUID and the extension of its type. Checked again before a file is read or removed. */
const PICTURE_FILE = /^[0-9a-f-]{36}\.(png|webp)$/;

/** `picturesRoot` holds uploaded pictures and defaults to `bot-pictures` beside the workspaces folder. It is never inside a bot's workspace. */
export function createBots(db: DatabaseSync, vault: Vault, opts: { workspacesRoot: string; picturesRoot?: string }) {
  if (!isAbsolute(opts.workspacesRoot)) throw new Error("workspacesRoot must be an absolute path");
  const picturesRoot = opts.picturesRoot ?? join(dirname(opts.workspacesRoot), "bot-pictures");
  if (!isAbsolute(picturesRoot)) throw new Error("picturesRoot must be an absolute path");

  /** Check a full bot definition. Throws InvalidBot; the database is untouched. A bot keeps a name that was saved before the length limit, until it is renamed. */
  function validate(owner: OwnerId, bot: NewBot, own?: Pick<Bot, "id" | "name">): { tools: ToolName[]; toolScope: ToolName[] | null; skills: string[]; name: string } {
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
    const unknown = [...bot.tools, ...(bot.toolScope ?? [])].filter((t) => !TOOLS.includes(t));
    if (unknown.length > 0) throw new InvalidBot(`unknown tool: ${unknown.join(", ")}`);
    if (bot.color != null && !BOT_COLORS.includes(bot.color)) throw new InvalidBot(`color must be one of ${BOT_COLORS.join(", ")}, or none`);
    if (bot.picture != null) {
      if (!PICTURE_SHAPES.includes(bot.picture.shape)) throw new InvalidBot(`picture shape must be one of ${PICTURE_SHAPES.join(", ")}, or none`);
      if (!PICTURE_COLORS.includes(bot.picture.color)) throw new InvalidBot(`picture color must be one of ${PICTURE_COLORS.join(", ")}`);
    }
    const badSkill = (bot.skills ?? []).find((s) => !SKILL_NAME.test(s));
    if (badSkill !== undefined) throw new InvalidBot(`not a skill name: ${badSkill}`);
    const taken = db.prepare("SELECT id FROM bots WHERE owner_id = ? AND name = ?").get(owner, name) as { id: string } | undefined;
    if (taken && taken.id !== own?.id) throw new InvalidBot(`you already have a bot named "${name}"`);
    const toolScope = bot.toolScope == null ? null : [...toolsInScope(bot.toolScope)];
    return { name, tools: TOOLS.filter((t) => bot.tools.includes(t)), toolScope, skills: [...new Set(bot.skills ?? [])].sort() };
  }

  /** What the column holds, as the list it names. A list that does not parse is none, so damage never gives a bot more than it had. */
  function readScope(raw: string | null): ToolName[] | null {
    if (raw === null) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? [...toolsInScope(parsed as ToolName[])] : [];
    } catch {
      return [];
    }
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

  const pictureFile = (name: string): string => {
    if (!PICTURE_FILE.test(name)) throw new Error(`not a picture file name: ${name}`);
    return join(picturesRoot, name);
  };

  function storedFile(owner: OwnerId, id: BotId): string | undefined {
    const row = db.prepare("SELECT file FROM bot_pictures WHERE owner_id = ? AND bot_id = ?").get(owner, id) as { file: string | null } | undefined;
    return row?.file ?? undefined;
  }

  /** Removes a picture file that no row points to any more. A file that is already gone is not an error. */
  const dropFile = (name: string | undefined): void => {
    if (name !== undefined) rmSync(pictureFile(name), { force: true });
  };

  /** Writes the row for a preset, or removes the row for none. Returns the file the bot had, for the caller to delete once the change is kept. */
  function setPreset(owner: OwnerId, id: BotId, picture: PicturePreset | null): string | undefined {
    const old = storedFile(owner, id);
    if (picture === null) {
      db.prepare("DELETE FROM bot_pictures WHERE owner_id = ? AND bot_id = ?").run(owner, id);
      return old;
    }
    db.prepare(
      `INSERT INTO bot_pictures (owner_id, bot_id, shape, mark_color, file) VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT (bot_id) DO UPDATE SET shape = excluded.shape, mark_color = excluded.mark_color, file = NULL`,
    ).run(owner, id, picture.shape, picture.color);
    return old;
  }

  function toBots(owner: OwnerId, rows: BotRow[]): Bot[] {
    const pictureRows = db.prepare("SELECT bot_id, shape, mark_color, file FROM bot_pictures WHERE owner_id = ?").all(owner) as {
      bot_id: string;
      shape: string | null;
      mark_color: string | null;
      file: string | null;
    }[];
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
      const pic = pictureRows.find((p) => p.bot_id === r.id);
      const picture: BotPicture | null = !pic
        ? null
        : pic.file !== null
          ? { kind: "upload", file: pic.file }
          : { kind: "preset", shape: pic.shape as PictureShape, color: pic.mark_color as PictureColor };
      return {
        id: r.id as BotId,
        name: r.name,
        description: r.description,
        instructions: r.instructions,
        selection: { providerId: r.provider_id as ProviderId, model: r.model },
        backup: backup ? { providerId: backup.provider_id as ProviderId, model: backup.model } : null,
        tools: TOOLS.filter((t) => granted.includes(t)),
        toolScope: readScope(r.tool_scope),
        skills: skillRows.filter((k) => k.bot_id === r.id).map((k) => k.skill),
        workspacePath: r.workspace_path,
        color: r.color as BotColor | null,
        picture,
        effort: r.effort,
        effortSeq: r.effort_seq,
        setupState: r.setup_state,
        createdAt: r.created_at,
      };
    });
  }

  const COLUMNS = "id, name, description, instructions, provider_id, model, workspace_path, color, effort, effort_seq, tool_scope, setup_state, created_at";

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
        const { name, tools, toolScope, skills } = validate(owner, input);
        const id = randomUUID() as BotId;
        const workspacePath = join(opts.workspacesRoot, id);
        db.prepare(
          "INSERT INTO bots (id, owner_id, name, description, instructions, provider_id, model, workspace_path, color, tool_scope, setup_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(id, owner, name, input.description ?? "", input.instructions, input.selection.providerId, input.selection.model.trim(), workspacePath, input.color ?? null, toolScope && JSON.stringify(toolScope), input.setup && input.instructions.trim() === "" ? "pending" : "done");
        setTools(owner, id, tools);
        setSkills(owner, id, skills);
        if (input.backup) setBackup(owner, id, input.backup);
        if (input.picture) setPreset(owner, id, input.picture);
        mkdirSync(workspacePath, { recursive: true });
        return get(owner, id)!;
      });
    },

    /**
     * Change any of name, description, instructions, provider and model, backup, tools, tool scope, skills, or color. Switching the model is an update of
     * `selection`. The workspace cannot change. Returns undefined if `owner` has no such bot.
     */
    update(owner: OwnerId, id: BotId, patch: BotPatch): Bot | undefined {
      let replaced: string | undefined;
      const bot = inTransaction(db, () => {
        const current = get(owner, id);
        if (!current) return undefined;
        if (patch.expectToolScope !== undefined && !sameScope(patch.expectToolScope, current.toolScope)) {
          throw new BotChanged("this bot's tools were changed somewhere else. Reopen the bot and try again");
        }
        const next: NewBot = { ...current, picture: undefined, ...patch, toolScope: patch.toolScope === undefined ? current.toolScope : patch.toolScope }; // an undefined scope keeps the bot's, never widens it
        const { name, tools, toolScope, skills } = validate(owner, next, current);
        const model = next.selection.model.trim();
        // Writing instructions by hand, or choosing to, ends the interview: it would otherwise run over what the owner just wrote.
        const setupState: SetupState = current.setupState === "pending" && (patch.setupState === "skipped" || (patch.instructions ?? "").trim() !== "") ? "skipped" : current.setupState;
        const switched = next.selection.providerId !== current.selection.providerId || model !== current.selection.model;
        db.prepare(
          `UPDATE bots SET name = ?, description = ?, instructions = ?, provider_id = ?, model = ?, color = ?, tool_scope = ?, setup_state = ?,
             effort = CASE WHEN ? THEN NULL ELSE effort END, effort_seq = effort_seq + ?
           WHERE owner_id = ? AND id = ?`,
        ).run(name, next.description ?? "", next.instructions, next.selection.providerId, model, next.color ?? null, toolScope && JSON.stringify(toolScope), setupState, switched ? 1 : 0, switched ? 1 : 0, owner, id);
        if (setupState !== current.setupState) cancelPendingDrafts(db, { ownerId: owner, botId: id }); // the owner took over, so a draft waiting for Save is moot
        setTools(owner, id, tools);
        setSkills(owner, id, skills);
        if (patch.backup !== undefined) setBackup(owner, id, patch.backup);
        if (patch.picture !== undefined) replaced = setPreset(owner, id, patch.picture);
        return get(owner, id);
      });
      dropFile(replaced); // after the commit: a failed save keeps the file its row still names
      return bot;
    },

    /**
     * Save the draft an owner confirmed as the instructions of a bot whose interview is `pending`, and end the interview. One statement, so it
     * is safe inside the caller's transaction. False, and nothing written, when the draft is blank or too long, the bot is gone, its interview
     * is over, or it has instructions by now.
     */
    completeSetup(owner: OwnerId, id: BotId, instructions: string): boolean {
      const text = instructions.trim();
      if (text === "" || text.length > MAX_INSTRUCTIONS) return false;
      const result = db
        .prepare("UPDATE bots SET instructions = ?, setup_state = 'done' WHERE owner_id = ? AND id = ? AND setup_state = 'pending' AND trim(instructions, ' ' || char(9) || char(10) || char(13)) = ''")
        .run(text, owner, id);
      if (result.changes !== 1) return false;
      cancelPendingDrafts(db, { ownerId: owner, botId: id }); // a second tab's confirmation for the same bot has nothing left to save
      return true;
    },

    /**
     * Keep an uploaded picture for the bot, in place of its preset or the picture it had. The bytes are checked first (see `checkPicture`) and
     * stored under a new name, so a page that still shows the old picture never gets half of the new one. Throws InvalidPicture for a file that
     * fails the check. Returns undefined if `owner` has no such bot.
     */
    setPictureUpload(owner: OwnerId, id: BotId, bytes: Buffer): Bot | undefined {
      const type = checkPicture(bytes);
      let old: string | undefined;
      const bot = inTransaction(db, () => {
        if (!get(owner, id)) return undefined;
        const name = `${randomUUID()}.${type.ext}`;
        mkdirSync(picturesRoot, { recursive: true });
        const temp = `${pictureFile(name)}.partial`;
        writeFileSync(temp, bytes, { mode: 0o600 });
        renameSync(temp, pictureFile(name));
        try {
          old = storedFile(owner, id);
          db.prepare(
            `INSERT INTO bot_pictures (owner_id, bot_id, shape, mark_color, file) VALUES (?, ?, NULL, NULL, ?)
             ON CONFLICT (bot_id) DO UPDATE SET shape = NULL, mark_color = NULL, file = excluded.file`,
          ).run(owner, id, name);
          return get(owner, id)!;
        } catch (err) {
          dropFile(name);
          throw err;
        }
      });
      dropFile(old);
      return bot;
    },

    /** The bot's uploaded picture exactly as stored, with its type, or undefined if the bot has none (or `owner` has no such bot). */
    readPicture(owner: OwnerId, id: BotId): { type: PictureType["mime"]; bytes: Buffer } | undefined {
      const name = storedFile(owner, id);
      if (name === undefined) return undefined;
      try {
        return { type: name.endsWith(".webp") ? "image/webp" : "image/png", bytes: readFileSync(pictureFile(name)) };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined; // the file is gone, as after a restore from a backup, which holds no pictures
        throw err;
      }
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
      const bot = inTransaction(db, () => {
        const found = get(owner, id);
        if (found) db.prepare("DELETE FROM bots WHERE owner_id = ? AND id = ?").run(owner, id);
        return found;
      });
      if (bot?.picture?.kind === "upload") dropFile(bot.picture.file);
      return bot;
    },
  };
}

export type Bots = ReturnType<typeof createBots>;
