import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { recordAction } from "../activity/log.ts";
import type { BotId, Bots } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { inTransaction } from "../db/transaction.ts";
import type { Queue } from "../queue/queue.ts";
import { open, seal } from "../vault/crypto.ts";
import {
  eventPrompt,
  InvalidTrigger,
  matchesGithub,
  matchesWebhook,
  parseFilter,
  parseSource,
  TRIGGER_SOURCES,
  type GithubEvent,
  type TriggerFilter,
  type TriggerSource,
} from "./filter.ts";

export { InvalidTrigger } from "./filter.ts";

export type TriggerId = string & { readonly __brand: "TriggerId" };

/** What the latest signed event did. `run`: a job was queued. `filtered`: it did not match. `paused`: the trigger was off. `limited`: over the hourly limit, so dropped. */
export type TriggerResult = "run" | "filtered" | "paused" | "limited";

export type Trigger = {
  id: TriggerId;
  botId: BotId;
  name: string;
  /** What the bot is told when an event matches. */
  prompt: string;
  enabled: boolean;
  maxRunsPerHour: number;
  lastEventAt: string | null;
  lastResult: TriggerResult | null;
  createdAt: string;
} & TriggerFilter;

export type NewTrigger = {
  botId: BotId;
  name: string;
  /** `webhook` or `github`. */
  source: string;
  prompt: string;
  /** Its shape depends on `source`: see `parseFilter`. Omitted, every event of the source matches. */
  filter?: unknown;
  maxRunsPerHour?: number;
};

/**
 * A call whose signature the caller has already checked. A GitHub call carries its delivery id and its raw body, and
 * neither may have been seen before: GitHub signs the body alone, so the id is only as good as the header it came in.
 */
export type SignedEvent = { source: "github"; deliveryId: string; rawBody: Buffer; event: GithubEvent } | { source: "webhook"; body: string };

/** What `receive` did with an event. `duplicate`: a delivery id or a body seen before, so nothing happened. */
export type Receipt = TriggerResult | "duplicate";

export const DEFAULT_MAX_RUNS_PER_HOUR = 20;
const MAX_NAME = 100;
/** The owner's prompt. The run's message also carries the event summary, and a message is at most `MAX_MESSAGE_CHARS`. */
const MAX_PROMPT = 2_000;
const HOUR_MS = 3_600_000;

type Row = {
  id: string;
  owner_id: string;
  bot_id: string;
  name: string;
  source: string;
  secret: Uint8Array;
  filter: string;
  prompt: string;
  enabled: number;
  max_runs_per_hour: number;
  last_event_at: string | null;
  last_result: TriggerResult | null;
  created_at: string;
};

const toTrigger = (r: Row): Trigger => {
  const source = parseSource(r.source);
  if (!source) throw new Error(`trigger ${r.id} has unknown source "${r.source}"`);
  return {
    id: r.id as TriggerId,
    botId: r.bot_id as BotId,
    name: r.name,
    prompt: r.prompt,
    enabled: r.enabled === 1,
    maxRunsPerHour: r.max_runs_per_hour,
    lastEventAt: r.last_event_at,
    lastResult: r.last_result,
    createdAt: r.created_at,
    ...parseFilter(source, JSON.parse(r.filter)),
  };
};

/** Binds a sealed secret to its owner and trigger, so it cannot be moved to another row. */
const bind = (owner: string, id: string) => `trigger:${owner}:${id}`;

/**
 * Event triggers. A trigger is a URL, a secret, a filter and a prompt for one bot. An outside service calls the URL
 * (the web layer checks the call's signature), and `receive` decides what the event does. The model runs only for an
 * event that matches, so everything else costs nothing.
 *
 * - An event is one of: not new (a GitHub delivery id or body seen before), `paused`, `filtered`, `limited`, or `run`, in that
 *   order of checking. Each but `duplicate` is recorded, with its delivery id and body hash, so a repeat is refused
 *   whatever the first one did, and a refused call changes nothing about the trigger. A GitHub trigger forgets nothing
 *   while it exists, because the signature has no timestamp, so an old signed body is as good as a new one. A webhook
 *   trigger keeps only the runs of the last hour, for the limit: the wake signature has its own timestamp and replay check.
 * - A run is a queued job with the source `trigger`, in a new chat named after the trigger, the way a schedule's run is.
 *   Every tool call in it waits for the owner, whatever the bot's rules say, because the event's text is somebody
 *   else's. A failed run shows in the bell as a failed job.
 * - At most `maxRunsPerHour` runs start from one trigger in any hour. A matching event over that is dropped and
 *   leaves an entry in the bot's activity log.
 * - The secret is sealed with the vault key. `create` returns it once and nothing else returns it, bar `credentials`,
 *   which only the signature check uses.
 */
