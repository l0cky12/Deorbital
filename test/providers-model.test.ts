import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createProviders } from "../src/providers/providers.ts";
import { Exhausted, retryingFetch, Unauthorized } from "../src/providers/retry.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { eachCase, type Rng } from "./fixtures/seeded.ts";

// Random retry policies, provider answers and fallback chains, checked against the rules in the headers of
// src/providers/retry.ts and src/providers/fallback.ts. Seeds come from test/fixtures/seeded.ts.

const NOW = Date.parse("2026-12-01T12:00:00Z");
const RETRYABLE = [429, 502, 503, 504];
const OTHER = [200, 201, 400, 401, 404, 500];

type Reply = { status: number; headers: Record<string, string>; askedMs: number | undefined; rawAsk: boolean };

/** A provider answer. `askedMs` is the wait its headers ask for, worked out here from the rule, not from the code. */
function randomReply(r: Rng): Reply {
  const status = r.chance(0.8) ? r.pick(RETRYABLE) : r.pick(OTHER);
  switch (r.int(7)) {
    case 0: {
      const n = r.between(0, 90);
      return { status, headers: { "retry-after": String(n) }, askedMs: n * 1000, rawAsk: true };
    }
    case 1: {
      const n = r.between(0, 90);
      return { status, headers: { "retry-after": new Date(NOW + n * 1000).toUTCString() }, askedMs: n * 1000, rawAsk: true };
    }
    case 2: {
      const n = r.between(1, 90);
      return { status, headers: { "retry-after": "soon", "x-ratelimit-reset": String(n) }, askedMs: n * 1000, rawAsk: false };
    }
    case 3: {
      const [m, s] = [r.between(0, 2), r.between(0, 59)];
      return { status, headers: { "x-ratelimit-reset-requests": `${m}m${s}s` }, askedMs: (m * 60 + s) * 1000, rawAsk: false };
    }
    default:
      return { status, headers: {}, askedMs: undefined, rawAsk: false };
  }
}

test("retries stop at the policy's cap, waits never pass the wait cap, Retry-After is honored, and Exhausted says what was tried", async () => {
  await eachCase(300, async (r) => {
    const policy = { maxRetries: r.between(0, 5), baseDelayMs: r.between(1, 3000), maxWaitMs: r.between(1000, 60_000) };
    const replies = Array.from({ length: 8 }, () => randomReply(r));
    let calls = 0;
    const waits: number[] = [];
    const base = (async () => {
      const reply = replies[Math.min(calls++, replies.length - 1)]!;
      return new Response("{}", { status: reply.status, headers: reply.headers });
    }) as typeof fetch;
    const fetcher = retryingFetch(base, { ...policy, sleep: async (ms) => void waits.push(ms), now: () => NOW });

    let retries = 0;
    let expectedWaits: number[] = [];
    let expected: { exhausted: true; message: RegExp; retryAfterMs: number | undefined } | { exhausted: false; status: number };
    for (;;) {
      const reply = replies[Math.min(retries, replies.length - 1)]!;
      if (!RETRYABLE.includes(reply.status)) {
        expected = { exhausted: false, status: reply.status };
        break;
      }
      const wait = reply.askedMs ?? policy.baseDelayMs * 2 ** retries;
      if (wait > policy.maxWaitMs) {
        expected = { exhausted: true, message: new RegExp(`answered ${reply.status} and asked for a`), retryAfterMs: reply.askedMs };
        break;
      }
      if (retries >= policy.maxRetries) {
        expected = { exhausted: true, message: new RegExp(`still answering ${reply.status} after ${policy.maxRetries} retries`), retryAfterMs: reply.askedMs };
        break;
      }
      expectedWaits.push(wait);
      retries++;
    }

    const outcome = await fetcher("https://provider.test/v1", {}).then(
      (res) => res,
      (err: unknown) => err,
    );

    assert.ok(calls <= policy.maxRetries + 1, `${calls} requests with ${policy.maxRetries} retries allowed`);
    assert.ok(waits.every((w) => w <= policy.maxWaitMs), `a wait passed the cap: ${waits} > ${policy.maxWaitMs}`);
    assert.deepEqual(waits, expectedWaits, "the waits are the provider's ask, or the base delay doubled each retry");
    assert.equal(calls, expectedWaits.length + 1);
    for (const [i, w] of waits.entries()) {
      const reply = replies[i]!;
      if (reply.rawAsk) assert.equal(w, reply.askedMs, "Retry-After is honored exactly");
    }
    if (expected.exhausted) {
      assert.ok(outcome instanceof Exhausted, "retries ran out without Exhausted");
      assert.match(outcome.message, expected.message);
      assert.equal(outcome.retryAfterMs, expected.retryAfterMs);
    } else {
      assert.ok(outcome instanceof Response);
      assert.equal(outcome.status, expected.status, "an answer that is not retryable goes back untouched");
    }
  });
});

