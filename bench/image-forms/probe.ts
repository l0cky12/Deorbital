// Which way of handing a model a screenshot after a tool call works on OpenRouter, for issue #104. Not part of the app.
//   OPENROUTER_API_KEY=... node bench/image-forms/probe.ts [--model z-ai/glm-5.3-flash] [--max-spend 0.02]
// For each of 3 fixed screenshots from bench/click-accuracy, the model has already asked for a screenshot. The
// screenshot comes back in one of two forms, and the model's next click is scored against the target's box:
//   tool_image: the tool message's content is a list holding the result text and the image.
//   user_image: the tool message holds the result text, and a user message after it holds the image (what the app sends).
// The run stops before any call whose worst case could pass the cap.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCREENSHOT_NOTE } from "../../src/providers/openrouter.ts";
import { computerDefinition } from "../../src/tools/computer.ts";

const FIX = join(import.meta.dirname, "..", "click-accuracy", "fixtures");
const BASE = "https://openrouter.ai/api/v1";
const IDS = ["01", "07", "13"];
const MAX_TOKENS = 1000;
const MAX_INPUT_TOKENS = 10_000;

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1]! : fallback;
};
const model = arg("--model", "z-ai/glm-5.3-flash");
const cap = Number(arg("--max-spend", "0.02"));
const key = process.env.OPENROUTER_API_KEY;
if (!key) throw new Error("set OPENROUTER_API_KEY");

type Task = { id: string; instruction: string; bbox: { x: number; y: number; w: number; h: number } };
const tasks = (JSON.parse(readFileSync(join(FIX, "tasks.json"), "utf8")) as Task[]).filter((t) => IDS.includes(t.id));

const listed = ((await (await fetch(`${BASE}/models`)).json()) as { data: { id: string; pricing: Record<string, string> }[] }).data.find((m) => m.id === model);
if (!listed) throw new Error(`${model} is not on OpenRouter`);
const price = (k: string): number => {
  const v = Number(listed.pricing[k] ?? 0);
  if (!Number.isFinite(v) || v < 0) throw new Error(`${model}: invalid ${k} price`);
  return v;
};
const bound = MAX_INPUT_TOKENS * price("prompt") + MAX_TOKENS * price("completion") + price("request") + 2 * price("image");
const maxPrice = { prompt: price("prompt") * 1e6, completion: price("completion") * 1e6 };

const tool = { type: "function", function: computerDefinition("pixels", "Test laptop") };
const result = JSON.stringify({ ok: true, screen: { width: 1280, height: 800 }, note: "The new screenshot is in the next message." });

function messages(form: "tool_image" | "user_image", t: Task): unknown[] {
  const image = { type: "image_url", image_url: { url: `data:image/png;base64,${readFileSync(join(FIX, `${t.id}.png`)).toString("base64")}` } };
  const start = [
    { role: "user", content: `${t.instruction} Use the computer tool, one action per turn.` },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "computer", arguments: '{"action":"screenshot"}' } }] },
  ];
  return form === "tool_image"
    ? [...start, { role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: result }, image] }]
    : [...start, { role: "tool", tool_call_id: "call_1", content: result }, { role: "user", content: [{ type: "text", text: SCREENSHOT_NOTE }, image] }];
}

let spent = 0;
const rows: Record<string, unknown>[] = [];
for (const form of ["tool_image", "user_image"] as const) {
  for (const t of tasks) {
    if (spent + bound > cap) throw new Error(`stopped: another call could pass the $${cap} cap ($${spent.toFixed(5)} spent)`);
    const res = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model, temperature: 0, max_tokens: MAX_TOKENS, tools: [tool], messages: messages(form, t), provider: { max_price: maxPrice } }),
    });
    const body = (await res.json().catch(() => ({}))) as any;
    const cost = body?.usage?.cost;
    if (res.status === 200 && typeof cost !== "number") throw new Error("a paid reply reported no usage.cost");
    spent += typeof cost === "number" ? cost : 0;
    const call = body?.choices?.[0]?.message?.tool_calls?.[0]?.function;
    const args = call ? JSON.parse(call.arguments || "{}") : {};
    const b = t.bbox;
    const hit = typeof args.x === "number" && typeof args.y === "number" && args.x >= b.x && args.x < b.x + b.w && args.y >= b.y && args.y < b.y + b.h;
    const row = { form, id: t.id, status: res.status, error: body?.error?.message ?? null, action: args.action ?? null, x: args.x ?? null, y: args.y ?? null, hit, promptTokens: body?.usage?.prompt_tokens ?? null, cost: cost ?? null };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
}
const out = join(import.meta.dirname, `results-${model.replace(/\W+/g, "_")}.json`);
writeFileSync(out, JSON.stringify({ model, date: new Date().toISOString(), spent, rows }, null, 2) + "\n");
console.log(`spent $${spent.toFixed(5)}; results in ${out}`);
