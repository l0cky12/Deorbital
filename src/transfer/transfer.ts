import type { DatabaseSync } from "node:sqlite";
import { listRules, RULES, setRule, type Rule } from "../approvals/approvals.ts";
import { BOT_COLORS, InvalidBot, type BotColor, type Bots } from "../bots/bots.ts";
import { RULE_TOOLS, TOOLS, toolsInScope, type RuleTool, type ToolName } from "../bots/tools.ts";
import { inTransaction } from "../db/transaction.ts";
import type { OwnerId } from "../db/owner.ts";
import type { Providers } from "../providers/providers.ts";
import { isRecord } from "../providers/types.ts";
import { PROVIDER_KINDS, type ProviderKind, type ProviderId, type Vault } from "../vault/vault.ts";

/**
 * The export file. One JSON object, versioned, with one named section for each kind of data.
 *
 * Growing it without breaking old files: a new kind of data gets a new optional section or an optional field
 * on an existing record, and `version` stays the same. The importer treats every section as optional, ignores
 * fields it does not know, and lists sections it does not know in its report. Only a change that makes an old
 * reader misread a file (a renamed or retyped field) bumps `version`, and a reader refuses a newer version.
 *
 * Records point at each other by name (a bot at its provider, a conversation at its bot), because ids are
 * different on every install. A conversation keeps its id, which is what makes importing it twice a no-op.
 *
 * Secrets are not in this file and cannot be: the export is built from `vault.list`, which has no secret in
 * it, and a provider is written as its name and kind only.
 */
export const EXPORT_FORMAT = "deorbital-export";
/** The newest format this build reads. A file with no tool scope is still written as version 1; one that carries a scope is version 2, so a build that ignores `toolScope` refuses it instead of giving the bot every tool. */
export const EXPORT_VERSION = 2;

export type ExportedProvider = { name: string; kind: ProviderKind };
export type ExportedBot = {
  name: string;
  /** Left out of files made before bots had one. */
  description: string;
  instructions: string;
  provider: string;
  model: string;
  /** The bot's backup model, named by provider and model like the main one, or null for none. A file from before backups has no such field. */
  backup: { provider: string; model: string } | null;
  tools: ToolName[];
  /** The tools the bot may use, or null for every tool. A file from before tool scopes has no such field, and its bots get every tool as before. */
  toolScope: ToolName[] | null;
  /** Explicit rules only. A tool absent here follows its default. */
  toolRules: Partial<Record<RuleTool, Rule>>;
  /** The bot's chat color, or null for None. A file from before colors has no such field. */
  color: BotColor | null;
};
export type ExportedMessage = { role: "user" | "assistant"; content: string; createdAt: string };
export type ExportedConversation = { id: string; bot: string; createdAt: string; messages: ExportedMessage[] };

export type ExportFile = {
  format: typeof EXPORT_FORMAT;
  version: number;
  exportedAt: string;
  providers: ExportedProvider[];
  bots: ExportedBot[];
  settings: { fallback: { provider: string; model: string } | null };
  conversations: ExportedConversation[];
};

export type ImportReport = {
  created: { providers: number; bots: number; conversations: number; fallback: boolean };
  /** Found already in this install and left as they are. */
  alreadyHad: { providers: number; bots: number; conversations: number };
  /** Things that were not imported, each with the reason and what to do. */
  skipped: string[];
  /** Sections in the file that this version does not read. */
  ignored: string[];
};

/** The file cannot be used at all. Nothing was imported. The message is for the person. */
export class ImportRejected extends Error {}

const KNOWN_SECTIONS = new Set(["format", "version", "exportedAt", "providers", "bots", "settings", "conversations"]);
const CONVERSATION_ID = /^[0-9a-f-]{36}$/;

const reject = (what: string): never => {
  throw new ImportRejected(`This is not a usable export: ${what}.`);
};
const list = (value: unknown, what: string): unknown[] => {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : reject(`${what} must be a list`);
};
const record = (value: unknown, what: string): Record<string, unknown> => (isRecord(value) ? value : reject(`${what} must be an object`));
const text = (value: unknown, what: string): string => (typeof value === "string" ? value : reject(`${what} must be text`));
const time = (value: unknown, what: string): string => {
  const t = text(value, what);
  return Number.isFinite(Date.parse(t)) ? t : reject(`${what} must be a date`);
};

