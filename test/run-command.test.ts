import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { checkTool, listPending, resolveApproval, setRule } from "../src/approvals/approvals.ts";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createRunCommand, MAX_OUTPUT_BYTES, resolveWorkspace, sandboxArgs, startShell, type Shell } from "../src/tools/run-command.ts";
import { createToolbox } from "../src/tools/toolbox.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-run-command-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

// The sandbox tests need bwrap and user namespaces. A machine without them (a CI runner that blocks unprivileged
// user namespaces, say) skips those tests, and the line below says why. The approval and hiding tests never need bwrap.
const probeRoot = mkdtempSync(join(tmpdir(), "deorbital-run-command-probe-"));
const probed = await startShell({ workspacesRoot: probeRoot });
rmSync(probeRoot, { recursive: true, force: true });
if (!probed && process.env.REQUIRE_BWRAP === "1") throw new Error("REQUIRE_BWRAP=1 but bwrap cannot create a sandbox here");
const skip = probed ? false : "skipped: bwrap is missing or cannot create a sandbox here (no bwrap, or user namespaces are off)";
if (skip) console.log(`# run-command: ${skip}`);

type Result = { ok: boolean; reason?: string; message?: string; [k: string]: unknown };
const parse = (s: string) => JSON.parse(s) as Result;

function stack(shell: Shell | undefined) {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const workspacesRoot = join(tmp, "workspaces");
  const bots = createBots(db, vault, { workspacesRoot });
  const provider = vault.add(LOCAL_OWNER, { name: "or", kind: "openrouter", apiKey: "sk-or-test" });
  const bot = bots.create(LOCAL_OWNER, { name: "Scout", instructions: "", selection: { providerId: provider.id, model: "stub" }, tools: ["run_command"] });
  const toolbox = createToolbox(db, { shell: shell && { ...shell, workspacesRoot }, approvalPollMs: 5 });
  return { db, bot, workspacesRoot, toolbox };
}

/** The tool for a real sandbox on this machine, run straight (no approval layer). */
function direct(bot: Pick<Bot, "workspacePath">, workspacesRoot: string, extra: { maxOutputBytes?: number } = {}) {
  const tool = createRunCommand({ shell: { bwrap: "bwrap", workspacesRoot }, workspace: bot.workspacePath, ...extra });
  return async (input: unknown): Promise<Result> => {
    const prepared = tool.prepare(input);
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    return (await (prepared as { run(): Promise<unknown> }).run()) as Result;
  };
}

async function decideNext(db: ReturnType<typeof openDb>, decision: "approved" | "denied") {
  let waiting = listPending(db, { ownerId: LOCAL_OWNER });
  while (waiting.length === 0) {
    await new Promise((r) => setTimeout(r, 5));
    waiting = listPending(db, { ownerId: LOCAL_OWNER });
  }
  assert.equal(resolveApproval(db, { ownerId: LOCAL_OWNER, id: waiting[0]!.id, decision }), true);
  return waiting[0]!;
}

/** A shell whose program is missing: a call that is approved still cannot run, and nothing runs on the host. */
const brokenShell = (workspacesRoot: string): Shell => ({ bwrap: join(tmp, "no-such-bwrap"), workspacesRoot });

test("a missing bwrap hides the tool and a call to it is refused", async () => {
  assert.equal(await startShell({ workspacesRoot: tmp, bwrap: join(tmp, "no-such-bwrap") }), undefined);
  const notBwrap = join(tmp, "fake-bwrap");
  writeFileSync(notBwrap, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.equal(await startShell({ workspacesRoot: tmp, bwrap: notBwrap }), undefined, "a program that cannot start a sandbox counts as missing");

  const { toolbox, bot, db } = stack(undefined);
  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
  assert.equal(set.definitions.some((d) => d.name === "run_command"), false);
  assert.deepEqual(parse(await set.call("run_command", { command: "echo hi" })).reason, "unknown_tool");
  assert.deepEqual(listPending(db, { ownerId: LOCAL_OWNER }), [], "it did not even ask");
});

test("a working bwrap offers the tool", { skip }, async () => {
  const { toolbox, bot } = stack(probed);
  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
  assert.equal(set.definitions.filter((d) => d.name === "run_command").length, 1);
  const helper = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "handoff" })!;
  assert.equal(helper.definitions.some((d) => d.name === "run_command"), false, "a helper is not offered it");
});

