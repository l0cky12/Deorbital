import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const WORKSPACE_FILES = "workspace_files";

export type Result =
  | { ok: true; op: "read"; content: string; version: string }
  | { ok: true; op: "write"; bytes: number; version: string }
  | {
      ok: true;
      op: "list";
      entries: { name: string; type: "file" | "dir" | "symlink" | "other" }[];
      truncated: boolean;
    }
  | {
      ok: false;
      reason: "invalid_input" | "outside_workspace" | "not_found" | "wrong_type" | "too_large" | "changed";
      message: string;
    };

type Failure = Extract<Result, { ok: false }>;
type Invalid = Failure & { reason: "invalid_input" };

export type Prepared = { ok: true; summary: string; run: () => Result } | Invalid;

const fail = (reason: Failure["reason"], message: string): Failure => ({ ok: false, reason, message });
const invalid = (message: string): Invalid => ({ ok: false, reason: "invalid_input", message });
const code = (e: unknown) => (e as { code?: unknown } | null)?.code;
const versionOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);

function parseSegments(value: unknown): string[] | Invalid {
  if (typeof value !== "string") return invalid("path must be a string");
  if (/[\u0000-\u001f\u007f]/.test(value)) return invalid("path must not contain control characters");
  if (/^[\\/]|^[a-zA-Z]:/.test(value) || path.isAbsolute(value)) {
    return invalid("path must be relative to the workspace");
  }
  const parts = value.split(/[\\/]/);
  if (parts.includes("..")) return invalid("path must not contain '..'");
  return parts.filter((p) => p !== "" && p !== ".");
}

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return (
    rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep))
  );
}

function guard(rel: string, fn: () => Result): Result {
  try {
    return fn();
  } catch (e) {
    switch (code(e)) {
      case "ENOENT":
        return fail("not_found", `${rel} does not exist`);
      case "ENOTDIR":
      case "EISDIR":
      case "EEXIST":
      case "ENXIO":
        return fail("wrong_type", `${rel} is not the expected kind of path`);
      case "ELOOP":
        return fail("outside_workspace", `${rel} is a symlink, which is not allowed`);
      default:
        throw e;
    }
  }
}

