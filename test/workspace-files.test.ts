import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { after, describe, it } from "node:test";
import { createWorkspaceFiles, WORKSPACE_FILES, type Result } from "../src/tools/workspace-files.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-files-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// base/ws is the workspace; base/outside holds a secret the bot must never touch.
function sandbox(limits: { maxFileBytes?: number; maxListEntries?: number } = {}) {
  const base = fs.mkdtempSync(path.join(tmp, "case-"));
  const ws = path.join(base, "ws");
  const outside = path.join(base, "outside");
  fs.mkdirSync(ws);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  const tool = createWorkspaceFiles({ workspace: ws, ...limits });
  const call = (input: unknown): Result => {
    const prepared = tool.prepare(input);
    if (!prepared.ok) assert.fail(`prepare rejected: ${prepared.message}`);
    return prepared.run();
  };
  return { base, ws, outside, tool, call };
}

const reason = (r: Result) => (r.ok ? "ok" : r.reason);
const bare = (r: Result) => {
  if (!r.ok || r.op === "list") return r;
  const { version: _, ...rest } = r;
  return rest;
};
const versionOf = (r: Result) => (r.ok && r.op !== "list" ? r.version : assert.fail(`no version in ${JSON.stringify(r)}`));
const snapshot = (dir: string) => fs.readdirSync(dir, { recursive: true }).map(String).sort();
const secret = (outside: string) => fs.readFileSync(path.join(outside, "secret.txt"), "utf8");

describe("versions", () => {
  it("a write returns the version the next read returns, and a new content gets a new version", () => {
    const { call } = sandbox();
    const written = versionOf(call({ op: "write", path: "a.md", content: "one" }));
    assert.equal(versionOf(call({ op: "read", path: "a.md" })), written);
    assert.notEqual(versionOf(call({ op: "write", path: "a.md", content: "two" })), written);
  });

  it("a write naming the current version goes through and returns the next version", () => {
    const { ws, call } = sandbox();
    const first = versionOf(call({ op: "write", path: "a.md", content: "one" }));
    const second = versionOf(call({ op: "write", path: "a.md", content: "two", version: first }));
    assert.notEqual(versionOf(call({ op: "write", path: "a.md", content: "three", version: second })), second);
    assert.equal(fs.readFileSync(path.join(ws, "a.md"), "utf8"), "three");
  });

  it("a write naming an old version is refused and leaves the file as it is", () => {
    const { ws, call } = sandbox();
    const old = versionOf(call({ op: "write", path: "notes/a.md", content: "one" }));
    call({ op: "write", path: "notes/a.md", content: "longer text from someone else" });
    assert.deepEqual(call({ op: "write", path: "notes/a.md", content: "mine", version: old }), {
      ok: false,
      reason: "changed",
      message: "notes/a.md changed since you read it; read it again",
    });
    assert.equal(fs.readFileSync(path.join(ws, "notes", "a.md"), "utf8"), "longer text from someone else");
  });

  it("a versioned write to a file deleted since the read is refused and creates nothing", () => {
    const { ws, call } = sandbox();
    const old = versionOf(call({ op: "write", path: "d/a.md", content: "one" }));
    fs.rmSync(path.join(ws, "d"), { recursive: true });
    assert.equal(reason(call({ op: "write", path: "d/a.md", content: "mine", version: old })), "changed");
    assert.deepEqual(snapshot(ws), []);
    fs.mkdirSync(path.join(ws, "d"));
    assert.equal(reason(call({ op: "write", path: "d/a.md", content: "mine", version: old })), "changed");
    assert.deepEqual(snapshot(ws), ["d"]);
  });

  it("a write with no version, or a null one, overwrites whatever is there", () => {
    const { ws, call } = sandbox();
    call({ op: "write", path: "a.md", content: "one" });
    assert.equal(reason(call({ op: "write", path: "a.md", content: "two" })), "ok");
    assert.equal(reason(call({ op: "write", path: "a.md", content: "three", version: null })), "ok");
    assert.equal(fs.readFileSync(path.join(ws, "a.md"), "utf8"), "three");
  });

  it("a version that is not a string is refused before anything runs", () => {
    const { tool } = sandbox();
    assert.deepEqual(tool.prepare({ op: "write", path: "a.md", content: "x", version: 3 }), {
      ok: false,
      reason: "invalid_input",
      message: "version must be a string",
    });
  });
});