test("a shell call asks every time, whatever the rule says", async () => {
  const { db, bot } = stack(undefined);
  const ask = () => checkTool(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "run_command", risk: "shell", summary: "x" }).outcome;
  assert.equal(ask(), "pending");
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "run_command", rule: "allow" });
  assert.equal(ask(), "pending", "an allow rule does not cover it");
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "run_command", rule: "block" });
  assert.equal(ask(), "block");
});

test("every call needs approval, a second call needs it again, and the card shows the exact command", async () => {
  const { toolbox, bot, db } = stack(brokenShell(join(tmp, "workspaces")));
  setRule(db, { ownerId: LOCAL_OWNER, botId: bot.id, tool: "run_command", rule: "allow" }); // a standing allow changes nothing
  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
  const command = `echo "it's  exact" && ls -la | head -n 3`;

  const first = set.call("run_command", { command });
  const card = await decideNext(db, "approved");
  assert.equal(card.tool, "run_command");
  assert.ok(card.summary.endsWith(command), card.summary);
  // The program is missing, so the approved call is refused and nothing ran on the host.
  assert.equal((parse(await first).result as Result).reason, "sandbox_unavailable");

  const second = set.call("run_command", { command });
  await decideNext(db, "denied"); // the first approval did not carry over
  assert.equal(parse(await second).reason, "denied");
});

test("a run that asks for every tool asks for this one too, and a denied call never reaches the sandbox", async () => {
  const { toolbox, bot, db } = stack(brokenShell(join(tmp, "workspaces")));
  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "wake" })!;
  const call = set.call("run_command", { command: "id" });
  await decideNext(db, "denied");
  assert.equal(parse(await call).reason, "denied");
});

test("the approval card keeps the command's spaces and line breaks", () => {
  const page = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");
  assert.match(page, /\.approval \.what span \{ white-space: pre-wrap; \}/);
});

test("bad input is refused before anything is asked", async () => {
  const { toolbox, bot, db } = stack(brokenShell(join(tmp, "workspaces")));
  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
  for (const input of [undefined, null, [], {}, { command: "" }, { command: "  " }, { command: 5 }, { command: "a\u0000b" }, { command: "echo \u202eevil" }, { command: "ls\u200b" }, { command: "a\rb" }, { command: "a\u2028b" }, { command: "x".repeat(4001) }, { command: "id", timeout_seconds: 0 }, { command: "id", timeout_seconds: 301 }, { command: "id", timeout_seconds: 1.5 }, { command: "id", timeout_seconds: "5" }]) {
    assert.equal(parse(await set.call("run_command", input)).reason, "invalid_input", JSON.stringify(input));
  }
  assert.deepEqual(listPending(db, { ownerId: LOCAL_OWNER }), []);
});

test("the sandbox argv never has a shell string on the host, and drops the network, the environment and the home dir", () => {
  const args = sandboxArgs("/data/workspaces/b1", ["sh", "-c", "echo $(whoami); rm -rf ~"]);
  for (const flag of ["--unshare-all", "--die-with-parent", "--new-session", "--clearenv"]) assert.ok(args.includes(flag), flag);
  assert.ok(!args.includes("--share-net"));
  assert.deepEqual(args.slice(args.indexOf("--") + 1), ["sh", "-c", "echo $(whoami); rm -rf ~"]);
  const binds = args.flatMap((a, i) => (a === "--bind" ? [args[i + 1]!] : []));
  assert.deepEqual(binds, ["/data/workspaces/b1"], "the workspace is the only writable bind from the host");
  for (const home of [homedir(), "/home", "/root"]) assert.ok(!args.includes(home), `${home} is not mounted`);
});

test("a workspace outside the workspaces folder is refused, and one that resolves outside it too", () => {
  const root = join(tmp, "workspaces");
  const outside = join(tmp, "elsewhere");
  mkdirSync(outside);
  assert.equal(resolveWorkspace(root, join(root, "b1")), join(realpathSync(root), "b1"), "a missing workspace is created");
  assert.ok(existsSync(join(root, "b1")));
  assert.equal(resolveWorkspace(root, outside), undefined);
  assert.equal(resolveWorkspace(root, join(root, "..", "elsewhere")), undefined);
  assert.equal(resolveWorkspace(root, root), undefined);
  symlinkSync(outside, join(root, "link"));
  assert.equal(resolveWorkspace(root, join(root, "link")), undefined, "a symlink out of the folder is followed, then refused");
  assert.equal(resolveWorkspace(root, join(root, "link", "made")), undefined);
  assert.equal(existsSync(join(outside, "made")), false, "nothing was created outside the folder");
  assert.equal(resolveWorkspace("relative", "relative/b1"), undefined);
});

