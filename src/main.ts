import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createBots } from "./bots/bots.ts";
import { createChat } from "./chat/chat.ts";
import { openDb } from "./db/open.ts";
import { LOCAL_OWNER } from "./db/owner.ts";
import { createProviders } from "./providers/providers.ts";
import { createQueue } from "./queue/queue.ts";
import { createScheduler } from "./scheduler/scheduler.ts";
import { loadMasterKey } from "./vault/crypto.ts";
import { createVault } from "./vault/vault.ts";
import { loadAssets } from "./web/assets.ts";
import { createSchedulesApi } from "./web/schedules.ts";
import { createWebServer } from "./web/server.ts";
import { createSettingsApi } from "./web/settings.ts";

// Configuration comes from the environment, read once here.
const env = process.env;
const dataDir = resolve(env.DEORBITAL_DATA_DIR ?? "data");
const host = env.HOST ?? "127.0.0.1";
const port = Number(env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be a number from 0 to 65535, got "${env.PORT}"`);

mkdirSync(dataDir, { recursive: true });
const db = openDb(join(dataDir, "app.db"));
const vault = createVault(db, loadMasterKey(join(dataDir, "vault.key")));
const providers = createProviders(vault, {
  claudeCommand: env.DEORBITAL_CLAUDE_COMMAND,
  codexCommand: env.DEORBITAL_CODEX_COMMAND,
  openRouter: env.DEORBITAL_OPENROUTER_URL ? { baseUrl: env.DEORBITAL_OPENROUTER_URL } : undefined,
});
const bots = createBots(db, vault, { workspacesRoot: join(dataDir, "workspaces") });

const scheduler = createScheduler(db, createQueue(db), bots);

const server = createWebServer({
  owner: LOCAL_OWNER,
  bots,
  chat: createChat(db, bots, providers),
  settings: createSettingsApi({ vault, bots, providers }),
  schedules: createSchedulesApi({ scheduler }),
  assets: loadAssets(),
  allowedHosts: ["localhost", "127.0.0.1", "[::1]", ...(env.DEORBITAL_ALLOWED_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean) ?? [])],
});

// Starting also runs anything that came due while the process was down, once.
const stopScheduler = scheduler.start();

server.listen(port, host, () => {
  const { port: actual } = server.address() as { port: number };
  console.log(`Deorbital is running at http://${host}:${actual}  (data in ${dataDir})`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopScheduler();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    server.closeAllConnections();
  });
}
