import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import {
  getReport,
  InvalidReportError,
  listReports,
  parseReport,
  recordReport,
  type Sections,
} from "../src/reports/report.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-reports-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const ownerId = LOCAL_OWNER;
const sections: Sections = {
  done: "Sent the weekly digest.",
  testsRun: "Dry run against the staging inbox.",
  notChecked: "Did not check the unsubscribe link. No access to the mail provider's sandbox.",
  next: "Owner reviews the digest wording.",
};

test("a complete report is saved and read back with all four sections", () => {
  const db = openDb(join(tmp, "app.db"));
  const id = recordReport(db, { ownerId, jobId: "j1", sections: parseReport(sections) });

  const report = getReport(db, { ownerId, jobId: "j1" });
  assert.equal(report?.id, id);
  assert.equal(report?.jobId, "j1");
  assert.equal(report?.ownerId, ownerId);
  assert.deepEqual(
    [report?.done, report?.testsRun, report?.notChecked, report?.next],
    [sections.done, sections.testsRun, sections.notChecked, sections.next],
  );
  assert.match(report?.createdAt ?? "", /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(getReport(db, { ownerId, jobId: "no-such-job" }), null);
});

test("a report missing a required section is invalid, and the error names every bad section", () => {
  assert.deepEqual(parseReport(sections), sections);

  const withoutNotChecked: Record<string, string> = { ...sections };
  delete withoutNotChecked.notChecked;
  assert.throws(
    () => parseReport(withoutNotChecked),
    (e) => e instanceof InvalidReportError && e.sections.join() === "Not checked and why",
  );

  assert.throws(
    () => parseReport({ ...sections, done: "  \n\t ", next: "" }),
    (e) => e instanceof InvalidReportError && e.sections.join() === "Done,Next",
  );
  assert.throws(() => parseReport({ ...sections, testsRun: 3 }), InvalidReportError);
  assert.throws(
    () => parseReport({}),
    (e) => e instanceof InvalidReportError && e.sections.length === 4,
  );
  assert.throws(() => parseReport(null), InvalidReportError);
  assert.throws(() => parseReport("## Done\nstuff"), InvalidReportError);
});

test("a section can say None, but not nothing", () => {
  assert.equal(parseReport({ ...sections, notChecked: "None." }).notChecked, "None.");
});

test("reports survive closing and reopening the database", () => {
  const path = join(tmp, "app.db");
  const first = openDb(path);
  recordReport(first, { ownerId, jobId: "j1", sections });
  first.close();

  assert.equal(getReport(openDb(path), { ownerId, jobId: "j1" })?.done, sections.done);
});

test("one owner never sees another owner's reports, even for the same job id", () => {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT INTO users (id, name) VALUES ('bob', 'Bob')").run();
  const bob = "bob" as OwnerId;
  recordReport(db, { ownerId, jobId: "j1", sections });
  recordReport(db, { ownerId: bob, jobId: "j1", sections: { ...sections, done: "Bob's work." } });

  assert.equal(getReport(db, { ownerId, jobId: "j1" })?.done, sections.done);
  assert.equal(getReport(db, { ownerId: bob, jobId: "j1" })?.done, "Bob's work.");
  assert.equal(listReports(db, { ownerId }).length, 1);
  assert.equal(listReports(db, { ownerId: bob }).length, 1);
});

test("reports list newest first and page with before and limit", () => {
  const db = openDb(join(tmp, "app.db"));
  for (let i = 0; i < 5; i++) recordReport(db, { ownerId, jobId: `j${i}`, sections });

  const page1 = listReports(db, { ownerId, limit: 3 });
  assert.deepEqual(page1.map((r) => r.jobId), ["j4", "j3", "j2"]);
  const page2 = listReports(db, { ownerId, limit: 3, before: page1[2]?.id });
  assert.deepEqual(page2.map((r) => r.jobId), ["j1", "j0"]);
});

test("the database refuses a second report for a job, and rows that skip the format rules", () => {
  const db = openDb(join(tmp, "app.db"));
  recordReport(db, { ownerId, jobId: "j1", sections });
  assert.throws(() => recordReport(db, { ownerId, jobId: "j1", sections }), /UNIQUE/);
  assert.equal(listReports(db, { ownerId }).length, 1);

  assert.throws(
    () => recordReport(db, { ownerId, jobId: "j2", sections: { ...sections, notChecked: " \n" } }),
    /CHECK/,
  );
  assert.throws(
    () => recordReport(db, { ownerId: "nobody" as OwnerId, jobId: "j3", sections }),
    /FOREIGN KEY/,
  );
  const raw = () =>
    db.prepare("INSERT INTO job_reports (owner_id, job_id, done, tests_run, not_checked) VALUES (?, 'j4', 'a', 'b', 'c')");
  assert.throws(() => raw().run(ownerId), /NOT NULL/);
});
