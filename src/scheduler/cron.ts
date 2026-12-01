/** The caller sent something wrong. Callers can show the message; anything else thrown is a bug. */
export class InvalidSchedule extends Error {}

/**
 * A parsed cron expression: five fields, `minute hour day-of-month month day-of-week`.
 * Each field takes `*`, a number, a range `a-b`, a step after `*` or a range (every 5 minutes is `*` then
 * `/5`), and comma lists of those.
 * Day-of-week is 0 to 6 with 0 as Sunday, and 7 also means Sunday. Names such as `mon` are not supported.
 * When both day fields are restricted, a day matches if either one matches, as in classic cron.
 */
export type Cron = {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  daysOfMonth: ReadonlySet<number>;
  months: ReadonlySet<number>;
  daysOfWeek: ReadonlySet<number>;
  /** True when the field was written with a leading `*`, which decides how the two day fields combine. */
  anyDayOfMonth: boolean;
  anyDayOfWeek: boolean;
};

const WHOLE_NUMBER = /^\d+$/;

function parseField(text: string, min: number, max: number, name: string): Set<number> {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const [range, step, extra] = part.split("/");
    if (extra !== undefined || range === "" || step === "") throw new InvalidSchedule(`"${text}" is not a valid ${name}`);
    let from: number;
    let to: number;
    if (range === "*") {
      from = min;
      to = max;
    } else {
      const [a, b, more] = range!.split("-");
      if (more !== undefined || !WHOLE_NUMBER.test(a!) || (b !== undefined && !WHOLE_NUMBER.test(b))) {
        throw new InvalidSchedule(`"${text}" is not a valid ${name}`);
      }
      if (b === undefined && step !== undefined) throw new InvalidSchedule(`"${text}" is not a valid ${name}. A step needs * or a range, like */5 or 10-30/5`);
      from = Number(a);
      to = b === undefined ? from : Number(b);
    }
    if (step !== undefined && (!WHOLE_NUMBER.test(step) || Number(step) < 1)) throw new InvalidSchedule(`"${text}" has a step that is not a positive number`);
    if (from < min || to > max || from > to) throw new InvalidSchedule(`${name} runs from ${min} to ${max}, got "${text}"`);
    for (let v = from; v <= to; v += step === undefined ? 1 : Number(step)) values.add(v);
  }
  return values;
}

export function parseCron(expression: string): Cron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new InvalidSchedule("a schedule has five fields: minute hour day-of-month month day-of-week. Example: 0 9 * * 1-5");
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [string, string, string, string, string];
  const daysOfWeek = parseField(dayOfWeek, 0, 7, "day of week");
  if (daysOfWeek.delete(7)) daysOfWeek.add(0);
  return {
    minutes: parseField(minute, 0, 59, "minute"),
    hours: parseField(hour, 0, 23, "hour"),
    daysOfMonth: parseField(dayOfMonth, 1, 31, "day of month"),
    months: parseField(month, 1, 12, "month"),
    daysOfWeek,
    anyDayOfMonth: dayOfMonth.startsWith("*"),
    anyDayOfWeek: dayOfWeek.startsWith("*"),
  };
}

function dayMatches(cron: Cron, d: Date): boolean {
  const ofMonth = cron.daysOfMonth.has(d.getDate());
  const ofWeek = cron.daysOfWeek.has(d.getDay());
  return cron.anyDayOfMonth || cron.anyDayOfWeek ? ofMonth && ofWeek : ofMonth || ofWeek;
}

/** A schedule with no matching day inside this many years, such as 30 February, never runs. */
const SEARCH_YEARS = 8;
const MINUTE_MS = 60_000;

/**
 * The first time after `after` that `cron` matches, in the host's time zone (the process's `TZ`).
 * The result is always later than `after`, even across a clock change. When clocks go back, a time in the
 * repeated hour matches twice. When clocks go forward, a time in the skipped hour does not match that day.
 * Throws InvalidSchedule if the schedule never matches.
 */
export function nextRun(cron: Cron, after: Date): Date {
  const d = new Date(Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS);
  const lastYear = d.getFullYear() + SEARCH_YEARS;
  // Skip whole months, days and hours that cannot match. Hours and minutes advance by elapsed time, not by
  // setting local fields, because setting a field inside a repeated hour can jump backwards.
  while (d.getFullYear() <= lastYear) {
    if (!cron.months.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
    } else if (!dayMatches(cron, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
    } else if (!cron.hours.has(d.getHours())) {
      d.setTime(d.getTime() + (60 - d.getMinutes()) * MINUTE_MS);
    } else if (!cron.minutes.has(d.getMinutes())) {
      d.setTime(d.getTime() + MINUTE_MS);
    } else {
      return d;
    }
  }
  throw new InvalidSchedule("that schedule never runs: no matching day exists");
}
