import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBots, type Bot } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import type { Providers } from "../src/providers/providers.ts";
import type { RunRequest } from "../src/providers/types.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { createSearch } from "../src/search/search.ts";
import { createWebServer } from "../src/web/server.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";
import { createSettingsApi } from "../src/web/settings.ts";

/** Lowered so a file just over it is a few bytes, not 100 MB. */
const ATTACHMENT_LIMIT = 1024;

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");

let tmp: string;
let server: Server;
let base: string;
let bot: Bot;
/** What the stand-in provider does for the next run. It streams through `req.onText` and returns the full text. */
let impl: (req: RunRequest) => Promise<string>;
let seenRequests: RunRequest[];

type Stack = ReturnType<typeof build>;
function build(dbPath: string) {
  const db = openDb(dbPath);
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const providers: Pick<Providers, "run"> = {
    async run(_owner, _selection, req) {
      seenRequests.push({ ...req, model: "stub" });
      return { text: await impl({ ...req, model: "stub" }) };
    },
  };
  const chat = createChat(db, bots, providers, undefined, { maxBytes: ATTACHMENT_LIMIT });
  return { db, vault, bots, chat };
}

async function serve(stack: Stack): Promise<void> {
  const unused = (): never => {
    throw new Error("not used by these tests");
  };
  const settings = createSettingsApi({ vault: stack.vault, bots: stack.bots, providers: { listModels: unused, verifyKey: unused, getFallback: unused, setFallback: unused } });
  server = createWebServer({
    owner: LOCAL_OWNER,
    auth: noSignIn(stack.db),
    bots: stack.bots,
    chat: stack.chat,
    search: createSearch(stack.db),
    settings,
    schedules: createSchedulesApi({ scheduler: createScheduler(stack.db, createQueue(stack.db), stack.bots) }),
    approvals: createApprovalsApi({ db: stack.db, bots: stack.bots }),
    memories: createMemoriesApi({ memories: createMemories(stack.db), bots: stack.bots }),
    assets: { "/": { type: "text/html; charset=utf-8", body: PAGE } },
    allowedHosts: ["127.0.0.1", "localhost"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

let stack: Stack;
beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-web-"));
  seenRequests = [];
  impl = async () => "ok";
  stack = build(join(tmp, "app.db"));
  const provider = stack.vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  bot = stack.bots.create(LOCAL_OWNER, {
    name: "Helper",
    instructions: "SECRET INSTRUCTIONS",
    selection: { providerId: provider.id, model: "sonnet" },
    tools: [],
  });
  await serve(stack);
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  stack.db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const post = (path: string, body: unknown, init: RequestInit = {}) =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...init });
const getJson = async (path: string) => (await fetch(base + path)).json() as Promise<any>;
const newConversation = async () => ((await (await post(`/api/bots/${bot.id}/conversations`, {})).json()) as any).id as string;

type Event = { type: string; [k: string]: any };
/** Read a server-sent-event response one event at a time, as the page does. */
async function* events(res: Response): AsyncGenerator<Event> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(bytes, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (line.startsWith("data:")) yield JSON.parse(line.slice(5));
    }
  }
}

