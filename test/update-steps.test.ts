import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { confirmUpdate, GUARD_TIMEOUT_MS, HEALTH_TIMEOUT_MS, settleInterrupted } from "../src/updates/confirm.ts";
import { desktopChanged } from "../src/updates/desktop.ts";
import { exec, type Exec } from "../src/updates/exec.ts";
import { guard } from "../src/updates/guard.ts";
import { type Journal, readJournal, writeJournal } from "../src/updates/journal.ts";
import { answers } from "../src/updates/probe.ts";
import { appendLog, runSteps, type Step } from "../src/updates/steps.ts";
import { dataDirOf, git, tools, update, world } from "./fixtures/update-world.ts";

// The step runner, the rollback after a failed step, the confirm after the restart, the boot guard, and the rule for when the
// desktop shell is rebuilt (#403). Fake clocks, fake npm, cargo and probes; real git in a temp folder.

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-steps-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const head = (app: string) => git(app, "rev-parse", "HEAD");
const marker = (app: string) => readFileSync(join(app, "node_modules", "marker"), "utf8");

const blank = (ids: string[]): Journal => ({
  tag: "v0.2.0", fromVersion: "0.1.0", toVersion: "0.2.0", from: "", to: null, startedAt: 0, finishedAt: null, restartedAt: null, outcome: "running",
  step: null, failedStep: null, message: null, dbSnapshot: null, rolledBack: false, steps: ids.map((id) => ({ id, label: id, state: "pending" as const })), log: [], notices: [],
});

// ---------- the step runner

test("the runner records each step as it starts and ends, and saves between", async () => {
  const journal = blank(["a", "b"]);
  const saved: string[] = [];
  const steps: Step[] = [
    { id: "a", run: async () => void saved.push("a ran") },
    { id: "b", run: async () => ({ skipped: "nothing to do" }) },
  ];
  assert.equal(await runSteps(steps, journal, (j) => saved.push(j.steps.map((s) => s.state[0]).join(""))), true);
  assert.deepEqual(saved, ["rp", "a ran", "dp", "dr", "ds"]);
  assert.deepEqual(journal.steps.map((s) => [s.state, s.note]), [["done", undefined], ["skipped", "nothing to do"]]);
});

test("the runner stops at the first failure, keeps its reason, and leaves later steps pending", async () => {
  const journal = blank(["a", "b", "c"]);
  const ran: string[] = [];
  const steps: Step[] = [
    { id: "a", run: async () => void ran.push("a") },
    { id: "b", run: async () => { throw new Error("b broke"); } },
    { id: "c", run: async () => void ran.push("c") },
  ];
  assert.equal(await runSteps(steps, journal, () => {}), false);
  assert.deepEqual(ran, ["a"]);
  assert.deepEqual(journal.steps.map((s) => s.state), ["done", "failed", "pending"]);
  assert.equal(journal.failedStep, "b");
  assert.equal(journal.message, "b broke");
});

test("the log keeps the last 40 lines and cuts long ones", () => {
  const journal = blank([]);
  appendLog(journal, Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n"));
  appendLog(journal, `${"x".repeat(1000)}\n\n  \n`);
  assert.equal(journal.log.length, 40);
  assert.equal(journal.log[0], "line 21");
  assert.equal(journal.log.at(-1)!.length, 300);
});

// ---------- a failing step rolls the checkout back

test("a typecheck that fails puts main and node_modules back, shows the compiler's lines, and does not restart", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const before = head(app);
  const { journal, restarts } = await update(app, "v0.2.0", tools({ typecheck: "fails" }).run);
  assert.equal(journal.outcome, "failed");
  assert.equal(journal.failedStep, "typecheck");
  assert.match(journal.message!, /does not pass npm run typecheck/);
  assert.ok(journal.log.some((l) => /error TS2304/.test(l)), "the log tail has the compiler's error");
  assert.equal(journal.rolledBack, true);
  assert.equal(head(app), before);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
  assert.equal(marker(app), "old");
  assert.equal(existsSync(join(app, "node_modules.update-old")), false);
  assert.equal(restarts, 0);
  assert.deepEqual(journal.steps.map((s) => s.state).slice(3), ["done", "failed", "pending", "pending", "pending", "pending"]);
  assert.equal(readJournal(dataDirOf(app))!.outcome, "failed", "what Settings reads is the same");
});

