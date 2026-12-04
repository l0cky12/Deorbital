import assert from "node:assert/strict";
import { test } from "node:test";
import { InvalidSchedule, nextRun, parseCron } from "../../src/scheduler/cron.ts";
import { fc } from "./fc.ts";

type Field = { text: string; values: Set<number> };

const span = (from: number, to: number, step = 1): number[] => {
  const out: number[] = [];
  for (let v = from; v <= to; v += step) out.push(v);
  return out;
};

const part = (min: number, max: number): fc.Arbitrary<{ text: string; values: number[] }> => {
  const value = fc.integer({ min, max });
  const ordered = fc.tuple(value, value).map(([a, b]) => (a <= b ? [a, b] : [b, a]) as [number, number]);
  const step = fc.integer({ min: 1, max: max - min + 3 });
  return fc.oneof(
    fc.constant({ text: "*", values: span(min, max) }),
    value.map((n) => ({ text: String(n), values: [n] })),
    ordered.map(([a, b]) => ({ text: `${a}-${b}`, values: span(a, b) })),
    step.map((s) => ({ text: `*/${s}`, values: span(min, max, s) })),
    fc.tuple(ordered, step).map(([[a, b], s]) => ({ text: `${a}-${b}/${s}`, values: span(a, b, s) })),
  );
};

const field = (min: number, max: number): fc.Arbitrary<Field> =>
  fc.array(part(min, max), { minLength: 1, maxLength: 4 }).map((parts) => ({
    text: parts.map((p) => p.text).join(","),
    values: new Set(parts.flatMap((p) => p.values)),
  }));

const expression = fc
  .record({ minute: field(0, 59), hour: field(0, 23), dayOfMonth: field(1, 31), month: field(1, 12), dayOfWeek: field(0, 7) })
  .map((f) => {
    const weekdays = new Set([...f.dayOfWeek.values].map((d) => d % 7));
    const anyDay = f.dayOfMonth.text.startsWith("*") || f.dayOfWeek.text.startsWith("*");
    const text = [f.minute, f.hour, f.dayOfMonth, f.month, f.dayOfWeek].map((x) => x.text).join(" ");
    const dayMatches = (d: Date): boolean => {
      const ofMonth = f.dayOfMonth.values.has(d.getDate());
      const ofWeek = weekdays.has(d.getDay());
      return anyDay ? ofMonth && ofWeek : ofMonth || ofWeek;
    };
    const matches = (d: Date): boolean =>
      f.minute.values.has(d.getMinutes()) && f.hour.values.has(d.getHours()) && f.month.values.has(d.getMonth() + 1) && dayMatches(d);
    const hasDayIn = (from: Date, years: number): boolean => {
      const end = new Date(from.getFullYear() + years + 1, 0, 1);
      for (const d = new Date(from.getFullYear(), from.getMonth(), from.getDate()); d < end; d.setDate(d.getDate() + 1)) {
        if (f.month.values.has(d.getMonth() + 1) && dayMatches(d)) return true;
      }
      return false;
    };
    const skippedBetween = (start: Date, next: Date): Date | undefined => {
      for (const day = new Date(start.getFullYear(), start.getMonth(), start.getDate()); day <= next; day.setDate(day.getDate() + 1)) {
        if (!f.month.values.has(day.getMonth() + 1) || !dayMatches(day)) continue;
        for (const h of f.hour.values) {
          for (const m of f.minute.values) {
            const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
            const exists = t.getHours() === h && t.getMinutes() === m;
            if (exists && t > start && t < next) return t;
          }
        }
      }
      return undefined;
    };
    return { text, matches, hasDayIn, skippedBetween };
  });

const startDate = fc.date({ min: new Date("1990-01-01T00:00:00Z"), max: new Date("2100-12-31T23:59:59Z"), noInvalidDate: true });

test("the next run is later than the start and matches every field of the expression", () => {
  fc.assert(
    fc.property(expression, startDate, (e, start) => {
      let next: Date;
      try {
        next = nextRun(parseCron(e.text), start);
      } catch (err) {
        assert.ok(err instanceof InvalidSchedule, `"${e.text}" threw something other than InvalidSchedule`);
        assert.ok(!e.hasDayIn(start, 8), `"${e.text}" has a matching day within 8 years of ${start.toISOString()}, but nextRun gave up`);
        return;
      }
      assert.ok(next.getTime() > start.getTime(), `"${e.text}": ${next.toISOString()} is not after ${start.toISOString()}`);
      assert.ok(e.matches(next), `"${e.text}": ${next.toISOString()} does not match`);
      const skipped = e.skippedBetween(start, next);
      assert.equal(skipped, undefined, `"${e.text}": ${skipped?.toISOString()} matches and comes before ${next.toISOString()}`);
      assert.equal(next.getSeconds(), 0);
      assert.equal(next.getMilliseconds(), 0);
    }),
  );
});

test("running again from a run gives a strictly later run", () => {
  fc.assert(
    fc.property(expression, startDate, (e, start) => {
      const cron = parseCron(e.text);
      let first: Date;
      try {
        first = nextRun(cron, start);
      } catch (err) {
        assert.ok(err instanceof InvalidSchedule);
        return;
      }
      const second = nextRun(cron, first);
      assert.ok(second.getTime() > first.getTime(), `"${e.text}": ${second.toISOString()} is not after ${first.toISOString()}`);
      assert.ok(e.matches(second));
    }),
  );
});

test("parseCron gives a schedule or throws InvalidSchedule for any text", () => {
  const cronLike = fc.stringMatching(/^[0-9*,\/\- ]{0,30}$/);
  const fiveFields = fc.array(fc.stringMatching(/^[0-9*,\/\-a-z]{0,8}$/), { minLength: 5, maxLength: 5 }).map((f) => f.join(" "));
  fc.assert(
    fc.property(fc.oneof(fc.string(), fc.string({ unit: "binary" }), cronLike, fiveFields), startDate, (text, start) => {
      let cron;
      try {
        cron = parseCron(text);
      } catch (err) {
        assert.ok(err instanceof InvalidSchedule, `"${text}" threw ${String(err)}`);
        return;
      }
      for (const set of [cron.minutes, cron.hours, cron.daysOfMonth, cron.months, cron.daysOfWeek]) {
        assert.ok(set.size > 0);
      }
      try {
        assert.ok(nextRun(cron, start).getTime() > start.getTime());
      } catch (err) {
        assert.ok(err instanceof InvalidSchedule, `"${text}" threw ${String(err)} from nextRun`);
      }
    }),
  );
});