test("the page is served with a locked-down content security policy", async () => {
  const res = await fetch(base + "/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /text\/html/);
  assert.match(res.headers.get("content-security-policy")!, /default-src 'none'/);
  assert.equal(await res.text(), PAGE);
  assert.ok(!PAGE.includes("innerHTML"), "replies must only ever be inserted as text");
});

test("the bot list shows names and models and never the instructions", async () => {
  const bots = await getJson("/api/bots");
  assert.deepEqual(bots, [{ id: bot.id, name: "Helper", model: "sonnet", color: null, picture: null, setupState: "done" }]);
  assert.ok(!JSON.stringify(bots).includes("SECRET"));
});

test("a chat round trip: the reply streams over the wire while the bot is still working, and is stored when it finishes", async () => {
  let release!: () => void;
  const clientSawFirstPiece = new Promise<void>((r) => (release = r));
  impl = async (req) => {
    req.onText!("Hel");
    await clientSawFirstPiece; // the bot cannot finish until the browser side has received the first piece
    req.onText!("lo!");
    return "Hello!";
  };

  const id = await newConversation();
  const res = await post(`/api/conversations/${id}/messages`, { content: "hi" }, { signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /text\/event-stream/);
  assert.equal(res.headers.get("cache-control"), "no-store", "a private reply is never stored by a cache");

  const seen: Event[] = [];
  for await (const event of events(res)) {
    seen.push(event);
    if (event.type === "text") release();
  }
  assert.deepEqual(seen.slice(0, 2), [{ type: "text", text: "Hel" }, { type: "text", text: "lo!" }]);
  const done = seen[2]!;
  assert.equal(done.type, "done");
  assert.deepEqual([done.user.content, done.assistant.content], ["hi", "Hello!"]);

  const stored = await getJson(`/api/conversations/${id}/messages`);
  assert.deepEqual(stored.map((m: any) => [m.role, m.content]), [["user", "hi"], ["assistant", "Hello!"]]);
  const list = await getJson(`/api/bots/${bot.id}/conversations`);
  assert.deepEqual(list.map((c: any) => [c.id, c.preview]), [[id, "hi"]]);
  assert.equal(seenRequests[0]!.cwd, bot.workspacePath, "the bot works in its own folder");
});

test("the conversation is still there after the server restarts", async () => {
  const id = await newConversation();
  await (await post(`/api/conversations/${id}/messages`, { content: "remember me" })).text();

  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  stack.db.close();
  stack = build(join(tmp, "app.db"));
  await serve(stack);

  const stored = await getJson(`/api/conversations/${id}/messages`);
  assert.deepEqual(stored.map((m: any) => m.content), ["remember me", "ok"]);
  assert.equal((await getJson("/api/bots")).length, 1);
});

test("failures come back as a real status before the reply starts, and as an event once it has", async () => {
  const id = await newConversation();
  const send = (content: unknown) => post(`/api/conversations/${id}/messages`, { content });

  impl = async () => {
    throw new Error("OpenRouter 401: bad key");
  };
  const early = await send("hi");
  assert.deepEqual([early.status, await early.json()], [502, { error: "OpenRouter 401: bad key" }]);

  impl = async (req) => {
    req.onText!("par");
    throw new Error("connection dropped");
  };
  const late = await send("again");
  assert.equal(late.status, 200);
  const seen: Event[] = [];
  for await (const e of events(late)) seen.push(e);
  assert.deepEqual(seen, [{ type: "text", text: "par" }, { type: "error", message: "connection dropped" }]);

  impl = async () => "   ";
  assert.equal((await send("blank")).status, 502);
  assert.equal((await send("")).status, 400);
  assert.equal((await send(42)).status, 400);

  const stored = await getJson(`/api/conversations/${id}/messages`);
  assert.deepEqual(stored.map((m: any) => m.role), ["user", "user", "user"], "no reply was stored for any failure");

  assert.equal((await post(`/api/conversations/00000000-0000-0000-0000-000000000000/messages`, { content: "x" })).status, 404);
  assert.equal((await fetch(base + "/api/conversations/not-an-id/messages")).status, 404);
  assert.equal((await fetch(base + "/nope")).status, 404);
});

/** A provider run held until `go` is called, or stopped by its signal. It says "start" first. */
function holdRuns() {
  const runs: { content: string; go: () => void; aborted: boolean }[] = [];
  impl = async (req) => {
    req.onText!("start");
    const run = { content: req.prompt.split("\n").at(-1)!, go: () => {}, aborted: false };
    runs.push(run);
    await new Promise<void>((resolve, reject) => {
      run.go = resolve;
      req.signal!.addEventListener("abort", () => ((run.aborted = true), reject(new Error("aborted"))));
    });
    return `start, then the rest for ${run.content}`;
  };
  return runs;
}
async function until(what: string, ok: () => boolean) {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), `timed out waiting for ${what}`);
}

