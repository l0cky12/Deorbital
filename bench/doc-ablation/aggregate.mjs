// node aggregate.mjs -> scorecard + prune decisions from the pre-registered rule
import { readFileSync, existsSync } from "node:fs";
const key = JSON.parse(readFileSync("/tmp/eval/key.json", "utf8"));
const rows = key.filter((j) => !j.void).map((j) => {
  const p = `/tmp/eval/runs/${j.rid}`;
  const g = existsSync(`${p}/grade.json`) ? JSON.parse(readFileSync(`${p}/grade.json`, "utf8")) : null;
  const a = existsSync(`${p}/audit.json`) ? JSON.parse(readFileSync(`${p}/audit.json`, "utf8")) : null;
  const total = g ? Object.values(g.points).reduce((s, v) => s + (v ?? 0), 0) : null;
  return { ...j, g, a, total };
});
const med = (xs) => { const s = [...xs].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const table = {};
for (const task of "UL") for (const arm of "ABCD") {
  const r = rows.filter((x) => x.task === task && x.arm === arm && x.total !== null);
  table[task + arm] = { n: r.length, scores: r.map((x) => x.total), median: r.length ? med(r.map((x) => x.total)) : null, cost: r.length ? mean(r.map((x) => x.a?.cost ?? 0)) : null, turns: r.length ? mean(r.map((x) => x.a?.turns ?? 0)) : null };
}
console.log(JSON.stringify(table, null, 1));
const decide = (task, bigger, smaller) => { const b = table[task + bigger].median, s = table[task + smaller].median; return { task, bigger, smaller, lead: b - s, keep: b - s >= 2 }; };
console.log(JSON.stringify(["U", "L"].flatMap((t) => [decide(t, "A", "B"), decide(t, "B", "C")]), null, 1));
// files opened
const opened = {};
for (const r of rows) for (const f of Object.keys(r.a?.opened ?? {})) { opened[f] ??= { U: {A:0,B:0,C:0,D:0}, L: {A:0,B:0,C:0,D:0} }; opened[f][r.task][r.arm]++; }
console.log(JSON.stringify(opened, null, 1));
console.log(JSON.stringify(rows.map((r) => ({ rid: r.rid, task: r.task, arm: r.arm, rep: r.rep, total: r.total, points: r.g?.points, leaks: r.a?.leaks, ran: r.a?.ran, cost: r.a?.cost, turns: r.a?.turns })), null, 0).replace(/\},\{/g, "},\n{"));