test("an approved command runs in the workspace and returns its exit code and output", { skip }, async () => {
  const { toolbox, bot, db } = stack(probed);
  const set = toolbox.forBot(LOCAL_OWNER, bot, undefined, { source: "chat" })!;
  writeFileSync(join(bot.workspacePath, "hello.txt"), "hi");

  const call = set.call("run_command", { command: "ls; echo oops >&2; exit 3" });
  await decideNext(db, "approved");
  const wrapped = parse(await call);
  assert.equal(wrapped.untrusted_content, true, "the output is marked as text from outside");
  const inner = wrapped.result as Result;
  assert.equal(inner.ok, true);
  assert.equal(inner.exitCode, 3);
  assert.equal(inner.timedOut, false);
  assert.equal(inner.stdout, "hello.txt\n");
  assert.equal(inner.stderr, "oops\n");
});

test("the workspace is the working directory and the only place a command can write", { skip }, async () => {
  const { bot, workspacesRoot } = stack(probed);
  const run = direct(bot, workspacesRoot);
  const result = await run({ command: "pwd && echo $HOME && touch made.txt && touch /usr/x; touch /etc/x; touch /bin/x; touch /x; ls" });
  assert.match(String(result.stdout), /^\/workspace\n\/workspace\nmade\.txt\n$/);
  assert.equal(readdirSync(bot.workspacePath).join(), "made.txt", "it landed in the bot's workspace folder");
  assert.equal(String(result.stderr).match(/Read-only file system/g)?.length, 4, String(result.stderr));
  assert.equal(existsSync("/usr/x") || existsSync("/etc/x") || existsSync("/x"), false);
});

test("a command cannot read the home dir, the app's data or another bot's workspace", { skip }, async () => {
  const { bot, workspacesRoot } = stack(probed);
  const secret = join(tmp, "app.db"); // beside the workspaces folder, as the real app's data is
  assert.ok(existsSync(secret));
  const otherBot = join(workspacesRoot, "other-bot");
  mkdirSync(otherBot);
  writeFileSync(join(otherBot, "notes.txt"), "not yours");
  const home = homedir();
  const result = await direct(bot, workspacesRoot)({
    command: `cat ${secret}; cat ${join(tmp, "vault.key")}; cat ${otherBot}/notes.txt; ls ${home}; test -e ${home} && echo HOME_VISIBLE; cat ${home}/.bashrc; ls /home /root /var /mnt /media /srv /opt /run; env`,
  });
  const out = String(result.stdout);
  assert.doesNotMatch(out, /HOME_VISIBLE|not yours|SQLite|app\.db|vault\.key|notes\.txt/);
  assert.deepEqual(out.split("\n").filter((l) => l.includes("=")).map((l) => l.split("=")[0]).sort(), ["HOME", "LANG", "PATH", "PWD"], "only the minimal environment");
  assert.match(String(result.stderr), /No such file or directory/);
});

test("a command has no Linux capabilities", { skip }, async () => {
  const { bot, workspacesRoot } = stack(probed);
  const result = await direct(bot, workspacesRoot)({ command: "grep CapEff /proc/self/status" });
  assert.match(String(result.stdout), /CapEff:\s+0000000000000000/);
});

test("a bwrap that starts but cannot set up the sandbox refuses the call", async () => {
  const fake = join(tmp, "failing-bwrap");
  writeFileSync(fake, "#!/bin/sh\necho 'bwrap: No permissions to creating new namespace' >&2\nexit 1\n", { mode: 0o755 });
  const workspacesRoot = join(tmp, "workspaces");
  const tool = createRunCommand({ shell: { bwrap: fake, workspacesRoot }, workspace: join(workspacesRoot, "b1") });
  const out = (await (tool.prepare({ command: "id" }) as { run(): Promise<unknown> }).run()) as Result;
  assert.equal(out.reason, "sandbox_unavailable");
});

test("a run stopped before it starts does not run", async () => {
  const workspacesRoot = join(tmp, "workspaces");
  const controller = new AbortController();
  controller.abort();
  const tool = createRunCommand({ shell: { bwrap: "bwrap", workspacesRoot }, workspace: join(workspacesRoot, "b1"), signal: controller.signal });
  const out = (await (tool.prepare({ command: "id" }) as { run(): Promise<unknown> }).run()) as Result;
  assert.equal(out.reason, "cancelled");
});

