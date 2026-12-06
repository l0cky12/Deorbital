import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { createProviders } from "../src/providers/providers.ts";
import { Exhausted, failoverAware, movesOn, Unauthorized, waitFromHeaders } from "../src/providers/retry.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const BOB = "bob" as OwnerId;
const NOW = Date.parse("2026-12-01T12:00:00Z");

let tmp: string;
beforeEach(() => void (tmp = mkdtempSync(join(tmpdir(), "deorbital-retry-"))));
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

type Reply = { status: number; headers?: Record<string, string>; content?: string };
type Seen = { model: string; body: string };

/** A stand-in for OpenRouter's `fetch`. `reply` sees each call's model and 1-based attempt number. */
function stub(reply: (model: string, attempt: number) => Reply) {
  const seen: Seen[] = [];
  const fetchStub = (async (_url: unknown, init?: RequestInit) => {
    const body = String(init?.body);
    const model = JSON.parse(body).model as string;
    seen.push({ model, body });
    const r = reply(model, seen.filter((s) => s.model === model).length);
    const json = r.status === 200 ? { choices: [{ message: { content: r.content ?? `reply from ${model}` } }] } : { error: { message: `stub ${r.status}` } };
    return new Response(JSON.stringify(json), { status: r.status, headers: r.headers });
  }) as typeof fetch;
  return { fetch: fetchStub, seen };
}

