import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Browser, BrowserContext, Page } from "playwright";
import { browserMissing, launchChromium } from "../browser.ts";
import { putUpDesktopWalls, type Walls } from "./desktop-window.ts";

// The world a journey runs in: the real app from this checkout on a throwaway data folder, a fake OpenRouter, and Chromium.
// `journey` runs one person's path twice, in a plain browser window and in the desktop window's stand-in, and keeps a video
// of every run under test-results/journeys/. Everything goes through the app's HTTP API and pages, never src/ imports, so
// scripts/red-on-base.ts can run a journey against older code.

const ROOT = join(import.meta.dirname, "../..");
const VIDEOS = join(ROOT, "test-results/journeys");
const SIZE = { width: 1200, height: 800 };

export type WindowKind = "browser" | "desktop";
export const WINDOWS: readonly WindowKind[] = ["browser", "desktop"];

/** The reply the fake provider gives: the first half straight away, the second once released. */
export const REPLY = { first: "The satellite dips into the thick air. ", second: "It burns up over the ocean." };

export type FakeProvider = {
  /** Chat calls the provider has had. */
  calls(): number;
  /** Resolves once the provider has had more than `seen` chat calls. */
  calledAfter(seen: number): Promise<void>;
  /** Lets every held reply finish. */
  release(): void;
};

export type Window = {
  kind: WindowKind;
  page: Page;
  context: BrowserContext;
  /** New tabs the journey's pages opened and the window allowed. Always empty in the desktop window, which allows none. */
  opened: Page[];
  /** What the desktop window refused. Always empty in a browser window. */
  refused: string[];
  /** Addresses the desktop window handed to the person's own browser. Always empty in a browser window. */
  openedOutside: string[];
  /** Pages a redirect reached that the desktop window would have refused. Always empty in a browser window. */
  escaped: string[];
  /** Uncaught errors the page threw. */
  errors: string[];
  /** A page in the person's own browser, outside the window, as when the desktop window hands them a sign-in. Its video is kept too. */
  ownBrowser(): Promise<Page>;
};

export type World = {
  base: string;
  provider: FakeProvider;
  browser: Browser;
  /** A bot on the fake provider, made through the API, with a number after the name so each run's bot is new. Returns its id. */
  bot(name: string): Promise<string>;
};

function startProvider(): Promise<{ server: Server; provider: FakeProvider }> {
  let calls = 0;
  let held: Array<() => void> = [];
  const delta = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
  const server = createServer((req, res) => {
    if (!req.url?.includes("chat/completions")) return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [] }));
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      calls++;
      if (body.includes('"stream":true')) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(delta(REPLY.first));
        held.push(() => res.end(delta(REPLY.second) + "data: [DONE]\n\n"));
      } else {
        const message = { role: "assistant", content: REPLY.first + REPLY.second };
        held.push(() => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] })));
      }
    });
  });
  const provider: FakeProvider = {
    calls: () => calls,
    calledAfter: async (seen) => {
      for (let i = 0; i < 400 && calls <= seen; i++) await new Promise((r) => setTimeout(r, 25));
      assert.ok(calls > seen, "the bot never asked the provider for a reply");
    },
    release: () => {
      for (const go of held) go();
      held = [];
    },
  };
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, provider })));
}

/** Starts the app. `child` is known at once, so cleanup can stop it even when `ready` never comes. */
function startApp(dir: string, providerUrl: string): { child: ChildProcess; ready: Promise<string> } {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/main.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      DEORBITAL_DATA_DIR: dir,
      HOST: "127.0.0.1",
      PORT: "0",
      DEORBITAL_NO_SIGN_IN: "1",
      DEORBITAL_BACKUP_HOURS: "0",
      DEORBITAL_ALLOW_PRIVATE_NETWORKS: "1",
      DEORBITAL_OPENROUTER_URL: providerUrl,
      DEORBITAL_GOOGLE_CLIENT_ID: "",
      DEORBITAL_GOOGLE_CLIENT_SECRET: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stderr!.on("data", (d) => (out += d));
  const ready = new Promise<string>((resolve, reject) => {
    const late = setTimeout(() => reject(new Error(`the app did not start within 30 s: ${out}`)), 30_000);
    child.stdout!.on("data", (d) => {
      out += d;
      const m = /running at (http:\/\/[^\s]+)/.exec(out);
      if (m) {
        clearTimeout(late);
        resolve(m[1]!.replace(/\/$/, ""));
      }
    });
    child.on("exit", (code) => {
      clearTimeout(late);
      reject(new Error(`the app exited (${code}): ${out}`));
    });
  });
  return { child, ready };
}

