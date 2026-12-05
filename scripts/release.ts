// Cuts the nightly release: picks the next 0.x version from the commits on main, rewrites the version files and writes the changelog section.
// Usage: node scripts/release.ts bump [--dry-run]   decide and (unless --dry-run) rewrite the files; the workflow commits, tags and publishes.
//        node scripts/release.ts notes [tag]        print a release's changelog section, the body of its GitHub release.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Raw = { subject: string; body: string };
export type Commit = { type: string; scope: string; subject: string; pr: number | null; breaking: boolean };
export type Bump = "minor" | "patch";

const HEADER = /^([a-z]+)(?:\(([^)]*)\))?(!)?: (.+)$/;
const PR_SUFFIX = /\s*\(#(\d+)\)\s*$/;
const TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

/** Reads one squash title (`type(scope): subject (#12)`). Anything else, such as an old merge commit, is not a conventional commit and is left out. */
export function parseCommit({ subject, body }: Raw): Commit | null {
  const m = HEADER.exec(subject.trim());
  if (!m) return null;
  const pr = PR_SUFFIX.exec(m[4]!);
  return {
    type: m[1]!,
    scope: m[2] ?? "",
    subject: m[4]!.replace(PR_SUFFIX, ""),
    pr: pr ? Number(pr[1]) : null,
    breaking: m[3] === "!" || /^BREAKING[ -]CHANGE:/m.test(body),
  };
}

/** The 0.x rule: a feature or a breaking change moves the minor number, a fix or a performance change moves the patch, and nothing else is a release. */
export function bumpFor(commits: Commit[]): Bump | null {
  if (commits.some((c) => c.breaking || c.type === "feat")) return "minor";
  if (commits.some((c) => c.type === "fix" || c.type === "perf")) return "patch";
  return null;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function nextVersion(current: string, bump: Bump): string {
  const m = SEMVER.exec(current);
  if (!m) throw new Error(`"${current}" is not a version like 0.1.0`);
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (major !== 0) throw new Error(`The release rules cover 0.x only and the version is ${current}. Decide the 1.0 rules first.`);
  return bump === "minor" ? `0.${minor + 1}.0` : `0.${minor}.${patch + 1}`;
}

/** The newest plain `vX.Y.Z` tag. Tags such as `v1.0.0-beta` are not releases to the updater, so they are not releases here either. */
export function lastTag(tags: string[]): string | null {
  const parts = (t: string) => TAG.exec(t)!.slice(1).map(Number);
  const plain = tags.filter((t) => TAG.test(t));
  plain.sort((a, b) => {
    const [x, y] = [parts(a), parts(b)];
    return (x[0]! - y[0]!) || (x[1]! - y[1]!) || (x[2]! - y[2]!);
  });
  return plain.at(-1) ?? null;
}

type Spot = { file: string; where: string; pattern: RegExp };

/** Every place the version lives. Each pattern captures the text before the number, the number, and the closing quote, and must match once. */
export const SPOTS: Spot[] = [
  { file: "package.json", where: "version", pattern: /^(  "version": ")([^"]*)(")/gm },
  { file: "package-lock.json", where: "version", pattern: /^(  "version": ")([^"]*)(")/gm },
  { file: "package-lock.json", where: 'packages[""].version', pattern: /^(    "": \{\n      "name": "[^"]*",\n      "version": ")([^"]*)(")/gm },
  { file: "desktop/Cargo.toml", where: "[package] version", pattern: /^(\[package\]\n(?:(?!\[).*\n)*?version = ")([^"]*)(")/gm },
  { file: "desktop/tauri.conf.json", where: "version", pattern: /^(  "version": ")([^"]*)(")/gm },
  { file: "desktop/Cargo.lock", where: 'package "deorbital-desktop"', pattern: /^(name = "deorbital-desktop"\nversion = ")([^"]*)(")/gm },
];

export const VERSION_FILES = [...new Set(SPOTS.map((s) => s.file))];

function find(spot: Spot, files: Record<string, string>): RegExpMatchArray {
  const text = files[spot.file];
  if (text === undefined) throw new Error(`${spot.file} is missing.`);
  const found = [...text.matchAll(spot.pattern)];
  if (found.length !== 1) throw new Error(`${spot.file}: found ${found.length} places for ${spot.where}, expected 1.`);
  return found[0]!;
}

export type Found = { file: string; where: string; value: string };

export function readVersions(files: Record<string, string>): Found[] {
  return SPOTS.map((s) => ({ file: s.file, where: s.where, value: find(s, files)[2]! }));
}

/** One line per place whose version differs from package.json's. Empty when all agree. */
export function disagreements(found: Found[]): string[] {
  const want = found[0]!;
  return found.filter((f) => f.value !== want.value).map((f) => `${f.file} (${f.where}) is ${f.value}, but ${want.file} (${want.where}) is ${want.value}`);
}

/** Rewrites only the version text, so the rest of each file stays byte for byte as it was. */
export function bumpFiles(files: Record<string, string>, version: string): Record<string, string> {
  if (!SEMVER.test(version)) throw new Error(`"${version}" is not a version like 0.2.0.`);
  const out: Record<string, string> = {};
  for (const spot of SPOTS) {
    find(spot, { [spot.file]: out[spot.file] ?? files[spot.file]! });
    out[spot.file] = (out[spot.file] ?? files[spot.file]!).replace(spot.pattern, (_all, before: string, _old: string, after: string) => before + version + after);
  }
  return out;
}

const GROUPS: { title: string; has: (c: Commit) => boolean }[] = [
  { title: "Breaking changes", has: (c) => c.breaking },
  { title: "Features", has: (c) => c.type === "feat" },
  { title: "Fixes", has: (c) => c.type === "fix" },
  { title: "Performance", has: (c) => c.type === "perf" },
];

/** A breaking commit is listed once, under Breaking changes. Types that do not make a release (chore, docs, test) are left out. */
export function renderSection(version: string, date: string, commits: Commit[], repo: string): string {
  const lines = [`## ${version} - ${date}`];
  const listed = new Set<Commit>();
  for (const group of GROUPS) {
    const mine = commits.filter((c) => !listed.has(c) && group.has(c));
    if (mine.length === 0) continue;
    lines.push("", `### ${group.title}`, "");
    for (const c of mine) {
      listed.add(c);
      lines.push(`- ${c.scope ? `${c.scope}: ` : ""}${c.subject}${c.pr ? ` ([#${c.pr}](https://github.com/${repo}/pull/${c.pr}))` : ""}`);
    }
  }
  return lines.join("\n");
}

const CHANGELOG_HEAD = "# Changelog\n\n";

/** Puts the new section above the older ones. A second section for the same version is a bug, so it throws. */
export function prependSection(changelog: string | null, section: string, version: string): string {
  if (changelog === null) return `${CHANGELOG_HEAD}${section}\n`;
  if (new RegExp(`^## ${version.replaceAll(".", "\\.")}( |$)`, "m").test(changelog)) throw new Error(`CHANGELOG.md already has a section for ${version}.`);
  const at = changelog.search(/^## /m);
  return at < 0 ? `${changelog.trimEnd()}\n\n${section}\n` : `${changelog.slice(0, at)}${section}\n\n${changelog.slice(at)}`;
}

/** The entries of one release, without the heading line. This is the body of its GitHub release. */
export function sectionFor(changelog: string, version: string): string | null {
  const start = new RegExp(`^## ${version.replaceAll(".", "\\.")}( .*)?$`, "m").exec(changelog);
  if (!start) return null;
  const rest = changelog.slice(start.index + start[0].length);
  const end = rest.search(/^## /m);
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}

export type Plan = { created: false; tag: string | null; reason: string } | { created: true; tag: string; version: string; notes: string; files: Record<string, string> };

export type PlanInput = {
  files: Record<string, string>;
  changelog: string | null;
  /** Tags in main's history. */
  merged: string[];
  /** Every tag in the repository. */
  existing: string[];
  /** Commits on main since the last tag, newest first. */
  commits: Raw[];
  date: string;
  repo: string;
};

export function plan({ files, changelog, merged, existing, commits, date, repo }: PlanInput): Plan {
  const last = lastTag(merged);
  const parsed = commits.map(parseCommit).filter((c): c is Commit => c !== null);
  const bump = bumpFor(parsed);
  if (bump === null) {
    return { created: false, tag: last, reason: `no feat, fix, perf or breaking commit ${last ? `since ${last}` : "in main's history"}.` };
  }
  const found = readVersions(files);
  const wrong = disagreements(found);
  if (wrong.length) throw new Error(`The version files disagree, so nothing was released:\n${wrong.join("\n")}`);
  const current = found[0]!.value;
  if (last && last !== `v${current}`) throw new Error(`package.json says ${current} but the last release tag is ${last}, so nothing was released. Make them agree first.`);
  const version = nextVersion(current, bump);
  const tag = `v${version}`;
  if (existing.includes(tag)) throw new Error(`The tag ${tag} already exists but is not in main's history, so nothing was released.`);
  const section = renderSection(version, date, parsed, repo);
  const next = { ...bumpFiles(files, version), "CHANGELOG.md": prependSection(changelog, section, version) };
  return { created: true, tag, version, notes: sectionFor(next["CHANGELOG.md"], version)!, files: next };
}

const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

function readCommits(range: string): Raw[] {
  return git("log", "--first-parent", "--format=%s%x1f%b%x1e", range)
    .split("\x1e")
    .filter((r) => r.trim() !== "")
    .map((r) => {
      const [subject = "", body = ""] = r.split("\x1f");
      return { subject: subject.trim(), body };
    });
}

const lines = (text: string): string[] => text.split("\n").filter((l) => l !== "");

/** Appends to the file GitHub Actions reads step outputs from. Outside Actions it prints nothing. */
function output(name: string, value: string): void {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function bump(root: string, dryRun: boolean): void {
  const files: Record<string, string> = {};
  for (const f of VERSION_FILES) files[f] = readFileSync(join(root, f), "utf8");
  const changelogPath = join(root, "CHANGELOG.md");
  const merged = lines(git("tag", "--merged", "HEAD"));
  const last = lastTag(merged);
  const result = plan({
    files,
    changelog: existsSync(changelogPath) ? readFileSync(changelogPath, "utf8") : null,
    merged,
    existing: lines(git("tag", "--list")),
    commits: readCommits(last ? `${last}..HEAD` : "HEAD"),
    date: new Date().toISOString().slice(0, 10),
    repo: process.env.GITHUB_REPOSITORY ?? "l0cky12/Deorbital",
  });
  if (!result.created) {
    console.log(`Nothing to release: ${result.reason}`);
    if (!dryRun) {
      output("created", "false");
      output("tag", result.tag ?? "");
    }
    return;
  }
  console.log(`Next version: ${result.version}\n\n${result.notes}`);
  if (dryRun) return;
  for (const [file, text] of Object.entries(result.files)) writeFileSync(join(root, file), text);
  output("created", "true");
  output("tag", result.tag);
}

function notes(root: string, tag: string | undefined): void {
  const wanted = tag ?? lastTag(lines(git("tag", "--merged", "HEAD")));
  if (!wanted || !TAG.test(wanted)) throw new Error(`There is no release tag to write notes for${tag ? `: "${tag}" is not like v1.2.3` : ""}.`);
  const path = join(root, "CHANGELOG.md");
  const section = existsSync(path) ? sectionFor(readFileSync(path, "utf8"), wanted.slice(1)) : null;
  if (section === null) throw new Error(`CHANGELOG.md has no section for ${wanted}.`);
  console.log(section);
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const root = join(import.meta.dirname, "..");
  try {
    if (command === "bump") bump(root, args.includes("--dry-run"));
    else if (command === "notes") notes(root, args[0]);
    else {
      console.error("Usage: node scripts/release.ts bump [--dry-run] | notes [tag]");
      process.exit(2);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(process.env.GITHUB_ACTIONS ? `::error::${message.replaceAll("\n", "%0A")}` : message);
    process.exit(1);
  }
}
