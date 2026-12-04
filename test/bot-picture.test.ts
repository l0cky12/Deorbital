import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import { crc32, deflateSync } from "node:zlib";
import { browserMissing, launchChromium } from "./browser.ts";
import { InvalidBot, createBots } from "../src/bots/bots.ts";
import { InvalidPicture, MAX_PICTURE_BYTES, PICTURE_COLORS, PICTURE_SHAPES, checkPicture } from "../src/bots/picture.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER, type OwnerId } from "../src/db/owner.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { HttpError } from "../src/web/http.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createSettingsApi } from "../src/web/settings.ts";

const PAGE = readFileSync(join(import.meta.dirname, "..", "src", "web", "chat.html"), "utf8");
const CSS = readFileSync(join(import.meta.dirname, "..", "src", "web", "app.css"), "utf8");
const BOB = "bob" as OwnerId;

// --- pictures to feed it, built by hand so the tests need no image library ---

function pngChunk(kind: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(kind, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
/** A solid grey PNG, `width` by `height`. `extra` chunks go before the data. */
function png(width: number, height: number, extra: Buffer[] = []): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0; // 8-bit grey
  const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 0x80)])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk("IHDR", ihdr), ...extra, pngChunk("IDAT", deflateSync(rows)), pngChunk("IEND", Buffer.alloc(0))]);
}
function riff(kind: string, payload: Buffer): Buffer {
  const chunk = Buffer.alloc(8);
  chunk.write(kind, 0, "latin1");
  chunk.writeUInt32LE(payload.length, 4);
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), chunk, payload]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}
const webpLossy = (w: number, h: number): Buffer => {
  const p = Buffer.alloc(10);
  p.set([0x9d, 0x01, 0x2a], 3);
  p.writeUInt16LE(w, 6);
  p.writeUInt16LE(h, 8);
  return riff("VP8 ", p);
};
const webpLossless = (w: number, h: number): Buffer => {
  const bits = (w - 1) | ((h - 1) << 14);
  const p = Buffer.alloc(10);
  p[0] = 0x2f;
  p.writeUInt32LE(bits >>> 0, 1);
  return riff("VP8L", p);
};
const webpExtended = (w: number, h: number, flags = 0): Buffer => {
  const p = Buffer.alloc(10);
  p[0] = flags;
  p.writeUIntLE(w - 1, 4, 3);
  p.writeUIntLE(h - 1, 7, 3);
  return riff("VP8X", p);
};
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");

test("a square PNG or WebP of 256 pixels or fewer passes, and says which type it is", () => {
  assert.deepEqual(checkPicture(png(256, 256)), { mime: "image/png", ext: "png" });
  assert.deepEqual(checkPicture(png(32, 32)), { mime: "image/png", ext: "png" });
  assert.deepEqual(checkPicture(webpLossy(256, 256)), { mime: "image/webp", ext: "webp" });
  assert.deepEqual(checkPicture(webpLossless(256, 256)), { mime: "image/webp", ext: "webp" });
  assert.deepEqual(checkPicture(webpExtended(200, 200)), { mime: "image/webp", ext: "webp" });
});

test("a file that is not a whole, square, small, still PNG or WebP is refused, with a reason the person can act on", () => {
  const refused: [string, Buffer, RegExp][] = [
    ["text", Buffer.from("hello, this is not a picture"), /PNG or a WebP/],
    ["nothing", Buffer.alloc(0), /send a picture/],
    ["a JPEG", JPEG, /PNG or a WebP/],
    ["a GIF", GIF, /PNG or a WebP/],
    ["a PNG with a wide side", png(257, 257), /at most 256/],
    ["a PNG that is not square", png(200, 100), /square/],
    ["a cut PNG", png(64, 64).subarray(0, 60), /cut short|whole/],
    ["a PNG with its end missing", png(64, 64).subarray(0, png(64, 64).length - 12), /whole PNG/],
    ["a PNG with bytes after the end", Buffer.concat([png(64, 64), Buffer.from("tail")]), /cut short|whole/],
    ["an animated PNG", png(64, 64, [pngChunk("acTL", Buffer.alloc(8))]), /animated/],
    ["a WebP over 256", webpLossy(512, 512), /at most 256/],
    ["a WebP that is not square", webpLossless(100, 50), /square/],
    ["an animated WebP", webpExtended(64, 64, 0x02), /animated/],
    ["a WebP cut short", webpLossy(64, 64).subarray(0, 20), /whole WebP/],
    ["a RIFF file that is not WebP", riff("WAVE", Buffer.alloc(12)), /WebP/],
    ["a file over the size limit", Buffer.concat([png(64, 64), Buffer.alloc(MAX_PICTURE_BYTES)]), /at most 1 MB/],
  ];
  for (const [what, bytes, why] of refused) assert.throws(() => checkPicture(bytes), (e) => e instanceof InvalidPicture && why.test(e.message), `${what}: ${why}`);
});

