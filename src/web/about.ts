import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PROJECT_PAGE } from "../updates/updates.ts";

/**
 * The files desktop/install.sh installs (the binary in ~/.local/bin, the launcher and icons in $XDG_DATA_HOME), then the address
 * file the desktop app writes in $XDG_CONFIG_HOME.
 */
const APP_ID = "io.github.l0cky12.Deorbital";
export const desktopFiles = (home: string, dataHome: string, configHome: string): string[] => [
  join(home, ".local/bin/deorbital-desktop"),
  join(dataHome, "applications", `${APP_ID}.desktop`),
  join(dataHome, "icons/hicolor/scalable/apps", `${APP_ID}.svg`),
  join(dataHome, "icons/hicolor/256x256/apps", `${APP_ID}.png`),
  join(configHome, "deorbital/desktop-url"),
];

/**
 * What Deorbital itself writes in its data folder, as shell patterns, with what it writes in its backups folder. A folder holding
 * anything else is not deleted whole: the page checks when it builds the command, and the command checks again before it removes
 * anything.
 */
const STAMP = `${"[0-9]".repeat(8)}T${"[0-9]".repeat(9)}Z`; // as src/db/backup.ts names its snapshots: app-20261201T120000123Z.db
const DATA_PATTERNS = [`backups/app-${STAMP}.db`, `backups/app-${STAMP}.db.partial`, `backups/app-${STAMP}.db.partial-journal`, "app.db", "app.db-wal", "app.db-shm", "app.db-journal", "vault.key", "backups", "skills", "mcp.json", "workspaces", "bot-pictures", "browser-profiles", "speech", "update-journal.json", "update-journal.json.tmp", `app-before-restore-${STAMP}.db`, `app-before-restore-${STAMP}.db-wal`, `app-before-restore-${STAMP}.db-shm`, "restoring-??????"];
export const DATA_NAMES = new RegExp(`^(${DATA_PATTERNS.map((p) => p.replaceAll(".", "\\.").replaceAll("?", ".")).join("|")})$`);

/**
 * A `sh -c` script that fails, naming the file, when the folder in $1 holds anything not in DATA_PATTERNS, or when it or its backups
 * folder cannot be listed (an unread folder is not an empty one). A folder that is gone passes.
 */
const ONLY_OURS = `[ -e "$1" ] || exit 0; ls -A "$1" >/dev/null || exit 1; [ ! -d "$1/backups" ] || ls -A "$1/backups" >/dev/null || exit 1; cd "$1" || exit 1; for f in * .[!.]* ..?* backups/* backups/.[!.]* backups/..?*; do [ -e "$f" ] || [ -L "$f" ] || continue; case "$f" in ${DATA_PATTERNS.join("|")}) ;; *) echo "$1 holds $f, which Deorbital did not make, so nothing was removed. Move it out, then run this again." >&2; exit 1 ;; esac; done`;

/** The systemd unit this process runs in, from /proc/self/cgroup, or null outside systemd. `user` is true for a `systemctl --user` unit. */
export function unitFromCgroup(cgroup: string): { name: string; user: boolean } | null {
  const lines = cgroup.split("\n");
  // cgroup v2's single line, or on an older v1 host the systemd hierarchy's line: `1:name=systemd:/system.slice/x.service`.
  const path = lines.find((line) => line.startsWith("0::"))?.slice(3) ?? lines.find((line) => /^\d+:name=systemd:/.test(line))?.replace(/^\d+:name=systemd:/, "") ?? "";
  const name = path.split("/").findLast((part) => /^[\w@.:-]+\.service$/.test(part) && !/^user@\d+\.service$/.test(part));
  return name ? { name, user: path.includes("/user@") } : null;
}

export type Service = { name: string; user: boolean; file: string | null };