test("with stream=0 a message is answered 202 at once, every reply arrives on /api/events, and the eleventh at once gets 409", async () => {
  const runs = holdRuns();
  const closeFeed = new AbortController();
  const feed = await fetch(base + "/api/events", { signal: closeFeed.signal });
  const seen: Event[] = [];
  const reading = (async () => {
    for await (const e of events(feed)) seen.push(e);
  })().catch(() => {});
  await until("the opening snapshot", () => seen.length > 0);
  assert.deepEqual(seen[0], { type: "replies", replies: [] });

  const id = await newConversation();
  const sent = await Promise.all(Array.from({ length: 10 }, (_, i) => post(`/api/conversations/${id}/messages?stream=0`, { content: `job ${i}` })));
  assert.deepEqual(sent.map((r) => r.status), Array(10).fill(202));
  const turns = await Promise.all(sent.map(async (r) => ((await r.json()) as any).turn as number));
  await until("ten runs", () => runs.length === 10);
  const eleventh = await post(`/api/conversations/${id}/messages?stream=0`, { content: "job 10" });
  assert.equal(eleventh.status, 409);
  assert.match(((await eleventh.json()) as any).error, /10 replies are already being written/);

  // A page that opens now is told what is running, with the text so far.
  const closeLate = new AbortController();
  const late = await fetch(base + "/api/events", { signal: closeLate.signal });
  const first = (await events(late).next()).value as Event;
  assert.equal(first.type, "replies");
  assert.deepEqual(first.replies.map((r: any) => [r.turn, r.text, r.conversationId]).sort(), turns.map((t) => [t, "start", id]).sort());
  closeLate.abort();

  for (const r of runs) r.go();
  await until("ten ends", () => seen.filter((e) => e.type === "ended").length === 10);
  assert.equal(seen.filter((e) => e.type === "started").length, 10);
  assert.ok(seen.filter((e) => e.type === "ended").every((e) => e.outcome === "done" && e.conversationId === id));
  assert.equal(seen.filter((e) => e.type === "text").length, 10);
  const stored = await getJson(`/api/conversations/${id}/messages`);
  assert.equal(stored.length, 20);
  assert.deepEqual(stored.slice(0, 2).map((m: any) => m.content), ["job 0", "start, then the rest for job 0"], "each reply follows its message");
  closeFeed.abort();
  await reading;
});

test("closing the browser tab does not stop the bot; Stop with a turn ends that reply and leaves the others", async () => {
  const runs = holdRuns();
  const id = await newConversation();
  const ac = new AbortController();
  const res = await post(`/api/conversations/${id}/messages`, { content: "go" }, { signal: ac.signal });
  await assert.rejects(
    (async () => {
      for await (const e of events(res)) {
        assert.equal(e.type, "text");
        ac.abort(); // the tab closes mid-reply
      }
    })(),
    { name: "AbortError" },
  );
  const other = ((await (await post(`/api/conversations/${id}/messages?stream=0`, { content: "and this" })).json()) as any).turn as number;
  await until("both runs", () => runs.length === 2);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(runs[0]!.aborted, false, "the closed tab did not stop the first reply");

  assert.equal((await post(`/api/conversations/${id}/stop?turn=abc`, {})).status, 400);
  assert.deepEqual(await (await post(`/api/conversations/${id}/stop?turn=${other}`, {})).json(), { stopped: true });
  await until("the second reply to stop", () => runs[1]!.aborted);
  assert.equal(runs[0]!.aborted, false, "Stop on one reply leaves the other");
  runs[0]!.go();
  let stored: any[] = [];
  for (let i = 0; i < 100 && stored.length < 4; i++) {
    await new Promise((r) => setTimeout(r, 20));
    stored = await getJson(`/api/conversations/${id}/messages`);
  }
  assert.deepEqual(stored.map((m: any) => [m.role, m.content, m.stopped]), [
    ["user", "go", false],
    ["assistant", "start, then the rest for go", false],
    ["user", "and this", false],
    ["assistant", "start", true],
  ]);
});