test("a tracked file edited while the update ran is never overwritten by the rollback, which says so", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const base = tools({ typecheck: "fails" }).run;
  const run: Exec = async (file, args, options) => {
    if (file === "npm" && args[0] === "run") writeFileSync(join(app, "VERSION"), "my edit");
    return base(file, args, options);
  };
  const { journal } = await update(app, "v0.2.0", run);
  assert.equal(journal.outcome, "failed");
  assert.match(journal.message!, /Putting main back failed/);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "my edit");
  assert.equal(marker(app), "new", "the old dependencies do not go back under a commit that did not");
  assert.equal(readFileSync(join(app, "node_modules.update-old", "marker"), "utf8"), "old", "they wait beside it");
  assert.equal(journal.rolledBack, false);
});

test("each failing step leaves the old version in place and names itself: fetch, install, switch, typecheck", async () => {
  const outcomes: Record<string, [string | null, string, boolean]> = {};
  for (const which of ["fetch", "install", "switch", "typecheck"]) {
    const { app, release } = world(mkdtempSync(join(tmp, `${which}-`)));
    release("0.2.0");
    const before = head(app);
    const tag = which === "fetch" ? "v0.9.0" : "v0.2.0";
    const afterMerge = which === "switch" ? (stage: string) => rmSync(join(stage, "node_modules"), { recursive: true }) : undefined;
    const { journal } = await update(app, tag, tools({ npm: which === "install" ? "fails" : "installs", typecheck: which === "typecheck" ? "fails" : "passes", afterMerge }).run);
    outcomes[which] = [journal.failedStep, journal.outcome, head(app) === before && marker(app) === "old"];
  }
  assert.deepEqual(outcomes, {
    fetch: ["fetch", "failed", true],
    install: ["install", "failed", true],
    switch: ["switch", "failed", true],
    typecheck: ["typecheck", "failed", true],
  });
});

// ---------- the desktop step

/** Writes desktop/ files into the seed clone and publishes them as release `version`. */
function desktopRelease(seed: string, version: string, over: { cargoToml?: string; lock?: string; conf?: Record<string, unknown>; extra?: string } = {}) {
  mkdirSync(join(seed, "desktop", "src"), { recursive: true });
  writeFileSync(join(seed, "desktop", "Cargo.toml"), over.cargoToml ?? `[package]\nname = "deorbital-desktop"\nversion = "${version}"\nedition = "2024"\n\n[dependencies]\ntauri = { version = "2" }\n`);
  writeFileSync(join(seed, "desktop", "Cargo.lock"), over.lock ?? `[[package]]\nname = "tauri"\nversion = "2.1.0"\n\n[[package]]\nname = "deorbital-desktop"\nversion = "${version}"\ndependencies = ["tauri"]\n`);
  writeFileSync(join(seed, "desktop", "tauri.conf.json"), JSON.stringify({ productName: "Deorbital", version, ...over.conf }, null, 2));
  writeFileSync(join(seed, "desktop", "src", "main.rs"), over.extra ?? "fn main() {}\n");
  writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "deorbital", version }));
  writeFileSync(join(seed, "package-lock.json"), JSON.stringify({ name: "deorbital", version, lockfileVersion: 3, packages: {} }));
  git(seed, "add", ".");
  git(seed, "commit", "-m", `release ${version}`);
  git(seed, "tag", `v${version}`);
  git(seed, "push", "origin", "main", `v${version}`);
}

const bothCommits = (app: string, a: string, b: string) => ({ root: app, from: git(app, "rev-parse", `${a}^{commit}`), to: git(app, "rev-parse", `${b}^{commit}`), run: exec });

test("desktop/ counts as changed for a source change, but not when only the three version files carry the release bump", async () => {
  const { app, seed } = world(tmp);
  desktopRelease(seed, "0.2.0");
  desktopRelease(seed, "0.2.1"); // only the version of the three files differs
  desktopRelease(seed, "0.2.2", { extra: "fn main() { println!(); }\n" });
  git(app, "fetch", "--tags", "origin");
  assert.equal(await desktopChanged(bothCommits(app, "v0.2.0", "v0.2.1")), false, "the release bump alone");
  assert.equal(await desktopChanged(bothCommits(app, "v0.2.1", "v0.2.2")), true, "a source file");
  assert.equal(await desktopChanged(bothCommits(app, "v0.1.0", "v0.1.0")), false, "no difference");
  assert.equal(await desktopChanged(bothCommits(app, "v0.1.0", "v0.2.0")), true, "desktop/ appears");
});

