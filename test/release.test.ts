import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bumpFiles, bumpFor, disagreements, lastTag, nextVersion, parseCommit, plan, prependSection, readVersions, renderSection, sectionFor, VERSION_FILES, type Commit, type Raw } from "../scripts/release.ts";
import { compareVersions } from "../src/updates/updates.ts";

const ROOT = join(import.meta.dirname, "..");
const real = (): Record<string, string> => Object.fromEntries(VERSION_FILES.map((f) => [f, readFileSync(join(ROOT, f), "utf8")]));
const raw = (subject: string, body = ""): Raw => ({ subject, body });
const parsed = (...subjects: string[]): Commit[] => subjects.map((s) => parseCommit(raw(s))).filter((c): c is Commit => c !== null);

// A version file set that looks like the real one, at version `v`.
function sample(v: string): Record<string, string> {
  return {
    "package.json": `{\n  "name": "deorbital",\n  "version": "${v}",\n  "devDependencies": {\n    "typescript": "^7.0.2"\n  }\n}\n`,
    "package-lock.json": `{\n  "name": "deorbital",\n  "version": "${v}",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "deorbital",\n      "version": "${v}",\n      "devDependencies": {}\n    },\n    "node_modules/typescript": {\n      "version": "7.0.2"\n    }\n  }\n}\n`,
    "desktop/Cargo.toml": `[package]\nname = "deorbital-desktop"\nversion = "${v}"\nrust-version = "1.85"\n\n[dependencies]\ntauri = { version = "2" }\n`,
    "desktop/tauri.conf.json": `{\n  "productName": "Deorbital",\n  "version": "${v}",\n  "identifier": "x"\n}\n`,
    "desktop/Cargo.lock": `[[package]]\nname = "cairo-rs"\nversion = "0.18.5"\n\n[[package]]\nname = "deorbital-desktop"\nversion = "${v}"\ndependencies = [\n "gtk",\n]\n\n[[package]]\nname = "gtk"\nversion = "0.18.2"\n`,
  };
}

test("a commit title is read into type, scope, subject and PR number", () => {
  assert.deepEqual(parseCommit(raw("feat(memory): full-text search (#394)")), { type: "feat", scope: "memory", subject: "full-text search", pr: 394, breaking: false });
  assert.deepEqual(parseCommit(raw("fix: stop the crash")), { type: "fix", scope: "", subject: "stop the crash", pr: null, breaking: false });
  assert.equal(parseCommit(raw("fix(codex): pass a flag (#361) (#365)"))!.pr, 365);
  assert.equal(parseCommit(raw("Merge pull request #125 from l0cky12/forge/settings-redesign")), null);
  assert.equal(parseCommit(raw("Redesign the Bot panel: face and name on top (#348)")), null);
});

test("a breaking change is a ! in the title or a BREAKING CHANGE line in the body", () => {
  assert.equal(parseCommit(raw("refactor(db)!: drop the old table (#1)"))!.breaking, true);
  assert.equal(parseCommit(raw("fix: rename a flag (#2)", "Details\n\nBREAKING CHANGE: the flag is now --x"))!.breaking, true);
  assert.equal(parseCommit(raw("fix: mention BREAKING CHANGE in prose (#3)", "this is not a BREAKING CHANGE: footer"))!.breaking, false);
});

test("the bump follows the 0.x rule", () => {
  assert.equal(bumpFor(parsed("feat(a): x (#1)", "fix: y (#2)")), "minor");
  assert.equal(bumpFor(parsed("fix(a): x (#1)", "chore: y (#2)")), "patch");
  assert.equal(bumpFor(parsed("perf(a): x (#1)")), "patch");
  assert.equal(bumpFor(parsed("chore: x (#1)", "docs: y (#2)", "test: z (#3)", "ci: a (#4)", "refactor: b (#5)", "style: c (#6)")), null);
  assert.equal(bumpFor(parsed("docs!: drop the old guide (#1)", "fix: y (#2)")), "minor");
  assert.equal(bumpFor([]), null);
});

test("the next version stays on 0.x", () => {
  assert.equal(nextVersion("0.1.0", "minor"), "0.2.0");
  assert.equal(nextVersion("0.2.3", "minor"), "0.3.0");
  assert.equal(nextVersion("0.2.3", "patch"), "0.2.4");
  assert.throws(() => nextVersion("1.0.0", "minor"), /0\.x only/);
  assert.throws(() => nextVersion("0.2", "patch"), /not a version/);
});

test("every version the script makes is a newer release the updater reads", () => {
  for (const [from, bump] of [["0.1.0", "minor"], ["0.9.9", "minor"], ["0.2.0", "patch"]] as const) {
    const to = nextVersion(from, bump);
    assert.equal(compareVersions(`v${to}`, `v${from}`), 1);
  }
});

