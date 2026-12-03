// A scriptable fake OpenRouter for driving Deorbital without a real key.
// Usage: node fake-openrouter.mjs <port>
// Base URL for the app: http://127.0.0.1:<port>/api/v1
//
// Control API:
//   POST /control/script   body: [entry, ...]  appends to the queue (entry.model limits it to one model)
//   POST /control/reset    clears queue and log
//   GET  /control/log      every chat request received (model, stream, messages, tools, status sent)
//   POST /control/default  body: { cost, delayMs, chunkDelayMs } changes the default echo reply
//
// Entry shapes:
//   { text, cost?, chunkDelayMs?, delayMs? }            plain answer (streamed if the request asked for it)
//   { tool: [{ name, arguments }], cost? }               a tool-call turn
//   { status, headers?, body? }                           an HTTP failure (e.g. 429, 500)
//   { hang: true }                                        never answer until the client goes away
// With nothing queued it echoes the prompt: "Echo from fake/alpha: <bot instructions> <your message>".
// Keys: good-key is accepted, bad-key gets 401, down-key gets 500. Models: fake/alpha, fake/beta, fake/fallback.
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 4545);
let queue = [];
let log = [];
let defaults = { cost: 0.001, delayMs: 0, chunkDelayMs: 0 };
let callSeq = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
const readBody = (req) =>
  new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });

function takeEntry(model) {
  const i = queue.findIndex((e) => e.model === undefined || e.model === model);
  if (i < 0) return undefined;
  return queue.splice(i, 1)[0];
}

const usage = (cost) => ({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost });

async function answerText(req, res, body, text, { cost, chunkDelayMs, delayMs }) {
  if (delayMs) await sleep(delayMs);
  if (!body.stream) {
    return json(res, 200, {
      id: "gen-1",
      model: body.model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
      usage: usage(cost),
    });
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(": OPENROUTER PROCESSING\n\n");
  const pieces = text.match(/.{1,8}/gs) ?? [""];
  let closed = false;
  req.on("close", () => (closed = true));
  res.on("close", () => (closed = true));
  for (const p of pieces) {
    if (closed) return;
    res.write(`data: ${JSON.stringify({ id: "gen-1", choices: [{ index: 0, delta: { content: p } }] })}\n\n`);
    if (chunkDelayMs) await sleep(chunkDelayMs);
  }
  res.write(`data: ${JSON.stringify({ id: "gen-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: usage(cost) })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const raw = await readBody(req);
  if (url.pathname === "/control/script") {
    queue.push(...JSON.parse(raw));
    return json(res, 200, { queued: queue.length });
  }
  if (url.pathname === "/control/reset") {
    queue = [];
    log = [];
    return json(res, 200, { ok: true });
  }
  if (url.pathname === "/control/log") return json(res, 200, log);
  if (url.pathname === "/control/queue") return json(res, 200, queue);
  if (url.pathname === "/control/default") {
    defaults = { ...defaults, ...JSON.parse(raw) };
    return json(res, 200, defaults);
  }

  const auth = req.headers.authorization ?? "";
  if (url.pathname === "/api/v1/key") {
    if (auth === "Bearer bad-key") return json(res, 401, { error: { message: "No auth credentials found", code: 401 } });
    if (auth === "Bearer down-key") return json(res, 500, { error: { message: "internal" } });
    return json(res, 200, { data: { label: "sk-or-v1-fake", usage: 0, limit: null } });
  }
  if (url.pathname === "/api/v1/models") {
    return json(res, 200, {
      data: [
        { id: "fake/alpha", name: "Fake: Alpha", context_length: 128000 },
        { id: "fake/beta", name: "Fake: Beta", context_length: 64000 },
        { id: "fake/fallback", name: "Fake: Fallback", context_length: 32000 },
        // Milo, the starter bot made with the first provider, uses this model when the provider lists it (src/bots/starter.ts).
        { id: "z-ai/glm-5.3-flash", name: "Fake: GLM Flash", context_length: 128000 },
      ],
    });
  }
  if (url.pathname === "/api/v1/endpoints/zdr") {
    return json(res, 200, {
      data: [
        { model_id: "fake/alpha", provider_name: "Fake ZDR", safety_retention: false, supported_parameters: ["tools"] },
        { model_id: "fake/beta", provider_name: "Fake Safety", safety_retention: true, supported_parameters: ["tools"] },
      ],
    });
  }
  if (url.pathname === "/api/v1/chat/completions" && req.method === "POST") {
    const body = JSON.parse(raw);
    const entry = takeEntry(body.model);
    const record = {
      at: new Date().toISOString(),
      model: body.model,
      stream: !!body.stream,
      tools: (body.tools ?? []).map((t) => t.function.name),
      tool_choice: body.tool_choice,
      provider: body.provider,
      messages: body.messages,
      entry: entry ?? "default",
    };
    log.push(record);
    if (entry?.hang) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": OPENROUTER PROCESSING\n\n");
      return; // never ends; client abort closes it
    }
    if (entry?.status) {
      return json(res, entry.status, entry.body ?? { error: { message: `fake ${entry.status}` } }, entry.headers ?? {});
    }
    if (entry?.tool) {
      return json(res, 200, {
        id: "gen-t",
        model: body.model,
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: entry.content ?? "",
              tool_calls: entry.tool.map((c) => ({
                id: `call_${++callSeq}`,
                type: "function",
                function: { name: c.name, arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments) },
              })),
            },
          },
        ],
        usage: usage(entry.cost ?? defaults.cost),
      });
    }
    const last = body.messages.at(-1);
    const prompt = typeof last?.content === "string" ? last.content : JSON.stringify(last);
    const text = entry?.text ?? `Echo from ${body.model}: ${prompt.slice(-60).replace(/\s+/g, " ")}`;
    return answerText(req, res, body, text, {
      cost: entry?.cost ?? defaults.cost,
      chunkDelayMs: entry?.chunkDelayMs ?? defaults.chunkDelayMs,
      delayMs: entry?.delayMs ?? defaults.delayMs,
    });
  }
  json(res, 404, { error: { message: "fake: no route " + url.pathname } });
}).listen(port, "127.0.0.1", () => console.log(`fake openrouter on ${port}`));