/** Check the whole file before anything is written, so a bad file changes nothing. */
function parseExport(value: unknown): ExportFile & { ignored: string[] } {
  const file = record(value, "the file");
  if (file.format !== EXPORT_FORMAT) reject("it is not a Deorbital export");
  const version = file.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) reject("it has no version");
  if ((version as number) > EXPORT_VERSION) {
    reject(`it was made by a newer Deorbital (format version ${version}, this one reads up to ${EXPORT_VERSION}). Update Deorbital and try again`);
  }

  const providers = list(file.providers, "providers").map((p, i): ExportedProvider => {
    const r = record(p, `provider ${i + 1}`);
    const kind = PROVIDER_KINDS.find((k) => k === r.kind);
    if (!kind) reject(`provider ${i + 1} has an unknown type`);
    const name = text(r.name, `provider ${i + 1} name`).trim();
    if (name === "") reject(`provider ${i + 1} has no name`);
    return { name, kind: kind! };
  });

  const bots = list(file.bots, "bots").map((b, i): ExportedBot => {
    const r = record(b, `bot ${i + 1}`);
    const toolList = list(r.tools, `bot ${i + 1} tools`).map((t) => text(t, `bot ${i + 1} tool`));
    const scopeList = r.toolScope === undefined || r.toolScope === null ? null : list(r.toolScope, `bot ${i + 1} toolScope`).map((t) => text(t, `bot ${i + 1} toolScope entry`));
    const rules = r.toolRules === undefined ? {} : record(r.toolRules, `bot ${i + 1} toolRules`);
    const toolRules: ExportedBot["toolRules"] = {};
    for (const [tool, rule] of Object.entries(rules)) {
      const known = RULE_TOOLS.find((t) => t === tool);
      const valid = RULES.find((x) => x === rule);
      if (known && valid) toolRules[known] = valid; // a rule this version cannot apply is dropped, not fatal
    }
    let backup: ExportedBot["backup"] = null;
    if (r.backup !== undefined && r.backup !== null) {
      const x = record(r.backup, `bot ${i + 1} backup`);
      backup = { provider: text(x.provider, `bot ${i + 1} backup provider`).trim(), model: text(x.model, `bot ${i + 1} backup model`) };
    }
    return {
      name: text(r.name, `bot ${i + 1} name`),
      description: text(r.description ?? "", `bot ${i + 1} description`),
      instructions: text(r.instructions ?? "", `bot ${i + 1} instructions`),
      provider: text(r.provider, `bot ${i + 1} provider`).trim(),
      model: text(r.model, `bot ${i + 1} model`),
      backup,
      tools: TOOLS.filter((t) => toolList.includes(t)), // a tool this version does not have is dropped, as a rule it cannot apply is
      toolScope: scopeList === null ? null : [...toolsInScope(scopeList as ToolName[])], // a tool this version does not have is dropped, which only narrows the scope
      toolRules,
      color: BOT_COLORS.find((c) => c === r.color) ?? null, // a color this version does not know is dropped, as a rule it cannot apply is
    };
  });

  let fallback: ExportFile["settings"]["fallback"] = null;
  if (file.settings !== undefined) {
    const settings = record(file.settings, "settings");
    if (settings.fallback !== undefined && settings.fallback !== null) {
      const f = record(settings.fallback, "the fallback");
      fallback = { provider: text(f.provider, "the fallback provider").trim(), model: text(f.model, "the fallback model") };
    }
  }

  const conversations = list(file.conversations, "conversations").map((c, i): ExportedConversation => {
    const r = record(c, `conversation ${i + 1}`);
    const id = text(r.id, `conversation ${i + 1} id`);
    if (!CONVERSATION_ID.test(id)) reject(`conversation ${i + 1} has a bad id`);
    const messages = list(r.messages, `conversation ${i + 1} messages`).map((m, j): ExportedMessage => {
      const mr = record(m, `message ${j + 1} of conversation ${i + 1}`);
      const role = mr.role === "user" || mr.role === "assistant" ? mr.role : reject(`message ${j + 1} of conversation ${i + 1} has a bad role`);
      const content = text(mr.content, `message ${j + 1} of conversation ${i + 1}`);
      if (content === "") reject(`message ${j + 1} of conversation ${i + 1} is empty`);
      return { role, content, createdAt: time(mr.createdAt, `message ${j + 1} of conversation ${i + 1} time`) };
    });
    return { id, bot: text(r.bot, `conversation ${i + 1} bot`), createdAt: time(r.createdAt, `conversation ${i + 1} time`), messages };
  });

  return {
    format: EXPORT_FORMAT,
    version: version as number,
    exportedAt: typeof file.exportedAt === "string" ? file.exportedAt : "",
    providers,
    bots,
    settings: { fallback },
    conversations,
    ignored: Object.keys(file).filter((k) => !KNOWN_SECTIONS.has(k)),
  };
}

export type TransferDeps = {
  db: DatabaseSync;
  vault: Pick<Vault, "add" | "list">;
  bots: Pick<Bots, "create" | "list">;
  providers: Pick<Providers, "getFallback" | "setFallback">;
};