test("the last tag is the highest plain vX.Y.Z", () => {
  assert.equal(lastTag([]), null);
  assert.equal(lastTag(["v0.2.0", "v0.10.0", "v0.9.9"]), "v0.10.0");
  assert.equal(lastTag(["v0.2.0", "v0.3.0-beta", "v1.0.0-rc.1", "nightly", "0.9.0"]), "v0.2.0");
});

test("the five files are bumped in six places and nothing else moves", () => {
  const before = sample("0.1.0");
  const after = bumpFiles(before, "0.2.0");
  assert.deepEqual(readVersions(after).map((f) => f.value), Array(6).fill("0.2.0"));
  for (const file of Object.keys(before)) {
    assert.equal(after[file], before[file]!.replace(/0\.1\.0/g, "0.2.0"), file);
  }
  assert.match(after["desktop/Cargo.lock"]!, /name = "deorbital-desktop"\nversion = "0\.2\.0"/);
  assert.match(after["desktop/Cargo.lock"]!, /name = "gtk"\nversion = "0\.18\.2"/);
  assert.match(after["package-lock.json"]!, /"version": "7\.0\.2"/);
  assert.match(after["desktop/Cargo.toml"]!, /rust-version = "1\.85"/);
});

test("the real files bump with no change but the version", () => {
  const before = real();
  const after = bumpFiles(before, "9.9.9");
  for (const file of VERSION_FILES) {
    const lines = after[file]!.split("\n");
    const was = before[file]!.split("\n");
    assert.equal(lines.length, was.length, file);
    const changed = lines.filter((l, i) => l !== was[i]);
    assert.ok(changed.length > 0 && changed.every((l) => l.includes("9.9.9")), file);
    assert.equal(changed.length, readVersions(before).filter((f) => f.file === file).length, file);
  }
});

test("a file whose version spot is missing or doubled stops the bump with the file's name", () => {
  const doubled = { ...sample("0.1.0"), "desktop/tauri.conf.json": `{\n  "version": "0.1.0",\n  "version": "0.1.0"\n}\n` };
  assert.throws(() => bumpFiles(doubled, "0.2.0"), /desktop\/tauri\.conf\.json: found 2 places/);
  const { "desktop/Cargo.lock": _gone, ...missing } = sample("0.1.0");
  assert.throws(() => bumpFiles(missing, "0.2.0"), /desktop\/Cargo\.lock is missing/);
  assert.throws(() => bumpFiles(sample("0.1.0"), "0.2.0\"; rm -rf /"), /not a version/);
});

test("the version files agree in this repo", () => {
  assert.deepEqual(disagreements(readVersions(real())), []);
});

