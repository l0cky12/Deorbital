// node full-gate.mjs <rid>: the whole `npm test` on the run's final tree, on an idle machine. Sets points.full.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
const rid = process.argv[2];
const g = `/tmp/eval/grade/${rid}`;
import { rmSync as rm, symlinkSync as ln } from "node:fs";
rm(`${g}/node_modules`, { recursive: true, force: true }); ln("/tmp/eval/nm/node_modules", `${g}/node_modules`);
rm(`${g}/test/zz-probe-updates.test.ts`, { force: true }); rm(`${g}/test/zz-probe-backup.test.ts`, { force: true });
const FLAKY = new RegExp(/a probe failure answers 502|a probe that does not answer is cut off|PROBE\d|zz-probe/.source + (process.env.EXTRA_IGNORE ? "|" + process.env.EXTRA_IGNORE : "")); // EXTRA_IGNORE adds more (arm F: the base repo's lint wants features/ whenever the skill directory exists). The first two flake on the untouched base; the rest are the hidden probes, graded elsewhere
const once = () => { const r = spawnSync("npm", ["test"], { cwd: g, encoding: "utf8", timeout: 900000 }); const t = /ℹ tests (\d+)/.exec(r.stdout); const failed = [...new Set(r.stdout.split("\n").filter((l) => /^✖/.test(l) && !/failing tests/.test(l)).map((l) => l.replace(/ \([\d.]+ms\)$/, "")))]; const real = failed.filter((n) => !FLAKY.test(n)); return { fail: t ? real.length : -1, ignoredFlaky: failed.length - real.length, tests: t ? Number(t[1]) : 0, tail: real.slice(0, 8) }; };
let f = once(); const first = f;
if (f.fail !== 0) f = once();
const gr = JSON.parse(readFileSync(`/tmp/eval/runs/${rid}/grade.json`, "utf8"));
gr.points.full = f.fail === 0 ? gr.max.full : 0;
gr.notes.full = f; if (first.fail !== 0) gr.notes.fullFirst = first;
writeFileSync(`/tmp/eval/runs/${rid}/grade.json`, JSON.stringify(gr, null, 1));
console.log(rid, "full", gr.points.full, JSON.stringify(f.tail));