test("stop ends the reply mid-stream, keeps the part that arrived, and the page can show it as stopped", async () => {
  impl = async (req) => {
    req.onText!("half an ans");
    await new Promise((_, reject) => req.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    return "";
  };
  const id = await newConversation();
  assert.deepEqual(await (await post(`/api/conversations/${id}/stop`, {})).json(), { stopped: false });

  const res = await post(`/api/conversations/${id}/messages`, { content: "write" }, { signal: AbortSignal.timeout(5000) });
  const seen: Event[] = [];
  for await (const event of events(res)) {
    seen.push(event);
    if (event.type === "text") assert.deepEqual(await (await post(`/api/conversations/${id}/stop`, {})).json(), { stopped: true });
  }
  assert.deepEqual(seen.map((e) => e.type), ["text", "done"]);
  assert.deepEqual([seen[1]!.assistant.content, seen[1]!.assistant.stopped], ["half an ans", true]);
  const stored = await getJson(`/api/conversations/${id}/messages`);
  assert.deepEqual(stored.map((m: any) => [m.role, m.stopped]), [["user", false], ["assistant", true]]);

  impl = async (req) => {
    await new Promise((_, reject) => req.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    return "";
  };
  const earlyReply = post(`/api/conversations/${id}/messages`, { content: "again" }, { signal: AbortSignal.timeout(5000) });
  await new Promise((r) => setTimeout(r, 50)); // no byte is sent until the bot speaks or is stopped
  await post(`/api/conversations/${id}/stop`, {});
  const earlySeen: Event[] = [];
  for await (const e of events(await earlyReply)) earlySeen.push(e);
  assert.deepEqual(earlySeen, [{ type: "stopped" }]);
  assert.equal((await getJson(`/api/conversations/${id}/messages`)).length, 3, "only the user message was added");
});

test("regenerate and edit stream a new reply and do not leave duplicates behind", async () => {
  const id = await newConversation();
  const turn = async (path: string, body: unknown) => {
    const seen: Event[] = [];
    for await (const e of events(await post(path, body))) seen.push(e);
    return seen;
  };
  const contents = async () => (await getJson(`/api/conversations/${id}/messages`)).map((m: any) => m.content);

  impl = async () => "one";
  await turn(`/api/conversations/${id}/messages`, { content: "q1" });
  impl = async () => "two";
  await turn(`/api/conversations/${id}/messages`, { content: "q2" });

  impl = async (req) => (req.onText!("2b"), "2b");
  const again = await turn(`/api/conversations/${id}/regenerate`, {});
  assert.deepEqual(again.map((e) => e.type), ["text", "done"]);
  assert.deepEqual(await contents(), ["q1", "one", "q2", "2b"]);

  const first = (await getJson(`/api/conversations/${id}/messages`))[0];
  impl = async () => "one, redone";
  const edited = await turn(`/api/conversations/${id}/messages/${first.id}/edit`, { content: "q1 reworded" });
  assert.equal(edited.at(-1)!.type, "done");
  assert.deepEqual(await contents(), ["q1 reworded", "one, redone"]);

  const bad = (path: string, body: unknown) => post(path, body).then((r) => r.status);
  assert.equal(await bad(`/api/conversations/${id}/messages/999999/edit`, { content: "x" }), 404);
  assert.equal(await bad(`/api/conversations/${id}/messages/${first.id}/edit`, { content: 5 }), 400);
  assert.equal(await bad(`/api/conversations/00000000-0000-0000-0000-000000000000/regenerate`, {}), 404);
  assert.equal(await bad(`/api/conversations/00000000-0000-0000-0000-000000000000/stop`, {}), 404);
  assert.deepEqual(await contents(), ["q1 reworded", "one, redone"]);
});

test("requests are refused for a foreign Host, a non-JSON body, an oversized body and bad JSON", async () => {
  const id = await newConversation();
  const path = `/api/conversations/${id}/messages`;

  // fetch will not let a script set Host, so use the raw client.
  const status = await new Promise<number>((resolve, reject) => {
    const url = new URL(base + "/api/bots");
    request({ host: url.hostname, port: url.port, path: url.pathname, headers: { Host: "evil.example" } }, (r) => (r.resume(), resolve(r.statusCode!))).on("error", reject).end();
  });
  assert.equal(status, 403);

  const plain = await fetch(base + path, { method: "POST", headers: { "Content-Type": "text/plain" }, body: '{"content":"hi"}' });
  assert.equal(plain.status, 415);
  assert.equal((await post(path, { content: "x".repeat(300 * 1024) })).status, 413, "a message body has no room for file bytes");
  const bad = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{oops" });
  assert.equal(bad.status, 400);
  assert.equal(seenRequests.length, 0, "the bot was never run for a refused request");
});

test("search finds a stored message over HTTP, and bad input is a plain answer, not a crash", async () => {
  impl = async () => "Cats purr when content.";
  const id = await newConversation();
  await (await post(`/api/conversations/${id}/messages`, { content: "why do cats purr" })).text();

  const hits = await getJson("/api/search?q=" + encodeURIComponent("purr"));
  assert.deepEqual(hits.map((h: any) => [h.conversationId, h.botId]), [[id, bot.id]]);
  assert.match(hits[0].snippet, /purr/);
  assert.deepEqual(await getJson("/api/search?q=" + encodeURIComponent('"* NEAR(')), []);
  assert.deepEqual(await getJson("/api/search"), []);
  assert.equal((await fetch(base + "/api/search?q=" + "x".repeat(201))).status, 400);
});

const upload = (id: string, name: string, body: BodyInit, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/conversations/${id}/attachments`, { method: "POST", headers: { "X-File-Name": encodeURIComponent(name), ...headers }, body });
const stagedFolders = () => (existsSync(join(bot.workspacePath, "attachments")) ? readdirSync(join(bot.workspacePath, "attachments")) : []);

test("the attachment limits name a count and a size, and no list of allowed types", async () => {
  assert.deepEqual(await getJson("/api/attachment-limits"), { maxFiles: 5, maxBytes: ATTACHMENT_LIMIT });
});

test("a message sends the paths of uploaded files; the bot is told where they are and the transcript lists them", async () => {
  const id = await newConversation();
  const path = `/api/conversations/${id}/messages`;
  const saved = await (await upload(id, "sales.csv", "a,1\nb,2\n")).json();

  const res = await post(path, { content: "total?", attachments: [saved.path] });
  assert.equal(res.status, 200);
  let done!: Event;
  for await (const e of events(res)) if (e.type === "done") done = e;
  assert.deepEqual(done.user.attachments, [saved]);
  assert.ok(seenRequests[0]!.prompt.includes(saved.path));
  const stored = await getJson(`/api/conversations/${id}/messages`);
  assert.deepEqual(stored[0].attachments, [saved]);
  assert.equal(readFileSync(join(bot.workspacePath, saved.path), "utf8"), "a,1\nb,2\n");

  seenRequests.length = 0;
  assert.equal((await post(path, { content: "x", attachments: [saved.path] })).status, 400, "a file already sent is not waiting any more");
  assert.equal((await post(path, { content: "x", attachments: ["attachments/00000000/none.txt"] })).status, 400);
  assert.equal((await post(path, { content: "x", attachments: "nope" })).status, 400);
  assert.equal((await post(path, { content: "x", attachments: [{ name: "a.txt", data: "eA==" }] })).status, 400, "file bytes no longer ride in the message");
  assert.equal(seenRequests.length, 0, "the bot was never run for a refused message");
});

test("an uploaded file of any type is saved for the bot, not executable, and answered with its name, path and size", async () => {
  const id = await newConversation();
  for (const name of ["run.sh", "tool.exe", "noext", "clip.mp4", "backup.tar.gz"]) {
    const res = await upload(id, name, Buffer.from("MZ\0data"));
    assert.equal(res.status, 201, name);
    const saved = await res.json();
    assert.deepEqual([saved.name, saved.size], [name, 7]);
    assert.match(saved.path, /^attachments\/[0-9a-f]{8}\/[^/]+$/);
    const onDisk = join(bot.workspacePath, saved.path);
    assert.equal(readFileSync(onDisk).length, 7);
    assert.equal(statSync(onDisk).mode & 0o111, 0, "saved without any execute bit");
  }
  assert.equal(seenRequests.length, 0, "nothing was run");
});

test("an uploaded name that looks like a path stays one name inside its own folder", async () => {
  const id = await newConversation();
  for (const [sent, kept] of [["../../escape.txt", "escape.txt"], ["..\\win.txt", "win.txt"], [".hidden", "hidden"]] as const) {
    const saved = await (await upload(id, sent, "x")).json();
    assert.equal(saved.name, kept);
    assert.equal(saved.path.split("/").length, 3);
    assert.ok(existsSync(join(bot.workspacePath, saved.path)));
  }
  assert.equal((await upload(id, "x", "x", { "X-File-Name": "%E0%A4%A" })).status, 400, "a broken name is refused");
});

test("a file at the limit is saved and one byte over is refused, with the partial file removed", async () => {
  const id = await newConversation();
  assert.equal((await upload(id, "fits.bin", Buffer.alloc(ATTACHMENT_LIMIT))).status, 201);
  const kept = stagedFolders();

  // No Content-Length, so the server only learns the size by counting what arrives.
  const chunks = new ReadableStream({
    start(c) {
      c.enqueue(Buffer.alloc(ATTACHMENT_LIMIT / 2));
      c.enqueue(Buffer.alloc(ATTACHMENT_LIMIT / 2 + 1));
      c.close();
    },
  });
  const streamed = await fetch(`${base}/api/conversations/${id}/attachments`, {
    method: "POST",
    headers: { "X-File-Name": "big.bin" },
    body: chunks,
    duplex: "half",
  } as RequestInit);
  assert.equal(streamed.status, 413);
  assert.match((await streamed.json()).error, /larger than 1024 bytes/);

  const declared = await upload(id, "big.bin", Buffer.alloc(ATTACHMENT_LIMIT + 1));
  assert.equal(declared.status, 413, "refused from the size the browser declared");
  assert.deepEqual(stagedFolders(), kept, "no partial file or empty folder is left");
});

test("an empty file, an unknown conversation and a missing name are refused", async () => {
  const id = await newConversation();
  assert.equal((await upload(id, "empty.txt", Buffer.alloc(0))).status, 400);
  assert.equal((await upload("00000000-0000-0000-0000-000000000000", "a.txt", "x")).status, 404);
  const noName = await fetch(`${base}/api/conversations/${id}/attachments`, { method: "POST", body: "x" });
  assert.equal(noName.status, 400);
  assert.deepEqual(stagedFolders(), []);
});

test("an upload cut off part way leaves nothing behind", async () => {
  const id = await newConversation();
  await new Promise<void>((resolve, reject) => {
    const url = new URL(`${base}/api/conversations/${id}/attachments`);
    const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "X-File-Name": "half.bin", "Content-Length": "900" } });
    req.on("error", () => {});
    req.write(Buffer.alloc(300), (err) => {
      if (err) return reject(err);
      setTimeout(() => (req.destroy(), resolve()), 50);
    });
  });
  for (let i = 0; i < 50 && stagedFolders().length > 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(stagedFolders(), []);
});

test("at most the per-message number of files can wait for a send, and removing one frees its place", async () => {
  const id = await newConversation();
  const { maxFiles } = stack.chat.limits;
  const saved = [];
  for (let n = 0; n < maxFiles; n++) saved.push(await (await upload(id, `f${n}.txt`, "x")).json());
  const over = await upload(id, "one-too-many.txt", "x");
  assert.equal(over.status, 400);
  assert.match((await over.json()).error, /at most 5 files/);

  const gone = await fetch(`${base}/api/conversations/${id}/attachments?path=${encodeURIComponent(saved[0].path)}`, { method: "DELETE" });
  assert.equal(gone.status, 200);
  assert.ok(!existsSync(join(bot.workspacePath, saved[0].path)));
  assert.equal(stagedFolders().length, maxFiles - 1);
  assert.equal((await fetch(`${base}/api/conversations/${id}/attachments?path=${encodeURIComponent(saved[0].path)}`, { method: "DELETE" })).status, 404);
  assert.equal((await upload(id, "fits-now.txt", "x")).status, 201);
});

test("the files waiting for a message can be listed, so a reopened page can show them", async () => {
  const id = await newConversation();
  const [a, b] = [await (await upload(id, "a.txt", "x")).json(), await (await upload(id, "b.txt", "xy")).json()];
  assert.deepEqual(await getJson(`/api/conversations/${id}/attachments`), [a, b]);
  await (await post(`/api/conversations/${id}/messages`, { content: "go", attachments: [a.path, b.path] })).text();
  assert.deepEqual(await getJson(`/api/conversations/${id}/attachments`), [], "sent files are no longer waiting");
});

test("a file uploaded in one conversation cannot be removed through another", async () => {
  const [one, two] = [await newConversation(), await newConversation()];
  const saved = await (await upload(one, "mine.txt", "x")).json();
  const res = await fetch(`${base}/api/conversations/${two}/attachments?path=${encodeURIComponent(saved.path)}`, { method: "DELETE" });
  assert.equal(res.status, 404);
  assert.ok(existsSync(join(bot.workspacePath, saved.path)));
});

const patch = (path: string, body: unknown) =>
  fetch(base + path, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const del = (path: string) => fetch(base + path, { method: "DELETE" });

test("rename, archive, unarchive and delete work over HTTP and survive a restart", async () => {
  const a = await newConversation();
  const b = await newConversation();
  const c = await newConversation();
  await (await post(`/api/conversations/${a}/messages`, { content: "alpha" })).text();

  assert.equal((await patch(`/api/conversations/${a}`, { title: "Alpha chat" })).status, 200);
  assert.equal((await patch(`/api/conversations/${b}`, { archived: true })).status, 200);
  assert.equal((await del(`/api/conversations/${c}`)).status, 200);

  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  stack.db.close();
  stack = build(join(tmp, "app.db"));
  await serve(stack);

  const active = await getJson(`/api/bots/${bot.id}/conversations`);
  assert.deepEqual(active.map((x: any) => [x.id, x.title, x.archived]), [[a, "Alpha chat", false]]);
  const archived = await getJson(`/api/bots/${bot.id}/conversations?archived=1`);
  assert.deepEqual(archived.map((x: any) => [x.id, x.archived]), [[b, true]]);
  assert.equal((await fetch(base + `/api/conversations/${c}/messages`)).status, 404);

  assert.equal((await patch(`/api/conversations/${b}`, { archived: false })).status, 200);
  assert.deepEqual((await getJson(`/api/bots/${bot.id}/conversations`)).map((x: any) => x.id).sort(), [a, b].sort());
  assert.equal((await del(`/api/conversations/${a}`)).status, 200);
  assert.equal((await fetch(base + `/api/conversations/${a}/messages`)).status, 404);
});

test("housekeeping requests are validated: unknown chat is 404, bad fields are 400, a busy chat cannot be deleted", async () => {
  const ghost = "00000000-0000-0000-0000-000000000000";
  assert.equal((await patch(`/api/conversations/${ghost}`, { title: "x" })).status, 404);
  assert.equal((await del(`/api/conversations/${ghost}`)).status, 404);

  const id = await newConversation();
  assert.equal((await patch(`/api/conversations/${id}`, { title: "" })).status, 400);
  assert.equal((await patch(`/api/conversations/${id}`, { title: 5 })).status, 400);
  assert.equal((await patch(`/api/conversations/${id}`, { archived: "yes" })).status, 400);
  assert.equal((await patch(`/api/conversations/${id}`, [])).status, 400);

  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  impl = async () => {
    await gate;
    return "slow";
  };
  const sending = post(`/api/conversations/${id}/messages`, { content: "go" });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await del(`/api/conversations/${id}`)).status, 409);
  release();
  assert.equal((await sending).status, 200);
  assert.equal((await del(`/api/conversations/${id}`)).status, 200);
});