describe("round trips", () => {
  it("writes, reads and overwrites with a shorter value", () => {
    const { ws, call } = sandbox();
    assert.deepEqual(bare(call({ op: "write", path: "a.md", content: "hello world" })), { ok: true, op: "write", bytes: 11 });
    assert.deepEqual(bare(call({ op: "read", path: "a.md" })), { ok: true, op: "read", content: "hello world" });
    call({ op: "write", path: "a.md", content: "hi" });
    assert.equal(fs.readFileSync(path.join(ws, "a.md"), "utf8"), "hi");
  });

  it("creates nested directories on write", () => {
    const { ws, call } = sandbox();
    assert.equal(reason(call({ op: "write", path: "notes/2026\\jan/a.md", content: "x" })), "ok");
    assert.equal(fs.readFileSync(path.join(ws, "notes", "2026", "jan", "a.md"), "utf8"), "x");
  });

  it("lists sorted entries with types, defaulting to the root", () => {
    const { ws, call } = sandbox();
    fs.mkdirSync(path.join(ws, "sub"));
    fs.writeFileSync(path.join(ws, "sub", "inner.txt"), "i");
    fs.writeFileSync(path.join(ws, "b.txt"), "b");
    fs.writeFileSync(path.join(ws, "a.txt"), "a");
    fs.symlinkSync("a.txt", path.join(ws, "link"));
    const expected = [
      { name: "a.txt", type: "file" },
      { name: "b.txt", type: "file" },
      { name: "link", type: "symlink" },
      { name: "sub", type: "dir" },
    ];
    assert.deepEqual(call({ op: "list" }), { ok: true, op: "list", entries: expected, truncated: false });
    assert.deepEqual(call({ op: "list", path: "." }), call({ op: "list" }));
    assert.deepEqual(call({ op: "list", path: "sub" }), {
      ok: true,
      op: "list",
      entries: [{ name: "inner.txt", type: "file" }],
      truncated: false,
    });
  });

  it("maps missing and mistyped targets", () => {
    const { ws, call } = sandbox();
    fs.mkdirSync(path.join(ws, "dir"));
    fs.writeFileSync(path.join(ws, "f.txt"), "f");
    assert.equal(reason(call({ op: "read", path: "nope.txt" })), "not_found");
    assert.equal(reason(call({ op: "list", path: "nope" })), "not_found");
    assert.equal(reason(call({ op: "read", path: "dir" })), "wrong_type");
    assert.equal(reason(call({ op: "list", path: "f.txt" })), "wrong_type");
    assert.equal(reason(call({ op: "write", path: "dir", content: "x" })), "wrong_type");
    assert.equal(reason(call({ op: "write", path: "f.txt/x", content: "x" })), "wrong_type");
    assert.equal(reason(call({ op: "read", path: "f.txt" })), "ok");
  });
});