// --- storage ---

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-bot-picture-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function setup() {
  const db = openDb(join(tmp, "app.db"));
  db.prepare("INSERT OR IGNORE INTO users (id, name) VALUES (?, ?)").run(BOB, "Bob");
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const root = join(tmp, "workspaces");
  const pictures = join(tmp, "bot-pictures");
  const bots = createBots(db, vault, { workspacesRoot: root, picturesRoot: pictures });
  const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const bobsProvider = vault.add(BOB, { name: "claude", kind: "claude_cli" });
  const providers = createProviders(db, vault);
  const unused = (): never => {
    throw new Error("not used by this test");
  };
  const settings = createSettingsApi({ vault, bots, providers: { ...providers, listModels: unused, verifyKey: unused } });
  const input = (over = {}) => ({ name: "Helper", instructions: "", selection: { providerId: provider.id, model: "sonnet" }, tools: [] as const, ...over });
  return { db, bots, settings, provider, bobsProvider, input, root, pictures };
}
const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

test("a bot starts with no picture, keeps a preset it is given, and none puts it back, apart from its chat color", () => {
  const { bots, input, db } = setup();
  try {
    const bot = bots.create(LOCAL_OWNER, input({ color: "blue" }));
    assert.equal(bot.picture, null);
    const star = bots.update(LOCAL_OWNER, bot.id, { picture: { shape: "star", color: "violet" } })!;
    assert.deepEqual(star.picture, { kind: "preset", shape: "star", color: "violet" });
    assert.equal(star.color, "blue", "the chat color is not the mark color");
    assert.deepEqual(bots.get(LOCAL_OWNER, bot.id)!.picture, star.picture, "it is stored, not just returned");
    assert.deepEqual(bots.list(LOCAL_OWNER)[0]!.picture, star.picture);
    assert.deepEqual(bots.update(LOCAL_OWNER, bot.id, { name: "Renamed" })!.picture, star.picture, "an edit that leaves it out keeps it");
    assert.deepEqual(bots.update(LOCAL_OWNER, bot.id, { picture: { shape: "heart", color: "white" } })!.picture, { kind: "preset", shape: "heart", color: "white" });
    assert.equal(bots.update(LOCAL_OWNER, bot.id, { picture: null })!.picture, null);
    assert.equal(bots.get(LOCAL_OWNER, bot.id)!.picture, null);
    const made = bots.create(LOCAL_OWNER, input({ name: "With a mark", picture: { shape: "cloud", color: "grey" } }));
    assert.deepEqual(made.picture, { kind: "preset", shape: "cloud", color: "grey" }, "a bot can be created with one");
  } finally {
    db.close();
  }
});

test("every shape and every mark color can be stored, and only those: anything else is refused and the bot is unchanged", () => {
  const { bots, input, db } = setup();
  try {
    const bot = bots.create(LOCAL_OWNER, input());
    assert.equal(PICTURE_SHAPES.length, 14);
    assert.equal(PICTURE_COLORS.length, 12);
    for (const shape of PICTURE_SHAPES) for (const color of PICTURE_COLORS) assert.ok(bots.update(LOCAL_OWNER, bot.id, { picture: { shape, color } }));
    bots.update(LOCAL_OWNER, bot.id, { picture: { shape: "drop", color: "blue" } });
    for (const bad of [{ shape: "banana", color: "blue" }, { shape: "drop", color: "magenta" }, { shape: "DROP", color: "blue" }, { shape: "drop", color: "#3e8ce0" }, { shape: "drop", color: "bot-1" }]) {
      assert.throws(() => bots.update(LOCAL_OWNER, bot.id, { picture: bad as never }), InvalidBot, `refuses ${JSON.stringify(bad)}`);
      assert.throws(() => bots.create(LOCAL_OWNER, input({ name: "Other", picture: bad as never })), InvalidBot);
    }
    assert.deepEqual(bots.get(LOCAL_OWNER, bot.id)!.picture, { kind: "preset", shape: "drop", color: "blue" });
    assert.equal(bots.list(LOCAL_OWNER).length, 1, "a refused create leaves no bot");
    assert.throws(() => db.prepare("UPDATE bot_pictures SET shape = ? WHERE bot_id = ?").run("banana", bot.id), "the database refuses a name outside the list too");
    assert.throws(() => db.prepare("UPDATE bot_pictures SET file = ? WHERE bot_id = ?").run("x.png", bot.id), "a row is a preset or a file, not both");
    assert.throws(() => db.prepare("UPDATE bot_pictures SET shape = NULL, mark_color = NULL, file = ? WHERE bot_id = ?").run("../../etc/passwd.png", bot.id), "a file is a name, not a path");
  } finally {
    db.close();
  }
});

