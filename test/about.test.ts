import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { JOURNAL_FILE } from "../src/updates/journal.ts";
import { about, DATA_NAMES, desktopFiles, findService, mountPoints, quote, readInstall, startsCheckout, uninstall, unitFromCgroup, type InstallFacts } from "../src/web/about.ts";

// The uninstall command on Settings > About. The commands are run for real with sh, on folders made for the test.

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-about-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const facts = (over: Partial<InstallFacts> = {}): InstallFacts => ({
  root: "/opt/Deorbital", dataDir: "/opt/Deorbital/data", home: "/home/me", dataHome: "/home/me/.local/share", configHome: "/home/me/.config", homeExists: true, user: "me", service: null, desktop: false,
  dataEntries: ["app.db", "vault.key", "backups"], writable: () => true, container: false, keptTaken: false, pid: 999_999_999, strays: [], oldData: null, dataMount: false, innerMounts: [], checkout: true, ...over,
});

/** A checkout with its data folder, a home with the desktop app in it, all under the test's folder. Paths have a space, a quote and a `$`. */
function world(dataInside: boolean, dataName = "data") {
  const root = join(tmp, "my apps", "De'orbital $HOME");
  const home = join(tmp, "home");
  const dataHome = join(tmp, "xdg data"); // as with XDG_DATA_HOME and XDG_CONFIG_HOME set
  const configHome = join(tmp, "xdg config");
  const dataDir = dataInside ? join(root, dataName) : join(tmp, "var lib", "deorbital");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "main.ts"), "");
  mkdirSync(join(dataDir, "backups"), { recursive: true });
  writeFileSync(join(dataDir, "app.db"), "bots and chats");
  for (const file of desktopFiles(home, dataHome, configHome)) {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "");
  }
  writeFileSync(join(home, "keep-me"), "");
  const writable = () => true;
  return { root, home, dataHome, configHome, dataDir, facts: facts({ root, home, dataHome, configHome, dataDir, desktop: true, dataEntries: readdirSync(dataDir), writable }) };
}

/** Commits these paths in the checkout at `root` and pushes them to a remote beside it, as a clone in step with origin has them. */
const commit = (root: string, ...paths: string[]) => {
  execFileSync("git", ["-C", root, "add", ...paths]);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]);
  const origin = `${root}.origin.git`;
  if (!existsSync(origin)) {
    execFileSync("git", ["init", "-q", "--bare", origin]);
    execFileSync("git", ["-C", root, "remote", "add", "origin", origin]);
  }
  execFileSync("git", ["-C", root, "push", "-q", "origin", "HEAD:main"]);
};
/** The same, without the push: work that lives only in this checkout. */
const commitHere = (root: string, ...paths: string[]) => {
  execFileSync("git", ["-C", root, "add", ...paths]);
  execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]);
};

