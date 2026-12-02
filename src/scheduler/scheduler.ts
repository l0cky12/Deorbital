import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BotId, Bots } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { inTransaction } from "../db/transaction.ts";
import type { Job, JobStatus, Queue } from "../queue/queue.ts";
import { InvalidSchedule, nextRun, parseCron } from "./cron.ts";

export type ScheduleId = string & { readonly __brand: "ScheduleId" };

export type Schedule = {
  id: ScheduleId;
  botId: BotId;
  /** Five cron fields, read in the host's time zone. */
  cron: string;
  /** What the bot is told each time the schedule runs. */
  prompt: string;
  enabled: boolean;
  /** When the schedule is next due, as a UTC timestamp. Unused while disabled. */
  nextRunAt: string;
  createdAt: string;
};

export type NewSchedule = Pick<Schedule, "botId" | "cron" | "prompt">;

/** A schedule as the Schedules card shows it: with where its unfinished run stands, or null when none is in line. */
export type ListedSchedule = Schedule & { inLine: Extract<JobStatus, "queued" | "running" | "awaiting_approval"> | null };

/** How a schedule's newest finished run ended. `error` is set exactly when `status` is `failed`. */
export type LastRun = { status: Extract<JobStatus, "succeeded" | "failed" | "cancelled">; finishedAt: string; error: string | null };

/** A schedule as the all-schedules card shows it: with its bot's name and how its last run ended, or null when it has not run. */
export type OverviewSchedule = Schedule & { botName: string; lastRun: LastRun | null };

const MAX_PROMPT = 20_000;
const DEFAULT_TICK_MS = 1_000;

type Row = {
  id: string;
  bot_id: string;
  cron: string;
  prompt: string;
  enabled: number;
  next_run_at: string;
  created_at: string;
};

const COLUMNS = "id, bot_id, cron, prompt, enabled, next_run_at, created_at";

const toSchedule = (r: Row): Schedule => ({
  id: r.id as ScheduleId,
  botId: r.bot_id as BotId,
  cron: r.cron,
  prompt: r.prompt,
  enabled: r.enabled === 1,
  nextRunAt: r.next_run_at,
  createdAt: r.created_at,
});

/** Each run gets a chat of its own, named after the schedule: its timetable and the start of its prompt. */
function chatTitle(s: Pick<Schedule, "cron" | "prompt">): string {
  const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  return clip(`Scheduled (${s.cron}): ${clip(s.prompt.trim().split("\n")[0]!, 80)}`, 200); // a chat name is at most 200 characters
}

/** The job a schedule adds, whether it came due or the owner pressed Run now. The one place a schedule becomes a job. */
const jobFor = (s: Schedule & { ownerId: OwnerId }) => ({ ownerId: s.ownerId, botId: s.botId, prompt: s.prompt, title: chatTitle(s), scheduleId: s.id, source: "schedule" as const });

/**
 * Time-based triggers. A schedule is a cron expression and a prompt for one bot. When it comes due, the
 * scheduler adds a job to the queue, and the job runs like any other, in a new chat named after the schedule.
 * The scheduler runs nothing itself.
 *
 * - Times are read in the host's time zone, the process's `TZ`. A server moved to another zone changes
 *   when schedules run. During a clock change a time in the repeated hour runs twice, and a time in the
 *   skipped hour does not run that day.
 * - A run missed while the machine was off is not dropped and not repeated. The next tick after startup
 *   adds one job for the schedule, however many runs it missed, then moves it to its next future time.
 * - Adding the job and moving `next_run_at` happen in one transaction, guarded by the old `next_run_at`.
 *   A crash loses nothing, and two schedulers on one database cannot both fire the same run.
 * - A disabled schedule never fires. Enabling it again counts from that moment, so it does not fire for
 *   the time it was off.
 * - Run now adds the same job a due run adds, at once, and leaves `next_run_at` and `enabled` alone.
 */
