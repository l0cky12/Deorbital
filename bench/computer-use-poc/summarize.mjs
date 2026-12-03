#!/usr/bin/env node
// summarize.mjs  Print the numbers in docs/computer-use-poc.md from results/: cards, approvals, cost, tokens,
// and the machine time per step (approval to the next card: the action, the screenshot after it, and one model call).
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dirname, "results");
const usage = JSON.parse(readFileSync(join(dir, "usage.json"), "utf8"));
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const allGaps = [];
const rows = ["runA", "runB", "runC", "runD", "runE"].map((run) => {
  const lines = readFileSync(join(dir, `${run}.cards.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const cards = lines.filter((l) => l.n !== undefined);
  const gaps = cards.filter((c) => c.n > 1 && cards.some((p) => p.n === c.n - 1)).map((c) => c.msSinceLastAnswer);
  const u = usage.filter((x) => x.run.startsWith(run));
  allGaps.push(...gaps);
  return {
    run,
    cards: cards.length,
    approved: cards.filter((c) => c.answer === "approved").length,
    stopMs: cards.find((c) => c.msToTurnEnd !== undefined)?.msToTurnEnd ?? null,
    medianStepMs: gaps.length ? median(gaps) : null,
    stepSeconds: gaps.reduce((a, b) => a + b, 0) / 1000,
    inputTokens: u.reduce((a, x) => a + x.inputTokens, 0),
    costUsd: Number(u.reduce((a, x) => a + x.costUsd, 0).toFixed(5)),
  };
});
console.table(rows);
console.log({
  cards: rows.reduce((a, r) => a + r.cards, 0),
  approved: rows.reduce((a, r) => a + r.approved, 0),
  costUsd: Number(usage.reduce((a, x) => a + x.costUsd, 0).toFixed(5)),
  steps: allGaps.length,
  medianStepMs: median(allGaps),
  p90StepMs: [...allGaps].sort((a, b) => a - b)[Math.floor(allGaps.length * 0.9)],
  maxStepMs: Math.max(...allGaps),
});
