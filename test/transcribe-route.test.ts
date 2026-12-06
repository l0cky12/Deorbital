import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createSpeechPrefs } from "../src/speech/prefs.ts";
import { createWebServer, type WebDeps } from "../src/web/server.ts";
import { createSpeechApi, type SpeechDeps } from "../src/web/speech.ts";
import { noSignIn } from "./fixtures/no-sign-in.ts";

// The route itself: POST /api/transcribe hands the body to the transcriber with the model in use and answers its words.
// test/transcribe.test.ts covers the transcriber's rules with a stand-in for sherpa-onnx.

let tmp: string;
const closers: (() => Promise<unknown> | unknown)[] = [];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "deorbital-transcribe-route-"));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  rmSync(tmp, { recursive: true, force: true });
});

test("POST /api/transcribe answers the words the transcriber wrote out with the model in use", async () => {
  const db = openDb(join(tmp, "app.db"));
  closers.push(() => db.close());
  const prefs = createSpeechPrefs(db);
  prefs.setModel(LOCAL_OWNER, "moonshine-tiny");
  const store = { supported: true, list: () => [], isReady: (id: string) => id === "moonshine-tiny", download: () => null, cancel: () => null, remove: () => null, diskBytes: () => 0 } as unknown as SpeechDeps["store"];
  const asked: { id: string; bytes: number; declared: number }[] = [];
  const transcriber = {
    async transcribe(id: string, body: AsyncIterable<Uint8Array>, declared: number) {
      let bytes = 0;
      for await (const chunk of body) bytes += chunk.length;
      asked.push({ id, bytes, declared });
      return "hello there";
    },
  };
  const speech = createSpeechApi({ store, prefs, transcriber } as SpeechDeps);
  const server: Server = createWebServer({ owner: LOCAL_OWNER, assets: {}, allowedHosts: ["127.0.0.1"], auth: noSignIn(db), speech, settings: {} } as unknown as WebDeps);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));

  const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/transcribe`, { method: "POST", body: new Blob([new Uint8Array(100)]) });
  assert.deepEqual({ status: res.status, body: await res.json() }, { status: 200, body: { text: "hello there" } });
  assert.deepEqual(asked, [{ id: "moonshine-tiny", bytes: 100, declared: 100 }]);
});
