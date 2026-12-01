import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";

/**
 * Every job ends with a report. It has four sections, always, in this order. A section with
 * nothing to say still says so ("None."). An empty or missing section makes the report invalid.
 * "Not checked and why" is the one other products leave out, and the one Deorbital requires.
 *
 * - `parseReport`   check a bot's report at the boundary. Throws `InvalidReportError` naming every bad section.
 * - `recordReport`  save the parsed report for a job. A job has one report.
 * - `getReport` / `listReports`  read them back, scoped to one owner.
 */
export const SECTIONS = [
  { key: "done", title: "Done" },
  { key: "testsRun", title: "Tests run" },
  { key: "notChecked", title: "Not checked and why" },
  { key: "next", title: "Next" },
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];

export type Sections = Record<SectionKey, string>;

export type JobReport = Sections & {
  id: number;
  ownerId: OwnerId;
  jobId: string;
  createdAt: string;
};

export class InvalidReportError extends Error {
  /** Titles of the sections that are missing or empty, in report order. */
  readonly sections: string[];
  constructor(sections: string[]) {
    super(`invalid report, missing or empty: ${sections.join(", ")}`);
    this.name = "InvalidReportError";
    this.sections = sections;
  }
}

type Row = {
  id: number;
  owner_id: string;
  job_id: string;
  done: string;
  tests_run: string;
  not_checked: string;
  next: string;
  created_at: string;
};

/** Turn untrusted input into a valid `Sections`, or throw `InvalidReportError`. */
export function parseReport(input: unknown): Sections {
  const text = (key: SectionKey): string | null => {
    const v: unknown = typeof input === "object" && input !== null ? Reflect.get(input, key) : undefined;
    return typeof v === "string" && v.trim() !== "" ? v : null;
  };
  const parsed = { done: text("done"), testsRun: text("testsRun"), notChecked: text("notChecked"), next: text("next") };
  if (!isComplete(parsed)) {
    throw new InvalidReportError(SECTIONS.filter(({ key }) => parsed[key] === null).map((s) => s.title));
  }
  return parsed;
}

function isComplete(p: Record<SectionKey, string | null>): p is Sections {
  return SECTIONS.every(({ key }) => p[key] !== null);
}

/** Save a job's report. Returns the new report's id. Throws if the job already has one. */
export function recordReport(
  db: DatabaseSync,
  r: { ownerId: OwnerId; jobId: string; sections: Sections },
): number {
  const s = r.sections;
  const result = db
    .prepare(
      "INSERT INTO job_reports (owner_id, job_id, done, tests_run, not_checked, next) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(r.ownerId, r.jobId, s.done, s.testsRun, s.notChecked, s.next);
  return Number(result.lastInsertRowid);
}

/** One job's report, or null if the job has not ended with one. */
export function getReport(db: DatabaseSync, q: { ownerId: OwnerId; jobId: string }): JobReport | null {
  const row = db
    .prepare("SELECT * FROM job_reports WHERE owner_id = ? AND job_id = ?")
    .get(q.ownerId, q.jobId) as Row | undefined;
  return row ? toReport(row) : null;
}

/** One owner's reports, newest first. Page by passing the last id you saw as `before`. */
export function listReports(
  db: DatabaseSync,
  q: { ownerId: OwnerId; before?: number; limit?: number },
): JobReport[] {
  const rows = db
    .prepare(
      `SELECT * FROM job_reports
       WHERE owner_id = ?
         AND (? IS NULL OR id < ?)
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(q.ownerId, q.before ?? null, q.before ?? null, q.limit ?? 100) as Row[];
  return rows.map(toReport);
}

function toReport(r: Row): JobReport {
  return {
    id: r.id,
    ownerId: r.owner_id as OwnerId,
    jobId: r.job_id,
    done: r.done,
    testsRun: r.tests_run,
    notChecked: r.not_checked,
    next: r.next,
    createdAt: r.created_at,
  };
}