test("an upload is checked, stored beside the app data and not in the bot's workspace, and read back as it was stored", () => {
  const { bots, input, db, pictures, root } = setup();
  try {
    const bot = bots.create(LOCAL_OWNER, input());
    assert.throws(() => bots.setPictureUpload(LOCAL_OWNER, bot.id, Buffer.from("not a picture")), InvalidPicture);
    assert.throws(() => bots.setPictureUpload(LOCAL_OWNER, bot.id, JPEG), InvalidPicture);
    assert.deepEqual(files(pictures), [], "a refused file leaves nothing behind");
    assert.equal(bots.get(LOCAL_OWNER, bot.id)!.picture, null);

    const bytes = png(256, 256);
    const kept = bots.setPictureUpload(LOCAL_OWNER, bot.id, bytes)!;
    assert.equal(kept.picture?.kind, "upload");
    const [name] = files(pictures);
    assert.match(name!, /^[0-9a-f-]{36}\.png$/);
    assert.deepEqual(files(pictures), [name], "one file, and no partial file");
    assert.deepEqual(readdirSync(bot.workspacePath), [], "nothing in the bot's workspace, where the bot could read it");
    assert.ok(!existsSync(join(root, name!)));
    const read = bots.readPicture(LOCAL_OWNER, bot.id)!;
    assert.equal(read.type, "image/png");
    assert.deepEqual(read.bytes, bytes);
    assert.equal(bots.update(LOCAL_OWNER, bot.id, { name: "Renamed" })!.picture?.kind, "upload", "an edit that leaves it out keeps it");
    assert.equal(bots.setPictureUpload(LOCAL_OWNER, "00000000-0000-0000-0000-000000000000" as never, bytes), undefined);
  } finally {
    db.close();
  }
});

test("a new upload replaces the old file, a preset or none deletes it, and removing the bot deletes it", () => {
  const { bots, input, db, pictures } = setup();
  try {
    const bot = bots.create(LOCAL_OWNER, input());
    bots.setPictureUpload(LOCAL_OWNER, bot.id, png(64, 64));
    const first = files(pictures);
    bots.setPictureUpload(LOCAL_OWNER, bot.id, webpLossy(64, 64));
    const second = files(pictures);
    assert.equal(second.length, 1, "the first file is gone");
    assert.notDeepEqual(second, first);
    assert.equal(bots.readPicture(LOCAL_OWNER, bot.id)!.type, "image/webp");

    const withPreset = bots.update(LOCAL_OWNER, bot.id, { picture: { shape: "round", color: "teal" } })!;
    assert.deepEqual(withPreset.picture, { kind: "preset", shape: "round", color: "teal" });
    assert.deepEqual(files(pictures), [], "a preset takes the file's place");
    assert.equal(bots.readPicture(LOCAL_OWNER, bot.id), undefined);

    bots.setPictureUpload(LOCAL_OWNER, bot.id, png(64, 64));
    assert.equal(files(pictures).length, 1);
    assert.equal(bots.update(LOCAL_OWNER, bot.id, { picture: null })!.picture, null);
    assert.deepEqual(files(pictures), [], "none deletes it");

    bots.setPictureUpload(LOCAL_OWNER, bot.id, png(64, 64));
    bots.remove(LOCAL_OWNER, bot.id);
    assert.deepEqual(files(pictures), [], "so does removing the bot");
    assert.equal(db.prepare("SELECT count(*) AS n FROM bot_pictures").get()!.n, 0);
  } finally {
    db.close();
  }
});

