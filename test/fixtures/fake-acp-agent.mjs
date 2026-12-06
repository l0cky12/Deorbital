#!/usr/bin/env node
// A stand-in for an ACP agent: JSON-RPC over stdin and stdout, one message per line. FAKE_ACP_MODE picks how it behaves:
//   config (default): models as a `model` config option    legacy: models as a `models` list, chosen with session/set_model
//   none: no model choice at all                          auth: session/new fails until `authenticate` is called
//   effort: config, plus a `thought_level` option         fail: every prompt fails with a 402 the way a spent account does
//   grandchild: also starts a long-lived child of its own and writes its pid to FAKE_ACP_PIDFILE
//   split: the reply holds "café", written across two writes     leak: the reply and stderr carry FAKE_AGENT_API_KEY, the reply split in two
//   bigframe: answers the prompt with a message that never ends  crash: on a prompt, leaves a child holding the pipes and exits
// A prompt holding "edit-file:<path>" asks permission to edit that file, with allow_always and reject_always offered too, and writes
// the file only when the answer is the allow_once option. A prompt holding "only-always" offers no one-time options. The reply says what happened.
// FAKE_ACP_LOG is a file every received message is appended to, as one JSON line, with the process's own cwd and key.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
let answerToAsk;

const mode = process.env.FAKE_ACP_MODE ?? "config";
if (mode === "grandchild" || mode === "crash") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: mode === "crash" ? "inherit" : "ignore" });
  if (process.env.FAKE_ACP_PIDFILE) writeFileSync(process.env.FAKE_ACP_PIDFILE, String(child.pid));
}
const log = (entry) => process.env.FAKE_ACP_LOG && appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify({ ...entry, cwd: process.cwd(), key: process.env.FAKE_AGENT_API_KEY }) + "\n");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const models = [["fast-1", "Fast One"], ["smart-2", "Smart Two"]];
let model = "fast-1";
let signedIn = mode !== "auth";
let prompting;

const answers = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "fake-agent", version: "9.9.9" }, authMethods: mode === "auth" ? [{ id: "fake-login", name: "Fake login" }] : [] }),
  authenticate: () => ((signedIn = true), {}),
  "session/new": () => {
    if (!signedIn) throw Object.assign(new Error("Authentication required"), { code: -32000 });
    const base = { sessionId: "sess-1" };
    if (mode === "effort") return { ...base, configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: models.map(([value, name]) => ({ value, name })) }, { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] }] };
    if (mode === "config" || mode === "fail" || mode === "grandchild" || mode === "split" || mode === "leak" || mode === "bigframe" || mode === "crash") return { ...base, configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: model, options: models.map(([value, name]) => ({ value, name })) }] };
    if (mode === "legacy") return { ...base, models: { currentModelId: model, availableModels: models.map(([modelId, name]) => ({ modelId, name })) } };
    return base;
  },
  "session/set_config_option": (p) => ((model = p.value), { configOptions: [] }),
  "session/set_model": (p) => ((model = p.modelId), {}),
};

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (line.trim() === "") return;
  const m = JSON.parse(line);
  log({ method: m.method, params: m.params, id: m.id, result: m.result });
  if (m.method === undefined) return answerToAsk?.(m.result); // a reply to something this agent asked
  if (m.method === "session/cancel") return prompting?.("cancelled");
  if (m.method === "session/prompt") {
    const text = m.params.prompt.map((b) => b.text).join("");
    if (mode === "fail") return send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error", data: { message: "API error (status 402 Payment Required): usage balance exhausted" } } });
    if (mode === "crash") {
      console.error(`fatal: bad key ${process.env.FAKE_AGENT_API_KEY}`);
      process.exit(2);
    }
    if (mode === "bigframe") {
      const block = "x".repeat(1024 * 1024);
      for (let i = 0; i < 20; i++) process.stdout.write(block);
      return;
    }
    if (mode === "split") {
      const frame = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "café" } } } }) + "\n");
      const cut = frame.indexOf(Buffer.from("é")) + 1;
      process.stdout.write(frame.subarray(0, cut));
      await new Promise((resolve) => setTimeout(resolve, 100));
      process.stdout.write(frame.subarray(cut));
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
    if (mode === "leak") {
      const key = process.env.FAKE_AGENT_API_KEY ?? "";
      const piece = (t) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } } });
      piece(`my key is ${key.slice(0, 5)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      piece(`${key.slice(5)} and that is all`);
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("hang")) {
      const reason = await new Promise((resolve) => (prompting = resolve));
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: reason } });
    }
    const edit = /edit-file:(\S+)/.exec(text);
    if (edit || text.includes("only-always")) {
      const options = text.includes("only-always")
        ? [{ optionId: "yes-always", name: "Always allow", kind: "allow_always" }, { optionId: "no-always", name: "Always reject", kind: "reject_always" }]
        : [{ optionId: "yes-always", name: "Always allow", kind: "allow_always" }, { optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no-always", name: "Always reject", kind: "reject_always" }, { optionId: "no", name: "Reject", kind: "reject_once" }];
      const target = edit?.[1] ?? "nothing";
      const answered = new Promise((resolve) => (answerToAsk = resolve));
      send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "sess-1", toolCall: { toolCallId: "t1", title: `Edit ${target}`, kind: "edit", locations: [{ path: target }] }, options } });
      const result = await answered;
      const picked = result?.outcome?.outcome === "selected" ? result.outcome.optionId : undefined;
      if (edit && picked === "yes") writeFileSync(target, "edited by the agent\n");
      const reply = picked === "yes" ? "edited" : picked === undefined ? "cancelled" : `refused with ${picked}`;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
      return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    }
    if (text.includes("ask-permission")) {
      send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "sess-1", toolCall: { toolCallId: "t1" }, options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] } });
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (text.includes("silent")) return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    const update = (t) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking, not an answer" } } } });
    console.log("a banner line that is not JSON");
    update(`[${model}] `);
    update(`you said: ${text}`);
    return send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
  const answer = answers[m.method];
  if (!answer) return send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no such method" } });
  try {
    send({ jsonrpc: "2.0", id: m.id, result: answer(m.params) });
  } catch (e) {
    send({ jsonrpc: "2.0", id: m.id, error: { code: e.code ?? -32603, message: e.message } });
  }
});