export type InstallFacts = {
  /** The checkout the server runs from, with symlinks resolved, as are the other folders. */
  root: string;
  dataDir: string;
  /** The home folder of the user the server runs as. */
  home: string;
  /** Where desktop/install.sh put the launcher and icons, and where the desktop app keeps its address file. */
  dataHome: string;
  configHome: string;
  /** Whether `home` exists. A system user often has none, and Keep cannot move the data there. */
  homeExists: boolean;
  /** The user the server runs as, who owns these folders. */
  user: string;
  service: Service | null;
  /** Whether the desktop shell is installed in `home`. */
  desktop: boolean;
  /** The names in the data folder, or null when it cannot be read. */
  dataEntries: string[] | null;
  /** Whether the server's user may change what is in `dir`. Removing something from a folder it may not change takes sudo. */
  writable: (dir: string) => boolean;
  /** Whether the server runs in a container, where its paths are not the host's. */
  container: boolean;
  /**
   * Someone's own files in the checkout, which rm -rf would take: untracked files, changed or staged tracked files, and ignored files
   * other than Deorbital's own (OWN_IGNORED, the data folder).
   * Empty when there is no git or no checkout to compare against; null when git could not answer.
   */
  strays: string[] | null;
  /** The first line of what git said when it failed, for the refusal. */
  gitError?: string | null;
  /** Whether the data folder is a mount point: rm -rf can empty it but not remove it, and mv cannot move it. */
  dataMount: boolean;
  /** Mount points at or inside the app folder, or inside the data folder, which rm -rf would reach into. */
  innerMounts: string[];
  /** Whether the app folder is a git checkout. Without one there is nothing to check it against, and the steps say everything in it goes. */
  checkout: boolean;
  /** A `data` folder with something in it in the checkout that is not the data folder in use: an earlier one, which git ignores. */
  oldData: string | null;
  /** Whether the server runs with user id 0, whatever that account is called. */
  superuser?: boolean;
  /** This server's process id, which the command checks has stopped when no service stops it. */
  pid: number;
  /** Whether something is already at `<home>/deorbital-data`, where Keep would move a data folder that sits in the checkout. */
  keptTaken: boolean;
};

/**
 * What one choice on the About page does: the steps in words, then the command, or null with the reason when it cannot be done
 * safely. `sudo` says some step runs with sudo, so the person runs it as a user who may use it.
 */
export type Step = { say: string; path: string | null };
export type Uninstall = { steps: Step[]; command: string | null; refused: string | null; sudo: boolean };

export type About = {
  version: string;
  repository: string;
  user: string;
  root: string;
  dataDir: string;
  /** The service the command stops, or null when the page says to stop Deorbital first. */
  service: string | null;
  keep: Uninstall;
  wipe: Uninstall;
};

/** One shell word, in single quotes, so a path with spaces or `$` in it is taken as written. */
export const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** Whether `child` is `parent` or under it. Both are absolute, resolved paths. */
const inside = (child: string, parent: string): boolean => {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
};

/** Top-level folders whose second level is still the system's own, such as /usr/local or /var/lib. */
const SYSTEM = new Set(["usr", "var", "etc", "boot", "lib", "lib32", "lib64", "libx32", "run", "proc", "sys", "dev", "bin", "sbin"]);

/** Why `dir` must not be deleted with rm -rf, or null when it may. */
function unsafe(dir: string, home: string, user: string): string | null {
  if (!isAbsolute(dir) || resolve(dir) === "/") return `${dir} is the whole disk`;
  if (inside(home, dir)) return `${dir} holds the home folder of ${user}`;
  const parts = resolve(dir).split(sep).filter(Boolean);
  if (parts.length < 2) return `${dir} is a top-level folder`;
  if (parts.length === 2 && SYSTEM.has(parts[0]!)) return `${dir} is a system folder`;
  return null;
}

/** What Deorbital makes in its own checkout that git ignores: dependencies, the updater's spare copy of them, the desktop build. */
const OWN_IGNORED = /^(node_modules|node_modules\.update-[^/]+|desktop\/target|desktop\/gen)$/;

