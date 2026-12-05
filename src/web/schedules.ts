import type { BotId } from "../bots/bots.ts";
import type { OwnerId } from "../db/owner.ts";
import { isRecord } from "../providers/types.ts";
import { InvalidSchedule, nextRun, parseCron } from "../scheduler/cron.ts";
import type { Job } from "../queue/queue.ts";
import type { ListedSchedule, OverviewSchedule, Schedule, ScheduleId, Scheduler } from "../scheduler/scheduler.ts";
import { HttpError } from "./http.ts";

export type SchedulesDeps = { scheduler: Pick<Scheduler, "list" | "listAll" | "create" | "setEnabled" | "remove" | "runNow">; now?: () => Date };

/** How many coming runs the picker shows. */
const PREVIEW_RUNS = 3;

/** `timeZone` is the one schedule times are read in, so the page can say it. */
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Run a scheduler call, turning "you sent something wrong" into a 400 and leaving real bugs alone. */
function asRequest<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof InvalidSchedule) throw new HttpError(400, err.message);
    throw err;
  }
}

/** The calls behind the schedules section of the settings page. Each only touches the given owner's records. */
export function createSchedulesApi({ scheduler, now = () => new Date() }: SchedulesDeps) {
  return {
    list: (owner: OwnerId, botId: BotId): { timeZone: string; schedules: ListedSchedule[] } => ({
      timeZone: timeZone(),
      schedules: scheduler.list(owner, botId),
    }),

    /** Every schedule of the owner, across all their bots. */
    listAll: (owner: OwnerId): { timeZone: string; schedules: OverviewSchedule[] } => ({
      timeZone: timeZone(),
      schedules: scheduler.listAll(owner),
    }),

    /** The next few times a cron expression would run, as UTC timestamps, so the picker can show them in the viewer's own time zone. Nothing is saved. */
    preview(cron: string): { timeZone: string; next: string[] } {
      const parsed = asRequest(() => parseCron(cron));
      const next: string[] = [];
      for (let after = now(); next.length < PREVIEW_RUNS; after = new Date(next.at(-1)!)) next.push(asRequest(() => nextRun(parsed, after)).toISOString());
      return { timeZone: timeZone(), next };
    },

    create(owner: OwnerId, botId: BotId, body: unknown): Schedule {
      if (!isRecord(body)) throw new HttpError(400, "send a JSON object");
      if (typeof body.cron !== "string" || typeof body.prompt !== "string") throw new HttpError(400, "cron and prompt must be text");
      return asRequest(() => scheduler.create(owner, { botId, cron: body.cron as string, prompt: body.prompt as string }));
    },

    setEnabled(owner: OwnerId, id: ScheduleId, body: unknown): Schedule {
      if (!isRecord(body) || typeof body.enabled !== "boolean") throw new HttpError(400, "send {\"enabled\": true} or {\"enabled\": false}");
      const schedule = scheduler.setEnabled(owner, id, body.enabled);
      if (!schedule) throw new HttpError(404, "no such schedule");
      return schedule;
    },

    /** Queue one run of the schedule now. `added` is false when its run was already in line. */
    runNow(owner: OwnerId, id: ScheduleId): { job: Job; added: boolean } {
      const run = scheduler.runNow(owner, id);
      if (!run) throw new HttpError(404, "no such schedule");
      return run;
    },

    remove(owner: OwnerId, id: ScheduleId): { removed: ScheduleId } {
      if (!scheduler.remove(owner, id)) throw new HttpError(404, "no such schedule");
      return { removed: id };
    },
  };
}

export type SchedulesApi = ReturnType<typeof createSchedulesApi>;
