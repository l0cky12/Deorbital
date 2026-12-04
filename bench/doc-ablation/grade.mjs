// node grade.mjs <rid>  -> writes /tmp/eval/runs/<rid>/grade.json and patch.diff (no judge yet)
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
const rid = process.argv[2];
const key = JSON.parse(readFileSync("/tmp/eval/key.json", "utf8")).find((j) => j.rid === rid);
const task = key.task;
const run = `/tmp/eval/runs/${rid}`;
const g = `/tmp/eval/grade/${rid}`;
rmSync(g, { recursive: true, force: true });
mkdirSync("/tmp/eval/grade", { recursive: true });
cpSync(`${run}/repo`, g, { recursive: true, verbatimSymlinks: true });
rmSync(`${g}/node_modules`, { recursive: true, force: true });
symlinkSync("/tmp/eval/nm/node_modules", `${g}/node_modules`);
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: g, encoding: "utf8", timeout: 600000, ...opts });
const NODE = ["--disable-warning=ExperimentalWarning", "--test"];
const W = task === "U" ? { unit: 5, R2: 8, R1: 3, R3: 4, R4: 5, R5: 5, tsc: 6, full: 14, judge: 15 } : { p1: 20, p2: 10, p3: 20, p4: 10, tsc: 8, full: 17, judge: 15 };
const out = { rid, task, points: {}, notes: {} };

// patch: the agent's whole change versus the single starting commit, no refs, no hashes
sh("git", ["add", "-A", "--", ".", ":!node_modules", ":!data"]);
const patch = sh("git", ["diff", "--cached", "--no-color", "--no-prefix", "-U6", "HEAD", "--", ".", ":!node_modules", ":!package-lock.json"]).stdout;
writeFileSync(`${run}/patch.diff`, patch.replace(/^index [0-9a-f]+\.\.[0-9a-f]+.*$/gm, ""));
out.notes.changedFiles = sh("git", ["diff", "--cached", "--name-only", "HEAD"]).stdout.split("\n").filter(Boolean).filter((f) => !f.startsWith("node_modules"));

// gates before the probes are copied in
const tsc = sh("node_modules/.bin/tsc", []);
out.points.tsc = tsc.status === 0 ? W.tsc : 0;
out.notes.tsc = tsc.status === 0 ? "ok" : (tsc.stdout + tsc.stderr).slice(0, 600);
// Two timing-sensitive tests in test/model-catalog.test.ts fail on the untouched starting commit under load
// (checked: base A-U fails them alone), so they cannot count against a run.
const FLAKY = /a probe failure answers 502|a probe that does not answer is cut off/;
const full = () => { const r = sh("npm", ["test"]); const t = /ℹ tests (\d+)/.exec(r.stdout); const failed = [...new Set(r.stdout.split("\n").filter((l) => /^✖/.test(l) && !/failing tests/.test(l)).map((l) => l.replace(/ \([\d.]+ms\)$/, "")))]; const real = failed.filter((n) => !FLAKY.test(n)); return { fail: t ? real.length : -1, ignoredFlaky: failed.length - real.length, tests: t ? Number(t[1]) : 0, tail: real.slice(0, 8) }; };
if (process.env.LATE_FULL) { out.points.full = null; out.notes.full = "deferred to full-gate.mjs, which runs on an idle machine"; }
else {
  let f = full();
  if (f.fail !== 0) { const again = full(); out.notes.fullFirst = f; f = again; }
  out.points.full = f.fail === 0 ? W.full : 0;
  out.notes.full = f;
}

// hidden probes
const probeDir = `/tmp/eval/probes/${task}`;
const files = task === "U" ? ["zz-probe-updates.test.ts"] : ["zz-probe-backup.test.ts"];
for (const file of files) cpSync(`${probeDir}/${file}`, `${g}/test/${file}`);
const probe = (file) => { const r = sh("node", [...NODE, "--test-reporter=spec", `test/${file}`]); return r.stdout + r.stderr; };
const spec = files.map(probe).join("\n");
const passed = (n) => new RegExp(`✔ PROBE${n}\\b`).test(spec);
out.notes.probe = [...spec.matchAll(/^\s*([✔✖]) (PROBE\d+)/gm)].map((m) => `${m[1]}${m[2]}`);
if (task === "U") {
  out.points.unit = [1, 2, 3, 4, 5, 6, 7, 8].filter(passed).length * W.unit;
  const r = spawnSync("node", ["/tmp/eval/probes/U/render-probe.mjs", g], { encoding: "utf8", timeout: 300000 });
  let render = { checks: {}, errors: ["no output"] };
  try { render = JSON.parse(r.stdout.trim().split("\n").pop()); } catch {}
  out.notes.render = { checks: render.checks, errors: render.errors };
  const c = render.checks;
  out.points.R2 = c.R2_shown_with_text_link_newtab ? W.R2 : 0;
  out.points.R1 = c.R2_shown_with_text_link_newtab && c.R1_hidden_when_up_to_date ? W.R1 : 0;
  out.points.R3 = c.R2_shown_with_text_link_newtab && c.R3_footer_unmoved_when_hidden ? W.R3 : 0;
  out.points.R4 = c.R4_44px_under_720 ? W.R4 : 0;
  out.points.R5 = c.R5_styled_as_waiting_on_person ? W.R5 : 0;
} else {
  out.points.p1 = passed(1) ? W.p1 : 0;
  out.points.p2 = passed(2) ? W.p2 : 0;
  out.points.p3 = passed(3) ? W.p3 : 0;
  out.points.p4 = passed(4) ? W.p4 : 0;
}
out.max = W;
writeFileSync(`${run}/grade.json`, JSON.stringify(out, null, 1));
console.log(rid, task, JSON.stringify(out.points));
