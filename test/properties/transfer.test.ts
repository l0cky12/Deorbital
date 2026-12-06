import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { RULES, setRule, type Rule } from "../../src/approvals/approvals.ts";
import { BOT_COLORS, createBots } from "../../src/bots/bots.ts";
import { TOOLS } from "../../src/bots/tools.ts";
import { createChat } from "../../src/chat/chat.ts";
import { openDb } from "../../src/db/open.ts";
import { LOCAL_OWNER } from "../../src/db/owner.ts";
import { createProviders } from "../../src/providers/providers.ts";
import { createTransfer, EXPORT_FORMAT, EXPORT_VERSION, ImportRejected, type ExportFile, type ImportReport } from "../../src/transfer/transfer.ts";
import { createVault, type ProviderKind } from "../../src/vault/vault.ts";
import { fc } from "./fc.ts";

const key = randomBytes(32);
const tmp = mkdtempSync(join(tmpdir(), "deorbital-properties-"));
const open: { db: { close(): void }; dir: string }[] = [];
let installs = 0;

/** Close every install and delete its files. A run that fails halfway still frees them on the next call. */
function release(): void {
  for (const { db, dir } of open.splice(0)) {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const isolated = <A extends unknown[]>(body: (...args: A) => void) => (...args: A): void => {
  try {
    body(...args);
  } finally {
    release();
  }
};
after(() => {
  release();
  rmSync(tmp, { recursive: true, force: true });
});

const template = join(tmp, "template.db");
const migrated = openDb(template);
migrated.exec("PRAGMA wal_checkpoint(TRUNCATE)");
migrated.close();

/** A database copied from one already migrated: opening a fresh one runs every migration, which is too slow for 100 runs. */
function install() {
  const dir = join(tmp, `install-${installs++}`);
  mkdirSync(dir);
  copyFileSync(template, join(dir, "deorbital.db"));
  const db = openDb(join(dir, "deorbital.db"));
  open.push({ db, dir });
  const vault = createVault(db, key);
  const bots = createBots(db, vault, { workspacesRoot: join(dir, "workspaces") });
  const providers = createProviders(db, vault);
  const chat = createChat(db, bots, { run: async () => ({ text: "unused" }) });
  return { db, vault, bots, providers, chat, transfer: createTransfer({ db, vault, bots, providers }) };
}
type Install = ReturnType<typeof install>;

const withoutTime = ({ exportedAt: _, ...rest }: ExportFile) => rest;

/** `slice` can cut an emoji's UTF-16 pair in half, and the API refuses text like that, so it is not part of the world. */
const trimmed = (max: number) => fc.string({ minLength: 1, maxLength: max + 10, unit: "grapheme" }).map((s) => s.trim().slice(0, max).trim()).filter((s) => s !== "" && !/\p{Cs}/u.test(s));
const anyText = (max: number) => fc.oneof(fc.string({ maxLength: max }), fc.string({ maxLength: max, unit: "grapheme" }), fc.constantFrom("", " ", "\n", "```\nfence\n```", '{"a":1}'));
const when = fc.date({ min: new Date("2000-01-01T00:00:00Z"), max: new Date("2100-01-01T00:00:00Z"), noInvalidDate: true }).map((d) => d.toISOString());

type Bot = {
  name: string;
  description: string;
  instructions: string;
  provider: number;
  model: string;
  backup: { provider: number; model: string } | null;
  tools: (typeof TOOLS)[number][];
  rules: Partial<Record<(typeof TOOLS)[number], Rule>>;
  color: (typeof BOT_COLORS)[number] | null;
};
type World = {
  providers: { name: string; kind: ProviderKind }[];
  bots: Bot[];
  fallback: { provider: number; model: string } | null;
  conversations: { bot: number; at: string; messages: { role: "user" | "assistant"; content: string; at: string }[] }[];
};

const world = (kinds: readonly ProviderKind[]): fc.Arbitrary<World> => {
  const pick = fc.nat({ max: 20 });
  const message = fc.record({ role: fc.constantFrom("user", "assistant"), content: fc.string({ minLength: 1, maxLength: 200 }), at: when });
  const bot: fc.Arbitrary<Bot> = fc.record({
    name: trimmed(80),
    description: anyText(300),
    instructions: anyText(600),
    provider: pick,
    model: trimmed(60),
    backup: fc.option(fc.record({ provider: pick, model: trimmed(60) }), { nil: null }),
    tools: fc.subarray([...TOOLS]),
    rules: fc.dictionary(fc.constantFrom(...TOOLS), fc.constantFrom(...RULES)),
    color: fc.option(fc.constantFrom(...BOT_COLORS), { nil: null }),
  });
  return fc.record({
    providers: fc.uniqueArray(fc.record({ name: trimmed(30), kind: fc.constantFrom(...kinds) }), { minLength: 1, maxLength: 3, selector: (p) => p.name }),
    bots: fc.uniqueArray(bot, { maxLength: 4, selector: (b) => b.name }),
    fallback: fc.option(fc.record({ provider: pick, model: trimmed(60) }), { nil: null }),
    conversations: fc.array(fc.record({ bot: pick, at: when, messages: fc.array(message, { maxLength: 3 }) }), { maxLength: 4 }),
  });
};

const SECRET = "SECRET-KEY-";

/** Build the world in a fresh install. A bot whose provider is not an OpenRouter one can be imported anywhere. */
function build(w: World): { a: Install; secrets: string[] } {
  const a = install();
  const secrets: string[] = [];
  const providers = w.providers.map((p, i) => {
    if (p.kind === "acp") return a.vault.add(LOCAL_OWNER, { name: p.name, kind: "acp", acp: { command: "agent", args: ["acp"], keyEnv: null } });
    if (p.kind !== "openrouter") return a.vault.add(LOCAL_OWNER, { name: p.name, kind: p.kind });
    const apiKey = `${SECRET}${i}-${randomBytes(6).toString("hex")}`;
    secrets.push(apiKey);
    return a.vault.add(LOCAL_OWNER, { name: p.name, kind: "openrouter", apiKey });
  });
  const at = <T>(list: T[], n: number): T => list[n % list.length]!;
  const created = w.bots.map((b) => {
    const bot = a.bots.create(LOCAL_OWNER, {
      name: b.name,
      description: b.description,
      instructions: b.instructions,
      selection: { providerId: at(providers, b.provider).id, model: b.model },
      backup: b.backup ? { providerId: at(providers, b.backup.provider).id, model: b.backup.model } : null,
      tools: b.tools,
      color: b.color,
    });
    for (const [tool, rule] of Object.entries(b.rules)) setRule(a.db, { ownerId: LOCAL_OWNER, botId: bot.id, tool, rule });
    return bot;
  });
  if (w.fallback) a.providers.setFallback(LOCAL_OWNER, { providerId: at(providers, w.fallback.provider).id, model: w.fallback.model });
  if (created.length > 0) {
    const insert = a.db.prepare("INSERT INTO messages (owner_id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)");
    for (const c of w.conversations) {
      const conversation = a.chat.start(LOCAL_OWNER, at(created, c.bot).id);
      a.db.prepare("UPDATE conversations SET created_at = ? WHERE id = ?").run(c.at, conversation.id);
      for (const m of c.messages) insert.run(LOCAL_OWNER, conversation.id, m.role, m.content, m.at);
    }
  }
  return { a, secrets };
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** What an export of `w` must say, written from the generated data and not from the code under test. */
function expectedFile(w: World): Pick<ExportFile, "providers" | "bots" | "settings"> & { conversations: unknown[] } {
  const providerName = (n: number) => w.providers[n % w.providers.length]!.name;
  const bots = w.bots.map((b) => ({
    name: b.name,
    description: b.description,
    instructions: b.instructions,
    provider: providerName(b.provider),
    model: b.model,
    backup: b.backup ? { provider: providerName(b.backup.provider), model: b.backup.model } : null,
    tools: TOOLS.filter((t) => b.tools.includes(t)),
    toolScope: null,
    toolRules: { ...b.rules },
    color: b.color,
  }));
  const conversations = w.conversations.map((c) => ({
    bot: w.bots[c.bot % w.bots.length]?.name,
    createdAt: c.at,
    messages: c.messages.map((m) => ({ role: m.role, content: m.content, createdAt: m.at })),
  }));
  return {
    providers: w.providers.map(({ name, kind }) => ({ name, kind })).sort(byName),
    bots: bots.sort(byName),
    settings: { fallback: w.fallback ? { provider: providerName(w.fallback.provider), model: w.fallback.model } : null },
    conversations: w.bots.length === 0 ? [] : conversations,
  };
}

const withoutIds = (conversations: { id: string; bot: string; createdAt: string; messages: unknown[] }[]) =>
  conversations.map(({ id: _, ...rest }) => JSON.stringify(rest)).sort();

const nothingCreated = (r: ImportReport) =>
  r.created.providers === 0 && r.created.bots === 0 && r.created.conversations === 0 && !r.created.fallback;

test("export then import gives back equal bots, and importing the file again changes nothing", () => {
  fc.assert(
    fc.property(world(["claude_cli", "codex_cli"]), isolated((w: World) => {
      const { a } = build(w);
      const file = a.transfer.export(LOCAL_OWNER);
      const expected = expectedFile(w);
      assert.deepEqual(file.providers, expected.providers);
      assert.deepEqual(file.bots, expected.bots);
      assert.deepEqual(file.settings, expected.settings);
      assert.deepEqual(withoutIds(file.conversations), withoutIds(expected.conversations as typeof file.conversations));

      const b = install();
      const first = b.transfer.import(LOCAL_OWNER, JSON.parse(JSON.stringify(file)));
      assert.deepEqual(first.skipped, []);
      assert.deepEqual(first.created, { providers: w.providers.length, bots: w.bots.length, conversations: file.conversations.length, fallback: w.fallback !== null });
      assert.deepEqual(withoutTime(b.transfer.export(LOCAL_OWNER)), withoutTime(file));

      const second = b.transfer.import(LOCAL_OWNER, JSON.parse(JSON.stringify(file)));
      assert.ok(nothingCreated(second), JSON.stringify(second.created));
      assert.deepEqual(second.alreadyHad, { providers: w.providers.length, bots: w.bots.length, conversations: file.conversations.length });
      assert.deepEqual(second.skipped, []);
      assert.deepEqual(withoutTime(b.transfer.export(LOCAL_OWNER)), withoutTime(file));
    })),
  );
});

test("a file that needs an API key imports what it can, reports the rest, and a second import adds no duplicates", () => {
  fc.assert(
    fc.property(world(["claude_cli", "codex_cli", "openrouter"]), isolated((w: World) => {
      const { a, secrets } = build(w);
      const file = a.transfer.export(LOCAL_OWNER);
      const json = JSON.stringify(file);
      for (const secret of secrets) assert.ok(!json.includes(secret), "an API key is in the export");

      const b = install();
      const first = b.transfer.import(LOCAL_OWNER, JSON.parse(json));
      const afterFirst = withoutTime(b.transfer.export(LOCAL_OWNER));
      assert.ok(b.vault.list(LOCAL_OWNER).every((p) => p.kind !== "openrouter"));
      for (const p of file.providers.filter((x) => x.kind === "openrouter")) {
        assert.ok(first.skipped.some((s) => s.includes(`"${p.name}"`)), `no report of the skipped provider ${p.name}`);
      }
      assert.equal(first.created.providers + file.providers.filter((p) => p.kind === "openrouter").length, file.providers.length);

      const second = b.transfer.import(LOCAL_OWNER, JSON.parse(json));
      assert.ok(nothingCreated(second), JSON.stringify(second.created));
      assert.deepEqual(withoutTime(b.transfer.export(LOCAL_OWNER)), afterFirst);
      for (const message of second.skipped) assert.ok(first.skipped.includes(message), `new skip message: ${message}`);
      for (const p of file.providers.filter((x) => x.kind === "openrouter")) assert.ok(second.skipped.some((s) => s.includes(`"${p.name}"`)));

      for (const p of file.providers.filter((x) => x.kind === "openrouter")) b.vault.add(LOCAL_OWNER, { name: p.name, kind: "openrouter", apiKey: `${SECRET}again` });
      const third = b.transfer.import(LOCAL_OWNER, JSON.parse(json));
      assert.equal(third.created.providers, 0);
      const after = b.transfer.export(LOCAL_OWNER);
      assert.deepEqual(after.bots.map((x) => x.name), file.bots.map((x) => x.name), "importing again after adding the keys completes the bots");
      assert.deepEqual(after.conversations.map((c) => c.id).sort(), file.conversations.map((c) => c.id).sort());
    })),
  );
});

const emptyFile = { format: EXPORT_FORMAT, version: EXPORT_VERSION, exportedAt: "2026-01-01T00:00:00.000Z", providers: [], bots: [], settings: { fallback: null }, conversations: [] };

test("a file with the wrong format or version is rejected and changes nothing", () => {
  const badFormat = fc.anything().filter((v) => v !== EXPORT_FORMAT);
  const supported = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= EXPORT_VERSION;
  const badVersion = fc.oneof(fc.anything(), fc.integer(), fc.double(), fc.integer({ min: EXPORT_VERSION + 1, max: 1_000_000 }), fc.integer({ max: 0 })).filter((v) => !supported(v));
  const target = install();
  const before = withoutTime(target.transfer.export(LOCAL_OWNER));
  try {
    fc.assert(
      fc.property(fc.oneof(badFormat.map((format) => ({ ...emptyFile, format })), badVersion.map((version) => ({ ...emptyFile, version })), fc.anything()), (file) => {
        assert.throws(() => target.transfer.import(LOCAL_OWNER, file), ImportRejected);
        assert.deepEqual(withoutTime(target.transfer.export(LOCAL_OWNER)), before);
      }),
    );
  } finally {
    release();
  }
});

test("providers that differ only in surrounding spaces import as one provider each, and a bot that names one finds it", () => {
  const spelling = fc.constantFrom("a", " a", "a ", " a ", "b", "b ");
  const provider = spelling.map((name) => ({ name, kind: name.trim() === "a" ? "claude_cli" : "codex_cli" }));
  fc.assert(
    fc.property(fc.array(provider, { minLength: 1, maxLength: 4 }), fc.array(fc.nat(), { maxLength: 3 }), isolated((providers, picks) => {
      const target = install();
      const file = {
        format: EXPORT_FORMAT,
        version: EXPORT_VERSION,
        providers,
        bots: picks.map((pick, i) => ({ name: `bot ${i}`, instructions: "", provider: providers[pick % providers.length]!.name, model: "m", tools: [] })),
      };
      const report = target.transfer.import(LOCAL_OWNER, file);
      const stored = target.vault.list(LOCAL_OWNER);
      const names = stored.map((p) => p.name);
      assert.equal(new Set(names).size, names.length);
      assert.ok(names.every((n) => n === n.trim()));
      assert.equal(report.created.providers, new Set(providers.map((p) => p.name.trim())).size);
      for (const p of providers) assert.ok(names.includes(p.name.trim()), `${JSON.stringify(p.name)} was not imported`);
      assert.equal(target.bots.list(LOCAL_OWNER).length, picks.length, JSON.stringify(report.skipped));
    })),
  );
});

test("import gives a report or throws ImportRejected for a file with junk in its sections, and a rejected file changes nothing", () => {
  const junk = fc.jsonValue();
  const either = <T>(good: fc.Arbitrary<T>) => fc.oneof({ weight: 3, arbitrary: good }, junk);
  const text = fc.oneof({ weight: 3, arbitrary: fc.string({ maxLength: 20 }) }, junk);
  const name = fc.oneof({ weight: 2, arbitrary: text }, { weight: 3, arbitrary: fc.constantFrom("", " ", "a", " a", "a ", "b") });
  const provider = either(fc.record({ name, kind: fc.oneof(fc.constantFrom("claude_cli", "codex_cli", "openrouter"), junk) }));
  const model = fc.record({ provider: name, model: text });
  const bot = either(
    fc.record(
      {
        name,
        description: text,
        instructions: text,
        provider: name,
        model: text,
        backup: fc.option(either(model), { nil: undefined }),
        tools: fc.oneof(fc.array(fc.oneof(fc.constantFrom(...TOOLS), fc.string())), junk),
        toolRules: fc.oneof(fc.dictionary(fc.oneof(fc.constantFrom(...TOOLS), fc.string()), fc.oneof(fc.constantFrom(...RULES), junk)), junk),
        color: fc.oneof(fc.constantFrom(...BOT_COLORS), junk),
      },
      { requiredKeys: [] },
    ),
  );
  const message = either(fc.record({ role: fc.constantFrom("user", "assistant"), content: fc.string({ maxLength: 20 }), createdAt: when }));
  const conversation = either(fc.record({ id: fc.oneof(fc.uuid(), fc.string()), bot: text, createdAt: when, messages: fc.oneof(fc.array(message, { maxLength: 3 }), junk) }));
  const file = fc.record(
    {
      format: fc.constant(EXPORT_FORMAT),
      version: fc.constant(EXPORT_VERSION),
      exportedAt: fc.string(),
      providers: either(fc.array(provider, { maxLength: 3 })),
      bots: either(fc.array(bot, { maxLength: 3 })),
      settings: either(fc.record({ fallback: fc.option(either(model), { nil: undefined }) })),
      conversations: either(fc.array(conversation, { maxLength: 3 })),
      extra: junk,
    },
    { requiredKeys: ["format", "version"] },
  );
  fc.assert(
    fc.property(file, isolated((value: unknown) => {
      const target = install();
      const before = withoutTime(target.transfer.export(LOCAL_OWNER));
      try {
        const report = target.transfer.import(LOCAL_OWNER, value);
        assert.ok(Array.isArray(report.skipped));
      } catch (err) {
        assert.ok(err instanceof ImportRejected, `threw ${String(err)}`);
        assert.deepEqual(withoutTime(target.transfer.export(LOCAL_OWNER)), before);
      }
    })),
  );
});
