import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Claims the remaining docs make about the code, checked so the text cannot drift from it.

const ROOT = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// A missing directory is an empty one.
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

const DOCS = ["AGENTS.md", "README.md", ...walk("docs").filter((p) => p.endsWith(".md")), ...walk("bench").filter((p) => p.endsWith(".md"))].filter((p) => existsSync(join(ROOT, p)));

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