test("a change to one of the three files beyond its own version still counts: a dependency, another crate in the lock, another config key", async () => {
  const { app, seed } = world(tmp);
  const lock = (version: string, tauri: string) => `[[package]]\nname = "tauri"\nversion = "${tauri}"\n\n[[package]]\nname = "deorbital-desktop"\nversion = "${version}"\ndependencies = ["tauri"]\n`;
  desktopRelease(seed, "0.2.0");
  desktopRelease(seed, "0.2.1", { cargoToml: `[package]\nname = "deorbital-desktop"\nversion = "0.2.1"\nedition = "2024"\n\n[dependencies]\ntauri = { version = "3" }\n` });
  desktopRelease(seed, "0.3.0");
  desktopRelease(seed, "0.3.1", { lock: lock("0.3.1", "2.2.0") });
  desktopRelease(seed, "0.4.0");
  desktopRelease(seed, "0.4.1", { conf: { app: { windows: [] } } });
  git(app, "fetch", "--tags", "origin");
  assert.equal(await desktopChanged(bothCommits(app, "v0.2.0", "v0.2.1")), true, "tauri 2 to 3 in Cargo.toml");
  assert.equal(await desktopChanged(bothCommits(app, "v0.3.0", "v0.3.1")), true, "tauri 2.1.0 to 2.2.0 in Cargo.lock");
  assert.equal(await desktopChanged(bothCommits(app, "v0.4.0", "v0.4.1")), true, "a new key in tauri.conf.json");
});

test("a release whose only desktop/ change is the version bump never reaches cargo", async () => {
  const { app, seed } = world(tmp);
  desktopRelease(seed, "0.2.0");
  git(app, "pull", "--ff-only", "origin", "main");
  desktopRelease(seed, "0.2.1");
  const t = tools({ cargo: "builds" });
  const { journal } = await update(app, "v0.2.1", t.run, { desktopInstalled: () => true });
  assert.equal(journal.outcome, "restarting");
  assert.equal(journal.steps.find((s) => s.id === "desktop")!.state, "skipped");
  assert.deepEqual(t.calls.filter((c) => /cargo|sh /.test(c)), []);
  assert.deepEqual(journal.notices, []);
});

test("a desktop change builds and installs the shell and tells the person to reopen the window", async () => {
  const { app, seed } = world(tmp);
  desktopRelease(seed, "0.2.0");
  git(app, "pull", "--ff-only", "origin", "main");
  desktopRelease(seed, "0.2.1", { extra: "fn main() { println!(); }\n" });
  const t = tools({ cargo: "builds" });
  const { journal } = await update(app, "v0.2.1", t.run, { desktopInstalled: () => true });
  assert.deepEqual(t.calls.filter((c) => /cargo|sh /.test(c)), ["cargo --version", "cargo build --release", "sh install.sh"]);
  assert.equal(journal.steps.find((s) => s.id === "desktop")!.state, "done");
  assert.match(journal.notices.join("\n"), /Close its window and open it again/);
  assert.equal(journal.outcome, "restarting");
});

test("a desktop change with no cargo is skipped with a notice and the update goes on", async () => {
  const { app, seed } = world(tmp);
  desktopRelease(seed, "0.2.0");
  git(app, "pull", "--ff-only", "origin", "main");
  desktopRelease(seed, "0.2.1", { extra: "fn main() { println!(); }\n" });
  const { journal, restarts } = await update(app, "v0.2.1", tools({ cargo: "missing" }).run, { desktopInstalled: () => true });
  assert.equal(journal.steps.find((s) => s.id === "desktop")!.state, "skipped");
  assert.match(journal.notices.join("\n"), /cargo is not installed here/);
  assert.equal(journal.outcome, "restarting");
  assert.equal(restarts, 1);
});

test("a desktop build that fails is reported but does not undo an update that works", async () => {
  const { app, seed } = world(tmp);
  desktopRelease(seed, "0.2.0");
  git(app, "pull", "--ff-only", "origin", "main");
  desktopRelease(seed, "0.2.1", { extra: "fn main() { println!(); }\n" });
  const { journal, restarts } = await update(app, "v0.2.1", tools({ cargo: "fails" }).run, { desktopInstalled: () => true });
  assert.equal(journal.outcome, "restarting");
  assert.match(journal.notices.join("\n"), /building it failed\. The old one still works\..*\nerror: could not compile/);
  assert.equal(restarts, 1);
  assert.equal(readFileSync(join(app, "package.json"), "utf8").includes("0.2.1"), true);
});