const byName = <T extends { name: string }>(a: T, b: T): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export function createTransfer({ db, vault, bots, providers }: TransferDeps) {
  function exportAll(owner: OwnerId, now: Date = new Date()): ExportFile {
    const vaultList = vault.list(owner);
    const providerName = new Map(vaultList.map((p) => [p.id as string, p.name]));
    const botList = bots.list(owner);
    const botName = new Map(botList.map((b) => [b.id as string, b.name]));

    const exportedBots = botList
      .map((b): ExportedBot => {
        const rules = listRules(db, { ownerId: owner, botId: b.id });
        const toolRules: ExportedBot["toolRules"] = {};
        for (const tool of RULE_TOOLS) {
          const rule = rules.get(tool);
          if (rule) toolRules[tool] = rule;
        }
        return {
          name: b.name,
          description: b.description,
          instructions: b.instructions,
          provider: providerName.get(b.selection.providerId)!,
          model: b.selection.model,
          backup: b.backup ? { provider: providerName.get(b.backup.providerId)!, model: b.backup.model } : null,
          tools: b.tools,
          toolScope: b.toolScope,
          toolRules,
          color: b.color,
        };
      })
      .sort(byName);

    // In reading order, each reply after the message it answers, so an import stores them that way.
    const messages = db
      .prepare("SELECT conversation_id, role, content, created_at FROM messages WHERE owner_id = ? ORDER BY coalesce(reply_to, id), id")
      .all(owner) as { conversation_id: string; role: "user" | "assistant"; content: string; created_at: string }[];
    const byConversation = new Map<string, ExportedMessage[]>();
    for (const m of messages) {
      const into = byConversation.get(m.conversation_id) ?? [];
      into.push({ role: m.role, content: m.content, createdAt: m.created_at });
      byConversation.set(m.conversation_id, into);
    }
    const conversations = (
      db.prepare("SELECT id, bot_id, created_at FROM conversations WHERE owner_id = ?").all(owner) as { id: string; bot_id: string; created_at: string }[]
    )
      .map((c): ExportedConversation => ({ id: c.id, bot: botName.get(c.bot_id)!, createdAt: c.created_at, messages: byConversation.get(c.id) ?? [] }))
      .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1));

    const fallback = providers.getFallback(owner);
    return {
      format: EXPORT_FORMAT,
      version: exportedBots.some((b) => b.toolScope !== null) ? 2 : 1,
      exportedAt: now.toISOString(),
      providers: vaultList.map((p) => ({ name: p.name, kind: p.kind })).sort(byName),
      bots: exportedBots,
      settings: { fallback: fallback ? { provider: providerName.get(fallback.providerId)!, model: fallback.model } : null },
      conversations,
    };
  }

  /**
   * Adds what the file holds and this install lacks. Anything already here is left alone, so importing the same
   * file twice changes nothing the second time. Each bot and each conversation is saved whole or not at all, so
   * a failure partway leaves a state that importing again completes.
   */
  function importAll(owner: OwnerId, value: unknown): ImportReport {
    const file = parseExport(value);
    const report: ImportReport = {
      created: { providers: 0, bots: 0, conversations: 0, fallback: false },
      alreadyHad: { providers: 0, bots: 0, conversations: 0 },
      skipped: [],
      ignored: file.ignored,
    };

    const localProviders = new Map(vault.list(owner).map((p) => [p.name, p]));
    for (const p of file.providers) {
      const here = localProviders.get(p.name);
      if (here) {
        if (here.kind === p.kind) report.alreadyHad.providers++;
        else report.skipped.push(`Provider "${p.name}" is a different type here, so bots that use it were not imported.`);
      } else if (p.kind === "openrouter") {
        report.skipped.push(`Provider "${p.name}" needs its API key, which an export never holds. Add it in Settings with the same name, then import again.`);
      } else if (p.kind === "acp") {
        report.skipped.push(`Provider "${p.name}" is an ACP agent, and an export never holds the command that starts one. Add it in Settings with the same name, then import again.`);
      } else {
        localProviders.set(p.name, vault.add(owner, { name: p.name, kind: p.kind }));
        report.created.providers++;
      }
    }
    const providerFor = (name: string, kind?: ProviderKind) => {
      const p = localProviders.get(name);
      return p && (kind === undefined || p.kind === kind) ? p : undefined;
    };
    const exportedKind = new Map(file.providers.map((p) => [p.name, p.kind]));

    const localBots = new Map(bots.list(owner).map((b) => [b.name, b]));
    for (const b of file.bots) {
      if (localBots.has(b.name)) {
        report.alreadyHad.bots++;
        continue;
      }
      const provider = providerFor(b.provider, exportedKind.get(b.provider));
      if (!provider) {
        report.skipped.push(`Bot "${b.name}" uses provider "${b.provider}", which is not set up here. Add it in Settings, then import again.`);
        continue;
      }
      const backupProvider = b.backup && b.backup.model.trim() !== "" ? providerFor(b.backup.provider, exportedKind.get(b.backup.provider)) : undefined;
      try {
        const bot = bots.create(owner, {
          name: b.name,
          description: b.description,
          instructions: b.instructions,
          selection: { providerId: provider.id as ProviderId, model: b.model },
          backup: backupProvider ? { providerId: backupProvider.id as ProviderId, model: b.backup!.model } : null,
          tools: b.tools,
          toolScope: b.toolScope,
          color: b.color,
        });
        for (const [tool, rule] of Object.entries(b.toolRules)) setRule(db, { ownerId: owner, botId: bot.id, tool, rule });
        localBots.set(bot.name, bot);
        report.created.bots++;
        if (b.backup && !backupProvider) report.skipped.push(`The backup model on "${b.name}" was not imported because that provider is not set up here.`);
      } catch (err) {
        if (!(err instanceof InvalidBot)) throw err;
        report.skipped.push(`Bot "${b.name}" was not imported: ${err.message}.`);
      }
    }

    const wanted = file.settings.fallback;
    if (wanted && !providers.getFallback(owner)) {
      const provider = providerFor(wanted.provider, exportedKind.get(wanted.provider));
      if (!provider || wanted.model.trim() === "") {
        report.skipped.push(`The fallback model on "${wanted.provider}" was not imported because that provider is not set up here.`);
      } else {
        providers.setFallback(owner, { providerId: provider.id as ProviderId, model: wanted.model });
        report.created.fallback = true;
      }
    }

    const hasConversation = db.prepare("SELECT 1 FROM conversations WHERE id = ?");
    const insertConversation = db.prepare("INSERT INTO conversations (id, owner_id, bot_id, created_at) VALUES (?, ?, ?, ?)");
    const insertMessage = db.prepare("INSERT INTO messages (owner_id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)");
    for (const c of file.conversations) {
      if (hasConversation.get(c.id)) {
        report.alreadyHad.conversations++;
        continue;
      }
      const bot = localBots.get(c.bot);
      if (!bot) {
        report.skipped.push(`A conversation with "${c.bot}" was not imported because that bot is not here.`);
        continue;
      }
      inTransaction(db, () => {
        insertConversation.run(c.id, owner, bot.id, c.createdAt);
        for (const m of c.messages) insertMessage.run(owner, c.id, m.role, m.content, m.createdAt);
      });
      report.created.conversations++;
    }
    return report;
  }

  return { export: exportAll, import: importAll };
}