const tmp = mkdtempSync(join(tmpdir(), "deorbital-providers-model-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

type Behavior = "ok" | "exhausted" | "unauthorized" | "broken";
const STATUS: Record<Exclude<Behavior, "ok">, number> = { exhausted: 429, unauthorized: 401, broken: 400 };

test("a bot's backup is tried before the owner's fallback, each model once, and only an exhausted or unauthorized provider moves the chain on", async () => {
  const db = openDb(":memory:");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const provider = vault.add(LOCAL_OWNER, { name: "p", kind: "openrouter", apiKey: "sk-test" });
  const behaviors = new Map<string, Behavior>();
  const asked: string[] = [];
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    const model = (JSON.parse(String(init?.body)) as { model: string }).model;
    asked.push(model);
    const behavior = behaviors.get(model)!;
    if (behavior === "ok") return new Response(JSON.stringify({ choices: [{ message: { content: `from ${model}` } }] }), { status: 200 });
    return new Response(JSON.stringify({ error: { message: `stub ${model}` } }), { status: STATUS[behavior] });
  }) as typeof fetch;
  const providers = createProviders(db, vault, { openRouter: { fetch: fetcher }, retry: { maxRetries: 0, sleep: async () => {}, now: () => NOW } });

  try {
    await eachCase(150, async (r) => {
      behaviors.clear();
      asked.length = 0;
      const models = ["m0", "m1", "m2"];
      for (const m of models) behaviors.set(m, r.pick<Behavior>(["ok", "exhausted", "exhausted", "unauthorized", "unauthorized", "broken"]));
      const backup = r.chance(0.7) ? r.pick(models) : null;
      const fallback = r.chance(0.7) ? r.pick(models) : null;
      providers.setFallback(LOCAL_OWNER, fallback === null ? null : { providerId: provider.id, model: fallback });

      const chain: string[] = ["m0"];
      for (const next of [backup, fallback]) if (next !== null && !chain.includes(next)) chain.push(next);
      const expectedAsked: string[] = [];
      let answer: string | undefined;
      let last: Behavior = "ok";
      for (const m of chain) {
        expectedAsked.push(m);
        last = behaviors.get(m)!;
        if (last === "ok") {
          answer = `from ${m}`;
          break;
        }
        if (last === "broken") break;
      }

      const out = await providers
        .run(LOCAL_OWNER, { providerId: provider.id, model: "m0" }, { prompt: "hi" }, { botId: "bot", backup: backup === null ? null : { providerId: provider.id, model: backup } })
        .then(
          (res) => res,
          (err: unknown) => err,
        );

      assert.deepEqual(asked, expectedAsked, `chain for backup=${backup} fallback=${fallback}`);
      if (backup !== null && fallback !== null && backup !== fallback && backup !== "m0" && fallback !== "m0" && asked.includes(backup) && asked.includes(fallback)) {
        assert.ok(asked.indexOf(backup) < asked.indexOf(fallback), "the backup is tried before the fallback");
      }
      assert.equal(new Set(asked).size, asked.length, "no model is asked twice for one call");
      if (answer !== undefined) assert.equal((out as { text: string }).text, answer);
      else {
        assert.ok(out instanceof Error, "the chain failed");
        assert.equal(out instanceof Exhausted, last === "exhausted", "the error is the last model's");
        assert.equal(out instanceof Unauthorized, last === "unauthorized", "the error is the last model's");
      }
    });
  } finally {
    db.close();
  }
});