/** Stands in a line's text for the `sudo -u` prefix of a command inside a `{ }` group. No quoted path holds a NUL. */
const OWNER = "\0";

/** Who runs one line of the command: anyone, root through sudo, or the user the server runs as. */
type Line = { run: string; as: "any" | "root" | "owner" };

/**
 * The command that removes this install. The lines are joined with `&& \` so the shell reads the whole command before it runs any
 * of it (a sudo prompt cannot eat the lines after it) and stops at the first line that fails, so the app folder is never deleted
 * after a failed move of the data. The order lets the same command run again after such a stop: the checks first, then the
 * service is stopped, then the folders go, and the unit file is deleted last, so `systemctl disable` still finds the unit on a
 * second run. With `keepData`, a data folder inside the checkout is moved to `<home>/deorbital-data`, and only when nothing is at
 * that name yet, so it can never land back inside the checkout or inside an older copy.
 *
 * A line in a folder the server's user may not change runs with sudo. Then the person runs the command as someone who may use
 * sudo, so the other file lines run as the server's user with `sudo -u`, as the files' owner.
 */
export function uninstall(facts: InstallFacts, keepData: boolean): Uninstall {
  const { root, dataDir, home, dataHome, configHome, user, service, desktop, dataEntries, writable } = facts;
  const steps: Step[] = [];
  const step = (say: string, path: string | null = null) => steps.push({ say, path });
  const lines: Line[] = [];
  const line = (run: string, root: boolean, as: Line["as"] = "owner") => lines.push({ run, as: root ? "root" : as });
  const no = (refused: string): Uninstall => ({ steps: [], command: null, refused, sudo: false });

  if (facts.container) return no("Deorbital runs in a container, so its folders are not this machine's. Remove the container and its volumes instead.");
  const rootRisk = unsafe(root, home, user);
  if (rootRisk) return no(`Deorbital runs from a folder that is not safe to delete this way: ${rootRisk}. Remove its files by hand.`);
  const dataInRoot = inside(dataDir, root);
  if (facts.strays === null) return no(`Deorbital could not check the app folder, ${root}, for files that are not part of it (git did not answer${facts.gitError ? `: ${facts.gitError}` : ""}). Remove it by hand.`);
  if (facts.strays.length) return no(`The app folder, ${root}, also holds files, changes or work that are not part of Deorbital (${facts.strays.slice(0, 5).join(", ")}${facts.strays.length > 5 ? " and more" : ""}). Copy or push anything you want to keep to somewhere outside the app folder, then clear it here (git restore <file> undoes a change, git stash drop removes a stash, and a file of your own can be moved out), then reload this page.`);
  // Keep leaves a data folder outside the app folder alone, so only mounts in the app folder matter then.
  const reached = keepData && !dataInRoot ? facts.innerMounts.filter((p) => inside(p, root)) : facts.innerMounts;
  if (reached.length) return no(`Something is mounted at or inside ${reached.length === 1 ? "a folder" : "folders"} the command would remove (${reached.slice(0, 3).join(", ")}). Unmount ${reached.length === 1 ? "it" : "them"}, then reload this page.`);
  if (facts.dataMount && (!keepData || dataInRoot)) return no(`Your data folder, ${dataDir}, is a mount point, so it can be emptied but not removed or moved. ${keepData ? "Copy it somewhere safe and unmount it" : "Empty it and unmount it"} by hand, then reload this page.`);
  if (facts.oldData) return no(`The app folder holds an earlier data folder, ${facts.oldData}, that Deorbital no longer uses. Move it somewhere safe or delete it, then reload this page.`);
  if (inside(root, dataDir) && !dataInRoot) return no(`Your data folder ${dataDir} holds the app folder. Remove what you no longer want by hand.`);
  if (keepData && dataDir === root) return no(`Your data is in the app folder itself, ${root}, so the app cannot be removed without it. Copy what you want to keep somewhere safe, then remove the folder by hand.`);
  if (!keepData) {
    const risk = dataInRoot ? null : unsafe(dataDir, home, user);
    if (risk) return no(`Your data folder is not safe to delete this way: ${risk}. Remove it by hand.`);
    if (dataEntries === null) return no(`Deorbital could not read your data folder, ${dataDir}, to check it holds only its own files. Remove it by hand.`);
    const others = dataEntries.filter((name) => !DATA_NAMES.test(name));
    if (others.length) return no(`Your data folder, ${dataDir}, also holds files Deorbital did not make (${others.slice(0, 5).join(", ")}${others.length > 5 ? " and more" : ""}), so it is not deleted whole. Remove Deorbital's files from it by hand.`);
  }

  const kept = join(home, "deorbital-data");
  const moving = keepData && dataInRoot;
  if (moving && !facts.homeExists) return no(`Keep moves your data out of the app folder into ${user}'s home folder, ${home}, and there is none. Stop Deorbital first, then move ${dataDir} somewhere safe and remove ${root} by hand.`);
  if (moving && facts.keptTaken) return no(`Keep moves your data out of the app folder to ${kept}, and something is already there. Move it away, then reload this page.`);
  if (moving && (!writable(dirname(dataDir)) || !writable(home))) return no(`Keep moves your data out of the app folder to ${kept}, and ${user} may not move it there. Stop Deorbital first, then move ${dataDir} somewhere safe and remove ${root} by hand.`);
  const k = quote(kept);
  const d = quote(dataDir);
  if (!service) {
    // Nothing stops Deorbital for the person here, so the command stops if it still runs. Either sign of life counts: ps where it
    // has -p, /proc where there is one. Both run as the owner, who sees its own processes even under hidepid.
    // One script, so a sudo that fails stops the line instead of reading as "not running".
    const alive = `if ps -p ${facts.pid} >/dev/null 2>&1 || test -d /proc/${facts.pid}; then echo ${quote(`Deorbital is still running (process ${facts.pid}). Stop it, then run this again.`)} >&2; exit 1; fi`;
    line(`${OWNER}sh -c ${quote(alive)}`, false, "any");
  }
  const recheck = () => line(`${OWNER}sh -c ${quote(ONLY_OURS)} sh ${d}`, false, "any"); // files added since the page was built
  if (!keepData) recheck();
  if (moving) {
    // Passes when the name is free, or when an earlier run already moved the data there (the data folder is gone).
    // The checks run as the files' owner: someone else may not see into these folders, and a "missing" folder must never be
    // taken for one already moved. A sudo that fails makes its check fail, which stops the command.
    line(`{ ${OWNER}test ! -e ${k} && ${OWNER}test ! -L ${k} || ${OWNER}test ! -e ${d} || { echo ${quote(`Keep stopped before changing anything: ${kept} already exists, or the check could not run. Move it away, then run this again.`)} >&2; false; }; }`, false, "any");
  }
  const ctl = service ? `systemctl${service.user ? " --user" : ""}` : "";
  if (service) {
    step(`Stop ${service.name} and keep it from starting again`);
    line(`${ctl} disable --now ${quote(service.name)}`, !service.user, "any");
  } else {
    step("Stop Deorbital: press Ctrl+C in its terminal, or stop whatever started it. Then paste the command");
  }
  if (desktop) {
    const files = desktopFiles(home, dataHome, configHome);
    step("Remove the desktop app and its launcher entry");
    line(`rm -f \\\n  ${files.map(quote).join(" \\\n  ")}`, files.some((f) => !writable(dirname(f))));
    line(`{ ${OWNER}rmdir ${quote(dirname(files.at(-1)!))} 2>/dev/null || true; }`, false, "any"); // the address file's folder, when nothing else is in it
  }
  if (moving) {
    step("Move your data out of the app folder, to", kept);
    line(`{ ${OWNER}test ! -e ${d} || { ${OWNER}test ! -e ${k} && ${OWNER}test ! -L ${k} && ${OWNER}mv ${d} ${k}; } || { echo ${quote(`Keep stopped before deleting anything: your data could not be moved to ${kept} (see the message above), or ${kept} appeared meanwhile.`)} >&2; false; }; }`, false, "any"); // the name again, at the move
  }
  if (!keepData) recheck(); // again once the service has stopped, right before anything is removed
  const whole = facts.checkout ? "" : " and everything else in it (it is not a git checkout, so it was not checked for files of your own)";
  step(!keepData && dataInRoot ? `Delete the app folder and your data inside it${whole}` : `Delete the app folder${whole}`, root);
  line(`rm -rf ${quote(root)}`, !writable(dirname(root)));
  if (!keepData && !dataInRoot) {
    step("Delete your data folder", dataDir);
    line(`rm -rf ${quote(dataDir)}`, !writable(dirname(dataDir)));
  }
  // A templated unit (name@instance) shares its file with every other instance, so the file stays.
  if (service?.file && !service.name.includes("@")) {
    step("Delete its unit file", service.file);
    line(`rm -f ${quote(service.file)}`, !service.user || !writable(dirname(service.file)));
    line(`${ctl} daemon-reload`, !service.user, "any");
  }

  const sudo = lines.some((l) => l.as === "root");
  // Run by someone else with sudo, `systemctl --user` would reach that person's services, not Deorbital's user's.
  if (sudo && service?.user) {
    const then = keepData && dataInRoot ? `move ${dataDir} somewhere safe, then remove ${root}` : `remove ${root}${keepData || dataInRoot ? "" : ` and ${dataDir}`}`;
    return no(`Deorbital runs as a user service of ${user}, and some of its folders need sudo to remove. As ${user}, run systemctl --user disable --now ${service.name}, ${then} by hand.`);
  }
  // Deorbital running as root means the command is pasted as root, where sudo may not even be installed: no prefixes then.
  const asRoot = facts.superuser ?? user === "root";
  const prefix = asRoot ? { any: "", root: "", owner: "" } : { any: "", root: "sudo ", owner: sudo ? `sudo -u ${quote(user)} ` : "" };
  return { steps, command: lines.map((l) => (prefix[l.as] + l.run).replaceAll(OWNER, prefix.owner)).join(" && \\\n"), refused: null, sudo: sudo && !asRoot };
}