const run = (command: string) => execFileSync("sh", ["-c", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

test("Keep, with the data inside the checkout: the data moves home, then the app and the desktop app go", () => {
  const w = world(true);
  const plan = uninstall(w.facts, true);
  assert.equal(plan.refused, null);
  run(plan.command!);
  assert.equal(existsSync(w.root), false, "the app folder is gone");
  assert.equal(readFileSync(join(w.home, "deorbital-data", "app.db"), "utf8"), "bots and chats", "the data is kept");
  assert.equal(existsSync(join(w.configHome, "deorbital")), false, "the desktop app's emptied config folder goes too");
  for (const file of desktopFiles(w.home, w.dataHome, w.configHome)) assert.equal(existsSync(file), false, `${file} is removed, the launcher from XDG_DATA_HOME too`);
  assert.equal(existsSync(join(w.home, "keep-me")), true, "nothing else in the home folder is touched");
  mkdirSync(join(w.configHome, "deorbital", "kept"), { recursive: true }); // a folder with something else in it stays
  run(uninstall({ ...w.facts, keptTaken: false }, false).command!.split(" && \\\n").find((l) => l.includes("rmdir"))!);
  assert.equal(existsSync(join(w.configHome, "deorbital", "kept")), true);
  assert.deepEqual(plan.steps.map((s) => s.say), ["Stop Deorbital: press Ctrl+C in its terminal, or stop whatever started it. Then paste the command", "Remove the desktop app and its launcher entry", "Move your data out of the app folder, to", "Delete the app folder"]);
});

test("Keep, with the data outside the checkout: the data folder is not touched", () => {
  const w = world(false);
  run(uninstall(w.facts, true).command!);
  assert.equal(existsSync(w.root), false);
  assert.equal(readFileSync(join(w.dataDir, "app.db"), "utf8"), "bots and chats");
});

test("Keep stops before deleting the app when anything is already at the place the data would move to", () => {
  const cases: [string, (w: ReturnType<typeof world>) => void][] = [
    ["an older copy", (w) => mkdirSync(join(w.home, "deorbital-data"))],
    ["a file", (w) => writeFileSync(join(w.home, "deorbital-data"), "")],
    ["a link back into the checkout", (w) => symlinkSync(join(w.root, "src"), join(w.home, "deorbital-data"))],
    ["a dangling link", (w) => symlinkSync(join(tmp, "gone"), join(w.home, "deorbital-data"))],
  ];
  for (const [name, put] of cases) {
    const w = world(true);
    put(w);
    assert.throws(() => run(uninstall(w.facts, true).command!), name);
    assert.equal(readFileSync(join(w.root, "data", "app.db"), "utf8"), "bots and chats", `${name}: the data is still where it was`);
    assert.equal(existsSync(join(w.root, "src", "main.ts")), true, `${name}: and so is the app`);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp);
  }
});

test("a data folder whose name starts with two dots is still inside the checkout, so Keep moves it out first", () => {
  const w = world(true, "..private");
  run(uninstall(w.facts, true).command!);
  assert.equal(readFileSync(join(w.home, "deorbital-data", "app.db"), "utf8"), "bots and chats");
});

test("the folders are compared after their symlinks are resolved, so data reached through a link to the checkout is moved, not deleted", () => {
  const w = world(true);
  const link = join(tmp, "link to app");
  symlinkSync(w.root, link);
  const home = process.env.HOME;
  process.env.HOME = w.home;
  try {
    const read = readInstall({ root: w.root, dataDir: join(link, "data"), user: "me", service: null, env: { XDG_DATA_HOME: w.dataHome, XDG_CONFIG_HOME: w.configHome } });
    assert.equal(read.dataDir, join(w.root, "data"));
    assert.equal(read.desktop, true);
    assert.deepEqual(read.dataEntries!.sort(), ["app.db", "backups"]);
    assert.equal(read.pid, process.pid);
    run(uninstall({ ...read, pid: 999_999_999 }, true).command!); // as if the server had stopped
  } finally {
    process.env.HOME = home;
  }
  assert.equal(readFileSync(join(w.home, "deorbital-data", "app.db"), "utf8"), "bots and chats");
  assert.equal(existsSync(w.root), false);
});

test("Delete refuses a data folder that holds files Deorbital did not make, or one it could not read", () => {
  const shared = uninstall(facts({ dataDir: "/srv/shared", dataEntries: ["app.db", "vault.key", "photos", "taxes.ods"] }), false);
  assert.equal(shared.command, null);
  assert.match(shared.refused!, /also holds files Deorbital did not make \(photos, taxes\.ods\)/);
  assert.equal(uninstall(facts({ dataDir: "/srv/shared", dataEntries: ["app.db", "photos"] }), true).refused, null, "Keep leaves such a folder alone, so it is fine");
  assert.match(uninstall(facts({ dataDir: "/srv/d", dataEntries: null }), false).refused!, /could not read/);
  const own = ["app.db", "app.db-wal", "app.db-shm", "vault.key", "backups", "skills", "mcp.json", "workspaces", "bot-pictures", "browser-profiles", "update-journal.json", "app-before-restore-20260101T000000000Z.db", "app-before-restore-20260101T000000000Z.db-wal", "app-before-restore-20260101T000000000Z.db-shm", "restoring-AbC123"];
  assert.match(uninstall(facts({ dataDir: "/srv/d", dataEntries: ["app-before-restore-notes.txt"] }), false).refused!, /app-before-restore-notes\.txt/, "a hand-named file is not a restore leftover");
  assert.equal(uninstall(facts({ dataDir: "/srv/d", dataEntries: own }), false).refused, null, "everything Deorbital writes is its own");
});

test("a step in a folder the server's user may not change runs with sudo, and the plan says so", () => {
  const plan = uninstall(facts({ dataDir: "/var/lib/deorbital", writable: (dir) => dir.startsWith("/home/me") }), false);
  assert.match(plan.command!, /&& \\\nsudo rm -rf '\/opt\/Deorbital' && \\\nsudo rm -rf '\/var\/lib\/deorbital'$/);
  assert.match(plan.command!.split(" && \\\n")[1]!, /^sudo -u 'me' sh -c /, "the data folder is checked as its owner");
  assert.equal(plan.sudo, true);
  const own = uninstall(facts({ desktop: true }), true);
  assert.doesNotMatch(own.command!, /sudo/);
  assert.equal(own.sudo, false);
});

test("Delete removes the data folder too, wherever it is", () => {
  for (const inside of [true, false]) {
    const w = world(inside);
    const plan = uninstall(w.facts, false);
    run(plan.command!);
    assert.equal(existsSync(w.root), false);
    assert.equal(existsSync(w.dataDir), false, inside ? "inside the checkout" : "outside it");
    assert.equal(existsSync(join(w.home, "deorbital-data")), false, "nothing is moved");
    assert.equal(plan.steps.at(-1)!.path, inside ? w.root : w.dataDir);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp);
  }
});

test("a system service is stopped with sudo, a user service without; the unit file goes last, and a template's file stays", () => {
  const system = uninstall(facts({ dataDir: "/var/lib/deorbital", desktop: true, service: { name: "deorbital.service", user: false, file: "/etc/systemd/system/deorbital.service" } }), true);
  assert.equal(system.command, [
    "sudo systemctl disable --now 'deorbital.service'",
    `sudo -u 'me' rm -f \\\n  ${desktopFiles("/home/me", "/home/me/.local/share", "/home/me/.config").map(quote).join(" \\\n  ")}`,
    "{ sudo -u 'me' rmdir '/home/me/.config/deorbital' 2>/dev/null || true; }",
    "sudo -u 'me' rm -rf '/opt/Deorbital'",
    "sudo rm -f '/etc/systemd/system/deorbital.service'",
    "sudo systemctl daemon-reload",
  ].join(" && \\\n"), "the person uses sudo, so the file lines run as the files' owner");
  assert.equal(system.sudo, true);
  const user = uninstall(facts({ dataDir: "/var/lib/deorbital", service: { name: "deorbital.service", user: true, file: "/home/me/.config/systemd/user/deorbital.service" } }), true);
  assert.equal(user.command, [
    "systemctl --user disable --now 'deorbital.service'",
    "rm -rf '/opt/Deorbital'",
    "rm -f '/home/me/.config/systemd/user/deorbital.service'",
    "systemctl --user daemon-reload",
  ].join(" && \\\n"));
  const noFile = uninstall(facts({ dataDir: "/var/lib/deorbital", service: { name: "deorbital.service", user: false, file: null } }), true);
  assert.doesNotMatch(noFile.command!, /rm -f|daemon-reload/);
  const template = uninstall(facts({ service: { name: "deorbital@main.service", user: false, file: "/etc/systemd/system/deorbital@.service" } }), true);
  assert.doesNotMatch(template.command!, /rm -f|daemon-reload/, "a template's file serves the other instances, so it stays");
  assert.equal(uninstall(facts({ service: null }), true).steps[0]!.say, "Stop Deorbital: press Ctrl+C in its terminal, or stop whatever started it. Then paste the command");
});