test("the agreement check names the file and value that differ, and passes when all agree", () => {
  assert.deepEqual(disagreements(readVersions(sample("0.3.1"))), []);
  const drift = { ...sample("0.3.1"), "desktop/Cargo.toml": sample("0.3.0")["desktop/Cargo.toml"]! };
  assert.deepEqual(disagreements(readVersions(drift)), ["desktop/Cargo.toml ([package] version) is 0.3.0, but package.json (version) is 0.3.1"]);
  const lockDrift = { ...sample("0.3.1"), "package-lock.json": sample("0.3.1")["package-lock.json"]!.replace(/(\n      "version": ")0\.3\.1/, "$10.3.0") };
  assert.deepEqual(disagreements(readVersions(lockDrift)), ['package-lock.json (packages[""].version) is 0.3.0, but package.json (version) is 0.3.1']);
  const cargoLock = { ...sample("0.3.1"), "desktop/Cargo.lock": sample("0.3.0")["desktop/Cargo.lock"]! };
  assert.match(disagreements(readVersions(cargoLock)).join("\n"), /desktop\/Cargo\.lock \(package "deorbital-desktop"\) is 0\.3\.0/);
});

const REPO = "o/r";
const COMMITS = parsed("feat(memory): search (#394)", "fix(chat): keep it usable (#385)", "chore: tidy (#9)", "perf(chat): once per frame (#371)", "refactor(db)!: drop a table (#5)", "feat: another (#6)");

test("the changelog section groups by type, links each PR, and leaves out what is not releasable", () => {
  assert.equal(
    renderSection("0.2.0", "2026-12-05", COMMITS, REPO),
    [
      "## 0.2.0 - 2026-12-05",
      "",
      "### Breaking changes",
      "",
      "- db: drop a table ([#5](https://github.com/o/r/pull/5))",
      "",
      "### Features",
      "",
      "- memory: search ([#394](https://github.com/o/r/pull/394))",
      "- another ([#6](https://github.com/o/r/pull/6))",
      "",
      "### Fixes",
      "",
      "- chat: keep it usable ([#385](https://github.com/o/r/pull/385))",
      "",
      "### Performance",
      "",
      "- chat: once per frame ([#371](https://github.com/o/r/pull/371))",
    ].join("\n"),
  );
});

test("a new section goes on top, and a version cannot be added twice", () => {
  const first = prependSection(null, "## 0.2.0 - 2026-12-05\n\n### Fixes\n\n- a", "0.2.0");
  assert.equal(first, "# Changelog\n\n## 0.2.0 - 2026-12-05\n\n### Fixes\n\n- a\n");
  const second = prependSection(first, "## 0.2.1 - 2026-12-06\n\n### Fixes\n\n- b", "0.2.1");
  assert.equal(second, "# Changelog\n\n## 0.2.1 - 2026-12-06\n\n### Fixes\n\n- b\n\n## 0.2.0 - 2026-12-05\n\n### Fixes\n\n- a\n");
  assert.throws(() => prependSection(second, "## 0.2.1 - x", "0.2.1"), /already has a section for 0\.2\.1/);
  assert.equal(prependSection("# Changelog\n", "## 0.2.0 - x", "0.2.0"), "# Changelog\n\n## 0.2.0 - x\n");
});

test("the release body is the section's entries, and 0.2.0 is not mistaken for 0.2.01", () => {
  const log = "# Changelog\n\n## 0.2.1 - d\n\n### Fixes\n\n- b\n\n## 0.2.0 - d\n\n### Fixes\n\n- a\n";
  assert.equal(sectionFor(log, "0.2.0"), "### Fixes\n\n- a");
  assert.equal(sectionFor(log, "0.2.1"), "### Fixes\n\n- b");
  assert.equal(sectionFor(log, "0.2.01"), null);
  assert.equal(sectionFor(log, "0.3.0"), null);
});

const input = (over: Partial<Parameters<typeof plan>[0]> = {}): Parameters<typeof plan>[0] => ({
  files: sample("0.1.0"),
  changelog: null,
  merged: [],
  existing: [],
  commits: [raw("feat(a): x (#1)"), raw("chore: y (#2)")],
  date: "2026-12-05",
  repo: REPO,
  ...over,
});

test("the first release is 0.2.0 from 0.1.0 when there is no tag", () => {
  const p = plan(input());
  assert.ok(p.created);
  assert.equal(p.tag, "v0.2.0");
  assert.deepEqual(readVersions(p.files).map((f) => f.value), Array(6).fill("0.2.0"));
  assert.match(p.files["CHANGELOG.md"]!, /^# Changelog\n\n## 0\.2\.0 - 2026-12-05\n/);
  assert.equal(p.notes, "### Features\n\n- a: x ([#1](https://github.com/o/r/pull/1))");
});

test("nothing is released when no commit since the tag is releasable, and the tag is reported for the release check", () => {
  const p = plan(input({ files: sample("0.2.0"), merged: ["v0.2.0"], commits: [raw("chore(release): v0.2.0"), raw("docs: a (#3)"), raw("Merge pull request #4 from x/y")] }));
  assert.equal(p.created, false);
  assert.equal(p.tag, "v0.2.0");
  assert.equal(plan(input({ commits: [] })).created, false);
});

test("a patch release follows the last tag", () => {
  const p = plan(input({ files: sample("0.2.0"), merged: ["v0.2.0"], commits: [raw("fix: z (#7)")] }));
  assert.ok(p.created);
  assert.equal(p.tag, "v0.2.1");
});

test("a release is refused when the files disagree, when the tag and package.json disagree, or when the tag exists elsewhere", () => {
  const drift = { ...sample("0.1.0"), "desktop/tauri.conf.json": sample("0.1.1")["desktop/tauri.conf.json"]! };
  assert.throws(() => plan(input({ files: drift })), /desktop\/tauri\.conf\.json \(version\) is 0\.1\.1/);
  assert.throws(() => plan(input({ merged: ["v0.3.0"] })), /package\.json says 0\.1\.0 but the last release tag is v0\.3\.0/);
  assert.throws(() => plan(input({ existing: ["v0.2.0"] })), /v0\.2\.0 already exists/);
});

test("a run after a release finds nothing, so two runs in a row make one release", () => {
  const first = plan(input());
  assert.ok(first.created);
  const second = plan(input({ files: { ...first.files }, changelog: first.files["CHANGELOG.md"]!, merged: [first.tag], existing: [first.tag], commits: [raw(`chore(release): ${first.tag}`)] }));
  assert.equal(second.created, false);
  assert.equal(second.tag, "v0.2.0");
});