describe("prepare input validation", () => {
  it("rejects malformed input without touching the disk", () => {
    const { ws, outside, tool } = sandbox();
    const before = snapshot(outside);
    const bad: unknown[] = [
      null,
      "read",
      {},
      { op: "delete", path: "a" },
      { op: "read" },
      { op: "read", path: 5 },
      { op: "read", path: "" },
      { op: "write", path: "", content: "x" },
      { op: "write", path: ".", content: "x" },
      { op: "write", path: "a" },
      { op: "write", path: "a", content: 5 },
      { op: "list", path: 5 },
      { op: "read", path: "../x" },
      { op: "write", path: "a/../../x", content: "x" },
      { op: "write", path: "a/..\\..\\x", content: "x" },
      { op: "list", path: ".." },
      { op: "read", path: "/etc/passwd" },
      { op: "read", path: "\\etc\\passwd" },
      { op: "read", path: "C:\\Windows\\win.ini" },
      { op: "write", path: path.join(outside, "pwn.txt"), content: "x" },
      { op: "read", path: "a\0b" },
      { op: "write", path: "a\nwrite 1 bytes to ok", content: "x" },
      { op: "list", path: "a\u001b[2Jb" },
    ];
    for (const input of bad) {
      const prepared = tool.prepare(input);
      assert.equal(prepared.ok, false, JSON.stringify(input));
      assert.equal(prepared.ok === false && prepared.reason, "invalid_input", JSON.stringify(input));
    }
    assert.deepEqual(snapshot(outside), before);
    assert.deepEqual(snapshot(ws), []);
  });

  it("accepts the same shapes when well formed", () => {
    const { tool } = sandbox();
    for (const input of [
      { op: "read", path: "a/./b" },
      { op: "write", path: "./a//b", content: "" },
      { op: "list" },
      { op: "list", path: "a..b/..." },
    ]) {
      assert.equal(tool.prepare(input).ok, true, JSON.stringify(input));
    }
  });
});