export function createScheduler(
  db: DatabaseSync,
  queue: Pick<Queue, "enqueue" | "unfinishedBySchedule" | "lastFinishedBySchedule">,
  bots: Pick<Bots, "get">,
  opts: { now?: () => Date } = {},
) {
  const now = opts.now ?? (() => new Date());

  const get = (owner: OwnerId, id: ScheduleId): Schedule | undefined => {
    const row = db.prepare(`SELECT ${COLUMNS} FROM schedules WHERE owner_id = ? AND id = ?`).get(owner, id) as Row | undefined;
    return row && toSchedule(row);
  };

  /** Fire one due schedule. Undefined if another tick already did, or if it was disabled or removed meanwhile. */
  function fire(s: Schedule & { ownerId: OwnerId }): Job | undefined {
    return inTransaction(db, () => {
      const next = nextRun(parseCron(s.cron), now()).toISOString();
      const moved = db
        .prepare("UPDATE schedules SET next_run_at = ? WHERE id = ? AND enabled = 1 AND next_run_at = ?")
        .run(next, s.id, s.nextRunAt);
      return moved.changes === 1 ? queue.enqueue(jobFor(s)) : undefined;
    });
  }

  function tick(): Job[] {
    const due = db
      .prepare(`SELECT ${COLUMNS}, owner_id FROM schedules WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at, id`)
      .all(now().toISOString()) as (Row & { owner_id: string })[];
    const jobs: Job[] = [];
    for (const row of due) {
      try {
        const job = fire({ ...toSchedule(row), ownerId: row.owner_id as OwnerId });
        if (job) jobs.push(job);
      } catch (err) {
        console.error(`schedule ${row.id} could not run:`, err); // it stays due and is tried again on the next tick
      }
    }
    return jobs;
  }

  return {
    get,

    /** One bot's schedules, oldest first. */
    list(owner: OwnerId, botId: BotId): ListedSchedule[] {
      const rows = db.prepare(`SELECT ${COLUMNS} FROM schedules WHERE owner_id = ? AND bot_id = ? ORDER BY created_at, id`).all(owner, botId) as Row[];
      const inLine = queue.unfinishedBySchedule(owner, botId);
      return rows.map((r) => ({ ...toSchedule(r), inLine: (inLine.get(r.id)?.status as ListedSchedule["inLine"]) ?? null }));
    },

    /** Every schedule the owner has, on every bot, grouped by bot name and then oldest first. */
    listAll(owner: OwnerId): OverviewSchedule[] {
      const rows = db
        .prepare(
          `SELECT s.id, s.bot_id, s.cron, s.prompt, s.enabled, s.next_run_at, s.created_at, b.name AS bot_name FROM schedules s
             JOIN bots b ON b.id = s.bot_id AND b.owner_id = s.owner_id
             WHERE s.owner_id = ? ORDER BY b.name, s.created_at, s.id`,
        )
        .all(owner) as (Row & { bot_name: string })[];
      const lastRuns = queue.lastFinishedBySchedule(owner);
      return rows.map((r) => {
        const job = lastRuns.get(r.id);
        const lastRun = job && { status: job.status as LastRun["status"], finishedAt: job.finishedAt!, error: job.error };
        return { ...toSchedule(r), botName: r.bot_name, lastRun: lastRun ?? null };
      });
    },

    /**
     * Run the schedule's prompt once, now, on or off. Adds the job a due run adds, unless one of this schedule's jobs
     * is still in line: then that job is returned with `added: false`, so a double press does not pay for two runs.
     * Undefined if the owner has no such schedule.
     */
    runNow(owner: OwnerId, id: ScheduleId): { job: Job; added: boolean } | undefined {
      return inTransaction(db, () => {
        const s = get(owner, id);
        if (!s) return undefined;
        const waiting = queue.unfinishedBySchedule(owner, s.botId).get(s.id);
        return waiting ? { job: waiting, added: false } : { job: queue.enqueue(jobFor({ ...s, ownerId: owner })), added: true };
      });
    },

    /** Throws InvalidSchedule for a bad expression, a blank or oversized prompt, or a bot the owner does not have. */
    create(owner: OwnerId, input: NewSchedule): Schedule {
      const cron = input.cron.trim().replace(/\s+/g, " ");
      const nextRunAt = nextRun(parseCron(cron), now()).toISOString();
      if (input.prompt.trim() === "") throw new InvalidSchedule("write what the bot should do");
      if (input.prompt.length > MAX_PROMPT) throw new InvalidSchedule(`a prompt is at most ${MAX_PROMPT} characters`);
      if (!bots.get(owner, input.botId)) throw new InvalidSchedule("no such bot");
      const row = db
        .prepare(`INSERT INTO schedules (id, owner_id, bot_id, cron, prompt, next_run_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`)
        .get(randomUUID(), owner, input.botId, cron, input.prompt, nextRunAt) as Row;
      return toSchedule(row);
    },

    /** Turn a schedule on or off. Turning it on counts from now. Undefined if the owner has no such schedule. */
    setEnabled(owner: OwnerId, id: ScheduleId, enabled: boolean): Schedule | undefined {
      return inTransaction(db, () => {
        const current = get(owner, id);
        if (!current) return undefined;
        if (enabled === current.enabled) return current;
        const next = enabled ? nextRun(parseCron(current.cron), now()).toISOString() : current.nextRunAt;
        db.prepare("UPDATE schedules SET enabled = ?, next_run_at = ? WHERE owner_id = ? AND id = ?").run(enabled ? 1 : 0, next, owner, id);
        return get(owner, id);
      });
    },

    /** Returns the schedule that was removed, or undefined. Jobs it already added stay in the queue. */
    remove(owner: OwnerId, id: ScheduleId): Schedule | undefined {
      const schedule = get(owner, id);
      if (schedule) db.prepare("DELETE FROM schedules WHERE owner_id = ? AND id = ?").run(owner, id);
      return schedule;
    },

    /** Add a job for every enabled schedule that is due. Returns the jobs added. */
    tick,

    /** Tick now, which catches up anything missed while the process was down, then every `tickMs`. Returns a stop function. */
    start(tickMs: number = DEFAULT_TICK_MS): () => void {
      tick();
      const timer = setInterval(tick, tickMs);
      return () => clearInterval(timer);
    },
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