/** Starts one world for the test file that calls it, in `before`, and stops it in `after`. */
export function useWorld(): World {
  const world = {} as World;
  let dir = "";
  let server: Server | undefined;
  let app: ChildProcess | undefined;

  before(async () => {
    if (browserMissing()) return;
    dir = mkdtempSync(join(tmpdir(), "deorbital-journey-"));
    const started = await startProvider();
    server = started.server;
    world.provider = started.provider;
    const launched = startApp(dir, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    app = launched.child;
    world.base = await launched.ready;
    world.browser = await launchChromium();
    const post = async (path: string, body: unknown): Promise<{ status: number; json: { id?: string } | null }> => {
      const res = await fetch(world.base + path, { method: "POST", headers: { "Content-Type": "application/json", origin: world.base }, body: JSON.stringify(body) });
      return { status: res.status, json: await res.json().catch(() => null) };
    };
    const provider = await post("/api/providers", { name: "Fake OpenRouter", kind: "openrouter", apiKey: "fake-key" });
    assert.ok(provider.json?.id, `the provider was not added: HTTP ${provider.status} ${JSON.stringify(provider.json)}`);
    let bots = 0;
    world.bot = async (name) => {
      const made = await post("/api/bots", { name: `${name} ${++bots}`, instructions: "Reply.", providerId: provider.json!.id, model: "fake/model", tools: [], skills: [] });
      assert.ok(made.status === 201 && made.json?.id, `the bot was not made: HTTP ${made.status} ${JSON.stringify(made.json)}`);
      return made.json.id;
    };
  });

  after(async () => {
    world.provider?.release();
    await world.browser?.close();
    app?.kill();
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  return world;
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);

/**
 * Opens a window, and returns it with the step that closes it and keeps a video of every page the journey used:
 * test/journeys/<journey>--<window>.webm for the window, then -tab-N for tabs it opened and -own-browser-N for the
 * person's own browser.
 */
async function openWindow(world: World, kind: WindowKind, name: string): Promise<{ win: Window; close: () => Promise<void> }> {
  const rawVideos = mkdtempSync(join(tmpdir(), "deorbital-journey-video-"));
  // ignoreHTTPSErrors: a journey's stand-in sign-in page uses a throwaway certificate, as real ones use https.
  const options = { viewport: SIZE, recordVideo: { dir: rawVideos, size: SIZE }, ignoreHTTPSErrors: true };
  const context = await world.browser.newContext(options);
  const page = await context.newPage();
  const kept: Array<{ page: Page; suffix: string }> = [{ page, suffix: "" }];
  const opened: Page[] = [];
  const walls: Walls = kind === "desktop" ? await putUpDesktopWalls(context, page, world.base) : { refused: [], openedOutside: [], escaped: [] };
  if (kind === "browser") {
    context.on("page", (p) => {
      opened.push(p);
      kept.push({ page: p, suffix: `-tab-${opened.length}` });
    });
  }
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  let own: BrowserContext | undefined;
  let ownPages = 0;
  const ownBrowser = async () => {
    own ??= await world.browser.newContext(options);
    const p = await own.newPage();
    kept.push({ page: p, suffix: `-own-browser-${++ownPages}` });
    return p;
  };
  const close = async () => {
    const videos = kept.map(({ page: p, suffix }) => ({ video: p.video(), file: `${slug(name)}--${kind}${suffix}.webm` }));
    await context.close();
    await own?.close();
    mkdirSync(VIDEOS, { recursive: true });
    for (const { video, file } of videos) await video?.saveAs(join(VIDEOS, file));
    rmSync(rawVideos, { recursive: true, force: true });
  };
  return { win: { kind, page, context, opened, errors, ownBrowser, ...walls }, close };
}

export type JourneyOptions = {
  /** Marks the run in that window as a known failure, with the issue that tracks it. It still runs and keeps its video. */
  todo?: Partial<Record<WindowKind, string>>;
};

/** One person's path through the app, run once per window kind. */
export function journey(world: World, name: string, walk: (win: Window, world: World) => Promise<void>, options: JourneyOptions = {}): void {
  for (const kind of WINDOWS) {
    test(`${name} (${kind} window)`, { skip: browserMissing(), todo: options.todo?.[kind], timeout: 90_000 }, async () => {
      const { win, close } = await openWindow(world, kind, name);
      try {
        await walk(win, world);
        assert.deepEqual(win.errors, [], "the page threw");
        assert.deepEqual(win.escaped, [], "a redirect reached a page the desktop window would have refused");
      } finally {
        world.provider.release();
        await close();
      }
    });
  }
}
