// Throwaway click-accuracy harness for issue #103. Not part of the app.
//   node run.ts capture                       rebuild fixtures/ (20 PNGs + tasks.json) on a fresh Xvfb display
//   node run.ts run --model <id> [--max-spend <usd>]   ask one model for one action per screenshot
//   node run.ts report [files...]             print the markdown table for results/*.json or the files given
// Free models run with no flags. A paid model is refused unless --max-spend is given,
// and the run stops before the first step that would start past that cap.
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const FIX = join(here, "fixtures");
const RES = join(here, "results");
const BASE = process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1";
const W = 1280;
const H = 800;
const BAR = 0.8;

type Bbox = { x: number; y: number; w: number; h: number };
type Task = { id: string; instruction: string; bbox: Bbox };
type Step = {
  id: string; hit: boolean; normalizedHit: boolean; reason: string; action: string | null;
  x: number | null; y: number | null; ms: number; cost: number; promptTokens: number; completionTokens: number; retries: number;
};
type Result = { model: string; date: string; free: boolean; steps: Step[] };

// The "computer" tool shape planned in #104.
const COMPUTER_TOOL = {
  type: "function",
  function: {
    name: "computer",
    description: `Look at and control the owner's laptop screen. The screen is ${W}x${H} pixels. x and y are pixels in the latest screenshot, origin at the top left.`,
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["screenshot", "click", "double_click", "move", "type", "key", "scroll", "wait"] },
        x: { type: "integer" }, y: { type: "integer" },
        text: { type: "string", description: "Text to type, for action=type." },
        key: { type: "string", description: "Key or combo, for action=key, e.g. Enter or ctrl+s." },
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        amount: { type: "integer", description: "Scroll clicks." },
        ms: { type: "integer", description: "Milliseconds, for action=wait." },
      },
      required: ["action"],
    },
  },
};
const SYSTEM = `You control a ${W}x${H} laptop screen through the computer tool. You see one screenshot. Choose the single next action that makes progress on the task, and call the computer tool exactly once. Do not explain.`;

const median = (a: number[]) => {
  const s = [...a].sort((p, q) => p - q);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0;
};
const inside = (b: Bbox, x: number, y: number) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function capture() {
  execFileSync("gcc", ["-Wall", join(here, "scene.c"), "-o", join(here, "scene"), ...execFileSync("pkg-config", ["--cflags", "--libs", "gtk+-3.0"]).toString().trim().split(/\s+/)]);
  mkdirSync(FIX, { recursive: true });
  // -displayfd makes Xvfb pick a free display number itself and report it.
  const xvfb = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", `${W}x${H}x24`, "-nolisten", "tcp"], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
  const display = await new Promise<string>((res, rej) => {
    xvfb.stdio[3]!.once("data", (d) => res(`:${String(d).trim()}`));
    xvfb.once("exit", () => rej(new Error("Xvfb exited")));
  });
  console.log(`Xvfb on ${display}`);
  const tasks: Task[] = [];
  try {
    for (let n = 1; n <= 20; n++) {
      const sc = spawn(join(here, "scene"), [String(n)], { env: { ...process.env, DISPLAY: display, NO_AT_BRIDGE: "1" }, stdio: ["ignore", "pipe", "ignore"] });
      const line = await new Promise<string>((res) => { let buf = ""; sc.stdout.on("data", (d) => { buf += d; if (buf.includes("\n")) res(buf); }); });
      execFileSync("import", ["-window", "root", join(FIX, `${String(n).padStart(2, "0")}.png`)], { env: { ...process.env, DISPLAY: display } });
      sc.kill();
      tasks.push(JSON.parse(line));
      console.log(line.trim());
    }
  } finally {
    xvfb.kill();
  }
  writeFileSync(join(FIX, "tasks.json"), JSON.stringify(tasks, null, 2) + "\n");
}

async function pricing(model: string) {
  const list = (await (await fetch(`${BASE}/models`)).json()).data as { id: string; pricing: Record<string, string> }[];
  const m = list.find((x) => x.id === model);
  if (!m) throw new Error(`${model} is not on OpenRouter`);
  const free = ["prompt", "completion", "image", "request"].every((k) => !Number(m.pricing[k] ?? 0));
  return { free, pricing: m.pricing };
}