test("every step of the command is joined with &&, so a failed step stops the rest", () => {
  const plan = uninstall(facts({ desktop: true, service: { name: "d.service", user: false, file: "/etc/systemd/system/d.service" } }), true);
  assert.equal(plan.command!.split(" && \\\n").length, 8);
  for (const line of plan.command!.split("\n").slice(0, -1)) assert.match(line, /\\$/, `a line that ends without \\ would run on its own: ${line}`);
});

test("after a stop, the same command runs again: the check that stopped it comes first and says what to do", () => {
  const w = world(true);
  mkdirSync(join(w.home, "deorbital-data"));
  const command = uninstall(w.facts, true).command!;
  assert.throws(() => run(command), (err: { stderr: string }) => err.stderr.includes("deorbital-data already exists, or the check could not run. Move it away, then run this again."));
  assert.equal(existsSync(desktopFiles(w.home, w.dataHome, w.configHome)[0]!), true, "nothing was removed before the check");
  rmSync(join(w.home, "deorbital-data"), { recursive: true });
  run(command);
  assert.equal(readFileSync(join(w.home, "deorbital-data", "app.db"), "utf8"), "bots and chats");
  assert.equal(existsSync(w.root), false);
});

test("a run that stopped after the data moved picks up again: the move is skipped and the app folder goes", { skip: process.getuid?.() === 0 ? "root ignores folder permissions" : false }, () => {
  const w = world(true);
  const command = uninstall(w.facts, true).command!;
  const parent = join(w.root, "..");
  chmodSync(parent, 0o555); // rm -rf cannot unlink the app folder from here
  try {
    assert.throws(() => run(command));
  } finally {
    chmodSync(parent, 0o755);
  }
  assert.equal(readFileSync(join(w.home, "deorbital-data", "app.db"), "utf8"), "bots and chats", "the data moved before the stop");
  run(command);
  assert.equal(existsSync(w.root), false);
  assert.equal(readFileSync(join(w.home, "deorbital-data", "app.db"), "utf8"), "bots and chats", "and is still there after the second run");
});

test("Delete checks the data folder again when it runs: a file added after the page was built stops it before anything is removed", () => {
  for (const inside of [true, false]) {
    const w = world(inside);
    const command = uninstall(w.facts, false).command!;
    writeFileSync(join(w.dataDir, "my notes.txt"), "mine");
    assert.throws(() => run(command), (err: { stderr: string }) => err.stderr.includes("holds my notes.txt, which Deorbital did not make, so nothing was removed"));
    assert.equal(readFileSync(join(w.dataDir, "my notes.txt"), "utf8"), "mine");
    assert.equal(existsSync(join(w.root, "src", "main.ts")), true, "the app folder is still there");
    assert.equal(existsSync(desktopFiles(w.home, w.dataHome, w.configHome)[0]!), true, "and so is the desktop app");
    for (const hidden of [".hidden", "..odd"]) {
      rmSync(join(w.dataDir, "my notes.txt"), { force: true });
      writeFileSync(join(w.dataDir, hidden), "");
      assert.throws(() => run(command), `a dot file such as ${hidden} counts too`);
      rmSync(join(w.dataDir, hidden));
    }
    run(command);
    assert.equal(existsSync(w.dataDir), false, "with only Deorbital's files left, it runs");
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp);
  }
});

test("with no service, the command stops before changing anything while Deorbital still runs", () => {
  const w = world(true);
  const command = uninstall({ ...w.facts, pid: process.pid }, false).command!; // this test's own process stands in for a running server
  assert.throws(() => run(command), (err: { stderr: string }) => err.stderr.includes(`Deorbital is still running (process ${process.pid}). Stop it, then run this again.`));
  const noPs = command.replace(/ps -p /, "no-such-ps -p "); // where ps has no -p (BusyBox), /proc still tells
  assert.throws(() => run(noPs), (err: { stderr: string }) => err.stderr.includes("still running"));
  assert.equal(existsSync(join(w.root, "src", "main.ts")), true);
  assert.equal(existsSync(join(w.dataDir, "app.db")), true);
  assert.doesNotMatch(uninstall(facts({ service: { name: "d.service", user: false, file: null } }), true).command!, /ps -p/, "a service is stopped by the command itself");
});

test("a data folder that is already gone counts as empty, so Delete still works after the data was moved by hand", () => {
  const w = world(false);
  rmSync(w.dataDir, { recursive: true });
  const home = process.env.HOME;
  process.env.HOME = w.home;
  try {
    const read = readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} });
    assert.deepEqual(read.dataEntries, []);
    assert.equal(uninstall(read, false).refused, null);
  } finally {
    process.env.HOME = home;
  }
});

