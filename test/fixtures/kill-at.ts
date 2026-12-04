// Test helper: a preload (`node --import <this file>`) that SIGKILLs the app at one statement boundary of a job's
// run, named by env KILL_AT. Each point is a list of statements that must run in order; the process dies right
// before or right after the last one, the first time the list completes. It writes the statement to stderr first.
import { writeSync } from "node:fs";
import { DatabaseSync, StatementSync } from "node:sqlite";

type Step = { sql: RegExp; role?: "user" | "assistant"; param?: [index: number, value: RegExp] };
type Point = { steps: Step[]; when: "before" | "after" };

const claim: Step = { sql: /^UPDATE jobs SET status = 'running'/ };
const link: Step = { sql: /^UPDATE jobs SET conversation_id/ };
const commit: Step = { sql: /^COMMIT$/ };
const message = (role: "user" | "assistant"): Step => ({ sql: /^INSERT INTO messages/, role });
const finish: Step = { sql: /^UPDATE jobs SET status = \?/ };
const cancel: Step = { sql: /^UPDATE jobs SET status = \?/, param: [0, /^cancelled$/] };
const asked: Step = { sql: /^INSERT INTO approvals/ };
const answered: Step = { sql: /^UPDATE approvals SET status = \?, decided_at = \? WHERE/ };
const toolRan: Step = { sql: /^INSERT INTO activity_log/, param: [5, /"outcome":"ran"/] };

export const KILL_POINTS = {
  "after-claim": { steps: [claim], when: "after" },
  "mid-link": { steps: [link], when: "after" },
  "after-link": { steps: [link, commit], when: "after" },
  "after-user-message": { steps: [message("user"), commit], when: "after" },
  "after-usage": { steps: [{ sql: /^INSERT INTO usage/ }], when: "after" },
  "after-reply": { steps: [message("assistant"), commit], when: "after" },
  "before-finish": { steps: [finish], when: "before" },
  "after-finish": { steps: [finish], when: "after" },
  "after-cancel": { steps: [cancel], when: "after" },
  "after-approval-asked": { steps: [asked], when: "after" },
  "after-approval-answered": { steps: [answered], when: "after" },
  "after-tool-ran": { steps: [toolRan], when: "after" },
  "after-await-approval": { steps: [{ sql: /^UPDATE jobs SET status = 'awaiting_approval'/ }], when: "after" },
  "after-resume": { steps: [{ sql: /^UPDATE jobs SET status = 'running' WHERE/ }], when: "after" },
  "after-recover": { steps: [{ sql: /^UPDATE jobs SET status = 'queued', started_at = NULL/ }], when: "after" },
  "after-expire-pending": { steps: [{ sql: /^UPDATE approvals SET status = 'timed_out', decided_at = MIN/ }], when: "after" },
} satisfies Record<string, Point>;

export type KillPoint = keyof typeof KILL_POINTS;

const name = process.env.KILL_AT;
if (name !== undefined) {
  if (!(name in KILL_POINTS)) throw new Error(`KILL_AT names no kill point: ${name}`);
  const point: Point = KILL_POINTS[name as KillPoint];
  const matched: string[] = [];

  const at = (when: Point["when"], sql: string, params: unknown[]): void => {
    const next = matched.length;
    if (next === point.steps.length) return;
    const last = next === point.steps.length - 1;
    if (when !== (last ? point.when : "after")) return;
    const step = point.steps[next]!;
    const text = sql.trim().replace(/\s+/g, " ");
    // A message's role is its third parameter (chat.ts `append`).
    if (!step.sql.test(text) || (step.role !== undefined && params[2] !== step.role)) return;
    if (step.param !== undefined && !step.param[1].test(String(params[step.param[0]]))) return;
    matched.push(`${when} ${text}${step.role ? ` [${step.role}]` : ""}`);
    if (!last) return;
    writeSync(2, `kill-at ${name}: ${matched.join(" -> ")}\n`);
    process.kill(process.pid, "SIGKILL");
  };

  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    at("before", sql, []);
    exec.call(this, sql);
    at("after", sql, []);
  };
  for (const method of ["run", "get", "all"] as const) {
    const original = StatementSync.prototype[method] as (this: StatementSync, ...params: unknown[]) => unknown;
    Object.defineProperty(StatementSync.prototype, method, {
      value: function (this: StatementSync, ...params: unknown[]) {
        at("before", this.sourceSQL, params);
        const result = original.apply(this, params);
        at("after", this.sourceSQL, params);
        return result;
      },
    });
  }
}
