import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Facts that used to be prose in AGENTS.md, SKILL.md and the feature recipes,
// checked against the code so the text cannot drift from it.

const ROOT = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// A missing directory is an empty one: the doc-ablation eval deletes docs and skills, and the checks must still run.
function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(join(ROOT, dir))) return out;
  for (const name of readdirSync(join(ROOT, dir))) {
    const p = join(dir, name);
    if (name === "node_modules" || name === ".git") continue;
    if (statSync(join(ROOT, p)).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const SKILL_DIR = ".cursor/skills/verify-deorbital";
const SKILL_MD = walk(SKILL_DIR).filter((p) => p.endsWith(".md"));
const DOCS = ["AGENTS.md", "DESIGN.md", "PRODUCT.md", "README.md", ...walk("docs").filter((p) => p.endsWith(".md")), ...SKILL_MD, ...walk("bench").filter((p) => p.endsWith(".md"))].filter((p) => existsSync(join(ROOT, p)));

test("every repo path a doc names in backticks exists", () => {
  const missing: string[] = [];
  for (const doc of DOCS) {
    // A path that is the text of a web link (`src/tabwin.c`](https://...) belongs to another repo.
    for (const m of read(doc).matchAll(/`((?:src|test|client|docs|bench|scripts|\.cursor|\.github)\/[^`\s<>*$]+)`(?!\]\()/g)) {
      const path = m[1]!.replace(/[:,.)]+$/, "").replace(/:\d+$/, "");
      if (!existsSync(join(ROOT, path))) missing.push(`${doc}: ${path}`);
    }
  }
  assert.deepEqual(missing, []);
});

const HAS_SKILL = existsSync(join(ROOT, SKILL_DIR));
const skillTest = (name: string, fn: () => void) => test(name, { skip: !HAS_SKILL && "skill not present" }, fn);

skillTest("verify-deorbital: $S/<script> names a script, and vd.mjs <command> names a command it runs", () => {
  const vd = read(`${SKILL_DIR}/scripts/vd.mjs`);
  const commands = new Set([...vd.matchAll(/case "([a-z-]+)"/g)].map((m) => m[1]!));
  const scripts = new Set(readdirSync(join(ROOT, SKILL_DIR, "scripts")));
  const bad: string[] = [];
  for (const doc of SKILL_MD) {
    const text = read(doc);
    for (const m of text.matchAll(/\$S\/([\w.-]+)/g)) if (!scripts.has(m[1]!)) bad.push(`${doc}: $S/${m[1]}`);
    for (const m of text.matchAll(/vd\.mjs ([a-z][a-z-]*)/g)) if (!commands.has(m[1]!)) bad.push(`${doc}: vd.mjs ${m[1]}`);
  }
  assert.deepEqual(bad, []);
});

skillTest("verify-deorbital: every #id a recipe selects is an id on a page, and every /api path is a route", () => {
  const pages = walk("src/web").filter((p) => p.endsWith(".html")).map(read).join("\n");
  const routes = read("src/web/server.ts") + walk("src/web").filter((p) => p.endsWith(".ts")).map(read).join("\n");
  const bad: string[] = [];
  for (const doc of SKILL_MD) {
    const text = read(doc);
    // A `count` line asserts an element is gone, so its id is not on any page.
    for (const m of text.split("\n").filter((l) => !l.includes("vd.mjs count")).join("\n").matchAll(/--selector "#([\w-]+)/g)) {
      if (!new RegExp(`id=["']${m[1]}["']|id: ?["']${m[1]}["']|\\.id = ["']${m[1]}["']`).test(pages)) bad.push(`${doc}: #${m[1]}`);
    }
    for (const m of text.matchAll(/vd\.mjs api [A-Z]+ (\/api\/[\w/<>-]*)/g)) {
      const literal = m[1]!.split("/").filter((seg) => seg && !seg.startsWith("<"));
      const [first, second] = [literal[1], literal[2]];
      if (!routes.includes(`/api/${first}`) || (second && !routes.includes(second))) bad.push(`${doc}: ${m[1]}`);
    }
  }
  assert.deepEqual(bad, []);
});

skillTest("verify-deorbital features: each file has an H1, one paragraph, then the four H2 sections in order, and is listed in the index", () => {
  const dir = `${SKILL_DIR}/features`;
  const index = read(`${dir}/README.md`);
  const files = readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".md") && f !== "README.md");
  const bad: string[] = [];
  for (const file of files) {
    const text = read(`${dir}/${file}`);
    const h2 = [...text.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    if (!/^# .+\n\n[^#\n].+\n\n## /.test(text)) bad.push(`${file}: needs an H1 and one paragraph before the first H2`);
    if (h2.join("|") !== "Sub-features|How to get to it (user POV)|Driving it with vd.mjs|Gotchas") bad.push(`${file}: H2 sections are ${JSON.stringify(h2)}`);
    if (!index.includes(`(${file})`)) bad.push(`${file}: not linked from features/README.md`);
  }
  for (const m of index.matchAll(/\]\(([\w-]+\.md)\)/g)) if (!files.includes(m[1]!)) bad.push(`README.md links ${m[1]}, which does not exist`);
  assert.deepEqual(bad, []);
});

