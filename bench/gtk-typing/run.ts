// Proves the client's "type" action reaches a real GTK text view as line breaks and tabs (#140). Not part of CI:
// it needs Mousepad, which CI does not install. It runs on a throwaway Xvfb display and never touches your desktop.
//   node bench/gtk-typing/run.ts [repo-root]   exits 1 when a saved file is not what was typed
// Pass another checkout as repo-root (for example one of main) to compare. Needs: mousepad dbus-run-session xxd, and
// the client's own tools (xvfb x11-utils xdotool imagemagick).
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "../.."));
const load = (file: string) => import(pathToFileURL(join(root, file)).href);
const { startXvfb, xdotool, until } = await load("client/test/x.ts");
const { connectX11 } = await load("client/x11.ts");
const { createDesktop } = await load("client/desktop.ts");

const CASES = [
  { name: "line breaks", typed: "line1\nline2\r\nline3\n", saved: "line1\nline2\nline3\n" },
  { name: "tab", typed: "a\tb", saved: "a\tb" },
];

console.log(execFileSync("xdotool", ["--version"]).toString().trim(), "|", execFileSync("mousepad", ["--version"]).toString().split("\n")[0]);
const display = await startXvfb(1280, 800);
const x = await connectX11(display.env);
const dir = mkdtempSync(join(tmpdir(), "gtk-typing-"));
const desktop = createDesktop(x, { home: dir, env: display.env });
const signal = new AbortController().signal;
let failed = 0;

try {
  for (const c of CASES) {
    const file = join(dir, "out.txt");
    writeFileSync(file, "");
    // Mousepad gets its own throwaway settings and bus, and no single-instance server to hand the file to.
    const env = { ...display.env, HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir, NO_AT_BRIDGE: "1" };
    const pad = spawn("dbus-run-session", ["--", "mousepad", "--disable-server", file], { env, stdio: "ignore", detached: true });
    try {
      await until(async () => (await xdotool(display.env, "search", "--onlyvisible", "--class", "mousepad").catch(() => "")).trim() !== "", "Mousepad is on screen", 20_000);
      await new Promise((r) => setTimeout(r, 1500)); // let GTK finish drawing before the first key
      await xdotool(display.env, "mousemove", "400", "300", "click", "1"); // with no window manager, keys go to the window under the mouse
      for (const action of [{ type: "type", text: c.typed }, { type: "key", keys: "ctrl+s" }] as const) {
        const done = await desktop.act(action, signal);
        if (!done.ok) throw new Error(done.error);
      }
      await until(() => readFileSync(file).length > 0, "Mousepad saved the file", 5000);
    } finally {
      process.kill(-pad.pid!); // dbus-run-session and mousepad both
    }
    const saved = readFileSync(file, "utf8");
    const pass = saved === c.saved;
    if (!pass) failed++;
    console.log(`\n${pass ? "PASS" : "FAIL"} ${c.name}: typed ${JSON.stringify(c.typed)}, saved ${JSON.stringify(saved)}\n${execFileSync("xxd", [file]).toString().trimEnd()}`);
  }
} finally {
  x.close();
  await display.stop();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