test("Delete looks inside the backups folder too: only Deorbital's own backups may be in it", () => {
  assert.match(uninstall(facts({ dataEntries: ["app.db", "backups", "backups/app-20261201T120000123Z.db", "backups/taxes.pdf"] }), false).refused!, /\(backups\/taxes\.pdf\)/);
  assert.equal(uninstall(facts({ dataEntries: ["backups", "backups/app-20261201T120000123Z.db", "backups/app-20261202T120000123Z.db.partial"] }), false).refused, null);
  assert.match(uninstall(facts({ dataEntries: ["backups", "backups/app-manual.db"] }), false).refused!, /\(backups\/app-manual\.db\)/, "a hand-named copy is not one of Deorbital's snapshots");
  assert.equal(uninstall(facts({ dataEntries: ["backups", "backups/app-20261201T120000123Z.db.partial-journal"] }), false).refused, null, "the journal of a backup cut off midway is Deorbital's");
  const w = world(false);
  writeFileSync(join(w.dataDir, "backups", "app-20261201T120000123Z.db"), "");
  const command = uninstall(w.facts, false).command!;
  writeFileSync(join(w.dataDir, "backups", "taxes.pdf"), "mine");
  assert.throws(() => run(command), (err: { stderr: string }) => err.stderr.includes("holds backups/taxes.pdf, which Deorbital did not make"));
  assert.equal(readFileSync(join(w.dataDir, "backups", "taxes.pdf"), "utf8"), "mine");
  assert.equal(existsSync(w.root), true);
  const home = process.env.HOME;
  process.env.HOME = w.home;
  try {
    assert.ok(readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} }).dataEntries!.includes("backups/taxes.pdf"), "the page reads the backups folder too");
  } finally {
    process.env.HOME = home;
  }
});

test("Delete checks the data folder again right before it removes anything, after the service has stopped", () => {
  const lines = uninstall(facts({ dataDir: "/var/lib/deorbital", desktop: true, service: { name: "d.service", user: false, file: null } }), false).command!.split(" && \\\n");
  const checks = lines.flatMap((line, i) => (line.includes("sh -c") ? [i] : []));
  assert.equal(checks.length, 2);
  assert.ok(checks[0]! < lines.findIndex((l) => l.includes("disable --now")), "once before anything changes");
  assert.equal(lines[checks[1]! + 1], "sudo -u 'me' rm -rf '/opt/Deorbital'", "and once more just before the folders go");
});

test("Keep checks the name again at the move, so a folder or link that appeared meanwhile stops it", () => {
  const w = world(true);
  const move = uninstall(w.facts, true).command!.split(" && \\\n").find((line) => line.includes(" mv "))!;
  symlinkSync(join(w.root, "src"), join(w.home, "deorbital-data"));
  assert.throws(() => run(move), (err: { stderr: string }) => err.stderr.includes("deorbital-data appeared meanwhile"));
  assert.equal(readFileSync(join(w.dataDir, "app.db"), "utf8"), "bots and chats", "the data did not move into the checkout");
});

test("Delete checks the data folder for other files inside the checkout too", () => {
  const plan = uninstall(facts({ dataEntries: ["app.db", "photos"] }), false);
  assert.equal(plan.command, null);
  assert.match(plan.refused!, /\(photos\)/);
});

test("a user service is refused when other steps need sudo, because sudo would reach someone else's services", () => {
  const plan = uninstall(facts({ dataDir: "/var/lib/deorbital", writable: (dir) => dir !== "/opt", service: { name: "deorbital.service", user: true, file: null } }), true);
  assert.equal(plan.command, null);
  assert.match(plan.refused!, /As me, run systemctl --user disable --now deorbital\.service, remove \/opt\/Deorbital by hand/);
  const inside = uninstall(facts({ writable: (dir) => dir !== "/opt", service: { name: "deorbital.service", user: true, file: null } }), true);
  assert.match(inside.refused!, /move \/opt\/Deorbital\/data somewhere safe, then remove \/opt\/Deorbital by hand/, "Keep never says to remove the data with the checkout");
  const wipe = uninstall(facts({ dataDir: "/var/lib/deorbital", writable: (dir) => dir !== "/opt", service: { name: "deorbital.service", user: true, file: null } }), false);
  assert.match(wipe.refused!, /remove \/opt\/Deorbital and \/var\/lib\/deorbital by hand/, "Delete names the data folder too");
});

test("only a unit that starts this checkout's src/main.ts, or npm start in it, counts as Deorbital's", () => {
  const exec = (argv: string) => `{ path=x ; argv[]=${argv} ; ignore_errors=no ; start_time=[n/a] }`;
  assert.equal(startsCheckout(exec("/usr/bin/node --disable-warning=ExperimentalWarning src/main.ts"), tmp, tmp), true, "the README's unit");
  assert.equal(startsCheckout(exec(`/usr/bin/node ${tmp}/src/main.ts`), "", tmp), true, "an absolute path, no working folder");
  assert.equal(startsCheckout(exec("/usr/bin/npm start"), tmp, tmp), true);
  assert.equal(startsCheckout(exec("/usr/lib/node_modules/pm2/bin/pm2 resurrect"), tmp, tmp), false, "pm2 started from the checkout");
  assert.equal(startsCheckout(exec("/usr/bin/node /usr/lib/node_modules/pm2/bin/pm2 start src/main.ts"), tmp, tmp), false, "node running pm2, which runs main.ts");
  assert.equal(startsCheckout(exec("/usr/bin/node other.js src/main.ts"), tmp, tmp), false, "main.ts as another script's argument");
  assert.equal(startsCheckout(exec("/usr/bin/node -r ./x.js src/main.ts"), tmp, tmp), false, "a flag with its own value falls back to stopping it by hand");
  assert.equal(startsCheckout(exec("/usr/bin/node src/main.ts"), "/srv/other", tmp), false, "another checkout's main.ts");
  assert.equal(startsCheckout(exec("/usr/bin/npm start"), "/srv/other", tmp), false);
  assert.equal(startsCheckout("", tmp, tmp), false);
});