test("a host without the desktop app installed does not build it, cargo or not", async () => {
  const { app, seed } = world(tmp);
  desktopRelease(seed, "0.2.0");
  git(app, "pull", "--ff-only", "origin", "main");
  desktopRelease(seed, "0.2.1", { extra: "fn main() { println!(); }\n" });
  const t = tools({ cargo: "builds" });
  const { journal } = await update(app, "v0.2.1", t.run, { desktopInstalled: () => false });
  assert.deepEqual(t.calls.filter((c) => /cargo|sh /.test(c)), []);
  assert.equal(journal.steps.find((s) => s.id === "desktop")!.state, "skipped");
});

// ---------- the confirm after the restart

/** An update that has installed and asked for its restart: the state the new process starts in. */
async function restarting() {
  const { app, release } = world(tmp);
  release("0.2.0");
  const before = head(app);
  const { journal } = await update(app, "v0.2.0", tools().run);
  assert.equal(journal.outcome, "restarting");
  return { app, dataDir: dataDirOf(app), before, journal };
}

/** A clock the test moves and a sleep that moves it. */
function clock() {
  let t = 1_000_000;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

test("a new process that answers its health check finishes the update and deletes the old node_modules", async () => {
  const { app, dataDir, journal } = await restarting();
  let probes = 0;
  const c = clock();
  await confirmUpdate({ dataDir, root: app, appVersion: "0.2.0", probe: async () => ++probes >= 3, restart: () => assert.fail("a healthy start is not restarted"), ...c });
  const done = readJournal(dataDir)!;
  assert.equal(done.outcome, "succeeded");
  assert.equal(done.steps.find((s) => s.id === "confirm")!.state, "done");
  assert.equal(done.toVersion, journal.toVersion);
  assert.ok(done.finishedAt);
  assert.equal(existsSync(join(app, "node_modules.update-old")), false);
  assert.equal(marker(app), "new");
});

test("a new process that never answers puts the old commit and node_modules back and asks to be restarted", async () => {
  const { app, dataDir, before } = await restarting();
  let restarts = 0;
  const c = clock();
  await confirmUpdate({ dataDir, root: app, appVersion: "0.2.0", probe: async () => false, restart: () => void restarts++, ...c });
  const failed = readJournal(dataDir)!;
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.failedStep, "confirm");
  assert.match(failed.message!, /did not answer a health check within 60 seconds/);
  assert.equal(failed.rolledBack, true);
  assert.equal(head(app), before);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
  assert.equal(marker(app), "old");
  assert.equal(existsSync(join(app, "node_modules.update-old")), false);
  assert.equal(restarts, 1);
  assert.ok(c.now() - 1_000_000 >= HEALTH_TIMEOUT_MS, "it waited the whole timeout on the fake clock");
});

test("a process that came back on another version than the update installed rolls back without waiting", async () => {
  const { app, dataDir, before } = await restarting();
  let restarts = 0;
  await confirmUpdate({ dataDir, root: app, appVersion: "0.1.0", probe: async () => assert.fail("no health check for the wrong version"), restart: () => void restarts++ });
  assert.match(readJournal(dataDir)!.message!, /came back on 0\.1\.0, not on 0\.2\.0/);
  assert.match(readJournal(dataDir)!.message!, /npm run restore -- \/data\/backups\/app-before-update\.db/, "and how to put the backup back");
  assert.equal(head(app), before);
  assert.equal(restarts, 1);
});

test("confirm does nothing when no update is waiting", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const dataDir = dataDirOf(app);
  await confirmUpdate({ dataDir, root: app, appVersion: "0.1.0", probe: async () => assert.fail("not asked"), restart: () => assert.fail("not asked") });
  assert.equal(readJournal(dataDir), null);
  const { journal } = await update(app, "v0.2.0", tools({ typecheck: "fails" }).run);
  await confirmUpdate({ dataDir, root: app, appVersion: "0.1.0", probe: async () => assert.fail("not asked"), restart: () => assert.fail("not asked") });
  assert.equal(readJournal(dataDir)!.outcome, journal.outcome);
});

test("a journal still running when a process starts is marked failed, and the checkout is left as it is", async () => {
  const { app, release } = world(tmp);
  release("0.2.0");
  const dataDir = dataDirOf(app);
  const journal = blank(["record", "install"]);
  journal.step = "install";
  writeJournal(dataDir, journal);
  settleInterrupted(dataDir, () => 5);
  const settled = readJournal(dataDir)!;
  assert.equal(settled.outcome, "failed");
  assert.equal(settled.failedStep, "install");
  assert.equal(settled.finishedAt, 5);
  assert.match(settled.message!, /stopped while the update was running/);
  settleInterrupted(join(tmp, "nowhere"));
});