test("a picture belongs to its owner: another owner cannot read, replace or clear it", () => {
  const { bots, input, db, provider, bobsProvider } = setup();
  try {
    const mine = bots.create(LOCAL_OWNER, input());
    bots.setPictureUpload(LOCAL_OWNER, mine.id, png(64, 64));
    const theirs = bots.create(BOB, input({ selection: { providerId: bobsProvider.id, model: "sonnet" } }));
    assert.equal(bots.readPicture(BOB, mine.id), undefined, "Bob reads nothing of the picture of a bot that is not his");
    assert.equal(bots.setPictureUpload(BOB, mine.id, png(64, 64)), undefined);
    assert.equal(bots.update(BOB, mine.id, { picture: null }), undefined);
    assert.equal(bots.get(LOCAL_OWNER, mine.id)!.picture?.kind, "upload");
    assert.equal(bots.get(BOB, theirs.id)!.picture, null);
    assert.ok(provider);
  } finally {
    db.close();
  }
});

test("a bot whose picture file was lost shows its default mark instead of failing", () => {
  const { bots, input, db, pictures } = setup();
  try {
    const bot = bots.create(LOCAL_OWNER, input());
    bots.setPictureUpload(LOCAL_OWNER, bot.id, png(64, 64));
    rmSync(join(pictures, files(pictures)[0]!));
    assert.equal(bots.readPicture(LOCAL_OWNER, bot.id), undefined);
    assert.equal(bots.get(LOCAL_OWNER, bot.id)!.picture?.kind, "upload", "the row stays; only the file is gone");
  } finally {
    db.close();
  }
});

test("the settings API sets a preset, takes an upload, removes it, and answers 400 to a bad one and 404 to a bot that is not there", async () => {
  const { settings, provider, db, pictures } = setup();
  try {
    const body = { name: "Helper", instructions: "", providerId: provider.id, model: "sonnet", tools: [] };
    const made = await settings.createBot(LOCAL_OWNER, body);
    assert.equal(made.picture, null);
    const withPreset = await settings.createBot(LOCAL_OWNER, { ...body, name: "Preset", picture: { shape: "star", color: "amber" } });
    assert.deepEqual(withPreset.picture, { kind: "preset", shape: "star", color: "amber" });

    assert.deepEqual(settings.setBotPreset(LOCAL_OWNER, made.id, { shape: "heart", color: "pink" }).picture, { kind: "preset", shape: "heart", color: "pink" });
    assert.deepEqual(settings.getBot(LOCAL_OWNER, made.id).picture, { kind: "preset", shape: "heart", color: "pink" });
    for (const bad of [{ shape: "banana", color: "pink" }, { shape: "heart" }, { color: "pink" }, "heart", null, { shape: 3, color: 4 }]) {
      assert.throws(() => settings.setBotPreset(LOCAL_OWNER, made.id, bad), (e) => e instanceof HttpError && e.status === 400, `refuses ${JSON.stringify(bad)}`);
    }
    await assert.rejects(settings.createBot(LOCAL_OWNER, { ...body, name: "Other", picture: { shape: "banana", color: "pink" } }), (e) => e instanceof HttpError && e.status === 400);

    const view = settings.setBotUpload(LOCAL_OWNER, made.id, png(128, 128));
    assert.equal(view.picture?.kind, "upload");
    const url = view.picture?.kind === "upload" ? view.picture.url : "";
    assert.match(url, new RegExp(`^/api/bots/${made.id}/picture\\?v=[0-9a-f-]{36}$`), "the address names the bot and changes with each file");
    assert.equal(view.color, null, "an upload leaves the chat color alone");
    assert.equal(settings.readBotPicture(LOCAL_OWNER, made.id).type, "image/png");
    const again = settings.setBotUpload(LOCAL_OWNER, made.id, png(64, 64));
    assert.notEqual(again.picture?.kind === "upload" && again.picture.url, url, "a new file has a new address, so a cached copy is never the old one");

    for (const bad of [Buffer.from("text"), JPEG, GIF, png(300, 300), png(100, 50)]) {
      assert.throws(() => settings.setBotUpload(LOCAL_OWNER, made.id, bad), (e) => e instanceof HttpError && e.status === 400);
    }
    assert.equal(files(pictures).length, 1, "the refused files were not kept");

    assert.equal(settings.removeBotPicture(LOCAL_OWNER, made.id).picture, null);
    assert.deepEqual(files(pictures), []);
    assert.throws(() => settings.readBotPicture(LOCAL_OWNER, made.id), (e) => e instanceof HttpError && e.status === 404);
    const missing = "00000000-0000-0000-0000-000000000000" as never;
    assert.throws(() => settings.setBotPreset(LOCAL_OWNER, missing, { shape: "drop", color: "blue" }), (e) => e instanceof HttpError && e.status === 404);
    assert.throws(() => settings.setBotUpload(LOCAL_OWNER, missing, png(64, 64)), (e) => e instanceof HttpError && e.status === 404);
    assert.throws(() => settings.removeBotPicture(LOCAL_OWNER, missing), (e) => e instanceof HttpError && e.status === 404);
  } finally {
    db.close();
  }
});