export type Transfer = ReturnType<typeof createTransfer>;

/** A fence long enough that nothing inside the text can close it. */
function fenced(body: string): string {
  const longest = Math.max(2, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}\n${body}\n${fence}`;
}

/** The same data as the JSON file, for a person to read. It is not an import format: import takes the JSON. */
export function exportToMarkdown(file: ExportFile): string {
  const out: string[] = [
    "# Deorbital export",
    "",
    `Exported ${file.exportedAt}. Provider API keys and other secrets are never included. To restore this data, import the JSON export, not this file.`,
    "",
    "## Providers",
    "",
    ...(file.providers.length === 0 ? ["None.", ""] : [...file.providers.map((p) => `- **${p.name}** (${p.kind})`), ""]),
    "## Settings",
    "",
    file.settings.fallback ? `- Fallback when a provider is exhausted: ${file.settings.fallback.model} on ${file.settings.fallback.provider}` : "- No fallback model.",
    "",
    "## Bots",
    "",
  ];
  if (file.bots.length === 0) out.push("None.", "");
  for (const b of file.bots) {
    out.push(`### ${b.name}`, "", `- Model: ${b.model} on ${b.provider}`);
    if (b.backup) out.push(`- Backup model: ${b.backup.model} on ${b.backup.provider}`);
    out.push(`- Tools: ${b.tools.length === 0 ? "none" : b.tools.join(", ")}`);
    const rules = Object.entries(b.toolRules);
    if (b.color) out.push(`- Chat color: ${b.color}`);
    if (rules.length > 0) out.push(`- Tool rules: ${rules.map(([tool, rule]) => `${tool} = ${rule}`).join(", ")}`);
    if (b.description.trim() !== "") out.push("", "Description:", "", fenced(b.description));
    out.push("", "Instructions:", "", b.instructions.trim() === "" ? "(none)" : fenced(b.instructions), "");
  }
  out.push("## Conversations", "");
  if (file.conversations.length === 0) out.push("None.", "");
  for (const c of file.conversations) {
    out.push(`### With ${c.bot}, started ${c.createdAt}`, "");
    if (c.messages.length === 0) out.push("(no messages)", "");
    for (const m of c.messages) out.push(`**${m.role === "user" ? "You" : "Bot"}** (${m.createdAt})`, "", fenced(m.content), "");
  }
  return out.join("\n");
}