test("the network is unreachable, even the host's loopback", { skip }, async () => {
  const { bot, workspacesRoot } = stack(probed);
  let hits = 0;
  const server: Server = createServer((socket) => {
    hits++;
    socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    const result = await direct(bot, workspacesRoot)({
      command: `bash -c 'exec 3<>/dev/tcp/127.0.0.1/${port}' ; echo "loopback=$?"; bash -c 'exec 3<>/dev/tcp/1.1.1.1/80' ; echo "internet=$?"; tail -n +3 /proc/net/dev | grep -v '^ *lo:' | wc -l`,
      timeout_seconds: 20,
    });
    const out = String(result.stdout);
    assert.doesNotMatch(out, /loopback=0|internet=0/, out);
    assert.match(out, /loopback=1\b/);
    assert.match(out, /internet=1\b/);
    assert.match(out, /\n0\n$/, "no interface but loopback exists");
    assert.equal(hits, 0, "the host's own server never saw a connection");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

/** Every process on the host whose command line has `needle`. */
function hostProcesses(needle: string): string[] {
  return readdirSync("/proc")
    .filter((d) => /^\d+$/.test(d))
    .flatMap((d) => {
      try {
        const line = readFileSync(`/proc/${d}/cmdline`, "utf8").replaceAll("\0", " ");
        return line.includes(needle) ? [line] : [];
      } catch {
        return [];
      }
    });
}

test("the timeout kills a sleep loop and every child it started", { skip }, async () => {
  const { bot, workspacesRoot } = stack(probed);
  const n = 40000 + Math.floor(Math.random() * 9000);
  const started = Date.now();
  const result = await direct(bot, workspacesRoot)({
    command: `(while true; do sleep ${n}; done) & (setsid sh -c 'while true; do sleep ${n + 1}; done' &) ; sleep ${n + 2}`,
    timeout_seconds: 1,
  });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 8000, "returned soon after the limit");
  for (let i = 0; i < 40 && hostProcesses(`sleep ${n}`).length + hostProcesses(`sleep ${n + 1}`).length + hostProcesses(`sleep ${n + 2}`).length > 0; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.deepEqual([hostProcesses(`sleep ${n}`), hostProcesses(`sleep ${n + 1}`), hostProcesses(`sleep ${n + 2}`)], [[], [], []], "nothing from the command is left running");
});

test("an abort kills the command too", { skip }, async () => {
  const { bot, workspacesRoot } = stack(probed);
  const n = 50000 + Math.floor(Math.random() * 9000);
  const controller = new AbortController();
  const tool = createRunCommand({ shell: { bwrap: "bwrap", workspacesRoot }, workspace: bot.workspacePath, signal: controller.signal });
  const prepared = tool.prepare({ command: `sleep ${n}` }) as { run(): Promise<unknown> };
  const running = prepared.run() as Promise<Result>;
  await new Promise((r) => setTimeout(r, 500));
  controller.abort();
  const result = await running;
  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, null);
  for (let i = 0; i < 40 && hostProcesses(`sleep ${n}`).length > 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(hostProcesses(`sleep ${n}`), []);
});

test("output is cut at 64 KB per stream with a marker", { skip }, async () => {
  const { bot, workspacesRoot } = stack(probed);
  const result = await direct(bot, workspacesRoot)({ command: "head -c 300000 /dev/zero | tr '\\0' o; head -c 150000 /dev/zero | tr '\\0' e >&2" });
  const stdout = String(result.stdout);
  const stderr = String(result.stderr);
  assert.ok(stdout.startsWith("o".repeat(MAX_OUTPUT_BYTES)));
  assert.match(stdout.slice(MAX_OUTPUT_BYTES), /^\n\[output truncated: kept the first 65536 bytes, dropped 234464 more\]$/);
  assert.match(stderr.slice(MAX_OUTPUT_BYTES), /^\n\[output truncated: kept the first 65536 bytes, dropped 84464 more\]$/);
  assert.deepEqual(result.truncated, { stdout: true, stderr: true });
  assert.equal(result.exitCode, 0);

  const small = await direct(bot, workspacesRoot)({ command: "echo short" });
  assert.deepEqual([small.stdout, small.truncated], ["short\n", { stdout: false, stderr: false }]);
});