test("the service is Deorbital's only when its folder or its command is the checkout, so pm2 or an editor's service is never stopped", () => {
  const env = { INVOCATION_ID: "x" };
  const cgroup = () => "0::/system.slice/deorbital.service\n";
  const unit = (props: Record<string, string>) => () => Object.entries(props).map(([key, value]) => `${key}=${value}\n`).join("") + "UnknownLine\n";
  const ours = "{ path=/usr/bin/node ; argv[]=/usr/bin/node src/main.ts ; ignore_errors=no }";
  assert.deepEqual(findService(env, tmp, cgroup, unit({ WorkingDirectory: tmp, ExecStart: ours, FragmentPath: "/etc/systemd/system/deorbital.service" })), { name: "deorbital.service", user: false, file: "/etc/systemd/system/deorbital.service" });
  assert.equal(findService(env, tmp, cgroup, unit({ WorkingDirectory: "/", ExecStart: `{ path=/usr/bin/node ; argv[]=/usr/bin/node ${tmp}/src/main.ts ; ignore_errors=no }` }))?.name, "deorbital.service", "named in the command");
  assert.equal(findService(env, tmp, () => "0::/system.slice/pm2-me.service\n", unit({ WorkingDirectory: tmp, ExecStart: "{ path=/usr/bin/pm2 ; argv[]=/usr/lib/node_modules/pm2/bin/pm2 resurrect ; ignore_errors=no }" })), null, "pm2's unit, even with the checkout as its folder");
  assert.equal(findService({}, tmp, cgroup, unit({ WorkingDirectory: tmp })), null, "not started by systemd");
  assert.equal(findService(env, tmp, () => { throw new Error("no /proc"); }), null);
  assert.equal(findService(env, tmp, cgroup, () => { throw new Error("no systemctl"); }), null);
});

test("Keep refuses up front when something is already where the data would go, or when the server's user may not move it there", () => {
  assert.match(uninstall(facts({ keptTaken: true }), true).refused!, /\/home\/me\/deorbital-data, and something is already there/);
  assert.equal(uninstall(facts({ keptTaken: true, dataDir: "/var/lib/deorbital" }), true).refused, null, "data outside the checkout is not moved");
  assert.match(uninstall(facts({ writable: (dir) => dir !== "/home/me" }), true).refused!, /me may not move it there/, "never a root-owned copy in the home folder");
});

test("top-level and shared system folders are never deleted whole", () => {
  assert.match(uninstall(facts({ root: "/deorbital", dataDir: "/srv/deorbital" }), true).refused!, /is a top-level folder/);
  for (const dir of ["/opt", "/tmp", "/var", "/usr/local", "/var/lib", "/usr/sbin", "/var/log", "/etc/nginx", "/lib64/x"]) {
    assert.match(uninstall(facts({ root: dir, dataDir: "/srv/deorbital" }), true).refused!, /(system|top-level) folder/, dir);
    assert.match(uninstall(facts({ root: "/srv/Deorbital", dataDir: dir }), false).refused!, /(system|top-level) folder/, `data in ${dir}`);
  }
});

test("with sudo on, the checks before the move run as the files' owner, so a folder someone else cannot see is never taken as moved", () => {
  const plan = uninstall(facts({ writable: (dir) => dir !== "/opt", service: { name: "deorbital.service", user: false, file: null } }), true);
  const [check, , move] = plan.command!.split(" && \\\n");
  assert.equal(check!.match(/test /g)!.length, 3);
  assert.equal(check!.match(/sudo -u 'me' test /g)!.length, 3, check);
  assert.equal(move!.match(/(test|mv) /g)!.length, 4);
  assert.equal(move!.match(/sudo -u 'me' (test|mv) /g)!.length, 4, move);
  assert.doesNotMatch(plan.command!, /\0/);
});

test("Keep refuses when the server's user has no home folder to move the data to", () => {
  assert.match(uninstall(facts({ homeExists: false }), true).refused!, /there is none/);
  assert.equal(uninstall(facts({ homeExists: false, dataDir: "/var/lib/deorbital" }), true).refused, null, "nothing is moved when the data is outside the checkout");
});

test("both plans refuse while the checkout holds files git neither tracks nor ignores, such as someone's own files in a folder they cloned into", () => {
  for (const keep of [true, false]) assert.match(uninstall(facts({ strays: ["taxes", "notes.txt"] }), keep).refused!, /also holds files, changes or work that are not part of Deorbital \(taxes, notes\.txt\)/);
  const w = world(true);
  execFileSync("git", ["init", "-q", w.root]);
  writeFileSync(join(w.root, ".gitignore"), "ignored.log\n");
  commit(w.root, "src", ".gitignore");
  writeFileSync(join(w.root, "ignored.log"), "");
  mkdirSync(join(w.root, "my stuff"));
  writeFileSync(join(w.root, "my stuff", "taxes.pdf"), "");
  const home = process.env.HOME;
  process.env.HOME = w.home;
  try {
    const read = readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} });
    assert.deepEqual(read.strays, ["my stuff/taxes.pdf", "ignored.log"], "an ignored file too, but not the data folder inside the checkout or tracked files");
    for (const own of ["node_modules", "node_modules.update-old", join("desktop", "target")]) mkdirSync(join(w.root, own, "x"), { recursive: true });
    writeFileSync(join(w.root, "desktop", "install.sh"), ""); // desktop/ is tracked, as in the real checkout
    writeFileSync(join(w.root, ".gitignore"), "ignored.log\nnode_modules/\nnode_modules.update-*/\ndesktop/target/\n");
    commit(w.root, "desktop/install.sh", ".gitignore");
    const again = readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} });
    assert.deepEqual(again.strays, ["my stuff/taxes.pdf", "ignored.log"], "Deorbital's own ignored folders are not strays");
  } finally {
    process.env.HOME = home;
  }
});