// --- the page ---

type PageModel = {
  PICTURE_SHAPES: string[];
  PICTURE_COLORS: string[];
  markToken(color: string): string;
  pictureOf(value: unknown): unknown;
  startMarkColor(color: string | null, n: number): string;
};
function pageModel(): PageModel {
  const start = PAGE.indexOf("// bot color model: start");
  const end = PAGE.indexOf("// bot picture model: end");
  assert.ok(start > 0 && end > start, "the page marks its bot color and bot picture models");
  return runInNewContext(`${PAGE.slice(start, end)}\n({ PICTURE_SHAPES, PICTURE_COLORS, markToken, pictureOf, startMarkColor })`) as PageModel;
}

test("the page offers the same shapes and mark colors the server stores, each drawn, each with a token", () => {
  const m = pageModel();
  assert.deepEqual([...m.PICTURE_SHAPES], [...PICTURE_SHAPES]);
  assert.deepEqual([...m.PICTURE_COLORS], [...PICTURE_COLORS]);
  for (const shape of PICTURE_SHAPES) assert.match(PAGE, new RegExp(`\\{ name: "${shape}", eyes: \\[`), `${shape} is drawn`);
  for (const color of PICTURE_COLORS) {
    assert.match(CSS, new RegExp(`${m.markToken(color)}: `), `${color} has a token in app.css`);
  }
  const migration = readFileSync(join(import.meta.dirname, "..", "src", "db", "migrations", "0030_bot_picture.sql"), "utf8");
  for (const name of [...PICTURE_SHAPES, ...PICTURE_COLORS]) assert.ok(migration.includes(`'${name}'`), `migration 0030 lists ${name}`);
});

test("the seven faces that are dealt to bots with no picture are the first seven shapes, in the same order, and the picked ones are never dealt", () => {
  const dealt = PAGE.slice(PAGE.indexOf("const SHAPES = ["), PAGE.indexOf("/** The marks a person can pick besides the seven above"));
  assert.deepEqual([...dealt.matchAll(/name: "(\w+)"/g)].map((x) => x[1]), ["round", "square", "hexagon", "pentagon", "drop", "flower", "pill"]);
  assert.match(PAGE, /return drawShape\(SHAPES\[\(n \* 2\) % SHAPES\.length\], avatarToken\(color, n\)\);/, "no picture: the face is dealt from SHAPES alone, as before");
});

test("the page draws only a picture it recognizes, and a first pick starts in the color the bot already shows", () => {
  const m = pageModel();
  const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
  const id = "0a1b2c3d-0000-4000-8000-000000000000";
  assert.deepEqual(plain(m.pictureOf({ kind: "preset", shape: "star", color: "violet" })), { kind: "preset", shape: "star", color: "violet" });
  const upload = { kind: "upload", url: `/api/bots/${id}/picture?v=${id}` };
  assert.deepEqual(plain(m.pictureOf(upload)), upload);
  for (const bad of [null, undefined, "star", {}, { kind: "preset", shape: "banana", color: "red" }, { kind: "preset", shape: "star", color: "magenta" }, { kind: "upload", url: "https://example.com/x.png" }, { kind: "upload", url: "javascript:alert(1)" }, { kind: "upload", url: `/api/bots/${id}/picture?v=x"` }]) {
    assert.equal(m.pictureOf(bad), null, `draws nothing for ${JSON.stringify(bad)}`);
  }
  assert.equal(m.startMarkColor("teal", 0), "teal");
  assert.equal(m.startMarkColor(null, 0), "red", "None starts in the color dealt to that place, by name");
  assert.equal(m.startMarkColor(null, 1), "green");
});