describe("containment", () => {
  it("blocks a symlinked file that points outside, allows one that points inside", () => {
    const { ws, outside, call } = sandbox();
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "bad.txt"));
    fs.writeFileSync(path.join(ws, "real.txt"), "inside");
    fs.symlinkSync(path.join(ws, "real.txt"), path.join(ws, "good.txt"));
    assert.equal(reason(call({ op: "read", path: "bad.txt" })), "outside_workspace");
    assert.equal(reason(call({ op: "write", path: "bad.txt", content: "pwned" })), "outside_workspace");
    assert.equal(secret(outside), "secret");
    assert.deepEqual(bare(call({ op: "read", path: "good.txt" })), { ok: true, op: "read", content: "inside" });
  });

  it("blocks a symlinked directory that points outside", () => {
    const { ws, outside, call } = sandbox();
    fs.mkdirSync(path.join(outside, "sub"));
    fs.symlinkSync(outside, path.join(ws, "out"));
    const before = snapshot(outside);
    assert.equal(reason(call({ op: "list", path: "out" })), "outside_workspace");
    assert.equal(reason(call({ op: "read", path: "out/secret.txt" })), "outside_workspace");
    assert.equal(reason(call({ op: "write", path: "out/new.txt", content: "x" })), "outside_workspace");
    assert.equal(reason(call({ op: "write", path: "out/sub/new.txt", content: "x" })), "outside_workspace");
    assert.equal(reason(call({ op: "write", path: "out/newdir/new.txt", content: "x" })), "outside_workspace");
    assert.deepEqual(snapshot(outside), before);
    assert.equal(reason(call({ op: "write", path: "plain/new.txt", content: "x" })), "ok");
  });

  it("blocks a dangling symlink leaf pointing outside", () => {
    const { ws, outside, call } = sandbox();
    fs.symlinkSync(path.join(outside, "created.txt"), path.join(ws, "leaf"));
    const before = snapshot(outside);
    assert.equal(reason(call({ op: "write", path: "leaf", content: "x" })), "outside_workspace");
    assert.deepEqual(snapshot(outside), before);
    assert.equal(reason(call({ op: "write", path: "ordinary", content: "x" })), "ok");
  });

  it("blocks a dangling symlink directory component pointing outside", () => {
    const { ws, outside, call } = sandbox();
    fs.symlinkSync(path.join(outside, "newdir"), path.join(ws, "dangling"));
    const before = snapshot(outside);
    assert.equal(reason(call({ op: "write", path: "dangling/sub/x.txt", content: "x" })), "not_found");
    assert.deepEqual(snapshot(outside), before);
    assert.equal(reason(call({ op: "write", path: "fresh/sub/x.txt", content: "x" })), "ok");
  });

  it("blocks hard links to outside files and leaves them unchanged", () => {
    const { ws, outside, call } = sandbox();
    fs.linkSync(path.join(outside, "secret.txt"), path.join(ws, "hard.txt"));
    assert.equal(reason(call({ op: "read", path: "hard.txt" })), "outside_workspace");
    assert.equal(reason(call({ op: "write", path: "hard.txt", content: "pwned" })), "outside_workspace");
    assert.equal(secret(outside), "secret");
    fs.writeFileSync(path.join(ws, "solo.txt"), "solo");
    assert.deepEqual(bare(call({ op: "read", path: "solo.txt" })), { ok: true, op: "read", content: "solo" });
  });

  it("refuses a FIFO instead of blocking on it", () => {
    const { ws, call } = sandbox();
    execFileSync("mkfifo", [path.join(ws, "pipe")]);
    assert.equal(reason(call({ op: "read", path: "pipe" })), "wrong_type");
    assert.equal(reason(call({ op: "write", path: "pipe", content: "x" })), "wrong_type");
    fs.writeFileSync(path.join(ws, "plain"), "p");
    assert.equal(reason(call({ op: "read", path: "plain" })), "ok");
  });

  it("treats a sibling directory sharing the workspace name prefix as outside", () => {
    const { base, ws, call } = sandbox();
    const evil = path.join(base, "ws-evil");
    fs.mkdirSync(evil);
    fs.writeFileSync(path.join(evil, "f.txt"), "evil");
    fs.symlinkSync(evil, path.join(ws, "evil"));
    fs.mkdirSync(path.join(ws, "inner"));
    fs.writeFileSync(path.join(ws, "inner", "f.txt"), "good");
    fs.symlinkSync(path.join(ws, "inner"), path.join(ws, "alias"));

    assert.equal(reason(call({ op: "read", path: "evil/f.txt" })), "outside_workspace");
    assert.equal(reason(call({ op: "write", path: "evil/g.txt", content: "x" })), "outside_workspace");
    assert.deepEqual(snapshot(evil), ["f.txt"]);

    assert.deepEqual(bare(call({ op: "read", path: "alias/f.txt" })), { ok: true, op: "read", content: "good" });
    assert.equal(reason(call({ op: "write", path: "alias/g.txt", content: "x" })), "ok");
    assert.equal(fs.readFileSync(path.join(ws, "inner", "g.txt"), "utf8"), "x");
  });

  it("accepts a workspace root that is itself a symlink, and still contains escapes", () => {
    const { base, ws, outside } = sandbox();
    const rootLink = path.join(base, "root-link");
    fs.symlinkSync(ws, rootLink);
    fs.symlinkSync(outside, path.join(ws, "out"));
    const tool = createWorkspaceFiles({ workspace: rootLink });
    const call = (input: unknown) => {
      const p = tool.prepare(input);
      return p.ok ? p.run() : p;
    };
    assert.equal(reason(call({ op: "write", path: "a.txt", content: "x" })), "ok");
    assert.equal(fs.readFileSync(path.join(ws, "a.txt"), "utf8"), "x");
    assert.deepEqual(bare(call({ op: "read", path: "a.txt" })), { ok: true, op: "read", content: "x" });
    assert.equal(reason(call({ op: "read", path: "out/secret.txt" })), "outside_workspace");
  });
});