test("a data folder deep in the checkout is told apart from someone's files next to it", () => {
  const w = world(true, join("local", "state"));
  execFileSync("git", ["init", "-q", w.root]);
  commit(w.root, "src");
  const home = process.env.HOME;
  process.env.HOME = w.home;
  try {
    const read = () => readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} });
    assert.deepEqual(read().strays, [], "the app's own data is no stray");
    writeFileSync(join(w.root, "local", "mine.txt"), "");
    assert.deepEqual(read().strays, ["local/mine.txt"]);
  } finally {
    process.env.HOME = home;
  }
});

test("an earlier data folder left in the checkout, which git ignores, stops both plans", () => {
  for (const keep of [true, false]) assert.match(uninstall(facts({ dataDir: "/var/lib/deorbital", oldData: "/opt/Deorbital/data" }), keep).refused!, /earlier data folder, \/opt\/Deorbital\/data, that Deorbital no longer uses/);
  const w = world(false);
  mkdirSync(join(w.root, "data"));
  const home = process.env.HOME;
  process.env.HOME = w.home;
  try {
    const read = () => readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} });
    assert.equal(read().oldData, null, "an empty one is nothing to lose");
    writeFileSync(join(w.root, "data", "app.db"), "older bots");
    assert.equal(read().oldData, join(w.root, "data"));
    assert.equal(readInstall({ root: w.root, dataDir: join(w.root, "data"), user: "me", service: null, env: {} }).oldData, null, "not when it is the one in use");
  } finally {
    process.env.HOME = home;
  }
});

test("an earlier database beside a data folder nested in ./data is caught, and a ./data that links to the data folder is not", () => {
  const home = process.env.HOME;
  process.env.HOME = tmp;
  try {
    const w = world(true, join("data", "state"));
    const read = () => readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} });
    assert.equal(read().oldData, null, "only the path to the data folder in use");
    writeFileSync(join(w.root, "data", "app.db"), "older bots");
    assert.equal(read().oldData, join(w.root, "data"));

    const v = join(tmp, "linked");
    mkdirSync(join(v, "app", "src"), { recursive: true });
    mkdirSync(join(v, "state"));
    writeFileSync(join(v, "state", "app.db"), "bots");
    symlinkSync(join(v, "state"), join(v, "app", "data"));
    execFileSync("git", ["init", "-q", join(v, "app")]);
    writeFileSync(join(v, "app", ".gitignore"), "data/\n");
    writeFileSync(join(v, "app", "src", "main.ts"), "");
    commit(join(v, "app"), ".");
    const linked = readInstall({ root: join(v, "app"), dataDir: join(v, "app", "data"), user: "me", service: null, env: {} });
    assert.equal(linked.dataDir, join(v, "state"));
    assert.deepEqual(linked.strays, [], "the link is the data folder, not someone's file");
    assert.equal(linked.oldData, null, "and rm -rf would only take the link");
  } finally {
    process.env.HOME = home;
  }
});

test("leftovers are looked for at every folder level on the way to a deeply nested data folder", () => {
  const home = process.env.HOME;
  process.env.HOME = tmp;
  try {
    const w = world(true, join("data", "profile", "live"));
    const read = () => readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} });
    assert.equal(read().oldData, null);
    writeFileSync(join(w.root, "data", "profile", "app.db"), "older bots");
    assert.equal(read().oldData, join(w.root, "data", "profile"));
  } finally {
    process.env.HOME = home;
  }
});

test("Delete stops when it cannot list the data or backups folder, because an unread folder is not an empty one", { skip: process.getuid?.() === 0 ? "root reads every folder" : false }, () => {
  const w = world(false);
  const command = uninstall(w.facts, false).command!;
  chmodSync(join(w.dataDir, "backups"), 0o300);
  try {
    assert.throws(() => run(command));
    assert.equal(existsSync(join(w.dataDir, "app.db")), true);
    assert.equal(existsSync(w.root), true);
  } finally {
    chmodSync(join(w.dataDir, "backups"), 0o755);
  }
});

test("when git cannot answer about the checkout, both plans refuse; with no git or no checkout there is nothing to check", () => {
  for (const keep of [true, false]) assert.match(uninstall(facts({ strays: null }), keep).refused!, /could not check the app folder/);
  assert.match(uninstall(facts({ strays: null, gitError: "fatal: detected dubious ownership in repository" }), true).refused!, /git did not answer: fatal: detected dubious ownership/);
  const w = world(true);
  const home = process.env.HOME;
  process.env.HOME = w.home;
  try {
    assert.deepEqual(readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} }).strays, [], "not a checkout");
  } finally {
    process.env.HOME = home;
  }
  // A checkout whose git fails (here a stand-in that refuses, as for "dubious ownership") is not checked, so it is not deleted.
  execFileSync("git", ["init", "-q", w.root]);
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), "#!/bin/sh\necho 'fatal: detected dubious ownership' >&2\nexit 128\n", { mode: 0o755 });
  const path = process.env.PATH;
  process.env.HOME = w.home;
  process.env.PATH = `${bin}:${path}`;
  try {
    assert.equal(readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} }).strays, null);
    process.env.PATH = "/nonexistent";
    assert.equal(readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} }).strays, null, "no git at all, but a .git folder");
  } finally {
    process.env.PATH = path;
    process.env.HOME = home;
  }
  assert.match(uninstall(facts({ dataDir: "/opt/Deorbital" }), true).refused!, /remove the folder by hand/, "data that is the app folder: Keep does not point at a Delete that also refuses");
});

test("a data folder that is a mount point is not removed or moved", () => {
  assert.match(uninstall(facts({ dataDir: "/var/lib/deorbital", dataMount: true }), false).refused!, /is a mount point.*Empty it and unmount it/);
  assert.equal(uninstall(facts({ dataDir: "/var/lib/deorbital", dataMount: true }), true).refused, null, "Keep leaves a data folder outside the checkout alone");
  assert.match(uninstall(facts({ dataMount: true }), true).refused!, /Copy it somewhere safe and unmount it/, "Keep cannot move a mounted ./data");
  const w = world(true);
  const home = process.env.HOME;
  process.env.HOME = w.home;
  try {
    assert.equal(readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} }).dataMount, false);
  } finally {
    process.env.HOME = home;
  }
});