/** A stand-in CLI that prints `stdout`, writes `stderr` and exits with `code`. */
function fakeCli(name: string, { stdout = "", stderr = "", code = 0 }: { stdout?: string; stderr?: string; code?: number }): string {
  const path = join(tmp, name);
  writeFileSync(path, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exit(${code});\n`);
  chmodSync(path, 0o755);
  return path;
}

type AlertRow = { kind: string; botId: string; subjectId: string; message: string; detail: unknown };

/** The owner's alert rows, oldest first, as providers recorded them. */
function alertRows(db: DatabaseSync, owner: OwnerId): AlertRow[] {
  const rows = db
    .prepare("SELECT kind, bot_id AS botId, subject_id AS subjectId, message, detail FROM alerts WHERE owner_id = ? ORDER BY id")
    .all(owner) as (AlertRow & { detail: string | null })[];
  return rows.map((r) => ({ ...r, detail: r.detail === null ? null : JSON.parse(r.detail) }));
}

let dbCount = 0;
function setup(replies: Parameters<typeof stub>[0] = () => ({ status: 200 }), cli: { claudeCommand?: string } = {}) {
  const db = openDb(join(tmp, `app-${dbCount++}.db`));
  db.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const waits: number[] = [];
  const openrouter = stub(replies);
  const providers = createProviders(db, vault, {
    openRouter: { fetch: openrouter.fetch },
    retry: { sleep: async (ms) => void waits.push(ms), now: () => NOW },
    ...cli,
  });
  const primary = vault.add(LOCAL_OWNER, { name: "primary", kind: "openrouter", apiKey: "sk-primary" });
  const backup = vault.add(LOCAL_OWNER, { name: "backup", kind: "openrouter", apiKey: "sk-backup" });
  const claude = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const alerts = () => alertRows(db, LOCAL_OWNER);
  return { db, vault, providers, primary, backup, claude, waits, seen: openrouter.seen, alerts };
}

const headers = (h: Record<string, string>) => new Headers(h);

test("waitFromHeaders: Retry-After as seconds or a date, and the x-ratelimit-reset variants", () => {
  assert.equal(waitFromHeaders(headers({ "retry-after": "2" }), NOW), 2000);
  assert.equal(waitFromHeaders(headers({ "retry-after": "1.5" }), NOW), 1500);
  assert.equal(waitFromHeaders(headers({ "retry-after": new Date(NOW + 7000).toUTCString() }), NOW), 7000);
  assert.equal(waitFromHeaders(headers({ "retry-after": new Date(NOW - 7000).toUTCString() }), NOW), 0);

  assert.equal(waitFromHeaders(headers({ "x-ratelimit-reset": String(NOW + 4000) }), NOW), 4000, "epoch milliseconds");
  assert.equal(waitFromHeaders(headers({ "x-ratelimit-reset": String((NOW + 4000) / 1000) }), NOW), 4000, "epoch seconds");
  assert.equal(waitFromHeaders(headers({ "x-ratelimit-reset": "12" }), NOW), 12_000, "seconds from now");
  assert.equal(waitFromHeaders(headers({ "x-ratelimit-reset-requests": "1m30s" }), NOW), 90_000);
  assert.equal(waitFromHeaders(headers({ "x-ratelimit-reset-tokens": "250ms" }), NOW), 250);

  assert.equal(waitFromHeaders(headers({ "x-ratelimit-reset-requests": "1s", "x-ratelimit-reset-tokens": "6m0s" }), NOW), 360_000, "the longest limit wins");
  assert.equal(waitFromHeaders(headers({ "retry-after": "3", "x-ratelimit-reset": "99" }), NOW), 3000, "Retry-After wins");
  assert.equal(waitFromHeaders(headers({ "retry-after": "soon", "x-ratelimit-reset": "5" }), NOW), 5000, "unusable Retry-After falls through");
  assert.equal(waitFromHeaders(headers({ "retry-after": "soon", "x-ratelimit-reset": "later" }), NOW), undefined);
  assert.equal(waitFromHeaders(headers({ "x-ratelimit-remaining": "0" }), NOW), undefined);
});

test("a 429 with Retry-After is retried after exactly that wait, with the same request", async () => {
  const p = setup((_m, attempt) => (attempt === 1 ? { status: 429, headers: { "retry-after": "2" } } : { status: 200 }));
  const out = await p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "m" }, { prompt: "hi" }, { botId: "test-bot" });

  assert.equal(out.text, "reply from m");
  assert.deepEqual(p.waits, [2000]);
  assert.equal(p.seen.length, 2);
  assert.equal(p.seen[0]!.body, p.seen[1]!.body);
  assert.deepEqual(p.alerts(), [], "a retry that works is not a failure");
});

test("a 429 with x-ratelimit-reset waits until the reset", async () => {
  const p = setup((_m, attempt) => (attempt === 1 ? { status: 429, headers: { "x-ratelimit-reset": String(NOW + 4500) } } : { status: 200 }));
  await p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "m" }, { prompt: "hi" }, { botId: "test-bot" });
  assert.deepEqual(p.waits, [4500]);
});

test("without headers it backs off 1s, 2s, 4s, then gives up as Exhausted", async () => {
  const p = setup(() => ({ status: 503 }));
  const err = await p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "m" }, { prompt: "hi" }, { botId: "test-bot" }).catch((e: unknown) => e);

  assert.ok(err instanceof Exhausted);
  assert.match(err.message, /still answering 503 after 3 retries/);
  assert.deepEqual(p.waits, [1000, 2000, 4000]);
  assert.equal(p.seen.length, 4);
});

test("a wait longer than the limit is not held: the provider is exhausted at once", async () => {
  const p = setup(() => ({ status: 429, headers: { "retry-after": "3600" } }));
  const err = await p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "m" }, { prompt: "hi" }, { botId: "test-bot" }).catch((e: unknown) => e);

  assert.ok(err instanceof Exhausted);
  assert.equal(err.retryAfterMs, 3_600_000);
  assert.match(err.message, /asked for a 3600s wait/);
  assert.deepEqual(p.waits, []);
  assert.equal(p.seen.length, 1);
});

test("other failures are not retried, and do not use the fallback", async () => {
  const p = setup((model) => (model === "m" ? { status: 400 } : { status: 200 }));
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "other" });

  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "m" }, { prompt: "hi" }, { botId: "test-bot" }), /400.*stub 400/);
  assert.equal(p.seen.length, 1);
  assert.deepEqual(p.waits, []);
  assert.equal(p.alerts().length, 1);
});

test("cancelling a request while it waits to retry stops the wait", async () => {
  const db = openDb(join(tmp, "abort.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const stubbed = stub(() => ({ status: 429, headers: { "retry-after": "20" } }));
  const providers = createProviders(db, vault, { openRouter: { fetch: stubbed.fetch } });
  const or = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "k" });

  const controller = new AbortController();
  const started = Date.now();
  const run = providers.run(LOCAL_OWNER, { providerId: or.id, model: "m" }, { prompt: "hi", signal: controller.signal }, { botId: "test-bot" });
  setTimeout(() => controller.abort(), 20);

  await assert.rejects(run, { name: "AbortError" });
  assert.ok(Date.now() - started < 2000, "it did not sit out the 20s wait");
  assert.equal(stubbed.seen.length, 1);
  assert.deepEqual(alertRows(db, LOCAL_OWNER), [], "a cancelled call did not fail");
});

test("fallback swap: an exhausted OpenRouter model is answered by the fallback, and the alert says so", async () => {
  const p = setup((model) => (model === "primary/m" ? { status: 429, headers: { "retry-after": "3600" } } : { status: 200 }));
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "backup/m" });

  const out = await p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "primary/m" }, { prompt: "hi" }, { botId: "test-bot" });

  assert.equal(out.text, "reply from backup/m");
  assert.deepEqual(p.seen.map((s) => s.model), ["primary/m", "backup/m"]);
  const [alert, ...rest] = p.alerts();
  assert.equal(rest.length, 0);
  assert.equal(alert!.kind, "provider_error");
  assert.equal(alert!.subjectId, p.primary.id);
  assert.equal(alert!.botId, "test-bot", "the alert names the bot the call ran for");
  assert.match(alert!.message, /asked for a 3600s wait/);
  assert.deepEqual(alert!.detail, { model: "primary/m", answeredBy: { providerId: p.backup.id, model: "backup/m" } });
});

test("fallback swap: a run limited to OpenRouter skips a CLI fallback, and an ordinary run still uses it", async () => {
  const claudeCommand = fakeCli("claude", { stdout: JSON.stringify({ type: "result", result: "reply from the CLI" }), code: 0 });
  const p = setup((model) => (model === "primary/m" ? { status: 429, headers: { "retry-after": "3600" } } : { status: 200 }), { claudeCommand });
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" });
  const on = { providerId: p.primary.id, model: "primary/m" };

  assert.equal((await p.providers.run(LOCAL_OWNER, on, { prompt: "hi" }, { botId: "test-bot" })).text, "reply from the CLI");
  const limited = await p.providers.run(LOCAL_OWNER, on, { prompt: "hi" }, { botId: "test-bot", openRouterOnly: true }).catch((e: unknown) => e);
  assert.ok(limited instanceof Exhausted, "the primary's own failure comes back, with no CLI run");

  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "backup/m" });
  assert.equal((await p.providers.run(LOCAL_OWNER, on, { prompt: "hi" }, { botId: "test-bot", openRouterOnly: true })).text, "reply from backup/m", "an OpenRouter fallback is still used");
});

const EXHAUSTED = { status: 429, headers: { "retry-after": "3600" } };
/** Everything runs out of retries, except the models named. */
const exhaustedExcept = (...ok: string[]) => (model: string): Reply => (ok.includes(model) ? { status: 200 } : EXHAUSTED);

test("backup: an exhausted model is answered by the bot's backup before the global fallback, with one alert naming it", async () => {
  const p = setup(exhaustedExcept("bot-backup/m", "global/m"));
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "global/m" });
  const backup = { providerId: p.backup.id, model: "bot-backup/m" };

  const out = await p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "primary/m" }, { prompt: "hi" }, { botId: "test-bot", backup });

  assert.equal(out.text, "reply from bot-backup/m");
  assert.deepEqual(p.seen.map((s) => s.model), ["primary/m", "bot-backup/m"]);
  const [alert, ...rest] = p.alerts();
  assert.equal(rest.length, 0);
  assert.equal(alert!.subjectId, p.primary.id);
  assert.deepEqual(alert!.detail, { model: "primary/m", answeredBy: backup, via: "backup" });
});

test("backup: a bot with no backup uses the global fallback exactly as before", async () => {
  for (const at of [{ botId: "test-bot" }, { botId: "test-bot", backup: null }]) {
    const p = setup(exhaustedExcept("global/m"));
    p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "global/m" });

    const out = await p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "primary/m" }, { prompt: "hi" }, at);

    assert.equal(out.text, "reply from global/m");
    assert.deepEqual(p.alerts().map((a) => a.detail), [{ model: "primary/m", answeredBy: { providerId: p.backup.id, model: "global/m" } }]);
  }
});

test("backup: a backup that also runs out of retries moves on to the global fallback", async () => {
  const p = setup(exhaustedExcept("global/m"));
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "global/m" });
  const backup = { providerId: p.backup.id, model: "bot-backup/m" };

  const out = await p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "primary/m" }, { prompt: "hi" }, { botId: "test-bot", backup });

  assert.equal(out.text, "reply from global/m");
  assert.deepEqual(p.seen.map((s) => s.model), ["primary/m", "bot-backup/m", "global/m"]);
  assert.deepEqual(p.alerts().map((a) => [a.subjectId, (a.detail as { model: string }).model]), [[p.primary.id, "primary/m"], [p.backup.id, "bot-backup/m"]]);
  assert.deepEqual(p.alerts()[0]!.detail, { model: "primary/m", answeredBy: { providerId: p.backup.id, model: "global/m" } }, "no 'via': the global fallback answered");
});

test("backup: with every model out of retries, the caller gets the last error and each model has an alert", async () => {
  const p = setup(exhaustedExcept());
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "global/m" });
  const backup = { providerId: p.backup.id, model: "bot-backup/m" };

  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "primary/m" }, { prompt: "hi" }, { botId: "test-bot", backup }), Exhausted);

  assert.deepEqual(p.alerts().map((a) => (a.detail as { model: string }).model), ["primary/m", "bot-backup/m", "global/m"]);
  assert.equal((p.alerts()[0]!.detail as { fallbackFailed: boolean }).fallbackFailed, true);
});

test("backup: a bad request on the model does not move on to the backup or the fallback", async () => {
  const p = setup((model) => (model === "primary/m" ? { status: 400 } : { status: 200 }));
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "global/m" });
  const backup = { providerId: p.backup.id, model: "bot-backup/m" };

  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "primary/m" }, { prompt: "hi" }, { botId: "test-bot", backup }), /400/);

  assert.deepEqual(p.seen.map((s) => s.model), ["primary/m"]);
  assert.equal(p.alerts().length, 1);
});

test("backup: a refused key (401 or 403) is answered by the bot's backup, and by the fallback when the backup is refused too", async () => {
  for (const status of [401, 403]) {
    const p = setup((model) => (model === "primary/m" || model === "bot-backup/m" ? { status } : { status: 200 }));
    p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "global/m" });
    const backup = { providerId: p.backup.id, model: "bot-backup/m" };
    const on = { providerId: p.primary.id, model: "primary/m" };

    const out = await p.providers.run(LOCAL_OWNER, on, { prompt: "hi" }, { botId: "test-bot", backup });
    assert.equal(out.text, "reply from global/m", `${status}`);
    assert.deepEqual(p.seen.map((s) => s.model), ["primary/m", "bot-backup/m", "global/m"]);
    assert.equal(p.waits.length, 0, "a refused key is not retried");

    const lone = setup((model) => (model === "primary/m" ? { status } : { status: 200 }));
    const err = await lone.providers.run(LOCAL_OWNER, { providerId: lone.primary.id, model: "primary/m" }, { prompt: "hi" }, { botId: "test-bot" }).catch((e: unknown) => e);
    assert.ok(err instanceof Unauthorized, "with nothing to move on to, the caller gets the refusal");
  }
});

test("backup: a backup that fails with a bad request stops the chain, and the global fallback is not tried", async () => {
  const p = setup((model) => (model === "primary/m" ? EXHAUSTED : model === "bot-backup/m" ? { status: 400 } : { status: 200 }));
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "global/m" });
  const backup = { providerId: p.backup.id, model: "bot-backup/m" };

  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "primary/m" }, { prompt: "hi" }, { botId: "test-bot", backup }), /400/);

  assert.deepEqual(p.seen.map((s) => s.model), ["primary/m", "bot-backup/m"]);
});

test("backup: a run limited to OpenRouter skips a CLI backup, and an ordinary run uses it", async () => {
  const claudeCommand = fakeCli("claude", { stdout: JSON.stringify({ type: "result", result: "reply from the CLI" }), code: 0 });
  const p = setup(exhaustedExcept("global/m"), { claudeCommand });
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "global/m" });
  const on = { providerId: p.primary.id, model: "primary/m" };
  const backup = { providerId: p.claude.id, model: "sonnet" };

  assert.equal((await p.providers.run(LOCAL_OWNER, on, { prompt: "hi" }, { botId: "test-bot", backup })).text, "reply from the CLI");
  const limited = await p.providers.run(LOCAL_OWNER, on, { prompt: "hi" }, { botId: "test-bot", backup, openRouterOnly: true });
  assert.equal(limited.text, "reply from global/m", "the CLI backup was skipped and the OpenRouter fallback answered");

  p.providers.setFallback(LOCAL_OWNER, null);
  const none = await p.providers.run(LOCAL_OWNER, on, { prompt: "hi" }, { botId: "test-bot", backup, openRouterOnly: true }).catch((e: unknown) => e);
  assert.ok(none instanceof Exhausted, "with only a CLI backup, the primary's own failure comes back");
});

test("backup: an OpenRouter backup is used by a run limited to OpenRouter", async () => {
  const p = setup(exhaustedExcept("bot-backup/m"));
  const backup = { providerId: p.backup.id, model: "bot-backup/m" };

  const out = await p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "primary/m" }, { prompt: "hi" }, { botId: "test-bot", backup, openRouterOnly: true });
  assert.equal(out.text, "reply from bot-backup/m");
});

test("backup: a backup that names the failed model, or the global fallback, is not tried twice", async () => {
  const p = setup(exhaustedExcept());
  const on = { providerId: p.primary.id, model: "m" };

  await assert.rejects(p.providers.run(LOCAL_OWNER, on, { prompt: "hi" }, { botId: "test-bot", backup: on }), Exhausted);
  assert.equal(p.seen.length, 1);

  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "other" });
  await assert.rejects(p.providers.run(LOCAL_OWNER, on, { prompt: "hi" }, { botId: "test-bot", backup: { providerId: p.backup.id, model: "other" } }), Exhausted);
  assert.deepEqual(p.seen.slice(1).map((s) => s.model), ["m", "other"]);
});

test("fallback swap: a CLI that says its key or login is refused hands over to the fallback", async () => {
  const refusals = ["Invalid API key · Please run /login", "Not logged in", "ERROR: 401 Unauthorized: Incorrect API key provided", "authentication_error"];
  for (const result of refusals) {
    const claudeCommand = fakeCli("claude", { stdout: JSON.stringify({ type: "result", is_error: true, result }), code: 0 });
    const p = setup(() => ({ status: 200 }), { claudeCommand });
    p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "backup/m" });
    const out = await p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" }, { prompt: "hi" }, { botId: "test-bot" });
    assert.equal(out.text, "reply from backup/m", result);
  }
});

test("fallback swap: a CLI that reports its usage limit hands over to the fallback", async () => {
  const claudeCommand = fakeCli("claude", { stdout: JSON.stringify({ type: "result", is_error: true, result: "Claude AI usage limit reached" }), code: 0 });
  const p = setup(() => ({ status: 200 }), { claudeCommand });
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "backup/m" });

  const out = await p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" }, { prompt: "hi" }, { botId: "test-bot" });

  assert.equal(out.text, "reply from backup/m");
  assert.equal(p.alerts()[0]!.subjectId, p.claude.id);
  assert.match(p.alerts()[0]!.message, /usage limit reached/);
});

test("openRouterOnly keeps a CLI call's own fallback, since the CLI already ignores the tool set", async () => {
  const claudeCommand = fakeCli("claude", { stdout: JSON.stringify({ type: "result", is_error: true, result: "Claude AI usage limit reached" }), code: 0 });
  const p = setup(() => ({ status: 200 }), { claudeCommand });
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.claude.id, model: "opus" });

  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" }, { prompt: "hi" }, { botId: "test-bot", openRouterOnly: true }), /usage limit/);
  assert.deepEqual(p.alerts().map((a) => (a.detail as { model: string }).model), ["sonnet", "opus"], "the fallback was tried");
});

test("a CLI failure that is neither a limit nor a refused key is not swapped", async () => {
  const claudeCommand = fakeCli("claude", { stderr: "unknown option --nope", code: 1 });
  const p = setup(() => ({ status: 200 }), { claudeCommand });
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "backup/m" });

  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" }, { prompt: "hi" }, { botId: "test-bot" }), /unknown option/);
  assert.equal(p.seen.length, 0);
});

test("no fallback set: the exhausted error reaches the caller and one alert is recorded", async () => {
  const p = setup(() => ({ status: 429, headers: { "retry-after": "3600" } }));
  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "m" }, { prompt: "hi" }, { botId: "test-bot" }), Exhausted);

  assert.equal(p.alerts().length, 1);
  assert.deepEqual(p.alerts()[0]!.detail, { model: "m" });
});

test("the fallback also failing: the caller gets the fallback's error, and each provider has an alert", async () => {
  const p = setup(() => ({ status: 429, headers: { "retry-after": "3600" } }));
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "backup/m" });

  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "primary/m" }, { prompt: "hi" }, { botId: "test-bot" }), Exhausted);

  assert.deepEqual(p.alerts().map((a) => a.subjectId), [p.primary.id, p.backup.id]);
  assert.equal((p.alerts()[0]!.detail as { fallbackFailed: boolean }).fallbackFailed, true);
});

test("a fallback that names the very model that failed is not tried again", async () => {
  const p = setup(() => ({ status: 429, headers: { "retry-after": "3600" } }));
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.primary.id, model: "m" });

  await assert.rejects(p.providers.run(LOCAL_OWNER, { providerId: p.primary.id, model: "m" }, { prompt: "hi" }, { botId: "test-bot" }), Exhausted);
  assert.equal(p.seen.length, 1);
});

test("the fallback is per owner, lives in the vault's terms, and clears with its provider", () => {
  const p = setup();
  assert.equal(p.providers.getFallback(LOCAL_OWNER), undefined);

  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: " backup/m " });
  assert.deepEqual(p.providers.getFallback(LOCAL_OWNER), { providerId: p.backup.id, model: "backup/m" });
  p.providers.setFallback(LOCAL_OWNER, { providerId: p.claude.id, model: "sonnet" });
  assert.deepEqual(p.providers.getFallback(LOCAL_OWNER), { providerId: p.claude.id, model: "sonnet" });
  assert.equal(p.providers.getFallback(BOB), undefined);

  const bobs = p.vault.add(BOB, { name: "bobs", kind: "claude_cli" });
  assert.throws(() => p.providers.setFallback(LOCAL_OWNER, { providerId: bobs.id, model: "x" }), /not in your vault/);
  assert.throws(() => p.providers.setFallback(LOCAL_OWNER, { providerId: p.claude.id, model: "  " }), /needs a model/);

  assert.equal(p.vault.remove(LOCAL_OWNER, p.claude.id), true);
  assert.equal(p.providers.getFallback(LOCAL_OWNER), undefined);

  p.providers.setFallback(LOCAL_OWNER, { providerId: p.backup.id, model: "backup/m" });
  p.providers.setFallback(LOCAL_OWNER, null);
  assert.equal(p.providers.getFallback(LOCAL_OWNER), undefined);
});

test("a CLI that says the account has no money left hands over to the fallback, and a model with 402 in its name does not", async () => {
  const fails = (message: string) => failoverAware({ listModels: async () => [], run: async () => { throw new Error(message); } }).run({ model: "m", prompt: "p" }).catch((e: unknown) => e);
  for (const message of ["API error (status 402 Payment Required): usage balance exhausted", "insufficient credit", "Insufficient balance on this account", "402 Payment Required"]) {
    assert.equal(movesOn(await fails(message)), true, message);
  }
  for (const message of ["Unknown model: build-402", "file 4020.txt not found", "exit code 402"]) {
    assert.equal(movesOn(await fails(message)), false, message);
  }
});