describe("limits", () => {
  it("rejects an oversize write and leaves the existing file alone", () => {
    const { ws, call } = sandbox({ maxFileBytes: 4 });
    fs.writeFileSync(path.join(ws, "keep.txt"), "wxyz");
    assert.equal(reason(call({ op: "write", path: "keep.txt", content: "abcde" })), "too_large");
    assert.equal(fs.readFileSync(path.join(ws, "keep.txt"), "utf8"), "wxyz");
    assert.deepEqual(bare(call({ op: "write", path: "keep.txt", content: "abcd" })), { ok: true, op: "write", bytes: 4 });
  });

  it("counts bytes, not characters", () => {
    const { ws, call } = sandbox({ maxFileBytes: 4 });
    assert.deepEqual(bare(call({ op: "write", path: "ok.txt", content: "éé" })), { ok: true, op: "write", bytes: 4 });
    assert.equal(reason(call({ op: "write", path: "big.txt", content: "ééé" })), "too_large");
    assert.equal(fs.existsSync(path.join(ws, "big.txt")), false);
  });

  it("rejects reading a file over the limit", () => {
    const { ws, call } = sandbox({ maxFileBytes: 4 });
    fs.writeFileSync(path.join(ws, "big.txt"), "12345");
    fs.writeFileSync(path.join(ws, "fits.txt"), "1234");
    assert.equal(reason(call({ op: "read", path: "big.txt" })), "too_large");
    assert.deepEqual(bare(call({ op: "read", path: "fits.txt" })), { ok: true, op: "read", content: "1234" });
  });

  it("truncates long listings", () => {
    const { ws, call } = sandbox({ maxListEntries: 3 });
    for (const n of ["e", "d", "c", "b", "a"]) fs.writeFileSync(path.join(ws, n), n);
    const names = (r: Result) => (r.ok && r.op === "list" ? r.entries.map((e) => e.name) : []);
    const truncated = call({ op: "list" });
    assert.deepEqual(names(truncated), ["a", "b", "c"]);
    assert.equal(truncated.ok && truncated.op === "list" && truncated.truncated, true);
    fs.rmSync(path.join(ws, "d"));
    fs.rmSync(path.join(ws, "e"));
    const full = call({ op: "list" });
    assert.deepEqual(names(full), ["a", "b", "c"]);
    assert.equal(full.ok && full.op === "list" && full.truncated, false);
  });
});

describe("shape", () => {
  it("exposes the tool name and risk, and summaries never contain content", () => {
    const { tool } = sandbox();
    assert.equal(tool.name, WORKSPACE_FILES);
    assert.equal(tool.name, "workspace_files");
    assert.equal(tool.risk, "local");
    const summary = (input: unknown) => {
      const p = tool.prepare(input);
      return p.ok ? p.summary : assert.fail("prepare rejected");
    };
    assert.equal(summary({ op: "read", path: "notes/a.md" }), "read notes/a.md");
    assert.equal(summary({ op: "write", path: "notes/a.md", content: "TOPSECRET".repeat(10) }), "write 90 bytes to notes/a.md");
    assert.equal(summary({ op: "write", path: "a", content: "é" }), "write 2 bytes to a");
    assert.equal(summary({ op: "list", path: "notes" }), "list notes");
    assert.equal(summary({ op: "list" }), "list .");
  });

  it("does not leak the host path in messages", () => {
    const { ws, outside, call } = sandbox();
    fs.symlinkSync(outside, path.join(ws, "out"));
    for (const r of [
      call({ op: "read", path: "out/secret.txt" }),
      call({ op: "read", path: "missing.txt" }),
    ]) {
      assert.equal(r.ok, false);
      assert.equal(!r.ok && r.message.includes(tmp), false);
    }
  });

  it("refuses to build with a relative workspace or bad limits", () => {
    assert.throws(() => createWorkspaceFiles({ workspace: "relative/dir" }));
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.throws(() => createWorkspaceFiles({ workspace: tmp, maxFileBytes: bad }));
      assert.throws(() => createWorkspaceFiles({ workspace: tmp, maxListEntries: bad }));
    }
    assert.doesNotThrow(() => createWorkspaceFiles({ workspace: tmp, maxFileBytes: 1, maxListEntries: 1 }));
  });
});