test("changes to tracked files count as someone's own, and a folder git cannot read makes the check fail", () => {
  const w = world(true);
  execFileSync("git", ["init", "-q", w.root]);
  commit(w.root, "src");
  const home = process.env.HOME;
  process.env.HOME = w.home;
  const read = () => readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} });
  try {
    assert.deepEqual(read().strays, []);
    writeFileSync(join(w.root, "src", "main.ts"), "// my change");
    assert.deepEqual(read().strays, ["src/main.ts"], "an edited tracked file");
    execFileSync("git", ["-C", w.root, "checkout", "-q", "--", "src/main.ts"]);
    execFileSync("git", ["-C", w.root, "mv", "src/main.ts", "src/moved.ts"]);
    assert.deepEqual(read().strays!.sort(), ["src/main.ts", "src/moved.ts"], "a rename names both paths whole");
    execFileSync("git", ["-C", w.root, "mv", "src/moved.ts", "src/main.ts"]);
    if (process.getuid?.() !== 0) {
      mkdirSync(join(w.root, "locked"));
      writeFileSync(join(w.root, "locked", "x"), "");
      chmodSync(join(w.root, "locked"), 0);
      try {
        assert.equal(read().strays, null, "git warns and skips it, which is no answer");
      } finally {
        chmodSync(join(w.root, "locked"), 0o755);
      }
    }
  } finally {
    process.env.HOME = home;
  }
});

test("an app folder that is not a git checkout says in its step that everything in it goes", () => {
  assert.match(uninstall(facts({ checkout: false }), true).steps.at(-1)!.say, /everything else in it \(it is not a git checkout/);
  assert.doesNotMatch(uninstall(facts({ checkout: true }), true).steps.at(-1)!.say, /git checkout/);
});

test("mount points come from mountinfo, escapes undone, short lines and systemd's self-binds skipped", () => {
  const info = [
    "36 1 98:0 / / rw - ext4 /dev/root rw",
    "40 36 98:0 /srv/x /var/lib/deo\\040data rw - ext4 /dev/root rw", // a bind from elsewhere
    "broken",
    "41 36 98:0 /var/lib/deorbital /var/lib/deorbital rw - ext4 /dev/root rw", // systemd's self-bind
    "42 36 98:0 /srv/data /opt/Deorbital/srv/data rw - ext4 /dev/root rw", // a bind whose source is a suffix of the target
    "50 36 99:1 / /var rw - ext4 /dev/var rw",
    "51 50 99:1 /lib/app /var/lib/app rw - ext4 /dev/var rw", // a self-bind under a separate /var
  ].join("\n");
  assert.deepEqual([...mountPoints(() => info)], ["/", "/var/lib/deo data", "/opt/Deorbital/srv/data", "/var"]);
  assert.deepEqual([...mountPoints(() => { throw new Error("no /proc"); })], []);
  const w = world(false);
  const home = process.env.HOME;
  process.env.HOME = w.home;
  try {
    assert.equal(readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {}, mounts: () => new Set([w.dataDir]) }).dataMount, true, "a bind mount on the same device");
    assert.equal(readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {}, mounts: () => new Set() }).dataMount, false);
  } finally {
    process.env.HOME = home;
  }
});

test("something mounted inside a folder the command removes stops both plans", () => {
  for (const keep of [true, false]) assert.match(uninstall(facts({ innerMounts: ["/opt/Deorbital/data/workspaces/shared"] }), keep).refused!, /Something is mounted at or inside a folder the command would remove \(\/opt\/Deorbital\/data\/workspaces\/shared\)/);
  const w = world(false);
  const home = process.env.HOME;
  process.env.HOME = w.home;
  try {
    const inner = join(w.dataDir, "workspaces", "shared");
    const read = readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {}, mounts: () => new Set(["/", inner, join(tmp, "elsewhere")]) });
    assert.deepEqual(read.innerMounts, [inner], "only the ones inside");
    assert.deepEqual(readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {}, mounts: () => new Set([w.root]) }).innerMounts, [w.root], "the app folder itself");
    const outside = { ...w.facts, innerMounts: [join(w.dataDir, "workspaces", "shared")] };
    assert.equal(uninstall(outside, true).refused, null, "Keep leaves a data folder outside the app folder, and its mounts, alone");
    assert.match(uninstall(outside, false).refused!, /mounted at or inside/);
  } finally {
    process.env.HOME = home;
  }
});