// ---------- the boot guard

test("the guard leaves a restart that is still inside its timeout alone, and a journal that is finished or missing", async () => {
  const { app, dataDir, journal } = await restarting();
  const c = clock();
  writeJournal(dataDir, { ...journal, restartedAt: c.now() - (GUARD_TIMEOUT_MS - 1) });
  assert.equal(await guard({ root: app, dataDir, now: c.now }), null);
  assert.equal(readJournal(dataDir)!.outcome, "restarting");
  assert.equal(marker(app), "new");

  writeJournal(dataDir, { ...journal, outcome: "succeeded" });
  assert.equal(await guard({ root: app, dataDir, now: c.now }), null);
  assert.equal(await guard({ root: app, dataDir: join(tmp, "nowhere"), now: c.now }), null);
});

test("a new version that crashes on boot is rolled back by the guard once the timeout has passed, with no help from the new code", async () => {
  const { app, dataDir, before, journal } = await restarting();
  const c = clock();
  const said = await guard({ root: app, dataDir, now: () => journal.restartedAt! + GUARD_TIMEOUT_MS });
  assert.equal(said, "0.2.0 did not come up and answer within 120 seconds. 0.1.0 was put back");
  assert.equal(head(app), before);
  assert.equal(readFileSync(join(app, "VERSION"), "utf8"), "0.1.0");
  assert.equal(marker(app), "old");
  assert.equal(existsSync(join(app, "node_modules.update-old")), false);
  const failed = readJournal(dataDir)!;
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.failedStep, "confirm");
  assert.equal(failed.steps.find((s) => s.id === "confirm")!.state, "failed", "the step list says where it stopped");
  assert.equal(failed.rolledBack, true);
  assert.match(failed.message!, /npm run restore -- /);
  assert.equal(await guard({ root: app, dataDir, now: c.now }), null, "a second run has nothing left to do");
});

test("the guard also repairs an update the process died in the middle of", async () => {
  const { app, dataDir, before, journal } = await restarting();
  // A process killed after the fast-forward and the node_modules swap leaves the checkout on the new commit and a journal still "running".
  writeJournal(dataDir, { ...journal, outcome: "running", step: "typecheck", restartedAt: null });
  const said = await guard({ root: app, dataDir });
  assert.equal(said, "the server stopped in the middle of the update. 0.1.0 was put back");
  assert.equal(head(app), before);
  assert.equal(marker(app), "old");
  assert.equal(readJournal(dataDir)!.failedStep, "typecheck");
  assert.equal(readJournal(dataDir)!.steps.find((s) => s.id === "typecheck")!.state, "failed");
});

test("the guard imports nothing but node: built-ins and files beside it that follow the same rule", () => {
  const dir = join(import.meta.dirname, "..", "src", "updates");
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm)) {
      const spec = m[1]!;
      if (/^import\s+type\b/m.test(m[0])) continue; // erased before it runs
      if (spec.startsWith("node:")) continue;
      assert.ok(spec.startsWith("./") && dirname(join(dir, spec)) === dir, `${file} imports "${spec}", which the guard cannot rely on`);
      walk(join(dir, spec));
    }
  };
  walk(join(dir, "guard.ts"));
  assert.deepEqual([...seen].map((f) => f.slice(dir.length + 1)).sort(), ["confirm.ts", "exec.ts", "guard.ts", "journal.ts", "rollback.ts"]);
});

// ---------- the health probe

test("the probe says yes for a server that answers, whatever address it listens on, and no for an error, a hang or nothing", async () => {
  const serve = async (handler: (req: IncomingMessage, res: ServerResponse) => void) => {
    const server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { server, port: (server.address() as AddressInfo).port };
  };
  const hosts: (string | undefined)[] = [];
  const ok = await serve((req, res) => (hosts.push(req.headers.host), res.writeHead(200).end("{}")));
  const broken = await serve((_req, res) => res.writeHead(500).end());
  const hung = await serve(() => {});
  try {
    assert.equal(await answers("127.0.0.1", ok.port), true);
    assert.deepEqual(hosts, ["localhost"], "it asks as localhost, which the server always allows");
    assert.equal(await answers("127.0.0.1", broken.port), false);
    assert.equal(await answers("127.0.0.1", hung.port, 100), false);
    const closed = ok.port;
    ok.server.close();
    assert.equal(await answers("127.0.0.1", closed), false);
  } finally {
    for (const { server } of [ok, broken, hung]) {
      server.closeAllConnections();
      server.close();
    }
  }
});
