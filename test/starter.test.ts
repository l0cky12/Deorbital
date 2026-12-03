import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots } from "../src/bots/bots.ts";
import { createStarter, starterModel, STARTER_INSTRUCTIONS } from "../src/bots/starter.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import type { ModelInfo } from "../src/providers/types.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const BOB = "bob" as OwnerId;
const model = (id: string): ModelInfo => ({ id, name: id, contextLength: null, listed: true, efforts: [], defaultEffort: null });
/** What OpenRouter really sends first: a router with no fixed price, then a free model. Then the models Milo prefers. */
const OPENROUTER = ["~recursive/flint-latest", "recursive/flint-v1.1:free", "z-ai/glm-5.3-flash", "google/gemma-4-31b-it"].map(model);

let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), "deorbital-starter-"))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup(models: (signal?: AbortSignal) => Promise<ModelInfo[]> = async () => OPENROUTER, lookupTimeoutMs?: number) {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const providers = {
    listModels: async (_owner: OwnerId, _id: string, signal?: AbortSignal) => models(signal),
    verifyKey: async () => {},
    getFallback: () => undefined,
    setFallback: () => {},
  };
  const errors: string[] = [];
  const starter = createStarter({ db, bots, providers, onError: (m) => errors.push(m), lookupTimeoutMs });
  const settings = createSettingsApi({ vault, bots, providers, starter });
  const add = (owner: OwnerId, body: object) => settings.addProvider(owner, body);
  const openRouter = (owner: OwnerId, name = "or") => add(owner, { name, kind: "openrouter", apiKey: "key" });
  return { db, vault, bots, providers, starter, settings, errors, add, openRouter };
}

test("the first provider an owner adds gets them Milo, on that provider, with a cheap model and local tools", async () => {
  const { bots, openRouter } = setup();
  const added = await openRouter(LOCAL_OWNER);

  assert.equal(added.starterBot, "Milo");
  assert.deepEqual(added.usedBy, ["Milo"]);
  const [milo, ...rest] = bots.list(LOCAL_OWNER);
  assert.equal(rest.length, 0);
  assert.equal(milo.name, "Milo");
  assert.equal(milo.instructions, STARTER_INSTRUCTIONS);
  assert.match(milo.instructions, /^You are Milo\. Your one job: /);
  assert.deepEqual(milo.selection, { providerId: added.id, model: "z-ai/glm-5.3-flash" });
  assert.deepEqual(milo.tools, ["workspace_files", "ask_user", "memory"], "the three local tools, in the order every bot lists them");
  assert.ok(!milo.tools.some((t) => ["web_search", "web_browse", "http_request", "delegate", "mcp", "computer"].includes(t)));
});

test("whatever kind of provider comes first, Milo uses it", async () => {
  for (const [kind, models, expected] of [
    ["claude_cli", ["opus", "sonnet", "haiku"], "sonnet"],
    ["codex_cli", ["gpt-6.2-sol", "gpt-6.2-astra"], "gpt-6.2-sol"],
  ] as const) {
    const { bots, add, db } = setup(async () => models.map(model));
    const added = await add(LOCAL_OWNER, { name: kind, kind });
    assert.equal(added.starterBot, "Milo", kind);
    assert.deepEqual(bots.list(LOCAL_OWNER).map((b) => b.selection), [{ providerId: added.id, model: expected }], kind);
    db.close();
    rmSync(tmp, { recursive: true, force: true });
    tmp = mkdtempSync(join(tmpdir(), "deorbital-starter-"));
  }
});

test("a deleted Milo stays deleted, even when another provider is added", async () => {
  const { bots, openRouter, add } = setup();
  await openRouter(LOCAL_OWNER, "first");
  bots.remove(LOCAL_OWNER, bots.list(LOCAL_OWNER)[0].id);

  const second = await openRouter(LOCAL_OWNER, "second");
  assert.equal(second.starterBot, null);
  await add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  assert.deepEqual(bots.list(LOCAL_OWNER), []);
});

test("a restart does not make a second Milo, or bring a deleted one back", async () => {
  const { db, bots, providers, openRouter, vault } = setup();
  await openRouter(LOCAL_OWNER);
  const again = createStarter({ db, bots, providers });
  assert.equal(await again.offer(LOCAL_OWNER, vault.list(LOCAL_OWNER)[0]), null);
  assert.equal(bots.list(LOCAL_OWNER).length, 1);
  db.close();

  const reopened = openDb(join(tmp, "app.db"));
  const vault2 = createVault(reopened, loadMasterKey(join(tmp, "vault.key")));
  const bots2 = createBots(reopened, vault2, { workspacesRoot: join(tmp, "workspaces") });
  bots2.remove(LOCAL_OWNER, bots2.list(LOCAL_OWNER)[0].id);
  assert.equal(await createStarter({ db: reopened, bots: bots2, providers }).offer(LOCAL_OWNER, vault2.list(LOCAL_OWNER)[0]), null);
  assert.deepEqual(bots2.list(LOCAL_OWNER), []);
});

