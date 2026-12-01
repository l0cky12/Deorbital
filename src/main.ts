import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createBots } from "./bots/bots.ts";
import { createChat } from "./chat/chat.ts";
import { startBackups } from "./db/backup.ts";
import { openDb } from "./db/open.ts";
import { LOCAL_OWNER } from "./db/owner.ts";
import { createProviders } from "./providers/providers.ts";
import { createQueue } from "./queue/queue.ts";
import { createScheduler } from "./scheduler/scheduler.ts";
import { createToolbox } from "./tools/toolbox.ts";
import { loadMasterKey } from "./vault/crypto.ts";
import { createVault } from "./vault/vault.ts";
import { createApprovalsApi } from "./web/approvals.ts";
import { loadAssets } from "./web/assets.ts";
import { createSchedulesApi } from "./web/schedules.ts";
import { createWebServer } from "./web/server.ts";
import { createWakeApi, WAKE_SECRET_MIN_CHARS } from "./web/wake.ts";
import { createSettingsApi } from "./web/settings.ts";

// Configuration comes from the environment, read once here.
const env = process.env;
const dataDir = resolve(env.DEORBITAL_DATA_DIR ?? "data");
const host = env.HOST ?? "127.0.0.1";
const port = Number(env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be a number from 0 to 65535, got "${env.PORT}"`);

// Database backups: every DEORBITAL_BACKUP_HOURS (default 24, 0 turns them off), keeping the newest DEORBITAL_BACKUP_KEEP.
const backupHours = Number(env.DEORBITAL_BACKUP_HOURS ?? 24);
const backupKeep = Number(env.DEORBITAL_BACKUP_KEEP ?? 7);
if (!(backupHours >= 0 && backupHours <= 24 * 24)) throw new Error(`DEORBITAL_BACKUP_HOURS must be from 0 to 576, got "${env.DEORBITAL_BACKUP_HOURS}"`);
if (!Number.isInteger(backupKeep) || backupKeep < 1) throw new Error(`DEORBITAL_BACKUP_KEEP must be a whole number, 1 or more, got "${env.DEORBITAL_BACKUP_KEEP}"`);

// Wake-on-webhook is off until a secret is set. The callers sign every request with it.
const wakeSecret = env.DEORBITAL_WAKE_SECRET || undefined;
if (wakeSecret !== undefined && wakeSecret.length < WAKE_SECRET_MIN_CHARS) throw new Error(`DEORBITAL_WAKE_SECRET must be at least ${WAKE_SECRET_MIN_CHARS} characters`);

mkdirSync(dataDir, { recursive: true });
const db = openDb(join(dataDir, "app.db"));
const backups =
  backupHours === 0
    ? undefined
    : startBackups(db, {
        dir: join(dataDir, "backups"),
        everyMs: backupHours * 3_600_000,
        keep: backupKeep,
        onError: (err) => console.error(`Deorbital: database backup failed: ${err.message}`),
      });
const vault = createVault(db, loadMasterKey(join(dataDir, "vault.key")));
const providers = createProviders(db, vault, {
  claudeCommand: env.DEORBITAL_CLAUDE_COMMAND,
  codexCommand: env.DEORBITAL_CODEX_COMMAND,
  openRouter: env.DEORBITAL_OPENROUTER_URL ? { baseUrl: env.DEORBITAL_OPENROUTER_URL } : undefined,
});
const privateNetworks = env.DEORBITAL_ALLOW_PRIVATE_NETWORKS === "1";
const toolbox = createToolbox(db, {
  web: { searchEndpoint: env.DEORBITAL_SEARCH_URL, allowPrivateNetworks: privateNetworks },
  http: { allowPrivateNetworks: privateNetworks },
});
const bots = createBots(db, vault, { workspacesRoot: join(dataDir, "workspaces") });

const scheduler = createScheduler(db, createQueue(db), bots);

const chat = createChat(db, bots, providers, toolbox);

const server = createWebServer({
  owner: LOCAL_OWNER,
  bots,
  chat,
  settings: createSettingsApi({ vault, bots, providers }),
  schedules: createSchedulesApi({ scheduler }),
  approvals: createApprovalsApi({ db, bots }),
  wake: createWakeApi({ secret: wakeSecret, db, bots, chat }),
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
    backups?.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
    server.closeAllConnections();
  });
}