export function about(version: string, facts: InstallFacts): About {
  return {
    version,
    repository: PROJECT_PAGE,
    user: facts.user,
    root: facts.root,
    dataDir: facts.dataDir,
    service: facts.service?.name ?? null,
    keep: uninstall(facts, true),
    wipe: uninstall(facts, false),
  };
}

/**
 * Where things are mounted, from /proc/self/mountinfo (escapes such as `\040` undone). Empty off Linux. A folder bound onto itself,
 * as systemd does for a hardened unit's ReadWritePaths= or StateDirectory=, is left out, because on the host it is no mount: its
 * root within the filesystem is the very place the parent mount already shows at that path.
 */
export function mountPoints(info = (): string => readFileSync("/proc/self/mountinfo", "utf8")): Set<string> {
  const unescape = (field: string) => field.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
  let text = "";
  try {
    text = info();
  } catch {
    return new Set();
  }
  // id, parent id, device, root within the device's filesystem, mount point
  const entries = text.split("\n").map((line) => line.split(" ")).filter((f) => f.length >= 5)
    .map((f) => ({ id: f[0]!, parent: f[1]!, dev: f[2]!, root: unescape(f[3]!), point: unescape(f[4]!) }));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const points = new Set<string>();
  for (const e of entries) {
    const up = byId.get(e.parent);
    const selfBind = up !== undefined && up.id !== e.id && up.dev === e.dev && inside(e.point, up.point) && join(up.root, relative(up.point, e.point)) === e.root;
    if (!selfBind) points.add(e.point);
  }
  return points;
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** The facts about this install, read now: the folders with symlinks resolved, the desktop app, what the data folder holds. */
export function readInstall({ root, dataDir, user, service, env, mounts = mountPoints }: { root: string; dataDir: string; user: string; service: Service | null; env: NodeJS.ProcessEnv; mounts?: () => Set<string> }): InstallFacts {
  const home = real(homedir());
  const dataHome = env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? real(env.XDG_DATA_HOME) : join(home, ".local/share");
  const configHome = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? real(env.XDG_CONFIG_HOME) : join(home, ".config");
  const data = real(dataDir);
  let dataEntries: string[] | null = null;
  try {
    dataEntries = readdirSync(data);
    if (dataEntries.includes("backups")) {
      try {
        dataEntries.push(...readdirSync(join(data, "backups")).map((name) => `backups/${name}`));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOTDIR" && code !== "ENOENT") throw err; // not a folder, or gone since the first read: nothing inside to check
      }
    }
  } catch (err) {
    // Gone means already moved or removed, so nothing of anyone's is left in it. Any other error leaves it unread, and Delete refuses.
    dataEntries = (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  const writable = (dir: string) => {
    if (!existsSync(dir)) return true; // nothing there to remove, so `rm -f` needs no sudo
    try {
      accessSync(dir, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  };
  const container = existsSync("/.dockerenv") || existsSync("/run/.containerenv");
  const kept = join(home, "deorbital-data");
  let keptTaken = true;
  try {
    lstatSync(kept); // a link that points nowhere counts too
  } catch {
    keptTaken = false;
  }
  // Untracked files git does not ignore. A folder with no .git has nothing to compare against. With .git, any failure of git (not
  // installed, a moved main repository, a timeout) is no answer, and an unchecked folder is not deleted.
  let strays: string[] | null = [];
  let gitError: string | null = null;
  if (existsSync(join(root, ".git"))) {
    try {
      // Any warning counts as no answer: git lists what it could read and only warns about a folder it could not.
      const git = (...args: string[]) => {
        const run = spawnSync("git", ["-C", root, ...args, "-z"], { encoding: "utf8", timeout: 3000, maxBuffer: 64 * 1024 * 1024 });
        if (run.error || run.status !== 0 || run.stderr.trim()) throw new Error(run.stderr || String(run.error ?? run.status));
        return run.stdout.split("\0").filter(Boolean);
      };
      const others = (...args: string[]) => git("ls-files", "--others", "--exclude-standard", ...args);
      // Untracked files one by one, not folded into folders, so a data folder deep in the checkout is told apart from its neighbours.
      // A link to the data folder is the data folder.
      const untracked = others().filter((p) => !inside(real(join(root, p)), data));
      // Ignored files too, but for what Deorbital itself makes there: its dependencies, the desktop build, and the data folder or the
      // path to it (the earlier-data check looks there). A database someone left at the top would go with rm -rf.
      const ignored = others("--ignored", "--directory").map((p) => p.replace(/\/$/, "")).filter((p) => {
        const at = real(join(root, p));
        return !(OWN_IGNORED.test(p) || inside(at, data) || inside(data, at));
      });
      // Tracked files someone changed or staged are theirs too: `XY path` entries.
      const edited = git("status", "--porcelain", "--untracked-files=no", "--no-renames").map((entry) => entry.slice(3));
      // Work that lives only in this .git, which rm -rf would take: commits on no remote, and stashes.
      const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
      const unpushed = git("log", "--branches", "--tags", "HEAD", "--not", "--remotes", "--format=%h").length;
      const stashes = git("stash", "list", "--format=%h").length;
      const work = [...(unpushed ? [plural(unpushed, "commit on no remote", "commits on no remote")] : []), ...(stashes ? [plural(stashes, "stash", "stashes")] : [])];
      strays = [...work, ...edited, ...untracked, ...ignored];
    } catch (err) {
      strays = null;
      gitError = (err instanceof Error ? err.message : String(err)).split("\n").find((l) => l.trim())?.trim().slice(0, 200) ?? null;
    }
  }
  // rm -rf of the checkout takes a real ./data folder with it, but only the link when ./data is a link. What it would take, other
  // than the data folder in use (or the part of the path that leads to it), is an earlier data folder.
  const old = join(real(root), "data");
  let oldData: string | null = null;
  try {
    if (!lstatSync(old).isSymbolicLink() && !inside(old, data)) {
      // Every folder from ./data down to the one in use may hold only the next folder on that path.
      let dir = old;
      for (const next of inside(data, old) ? relative(old, data).split(sep) : [null]) {
        if (readdirSync(dir).some((name) => name !== next)) {
          oldData = dir;
          break;
        }
        if (next !== null) dir = join(dir, next);
      }
    }
  } catch {
    // none there
  }
  let dataMount = false;
  try {
    dataMount = statSync(data).dev !== statSync(dirname(data)).dev;
  } catch {
    // gone or unreadable: handled by dataEntries
  }
  const points = mounts();
  if (!dataMount) dataMount = points.has(data); // a bind mount from the same filesystem keeps the device id
  const innerMounts = [...points].filter((p) => p !== data && (inside(p, real(root)) || inside(p, data))); // the app folder itself too
  return { strays, gitError, oldData, dataMount, innerMounts, checkout: existsSync(join(root, ".git")), root: real(root), dataDir: data, home, dataHome, configHome, homeExists: existsSync(home), pid: process.pid, superuser: process.getuid?.() === 0, user, service, desktop: existsSync(desktopFiles(home, dataHome, configHome)[0]!), dataEntries, writable, container, keptTaken };
}

/**
 * Whether a unit's ExecStart (as `systemctl show` prints it) starts this checkout: `node <root>/src/main.ts`, or `src/main.ts` or
 * `npm start` from the checkout as the working folder. A supervisor such as pm2 started from the checkout does not count.
 */
export function startsCheckout(execStart: string, workDir: string, root: string): boolean {
  const here = isAbsolute(workDir) ? real(workDir) : null;
  const main = join(real(root), "src", "main.ts");
  for (const m of execStart.matchAll(/argv\[\]=([^;]*)/g)) {
    const argv = m[1]!.trim().split(/\s+/);
    const program = argv[0]?.split("/").pop() ?? "";
    const script = argv.slice(1).find((arg) => !arg.startsWith("-")); // node's first argument that is not a flag is the program it runs
    if (program === "node" && script !== undefined && real(here && !isAbsolute(script) ? join(here, script) : script) === main) return true;
    if (program === "npm" && argv[1] === "start" && here === real(root)) return true;
  }
  return false;
}

/**
 * The systemd service that runs this checkout, with its unit file, or null when systemd did not start it (no INVOCATION_ID) or the
 * unit around this process is not Deorbital's own (pm2, an editor's terminal service): see startsCheckout. The unit file is null when systemctl cannot say where it is; the command
 * then stops the service and leaves the file. `cgroup` and `show` stand in for /proc and systemctl in tests.
 */
export function findService(
  env: NodeJS.ProcessEnv,
  root: string,
  cgroup: () => string = () => readFileSync("/proc/self/cgroup", "utf8"),
  show: (unit: { name: string; user: boolean }) => string = (unit) =>
    execFileSync("systemctl", [...(unit.user ? ["--user"] : []), "show", "-p", "ExecStart", "-p", "WorkingDirectory", "-p", "FragmentPath", unit.name], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }),
): Service | null {
  if (!env.INVOCATION_ID) return null;
  try {
    const unit = unitFromCgroup(cgroup());
    if (!unit) return null;
    // One `Key=value` line per property, asked for in one call. A value may hold `=` itself.
    const props = new Map(show(unit).split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
    if (!startsCheckout(props.get("ExecStart") ?? "", props.get("WorkingDirectory") ?? "", root)) return null;
    const file = props.get("FragmentPath") ?? "";
    return { ...unit, file: isAbsolute(file) ? file : null };
  } catch {
    return null; // no /proc or no systemctl here: the page says to stop Deorbital first
  }
}