export function createTriggers(db: DatabaseSync, deps: { key: Buffer; queue: Pick<Queue, "enqueue">; bots: Pick<Bots, "get">; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  const iso = (offsetMs = 0): string => new Date(now().getTime() + offsetMs).toISOString();
  const row = (owner: OwnerId, id: string): Row | undefined => db.prepare("SELECT * FROM triggers WHERE owner_id = ? AND id = ?").get(owner, id) as Row | undefined;

  const get = (owner: OwnerId, id: TriggerId): Trigger | undefined => {
    const r = row(owner, id);
    return r && toTrigger(r);
  };

  return {
    get,

    /** One bot's triggers, oldest first. */
    list(owner: OwnerId, botId: BotId): Trigger[] {
      const rows = db.prepare("SELECT * FROM triggers WHERE owner_id = ? AND bot_id = ? ORDER BY created_at, id").all(owner, botId) as Row[];
      return rows.map(toTrigger);
    },

    /**
     * Throws InvalidTrigger for a blank or oversized name or prompt, a filter that does not fit the source, an hourly
     * limit outside 1 to 1000, or a bot the owner does not have. Returns the new trigger and its
     * secret. The secret is not available again.
     */
    create(owner: OwnerId, input: NewTrigger): { trigger: Trigger; secret: string } {
      const name = input.name.trim();
      const prompt = input.prompt.trim();
      const maxRunsPerHour = input.maxRunsPerHour ?? DEFAULT_MAX_RUNS_PER_HOUR;
      if (name === "") throw new InvalidTrigger("give the trigger a name");
      if (name.length > MAX_NAME) throw new InvalidTrigger(`a name is at most ${MAX_NAME} characters`);
      const source = parseSource(input.source);
      if (!source) throw new InvalidTrigger(`the source is one of: ${TRIGGER_SOURCES.join(", ")}`);
      if (prompt === "") throw new InvalidTrigger("write what the bot should do when the event happens");
      if (prompt.length > MAX_PROMPT) throw new InvalidTrigger(`a prompt is at most ${MAX_PROMPT} characters`);
      if (!Number.isInteger(maxRunsPerHour) || maxRunsPerHour < 1 || maxRunsPerHour > 1000) throw new InvalidTrigger("runs per hour is a whole number from 1 to 1000");
      const parsed = parseFilter(source, input.filter);

      return inTransaction(db, () => {
        if (!deps.bots.get(owner, input.botId)) throw new InvalidTrigger("no such bot");
        const id = randomUUID();
        const secret = randomBytes(32).toString("hex");
        const r = db
          .prepare("INSERT INTO triggers (id, owner_id, bot_id, name, source, secret, filter, prompt, max_runs_per_hour) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *")
          .get(id, owner, input.botId, name, source, seal(deps.key, bind(owner, id), secret), JSON.stringify(parsed.filter), prompt, maxRunsPerHour) as Row;
        return { trigger: toTrigger(r), secret };
      });
    },

    /** Turn a trigger on or off. Undefined if the owner has no such trigger. */
    setEnabled(owner: OwnerId, id: TriggerId, enabled: boolean): Trigger | undefined {
      db.prepare("UPDATE triggers SET enabled = ? WHERE owner_id = ? AND id = ?").run(enabled ? 1 : 0, owner, id);
      return get(owner, id);
    },

    /** Returns the trigger that was removed, or undefined. Runs it already started stay in the queue. */
    remove(owner: OwnerId, id: TriggerId): Trigger | undefined {
      const t = get(owner, id);
      if (t) db.prepare("DELETE FROM triggers WHERE owner_id = ? AND id = ?").run(owner, id);
      return t;
    },

    /** What the signature check needs, for any owner: how the trigger's calls are signed and the secret. Undefined for an unknown id. */
    credentials(id: string): { source: TriggerSource; secret: string } | undefined {
      const r = db.prepare("SELECT id, owner_id, source, secret FROM triggers WHERE id = ?").get(id) as Pick<Row, "id" | "owner_id" | "source" | "secret"> | undefined;
      const source = r && parseSource(r.source);
      return r && source ? { source, secret: open(deps.key, bind(r.owner_id, r.id), r.secret) } : undefined;
    },

    /**
     * Decide what a signed event does, and do it. Undefined if the trigger is gone. The event's source must be the
     * trigger's own, which is a bug in the caller if it is not.
     */
    receive(id: TriggerId, event: SignedEvent): Receipt | undefined {
      return inTransaction(db, () => {
        const r = db.prepare("SELECT * FROM triggers WHERE id = ?").get(id) as Row | undefined;
        if (!r) return undefined;
        const t = toTrigger(r);
        if (t.source !== event.source) throw new Error(`trigger ${id} takes ${t.source} events, not ${event.source}`);
        const owner = r.owner_id as OwnerId;
        const deliveryId = event.source === "github" ? event.deliveryId : null;
        const bodyHash = event.source === "github" ? createHash("sha256").update(event.rawBody).digest("hex") : null;
        if (bodyHash !== null && db.prepare("SELECT 1 FROM trigger_events WHERE trigger_id = ? AND (delivery_id = ? OR body_hash = ?)").get(id, deliveryId, bodyHash)) return "duplicate";

        const result = ((): TriggerResult => {
          if (!t.enabled) return "paused";
          const matches = t.source === "github" ? event.source === "github" && matchesGithub(t.filter, event.event) : event.source === "webhook" && matchesWebhook(t.filter, event.body);
          if (!matches) return "filtered";
          const { n } = db.prepare("SELECT count(*) AS n FROM trigger_events WHERE trigger_id = ? AND result = 'run' AND at > ?").get(id, iso(-HOUR_MS)) as { n: number };
          return n >= t.maxRunsPerHour ? "limited" : "run";
        })();

        const at = iso();
        // A webhook call has no id or hash to remember. Its runs are kept for the hour's count, and nothing else is.
        if (deliveryId === null) db.prepare("DELETE FROM trigger_events WHERE trigger_id = ? AND delivery_id IS NULL AND at <= ?").run(id, iso(-HOUR_MS));
        if (deliveryId !== null || result === "run") {
          db.prepare("INSERT INTO trigger_events (owner_id, trigger_id, delivery_id, body_hash, result, at) VALUES (?, ?, ?, ?, ?, ?)").run(owner, id, deliveryId, bodyHash, result, at);
        }
        db.prepare("UPDATE triggers SET last_event_at = ?, last_result = ? WHERE id = ?").run(at, result, id);

        if (result === "run") {
          const job = deps.queue.enqueue({
            ownerId: owner,
            botId: t.botId,
            prompt: eventPrompt(t, event.source === "github" ? { source: "github", event: event.event } : { source: "webhook", body: event.body }),
            title: `Trigger: ${t.name}`,
            source: "trigger",
          });
          recordAction(db, { ownerId: owner, botId: t.botId, action: "trigger", detail: { triggerId: id, name: t.name, jobId: job.id, summary: `The trigger "${t.name}" matched an event and started a run in a new chat.` } });
        } else if (result === "limited") {
          recordAction(db, { ownerId: owner, botId: t.botId, action: "trigger_limited", detail: { triggerId: id, name: t.name, maxRunsPerHour: t.maxRunsPerHour, summary: `The trigger "${t.name}" matched an event, but it had already started ${t.maxRunsPerHour} runs in the last hour, so the event was dropped.` } });
        }
        return result;
      });
    },
  };
}

export type Triggers = ReturnType<typeof createTriggers>;