test("every DEORBITAL_ variable the code reads is in the README, and the README names no other", () => {
  const code = [...walk("src"), ...walk("client")].filter((p) => /\.(ts|mjs|js|html)$/.test(p) && !p.includes("/test/"));
  const used = new Set(code.flatMap((p) => [...read(p).matchAll(/DEORBITAL_[A-Z_]+/g)].map((m) => m[0])));
  const documented = new Set([...read("README.md").matchAll(/DEORBITAL_[A-Z_]+/g)].map((m) => m[0]));
  const NOT_USER_FACING = new Set<string>([
    "DEORBITAL_RELAY_TOKEN", // set by the app for the relay it starts
    "DEORBITAL_HELPER_SCRIPT", // the Windows client passes its helper's path to PowerShell
  ]);
  assert.deepEqual([...used].filter((v) => !documented.has(v) && !NOT_USER_FACING.has(v)).sort(), [], "read by the code, missing from README.md");
  assert.deepEqual([...documented].filter((v) => !used.has(v)).sort(), [], "in README.md, read by no code");
});

test("CI runs the checks package.json defines, on the Node version engines asks for", () => {
  const pkg = JSON.parse(read("package.json")) as { engines: { node: string }; scripts: Record<string, string> };
  const ci = read(".github/workflows/ci.yml");
  for (const script of ["typecheck", "test", "test:client"]) {
    assert.ok(pkg.scripts[script], `package.json has no "${script}" script`);
    assert.match(ci, new RegExp(`npm run ${script}\\b`), `ci.yml does not run npm run ${script}`);
  }
  const major = /(\d+)/.exec(pkg.engines.node)![1];
  assert.match(ci, new RegExp(`node-version: ${major}\\b`));
});

test("docs/job-states.md names every job state in the code and only functions that exist", { skip: !existsSync(join(ROOT, "docs/job-states.md")) && "page not present" }, () => {
  const doc = read("docs/job-states.md");
  const union = /type JobStatus =([^;]+);/.exec(read("src/queue/queue.ts"))![1]!;
  const states = [...union.matchAll(/"(\w+)"/g)].map((m) => m[1]!);
  assert.deepEqual(states.filter((s) => !doc.includes(`\`${s}\``)), [], "states the page does not name");
  const code = read("src/queue/queue.ts") + read("src/queue/worker.ts") + read("src/main.ts");
  const calls = [...doc.matchAll(/`(\w+)\(\)`/g)].map((m) => m[1]!);
  assert.deepEqual(calls.filter((fn) => !code.includes(fn)), [], "functions the page names that the code lacks");
});