export function createWorkspaceFiles(opts: {
  workspace: string;
  maxFileBytes?: number;
  maxListEntries?: number;
}): { name: typeof WORKSPACE_FILES; risk: "local"; prepare(raw: unknown): Prepared } {
  const { workspace, maxFileBytes = 1024 * 1024, maxListEntries = 500 } = opts;
  if (!path.isAbsolute(workspace)) throw new Error("workspace must be an absolute path");
  for (const limit of [maxFileBytes, maxListEntries]) {
    if (!Number.isInteger(limit) || limit <= 0) throw new Error("limits must be positive integers");
  }
  // Without O_NOFOLLOW a symlink swapped in after the realpath check would be followed.
  const NOFOLLOW = fs.constants.O_NOFOLLOW;
  if (NOFOLLOW === undefined) throw new Error("platform lacks O_NOFOLLOW");
  // A FIFO would block open() forever; non-blocking open returns, and fstat then refuses it.
  const OPEN = NOFOLLOW | fs.constants.O_NONBLOCK;

  const outside = (rel: string) => fail("outside_workspace", `${rel} resolves outside the workspace`);

  function read(segs: string[], rel: string): Result {
    const realRoot = fs.realpathSync(workspace);
    const real = fs.realpathSync(path.join(realRoot, ...segs));
    if (!inside(realRoot, real)) return outside(rel);
    const fd = fs.openSync(real, fs.constants.O_RDONLY | OPEN);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return fail("wrong_type", `${rel} is not a file`);
      // A hard link shares its inode with a file that may live outside the workspace.
      if (st.nlink !== 1) return fail("outside_workspace", `${rel} is a hard link`);
      if (st.size > maxFileBytes) return fail("too_large", `${rel} is larger than ${maxFileBytes} bytes`);
      const bytes = fs.readFileSync(fd);
      return { ok: true, op: "read", content: bytes.toString("utf8"), version: versionOf(bytes) };
    } finally {
      fs.closeSync(fd);
    }
  }

  function list(segs: string[], rel: string): Result {
    const realRoot = fs.realpathSync(workspace);
    const real = fs.realpathSync(path.join(realRoot, ...segs));
    if (!inside(realRoot, real)) return outside(rel);
    const entries = fs
      .readdirSync(real, { withFileTypes: true })
      .map((d) => ({
        name: d.name,
        type: d.isSymbolicLink() ? "symlink" : d.isFile() ? "file" : d.isDirectory() ? "dir" : "other",
      }) as const)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      ok: true,
      op: "list",
      entries: entries.slice(0, maxListEntries),
      truncated: entries.length > maxListEntries,
    };
  }

  // Positioned reads leave the file offset at 0, where the write below starts.
  function currentBytes(fd: number, size: number): Buffer {
    const buf = Buffer.alloc(size);
    let off = 0;
    while (off < size) {
      const n = fs.readSync(fd, buf, off, size - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  }

  function write(dirSegs: string[], name: string, content: string, rel: string, expected: string | undefined): Result {
    const data = Buffer.from(content, "utf8");
    if (data.length > maxFileBytes) return fail("too_large", `content is larger than ${maxFileBytes} bytes`);
    const realRoot = fs.realpathSync(workspace);

    // mkdir -p and open both follow symlinks in the unresolved path, so resolve the deepest
    // existing ancestor first and only create the missing remainder beneath it.
    let depth = dirSegs.length;
    let ancestor: string;
    for (;;) {
      try {
        ancestor = fs.realpathSync(path.join(realRoot, ...dirSegs.slice(0, depth)));
        break;
      } catch (e) {
        if (code(e) !== "ENOENT" || depth === 0) throw e;
        depth--;
      }
    }
    if (!inside(realRoot, ancestor)) return outside(rel);
    const changed = fail("changed", `${rel} changed since you read it; read it again`);
    if (expected !== undefined && depth < dirSegs.length) return changed;
    const dir = path.join(ancestor, ...dirSegs.slice(depth));
    fs.mkdirSync(dir, { recursive: true });

    // No O_TRUNC: a refused hard link must keep its content, so truncate only after fstat.
    // A versioned write must not create a file that was deleted after the read.
    const flags = expected === undefined ? fs.constants.O_WRONLY | fs.constants.O_CREAT : fs.constants.O_RDWR;
    let fd: number;
    try {
      fd = fs.openSync(path.join(dir, name), flags | OPEN, 0o644);
    } catch (e) {
      if (expected !== undefined && code(e) === "ENOENT") return changed;
      throw e;
    }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return fail("wrong_type", `${rel} is not a file`);
      if (st.nlink !== 1) return fail("outside_workspace", `${rel} is a hard link`);
      if (expected !== undefined && (st.size > maxFileBytes || versionOf(currentBytes(fd, st.size)) !== expected)) {
        return changed;
      }
      fs.ftruncateSync(fd, 0);
      fs.writeFileSync(fd, data);
      return { ok: true, op: "write", bytes: data.length, version: versionOf(data) };
    } finally {
      fs.closeSync(fd);
    }
  }

  return {
    name: WORKSPACE_FILES,
    risk: "local",
    prepare(raw) {
      if (typeof raw !== "object" || raw === null) return invalid("input must be an object");
      const input = raw as Record<string, unknown>;
      const op = input.op;
      if (op !== "read" && op !== "write" && op !== "list") {
        return invalid('op must be "read", "write" or "list"');
      }
      const segs = parseSegments(op === "list" ? (input.path ?? ".") : input.path);
      if (!Array.isArray(segs)) return segs;
      const rel = segs.join("/") || ".";

      if (op === "list") {
        return { ok: true, summary: `list ${rel}`, run: () => guard(rel, () => list(segs, rel)) };
      }
      if (segs.length === 0) return invalid("path must name a file");
      if (op === "read") {
        return { ok: true, summary: `read ${rel}`, run: () => guard(rel, () => read(segs, rel)) };
      }
      const content = input.content;
      if (typeof content !== "string") return invalid("content must be a string");
      const version = input.version ?? undefined;
      if (version !== undefined && typeof version !== "string") return invalid("version must be a string");
      const name = segs.pop() as string;
      return {
        ok: true,
        summary: `write ${Buffer.byteLength(content)} bytes to ${rel}`,
        run: () => guard(rel, () => write(segs, name, content, rel, version)),
      };
    },
  };
}