test("an uploaded picture is read, cropped and shrunk in the page, so the server never holds the original, and the page's image rule is unchanged", () => {
  assert.match(PAGE, /const PICTURE_SIDE = 256;/);
  assert.match(PAGE, /ctx\.drawImage\(bitmap, \(bitmap\.width - side\) \/ 2, \(bitmap\.height - side\) \/ 2, side, side, 0, 0, PICTURE_SIDE, PICTURE_SIDE\);/, "a square from the middle, to 256");
  assert.match(PAGE, /canvas\.toBlob\(done, "image\/webp", 0\.9\)/);
  const server = readFileSync(join(import.meta.dirname, "..", "src", "web", "server.ts"), "utf8");
  assert.match(server, /"img-src 'self'"/, "no blob: or data: pictures are allowed in; the preview of an unsaved upload is a canvas");
});

// --- the whole thing, in a browser ---

async function startApp(dir: string): Promise<{ app: ChildProcess; base: string }> {
  const app: ChildProcess = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    env: { ...process.env, DEORBITAL_DATA_DIR: dir, HOST: "127.0.0.1", DEORBITAL_NO_SIGN_IN: "1", PORT: "0", DEORBITAL_BACKUP_HOURS: "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const base = await new Promise<string>((resolve, reject) => {
    let out = "";
    app.stdout!.on("data", (d) => {
      out += d;
      const m = /running at (http:\/\/[^\s]+)/.exec(out);
      if (m) resolve(m[1]!);
    });
    app.on("exit", (code) => reject(new Error(`the app exited (${code}): ${out}`)));
  });
  return { app, base };
}