test("commits on no remote and stashes count as someone's own work, since rm -rf would take .git with them", () => {
  const w = world(true);
  execFileSync("git", ["init", "-q", w.root]);
  commit(w.root, "src");
  const home = process.env.HOME;
  process.env.HOME = w.home;
  const read = () => readInstall({ root: w.root, dataDir: w.dataDir, user: "me", service: null, env: {} }).strays;
  try {
    assert.deepEqual(read(), [], "a clone in step with its remote");
    writeFileSync(join(w.root, "src", "mine.ts"), "");
    commitHere(w.root, "src/mine.ts");
    assert.deepEqual(read(), ["1 commit on no remote"]);
    execFileSync("git", ["-C", w.root, "push", "-q", "origin", "HEAD:main"]);
    writeFileSync(join(w.root, "src", "main.ts"), "// wip");
    execFileSync("git", ["-C", w.root, "-c", "user.name=t", "-c", "user.email=t@t", "stash", "-q"]);
    assert.deepEqual(read(), ["1 stash"]);
    execFileSync("git", ["-C", w.root, "stash", "drop", "-q"]);
    execFileSync("git", ["-C", w.root, "checkout", "-q", "--detach"]);
    writeFileSync(join(w.root, "src", "tagged.ts"), "");
    commitHere(w.root, "src/tagged.ts");
    execFileSync("git", ["-C", w.root, "tag", "mine"]);
    execFileSync("git", ["-C", w.root, "checkout", "-q", "-"]);
    assert.deepEqual(read(), ["1 commit on no remote"], "a local tag on a commit no branch or remote holds");
    execFileSync("git", ["-C", w.root, "tag", "-d", "mine"]);
    execFileSync("git", ["-C", w.root, "checkout", "-q", "--detach"]);
    writeFileSync(join(w.root, "src", "detached.ts"), "");
    commitHere(w.root, "src/detached.ts");
    assert.deepEqual(read(), ["1 commit on no remote"], "a commit on a detached HEAD, while it is checked out");
  } finally {
    process.env.HOME = home;
  }
  assert.match(uninstall(facts({ strays: ["1 commit on no remote"] }), true).refused!, /Copy or push anything you want to keep to somewhere outside the app folder/);
});

test("when Deorbital runs as root, the command has no sudo, since root pastes it", () => {
  const plan = uninstall(facts({ user: "root", home: "/root", dataDir: "/var/lib/deorbital", writable: () => false, service: { name: "deorbital.service", user: false, file: "/etc/systemd/system/deorbital.service" } }), false);
  assert.doesNotMatch(plan.command!, /sudo/);
  assert.equal(plan.sudo, false);
  assert.match(plan.command!, /^sh -c '.*' sh '\/var\/lib\/deorbital' && \\\nsystemctl disable --now 'deorbital\.service'/);
  const toor = uninstall(facts({ user: "toor", superuser: true, home: "/root", dataDir: "/var/lib/deorbital", writable: () => false, service: { name: "deorbital.service", user: false, file: null } }), false);
  assert.doesNotMatch(toor.command!, /sudo/, "user id 0 under another name");
});

test("in a container both plans refuse, because its folders are not the host's", () => {
  for (const keep of [true, false]) assert.match(uninstall(facts({ container: true }), keep).refused!, /runs in a container/);
});

test("every name Deorbital writes in its data folder is on the list Delete checks against", () => {
  const names = new Set<string>([JOURNAL_FILE]);
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (path.endsWith(".ts")) for (const m of readFileSync(path, "utf8").matchAll(/join\(dataDir, "([^"]+)"\)/g)) names.add(m[1]!);
    }
  };
  walk(join(import.meta.dirname, "..", "src"));
  assert.ok(names.size > 5, "the scan found the data folder's names");
  for (const name of names) assert.match(name.endsWith("-") ? `${name}AbC123` : name /* mkdtemp adds six characters */, DATA_NAMES, `${name} is missing from DATA_NAMES in src/web/about.ts`);
});

test("it refuses to build an rm -rf of the disk, the home folder or a folder holding it, or one that would take the other with it", () => {
  assert.match(uninstall(facts({ root: "/" }), true).refused!, /whole disk/);
  assert.match(uninstall(facts({ root: "/home/me", dataDir: "/home/me/data" }), true).refused!, /holds the home folder of me/);
  assert.match(uninstall(facts({ root: "/home", dataDir: "/home/data" }), true).refused!, /holds the home folder of me/);
  assert.match(uninstall(facts({ dataDir: "/" }), false).refused!, /holds the app folder/);
  assert.match(uninstall(facts({ dataDir: "/home/me" }), false).refused!, /data folder is not safe/);
  assert.equal(uninstall(facts({ dataDir: "/home/me" }), true).refused, null, "keeping a data folder that is the home folder only leaves it alone");
  assert.match(uninstall(facts({ dataDir: "/opt" }), false).refused!, /holds the app folder/);
  assert.match(uninstall(facts({ dataDir: "/opt/Deorbital" }), true).refused!, /in the app folder itself/);
  assert.match(uninstall(facts({ dataDir: "/opt/Deorbital", dataEntries: ["app.db", "src", "package.json", "README.md"] }), false).refused!, /did not make \(src, package\.json, README\.md\)/, "a data folder that is the checkout holds the checkout's files, so Delete refuses too");
});

test("a quoted path is one shell word, whatever it holds", () => {
  for (const s of ["plain", "with space", "it's", "$HOME", "`id`", "a\\b", "'"]) assert.equal(run(`printf %s ${quote(s)}`), s);
});

test("the unit name comes from the process's cgroup", () => {
  assert.deepEqual(unitFromCgroup("0::/system.slice/deorbital.service\n"), { name: "deorbital.service", user: false });
  assert.deepEqual(unitFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/deorbital.service\n"), { name: "deorbital.service", user: true });
  assert.deepEqual(unitFromCgroup("0::/system.slice/deorbital@main.service"), { name: "deorbital@main.service", user: false });
  assert.equal(unitFromCgroup("0::/user.slice/user-1000.slice/session-2.scope\n"), null, "a terminal session is no service");
  assert.equal(unitFromCgroup(""), null);
  assert.deepEqual(unitFromCgroup("12:pids:/system.slice/deorbital.service\n1:name=systemd:/system.slice/deorbital.service\n"), { name: "deorbital.service", user: false }, "a cgroup v1 host");
});

test("about() gives the version, the project page and both plans", () => {
  const info = about("1.2.3", facts({ service: { name: "deorbital.service", user: false, file: null } }));
  assert.equal(info.version, "1.2.3");
  assert.equal(info.repository, "https://github.com/l0cky12/Deorbital");
  assert.equal(info.service, "deorbital.service");
  assert.notEqual(info.keep.command, info.wipe.command);
});
