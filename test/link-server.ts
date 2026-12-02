import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAuth } from "../src/auth/auth.ts";
import { createBots } from "../src/bots/bots.ts";
import { createChat } from "../src/chat/chat.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { createDevices } from "../src/devices/devices.ts";
import { createLink } from "../src/devices/link.ts";
import { createMemories } from "../src/memory/memory.ts";
import { createAboutMe } from "../src/profile/about-me.ts";
import { createProviders } from "../src/providers/providers.ts";
import { createQueue } from "../src/queue/queue.ts";
import { createScheduler } from "../src/scheduler/scheduler.ts";
import { createSearch } from "../src/search/search.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";
import { createApprovalsApi } from "../src/web/approvals.ts";
import { loadAssets } from "../src/web/assets.ts";
import { createAuthApi } from "../src/web/auth.ts";
import { createDevicesApi } from "../src/web/devices.ts";
import { createLinkApi } from "../src/web/link.ts";
import { createMemoriesApi } from "../src/web/memories.ts";
import { createSchedulesApi } from "../src/web/schedules.ts";
import { createWebServer } from "../src/web/server.ts";
import { createSettingsApi } from "../src/web/settings.ts";
import { createUsageApi } from "../src/web/usage.ts";

const PASSWORD = "correct horse battery";

/**
 * The real web server with pairing and the signed link, on a fresh database and a free port, signed in as the owner.
 * For tests that drive it the way a laptop client does.
 */
export async function startLinkServer() {
  const tmp = mkdtempSync(join(tmpdir(), "deorbital-link-server-"));
  const db = openDb(join(tmp, "app.db"));
  const key = loadMasterKey(join(tmp, "vault.key"));
  const auth = createAuth(db, { required: true });
  const vault = createVault(db, key);
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const devices = createDevices(db, { key });
  const link = createLink(db, { devices });
  const server = createWebServer({
    owner: LOCAL_OWNER,
    auth: createAuthApi({ auth, owner: LOCAL_OWNER, setupCode: undefined }),
    bots,
    chat: createChat(db, bots, {
      run: () => {
        throw new Error("not used by these tests");
      },
    }),
    settings: createSettingsApi({ vault, bots, providers: createProviders(db, vault) }),
    schedules: createSchedulesApi({ scheduler: createScheduler(db, createQueue(db), bots) }),
    approvals: createApprovalsApi({ db, bots, key: Buffer.alloc(32) }),
    search: createSearch(db),
    usage: createUsageApi({ db, bots }),
    memories: createMemoriesApi({ memories: createMemories(db), bots }),
    aboutMe: createAboutMe(db),
    devices: createDevicesApi({ devices, link, secrets: { names: () => [], set() {}, remove: () => false } }),
    link: createLinkApi({ db, devices, link }),
    assets: loadAssets(),
    allowedHosts: ["127.0.0.1"],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await auth.setPassword(LOCAL_OWNER, PASSWORD);
  const signedIn = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;

  return {
    base,
    devices,
    link,
    /** A request as the signed-in owner. */
    owner: (method: string, path: string): Promise<Response> => fetch(base + path, { method, headers: { Cookie: cookie } }),
    /** A pairing code, made the way the Devices page makes one. */
    async pairingCode(): Promise<string> {
      const res = await fetch(base + "/api/devices/pairing-code", { method: "POST", headers: { Cookie: cookie } });
      assert.equal(res.status, 201);
      return ((await res.json()) as { code: string }).code;
    },
    /** Ends every open stream, the way a server that goes away does. */
    dropStreams(): void {
      server.closeAllConnections();
    },
    async stop(): Promise<void> {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

export type LinkServer = Awaited<ReturnType<typeof startLinkServer>>;