async function callModel(model: string, task: Task, key: string) {
  const png = readFileSync(join(FIX, `${task.id}.png`)).toString("base64");
  const body = {
    model, temperature: 0, max_tokens: 4000, usage: { include: true }, tools: [COMPUTER_TOOL], tool_choice: "auto",
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: [
        { type: "text", text: `Task: ${task.instruction}` },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
      ] },
    ],
  };
  for (let retries = 0; ; retries++) {
    const t0 = performance.now();
    const res = await fetch(`${BASE}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const ms = performance.now() - t0;
    if ((res.status === 429 || res.status >= 500) && retries < 3) { await new Promise((r) => setTimeout(r, 15000)); continue; }
    return { status: res.status, json: await res.json().catch(() => ({})), ms, retries };
  }
}

function score(task: Task, json: any): Pick<Step, "hit" | "normalizedHit" | "reason" | "action" | "x" | "y"> {
  const miss = (reason: string, action: string | null = null, x: number | null = null, y: number | null = null) => ({ hit: false, normalizedHit: false, reason, action, x, y });
  const call = json?.choices?.[0]?.message?.tool_calls?.[0]?.function;
  if (!call) return miss(json?.error ? `error: ${String(json.error.message ?? json.error.code).slice(0, 80)}` : "no tool call");
  if (call.name !== "computer") return miss(`wrong tool ${call.name}`);
  let a: any;
  try { a = JSON.parse(call.arguments); } catch { return miss("arguments not JSON"); }
  const x = Number(a.x), y = Number(a.y);
  if (a.action !== "click" && a.action !== "double_click") return miss(`action ${a.action}`, a.action ?? null);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return miss("click without x,y", a.action);
  const hit = inside(task.bbox, x, y);
  // Diagnostic only: would the point hit if the model had answered on a 0-1000 grid?
  const normalizedHit = !hit && inside(task.bbox, (x * W) / 1000, (y * H) / 1000);
  return { hit, normalizedHit, reason: hit ? "hit" : normalizedHit ? "miss (looks like 0-1000 grid)" : "miss", action: a.action, x, y };
}

async function run() {
  const model = arg("--model");
  if (!model) throw new Error("--model required");
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("set OPENROUTER_API_KEY");
  const cap = arg("--max-spend") === undefined ? null : Number(arg("--max-spend"));
  const { free } = await pricing(model);
  if (!free && !(cap !== null && cap > 0)) throw new Error(`${model} is paid. Pass --max-spend <usd> once the owner has approved it.`);
  const tasks: Task[] = JSON.parse(readFileSync(join(FIX, "tasks.json"), "utf8"));
  const steps: Step[] = [];
  let spent = 0;
  let dearest = 0; // most expensive step so far; the next step must fit under the cap too
  for (const task of tasks) {
    if (!free && spent + dearest > cap!) { console.log(`stopped: spent $${spent.toFixed(5)}, another step could pass the $${cap} cap`); break; }
    const { status, json, ms, retries } = await callModel(model, task, key);
    const cost = Number(json?.usage?.cost ?? 0);
    spent += cost;
    dearest = Math.max(dearest, cost);
    const s = status === 200 ? score(task, json) : { hit: false, normalizedHit: false, reason: `http ${status}: ${String(json?.error?.message ?? "").slice(0, 80)}`, action: null, x: null, y: null };
    steps.push({ id: task.id, ...s, ms: Math.round(ms), cost, promptTokens: json?.usage?.prompt_tokens ?? 0, completionTokens: json?.usage?.completion_tokens ?? 0, retries });
    console.log(`${task.id} ${s.reason}${s.x === null ? "" : ` (${s.x},${s.y}) want ${JSON.stringify(task.bbox)}`} ${Math.round(ms)}ms $${cost.toFixed(6)}`);
    if (free) await new Promise((r) => setTimeout(r, Number(process.env.PACE_MS ?? 3500))); // stay under the free-tier request rate
  }
  mkdirSync(RES, { recursive: true });
  const out: Result = { model, date: new Date().toISOString().slice(0, 10), free, steps };
  writeFileSync(join(RES, `${model.replace(/[/:]/g, "_")}.json`), JSON.stringify(out, null, 2) + "\n");
  console.log(`${steps.filter((s) => s.hit).length}/${steps.length} hits, spent $${spent.toFixed(5)}`);
}

function report() {
  const files = process.argv.slice(3).length ? process.argv.slice(3) : readdirSync(RES).filter((f) => f.endsWith(".json")).map((f) => join(RES, f));
  const rows = files.map((f) => JSON.parse(readFileSync(f, "utf8")) as Result);
  const usd = (n: number) => (n === 0 ? "$0" : `$${n.toFixed(5)}`);
  console.log("| Model | Date | Answered | Hits | Hit rate | Median cost/step | Median time/step | 20-step cost | Verdict |\n|---|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    const hits = r.steps.filter((s) => s.hit).length, rate = hits / r.steps.length, c = median(r.steps.map((s) => s.cost));
    console.log(`| ${r.model} | ${r.date} | ${r.steps.filter((s) => !s.reason.startsWith("http")).length}/${r.steps.length} | ${hits}/${r.steps.length} | ${(rate * 100).toFixed(0)}% | ${usd(c)} | ${(median(r.steps.map((s) => s.ms)) / 1000).toFixed(1)} s | ${r.free ? "free" : usd(c * 20)} | ${rate >= BAR ? "pass" : "fail"} |`);
  }
  console.log("\nMisses by reason:");
  for (const r of rows) {
    const by = new Map<string, number>();
    for (const s of r.steps.filter((s) => !s.hit)) by.set(s.reason, (by.get(s.reason) ?? 0) + 1);
    console.log(`- ${r.model}: ${[...by].map(([k, v]) => `${v} × ${k}`).join(", ") || "none"}`);
  }
}

const cmd = process.argv[2];
if (cmd === "capture") await capture();
else if (cmd === "run") await run();
else if (cmd === "report") report();
else console.log("usage: node run.ts capture | run --model <id> [--max-spend <usd>] | report");
