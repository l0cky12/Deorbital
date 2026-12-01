import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { runProcess } from "../providers/process.ts";

/**
 * Where a job's commands run.
 *
 * - `worktree`: on the host, in the job's git worktree. This is the v1 behavior. A worktree separates
 *   branches, not processes: the command still sees the whole filesystem and every credential of the user.
 * - `container`: in a disposable sandbox that sees only the workspace. Fresh for every command, gone when it ends.
 */
export const ISOLATION_KINDS = ["worktree", "container"] as const;
export type IsolationKind = (typeof ISOLATION_KINDS)[number];

/** What runs the container kind. Chosen once, when the backend is made. */
export const ENGINES = ["podman", "docker", "bwrap"] as const;
export type Engine = (typeof ENGINES)[number];

export type RunSpec = {
  command: string;
  args: string[];
  /** The job's worktree. The command's working directory, and the only host folder a container can see. */
  workspace: string;
  stdin?: string;
  signal?: AbortSignal;
};

export type Isolation = {
  kind: IsolationKind;
  /** Like `runProcess`: resolves with stdout and stderr, rejects with the command's stderr on a non-zero exit. */
  run(spec: RunSpec): Promise<{ stdout: string; stderr: string }>;
};

export type ContainerOptions = {
  /** Pin an engine. Without it, the first of podman, docker, bwrap found on PATH. */
  engine?: Engine;
  /** The image podman and docker run. bwrap has no image: it shows the host's /usr read-only. */
  image?: string;
};

export const DEFAULT_IMAGE = "node:22-bookworm-slim";
/** Where the workspace appears inside the sandbox. */
export const WORKDIR = "/workspace";

const onPath = (name: string, pathVar: string): boolean =>
  pathVar.split(delimiter).some((dir) => {
    if (dir === "") return false;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

/**
 * The lightest sound engine on this host. Podman first: rootless and daemonless, so a job never gets a root
 * socket. Docker next: a real container, but its daemon is root, and membership of the docker group already
 * means root on the host. Bubblewrap last: no daemon and no image, only Linux namespaces, so it is the
 * lightest, but it shows the host's /usr rather than a clean image and needs unprivileged user namespaces.
 */
export function findEngine(pathVar = process.env.PATH ?? ""): Engine | undefined {
  return ENGINES.find((e) => onPath(e, pathVar));
}

type Mounts = { workspace: string; /** Set when `<workspace>/.git` exists. */ gitPath: string | null };

/** Keeps each command on a tiny, fixed environment. Nothing from the host's environment crosses in. */
const SANDBOX_ENV = { HOME: "/tmp", PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };

/**
 * The arguments that run `spec.command` in `engine`, after the engine's own name. A pure function, so the
 * exact boundary can be read and tested without starting anything.
 *
 * In every engine the workspace is the only writable host folder, and `.git` inside it is read-only. A
 * job's `.git` is a file that points at the clone's real git directory, and the host later runs git in the
 * worktree. If the job could rewrite that pointer, the host's own git would follow it. The clone's git
 * directory is not mounted at all, so a job cannot touch the push guard hook either.
 */
export function engineArgs(engine: Engine, image: string, spec: RunSpec, mounts: Mounts): string[] {
  if (engine === "bwrap") {
    const hostDirs = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64"].flatMap((d) => ["--ro-bind-try", d, d]);
    const hostEtc = ["resolv.conf", "hosts", "ssl", "ca-certificates", "alternatives", "ld.so.cache"].flatMap((f) => [
      "--ro-bind-try",
      `/etc/${f}`,
      `/etc/${f}`,
    ]);
    return [
      "--unshare-all",
      "--share-net",
      "--die-with-parent",
      "--new-session",
      "--clearenv",
      ...Object.entries(SANDBOX_ENV).flatMap(([k, v]) => ["--setenv", k, v]),
      ...hostDirs,
      ...hostEtc,
      "--proc", "/proc",
      "--dev", "/dev",
      "--tmpfs", "/tmp",
      "--bind", mounts.workspace, WORKDIR,
      ...(mounts.gitPath ? ["--ro-bind", mounts.gitPath, `${WORKDIR}/.git`] : []),
      "--chdir", WORKDIR,
      "--",
      spec.command,
      ...spec.args,
    ];
  }
  const mount = (src: string, dst: string, readonly: boolean) => [
    "--mount",
    `type=bind,src=${src},dst=${dst}${readonly ? ",readonly" : ""}`,
  ];
  // Files the job writes must belong to the host user, or the host cannot read or clean them up. Docker maps
  // the user id directly. Rootless podman keeps it with keep-id: a plain --user would land on a sub-uid.
  const uid = process.getuid?.();
  const user = engine === "podman" ? ["--userns=keep-id"] : uid === undefined ? [] : ["--user", `${uid}:${process.getgid?.()}`];
  return [
    "run",
    "--rm",
    // As PID 1 the command would ignore SIGTERM, so aborting a job would leave its container running.
    "--init",
    "-i",
    "--name", `deorbital-job-${randomUUID().slice(0, 8)}`,
    "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=512m",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=512",
    ...user,
    ...Object.entries(SANDBOX_ENV).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
    ...mount(mounts.workspace, WORKDIR, false),
    ...(mounts.gitPath ? mount(mounts.gitPath, `${WORKDIR}/.git`, true) : []),
    "--workdir", WORKDIR,
    image,
    spec.command,
    ...spec.args,
  ];
}

/** Boundary check for a workspace path before it reaches an engine's mount syntax. */
function mountsFor(workspace: string): Mounts {
  if (!isAbsolute(workspace) || !existsSync(workspace)) throw new Error(`the workspace ${workspace} is not an existing absolute folder`);
  const real = realpathSync(workspace);
  if (/[,\n]/.test(real)) throw new Error(`the workspace path ${real} has a comma or a newline, which a mount cannot hold`);
  const git = join(real, ".git");
  return { workspace: real, gitPath: existsSync(git) ? git : null };
}

/** Pick a backend by name. `container` throws now, not at the first job, when no engine is available. */
export function createIsolation(kind: IsolationKind, opts: ContainerOptions = {}): Isolation {
  if (kind === "worktree") {
    return { kind, run: ({ command, args, workspace, stdin, signal }) => runProcess(command, args, { cwd: workspace, stdin, signal }) };
  }
  const engine = opts.engine ?? findEngine();
  if (!engine) throw new Error(`container isolation needs ${ENGINES.join(", ")} on PATH, and none was found`);
  const image = opts.image ?? DEFAULT_IMAGE;
  return {
    kind,
    run: async (spec) =>
      runProcess(engine, engineArgs(engine, image, spec, mountsFor(spec.workspace)), { stdin: spec.stdin, signal: spec.signal }),
  };
}