test("an owner who already has bots when they add a provider gets no Milo, now or after deleting those bots", async () => {
  const { bots, vault, openRouter, add } = setup();
  const provider = vault.add(LOCAL_OWNER, { name: "imported", kind: "claude_cli" }); // an import adds providers without the settings API
  const mine = bots.create(LOCAL_OWNER, { name: "Mine", instructions: "x", selection: { providerId: provider.id, model: "sonnet" }, tools: [] });

  assert.equal((await openRouter(LOCAL_OWNER)).starterBot, null);
  bots.remove(LOCAL_OWNER, mine.id);
  assert.equal((await add(LOCAL_OWNER, { name: "another", kind: "codex_cli" })).starterBot, null);
  assert.deepEqual(bots.list(LOCAL_OWNER), []);
});

test("two provider adds at the same moment make one Milo", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { bots, openRouter } = setup(async () => (await gate, OPENROUTER));
  const both = Promise.all([openRouter(LOCAL_OWNER, "a"), openRouter(LOCAL_OWNER, "b")]);
  release();
  const [a, b] = await both;

  assert.deepEqual([a.starterBot, b.starterBot].filter((name) => name !== null), ["Milo"]);
  assert.equal(bots.list(LOCAL_OWNER).length, 1);
});

test("each owner gets their own Milo", async () => {
  const { bots, openRouter } = setup();
  await openRouter(LOCAL_OWNER);
  await openRouter(BOB);
  assert.deepEqual(bots.list(LOCAL_OWNER).map((b) => b.name), ["Milo"]);
  assert.deepEqual(bots.list(BOB).map((b) => b.name), ["Milo"]);
});

test("when the model list cannot load, the provider is still saved and the next provider tries again", async () => {
  let up = false;
  const { bots, vault, errors, openRouter } = setup(async () => {
    if (!up) throw new Error("OpenRouter is down");
    return OPENROUTER;
  });
  const first = await openRouter(LOCAL_OWNER, "first");
  assert.equal(first.starterBot, null);
  assert.deepEqual(vault.list(LOCAL_OWNER).map((p) => p.name), ["first"]);
  assert.deepEqual(errors, ["OpenRouter is down"]);
  assert.deepEqual(bots.list(LOCAL_OWNER), []);

  up = true;
  assert.equal((await openRouter(LOCAL_OWNER, "second")).starterBot, "Milo");
});

test("when none of the models Milo prefers is listed, no model is guessed", async () => {
  const { bots, errors, openRouter } = setup(async () => ["fake/alpha", "~recursive/flint-latest"].map(model));
  assert.equal((await openRouter(LOCAL_OWNER)).starterBot, null);
  assert.deepEqual(bots.list(LOCAL_OWNER), []);
  assert.equal(errors.length, 1);
});

test("a failure in Milo's own bookkeeping never fails the provider add", async () => {
  const { db, bots, vault, errors, openRouter } = setup();
  db.exec("DROP TABLE starter_bot_offered");
  const added = await openRouter(LOCAL_OWNER);

  assert.equal(added.starterBot, null);
  assert.deepEqual(vault.list(LOCAL_OWNER).map((p) => p.name), ["or"], "the provider was saved");
  assert.deepEqual(bots.list(LOCAL_OWNER), []);
  assert.equal(errors.length, 1);
});

test("a model lookup that stalls is given up on, the provider is kept, and the next provider tries again", async () => {
  let stall = true;
  const { bots, vault, errors, openRouter } = setup(
    (signal) =>
      stall
        ? new Promise<ModelInfo[]>((_, reject) => {
            // AbortSignal.timeout's timer does not keep the process alive, and Node 22 would exit with this promise pending.
            const keepAlive = setInterval(() => {}, 1000);
            signal?.addEventListener("abort", () => {
              clearInterval(keepAlive);
              reject(signal.reason);
            });
          })
        : Promise.resolve(OPENROUTER),
    30,
  );
  const first = await openRouter(LOCAL_OWNER, "first");
  assert.equal(first.starterBot, null);
  assert.deepEqual(vault.list(LOCAL_OWNER).map((p) => p.name), ["first"]);
  assert.equal(errors.length, 1);

  stall = false;
  assert.equal((await openRouter(LOCAL_OWNER, "second")).starterBot, "Milo");
  assert.equal(bots.list(LOCAL_OWNER).length, 1);
});