test("from the panel and from the New bot dialog a person picks a preset or uploads a picture, sees it everywhere the mark shows, and removes it", { skip: browserMissing(), timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-picture-app-"));
  const seed = openDb(join(dir, "app.db"));
  createVault(seed, loadMasterKey(join(dir, "vault.key"))).add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  seed.close();
  const { app, base } = await startApp(dir);
  try {
    const call = async (method: string, path: string, body?: unknown, type = "application/json") => {
      const res = await fetch(base + path, { method, headers: body === undefined ? {} : { "Content-Type": type }, body: body === undefined ? undefined : type === "application/json" ? JSON.stringify(body) : new Uint8Array(body as Buffer) });
      return { status: res.status, type: res.headers.get("content-type"), headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
    };
    const json = (r: { bytes: Buffer }) => JSON.parse(r.bytes.toString("utf8")) as any;
    /** Waits for the server to say something is true. A page-side wait on a fetch can return before the answer is in. */
    const until = async (what: string, check: () => Promise<boolean>) => {
      for (let i = 0; i < 100; i++) {
        if (await check()) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.fail(`timed out waiting for ${what}`);
    };
    const botNow = async (id: string) => json(await call("GET", `/api/bots/${id}`));
    const listed = async (name: string) => (json(await call("GET", "/api/bots")) as any[]).find((b) => b.name === name);
    const providerId = json(await call("GET", "/api/providers"))[0].id as string;
    const make = async (name: string) => json(await call("POST", "/api/bots", { name, instructions: "", providerId, model: "sonnet", tools: [] })).id as string;
    const scout = await make("Scout");
    await make("Writer");

    const browser = await launchChromium();
    try {
      const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(base);
      await page.locator("#bots .bot-open").first().click();
      const row = page.locator("#bots .bot-row").filter({ hasText: "Scout" });
      const dealt = await row.locator("svg.avatar").innerHTML();

      // Preset, from the bot panel: click the mark, pick a shape and a color.
      await page.locator("#panel-face").click();
      assert.equal(await page.locator("#panel-title").textContent(), "Picture");
      assert.equal(await page.locator("#panel-picture .pick-shape").count(), 14);
      assert.equal(await page.locator("#panel-picture .swatch").count(), 12);
      await page.locator('#panel-picture .pick-shape input[value="star"]').check({ force: true });
      await page.locator('#panel-picture .swatch input[value="violet"]').check({ force: true });
      await until("the violet preset", async () => (await botNow(scout)).picture?.color === "violet");
      assert.deepEqual(json(await call("GET", `/api/bots/${scout}`)).picture, { kind: "preset", shape: "star", color: "violet" });
      assert.equal(json(await call("GET", `/api/bots/${scout}`)).color, null, "the chat color is not touched");
      assert.equal(await page.locator('#panel-color input[value=""]').isChecked(), true, "and the chat color picker still says None");
      await until("the sidebar row to show the preset", async () => (await row.locator("svg.avatar.mark").count()) === 1);
      await until("the chat header to show the preset", async () => (await page.locator("#head-avatar svg.avatar.mark").count()) === 1);
      await page.locator("#panel-back").click();
      assert.equal(await page.locator("#panel-face svg.avatar.mark").count(), 1, "and the mark on the panel");
      const fill = await page.locator("#head-avatar .body").first().evaluate((n) => getComputedStyle(n).fill);
      const violet = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--bot-7").trim());
      assert.ok(violet.length > 0 && fill !== "none", "drawn in the violet mark color");
      await page.reload();
      await page.locator("#bots .bot-open").first().click();
      assert.equal(await page.locator("#head-avatar svg.avatar.mark").count(), 1, "it is still there after a reload");

      // Upload, from the panel: a 600 by 300 PNG becomes one 256 by 256 file.
      await page.locator("#panel-face").click();
      const original = png(600, 300);
      await page.locator('#panel-picture input[type="file"]').setInputFiles({ name: "wide.png", mimeType: "image/png", buffer: original });
      await until("the upload", async () => (await botNow(scout)).picture?.kind === "upload");
      const view = json(await call("GET", `/api/bots/${scout}`)).picture as { kind: string; url: string };
      const served = await call("GET", view.url);
      assert.equal(served.status, 200);
      assert.match(served.type!, /^image\/(webp|png)$/);
      assert.equal(served.headers.get("x-content-type-options"), "nosniff");
      assert.match(served.headers.get("content-security-policy")!, /sandbox/);
      assert.ok(!served.bytes.equals(original), "the original is not what is served");
      checkPicture(served.bytes);
      const size = await page.evaluate(async (url) => {
        const bitmap = await createImageBitmap(await (await fetch(url)).blob());
        return [bitmap.width, bitmap.height];
      }, view.url);
      assert.deepEqual(size, [256, 256], "cropped to a square and shrunk to 256");
      await until("the sidebar row to show the picture", async () => (await row.locator("svg.avatar image.pic").count()) === 1);
      await until("the chat header to show the picture", async () => (await page.locator("#head-avatar image.pic").count()) === 1);
      await page.locator("#panel-back").click();
      assert.equal(await page.locator("#panel-face image.pic").count(), 1, "and the panel");
      assert.equal(await call("GET", `/api/bots/${scout}/picture`).then((r) => r.status), 200);
      assert.equal(await call("GET", `/api/bots/${(await make("Other"))}/picture`).then((r) => r.status), 404, "a bot with no upload has no file to get");

      // A file that is not a picture is refused, and nothing changes.
      await page.locator("#panel-face").click();
      await page.locator('#panel-picture input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("these are notes") });
      await page.waitForFunction(() => document.querySelector("#panel-picture .pick-status")?.textContent !== "");
      assert.match((await page.locator("#panel-picture .pick-status").textContent())!, /PNG, JPEG, WebP or GIF/);
      assert.equal(await page.locator("#panel-picture .pick-status.error").count(), 1);
      await page.locator('#panel-picture input[type="file"]').setInputFiles({ name: "fake.png", mimeType: "image/png", buffer: Buffer.from("not really a png") });
      await page.waitForFunction(() => /not a picture/.test(document.querySelector("#panel-picture .pick-status")?.textContent ?? ""));
      assert.equal(json(await call("GET", `/api/bots/${scout}`)).picture.url, view.url, "the picture is still the one before");

      // The server refuses what the page would never send.
      for (const [what, bytes, type] of [["text", Buffer.from("hello"), "image/png"], ["a JPEG", JPEG, "image/jpeg"], ["a GIF", GIF, "image/gif"], ["a big PNG", png(512, 512), "image/png"], ["a wide PNG", png(200, 100), "image/png"]] as const) {
        assert.equal((await call("PUT", `/api/bots/${scout}/picture`, bytes, type)).status, 400, what);
      }
      assert.equal((await call("PUT", `/api/bots/${scout}/picture`, { shape: "banana", color: "red" })).status, 400);
      assert.equal((await call("PUT", `/api/bots/00000000-0000-4000-8000-000000000000/picture`, { shape: "drop", color: "red" })).status, 404);
      assert.equal(json(await call("GET", `/api/bots/${scout}`)).picture.url, view.url, "and the picture is still the one before");

      // Remove: back to the face dealt to its place in the list. The panel is still on its Picture page.
      await page.locator("#panel-picture button", { hasText: "Remove picture" }).click();
      await until("the picture to go", async () => (await botNow(scout)).picture === null);
      await until("the sidebar row to lose the picture", async () => (await row.locator("svg.avatar.mark, svg.avatar image.pic").count()) === 0);
      assert.equal(await row.locator("svg.avatar").innerHTML(), dealt, "the sidebar mark is the one it had before any pick");
      assert.equal((await call("GET", view.url)).status, 404, "and the uploaded file is gone");
      assert.equal(await page.locator("#panel-picture button", { hasText: "Remove picture" }).isDisabled(), true, "nothing to remove now");

      // A picture whose file has gone (a restore from a backup holds none) shows the dealt face, not a blank mark.
      await page.locator('#panel-picture input[type="file"]').setInputFiles({ name: "again.png", mimeType: "image/png", buffer: png(300, 300) });
      await until("the second upload", async () => (await botNow(scout)).picture?.kind === "upload");
      await until("the sidebar row to show it", async () => (await row.locator("svg.avatar image.pic").count()) === 1);
      for (const name of readdirSync(join(dir, "bot-pictures"))) rmSync(join(dir, "bot-pictures", name));
      const fresh = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); // this one has no cached copy
      await fresh.goto(base);
      const freshRow = fresh.locator("#bots .bot-row").filter({ hasText: "Scout" });
      await until("the lost picture to give way to the dealt face", async () => (await freshRow.locator("svg.avatar image.pic").count()) === 0 && (await freshRow.locator("svg.avatar .body").count()) > 0);
      assert.equal(await freshRow.locator("svg.avatar").innerHTML(), dealt, "the same face it was dealt before any pick");
      await fresh.close();

      // The New bot dialog: a preset, then a cropped upload, with a preview before the bot exists.
      await page.locator("#panel-close").click();
      await page.locator("#new").click();
      assert.equal(await page.locator("#bot-picture").isHidden(), true, "the picker opens from the mark");
      await page.locator("#bot-face").click();
      assert.equal(await page.locator("#bot-picture").isVisible(), true);
      await page.locator('#bot-picture .pick-shape input[value="heart"]').check({ force: true });
      await page.locator('#bot-picture .swatch input[value="amber"]').check({ force: true });
      assert.equal(await page.locator("#bot-face svg.avatar.mark").count(), 1, "the preview shows the pick");
      await page.locator("#bot-name").fill("Hearts");
      await page.locator("#bot-model").fill("sonnet");
      await page.locator("#bot-submit").click();
      await until("Hearts", async () => (await listed("Hearts")) !== undefined);
      const hearts = (json(await call("GET", "/api/bots")) as any[]).find((b) => b.name === "Hearts");
      assert.deepEqual(hearts.picture, { kind: "preset", shape: "heart", color: "amber" });
      assert.equal(hearts.color, null);

      await page.locator("#new").click();
      await page.locator("#bot-face").click();
      assert.equal(await page.locator("#bot-face svg.avatar:not(.mark)").count(), 1, "a fresh dialog starts with no pick");
      await page.locator('#bot-picture input[type="file"]').setInputFiles({ name: "tall.png", mimeType: "image/png", buffer: png(200, 500) });
      await page.waitForFunction(() => document.querySelector("#bot-face canvas.avatar") !== null);
      assert.equal(await page.locator("#bot-picture button", { hasText: "Remove picture" }).isEnabled(), true);
      await page.locator("#bot-name").fill("Photos");
      await page.locator("#bot-model").fill("sonnet");
      await page.locator("#bot-submit").click();
      await until("Photos and its picture", async () => (await listed("Photos"))?.picture?.kind === "upload");
      const photos = (json(await call("GET", "/api/bots")) as any[]).find((b) => b.name === "Photos");
      const photo = await call("GET", photos.url ?? photos.picture.url);
      assert.equal(photo.status, 200);
      checkPicture(photo.bytes);
      await until("the new bot to open with its picture in the header", async () => (await page.locator("#head-avatar image.pic").count()) === 1);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
    writeFileSync(join(dir, "done"), "");
  } finally {
    app.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