test("two adds at once where only the second can find a model still end up with Milo", async () => {
  let call = 0;
  const { bots, openRouter } = setup(async () => (call++ === 0 ? ["fake/alpha"].map(model) : OPENROUTER));
  const [a, b] = await Promise.all([openRouter(LOCAL_OWNER, "a"), openRouter(LOCAL_OWNER, "b")]);

  assert.deepEqual([a.starterBot, b.starterBot].filter((name) => name !== null), ["Milo"]);
  assert.equal(bots.list(LOCAL_OWNER).length, 1);
});

test("an owner who makes a bot while the model lookup runs gets no Milo, now or later", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { bots, vault, openRouter, add } = setup(async () => (await gate, OPENROUTER));
  const pending = openRouter(LOCAL_OWNER, "first");
  const provider = vault.add(LOCAL_OWNER, { name: "other", kind: "claude_cli" });
  const mine = bots.create(LOCAL_OWNER, { name: "Mine", instructions: "x", selection: { providerId: provider.id, model: "sonnet" }, tools: [] });
  release();

  assert.equal((await pending).starterBot, null);
  assert.deepEqual(bots.list(LOCAL_OWNER).map((b) => b.name), ["Mine"]);
  bots.remove(LOCAL_OWNER, mine.id);
  assert.equal((await add(LOCAL_OWNER, { name: "again", kind: "claude_cli" })).starterBot, null);
  assert.deepEqual(bots.list(LOCAL_OWNER), []);
});

test("when two providers are added at once and both can give Milo a model, the one saved first gets him", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let call = 0;
  const { bots, openRouter } = setup(async () => {
    if (call++ === 0) await gate; // the first lookup is the slow one
    return OPENROUTER;
  });
  const both = Promise.all([openRouter(LOCAL_OWNER, "first"), openRouter(LOCAL_OWNER, "second")]);
  await new Promise((r) => setTimeout(r, 50)); // the second add's lookup has long finished when the first one's does
  release();
  const [first] = await both;

  assert.deepEqual(bots.list(LOCAL_OWNER).map((b) => b.selection.providerId), [first.id]);
});

test("a logger that throws, or a bot that cannot be created, never fails the add and leaves no mark behind", async () => {
  const { db, bots, vault, providers } = setup();
  const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const marks = () => (db.prepare("SELECT count(*) AS n FROM starter_bot_offered").get() as { n: number }).n;
  const loud = (): never => {
    throw new Error("it broke");
  };

  const lookupFails = createStarter({ db, bots, providers: { listModels: async () => Promise.reject(new Error("down")) }, onError: loud });
  assert.equal(await lookupFails.offer(LOCAL_OWNER, provider), null);

  const createFails = createStarter({
    db,
    bots: { list: bots.list, create: loud },
    providers: { listModels: async () => ["sonnet"].map(model) },
    onError: loud,
  });
  assert.equal(await createFails.offer(LOCAL_OWNER, provider), null);
  assert.equal(marks(), 0, "nothing was marked, so the next provider added tries again");
  assert.equal((await createStarter({ db, bots, providers: { listModels: async () => ["sonnet"].map(model) } }).offer(LOCAL_OWNER, provider))?.name, "Milo");
  assert.equal(marks(), 1);
});

test("starterModel takes the first preferred model that is listed, and never the first model in the list", () => {
  assert.equal(starterModel("openrouter", OPENROUTER), "z-ai/glm-5.3-flash");
  assert.equal(starterModel("openrouter", OPENROUTER.slice(3)), "google/gemma-4-31b-it");
  assert.equal(starterModel("openrouter", OPENROUTER.slice(0, 2)), undefined);
  assert.equal(starterModel("claude_cli", ["opus", "sonnet", "haiku"].map(model)), "sonnet");
  assert.equal(starterModel("codex_cli", ["gpt-6.2-sol", "gpt-6.2-astra"].map(model)), "gpt-6.2-sol");
  assert.equal(starterModel("codex_cli", [{ ...model("codex-auto-review"), listed: false }, model("gpt-6.2-sol")]), "gpt-6.2-sol", "a model Codex hides is not Milo's");
  assert.equal(starterModel("codex_cli", []), undefined);
});
