import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { recordJobFailure } from "./alerts/alerts.ts";
import { createAuth, signInMode } from "./auth/auth.ts";
import { expireAllPending } from "./approvals/approvals.ts";
import { cancelAllPending } from "./approvals/questions.ts";
import { createBots } from "./bots/bots.ts";
import { createStarter } from "./bots/starter.ts";
import { DEFAULT_EXTENSIONS } from "./chat/attachments.ts";
import { createChat } from "./chat/chat.ts";
import { startBackups } from "./db/backup.ts";
import { openDb } from "./db/open.ts";
import { createDevices } from "./devices/devices.ts";
import { createLink } from "./devices/link.ts";
import { DEFAULT_SCREENSHOT_DAYS, startScreenshotSweep } from "./devices/screenshots.ts";
import { createComputerSecrets } from "./devices/secrets.ts";
import { LOCAL_OWNER } from "./db/owner.ts";
import { createMcpClients, findMcpClient, forgetMcpClient } from "./mcp/clients.ts";
import { loadMcpConfig, startMcp } from "./mcp/mcp.ts";
import { createMcpServers, restoreMcpServers } from "./mcp/servers.ts";
import { createSignIn } from "./mcp/signin.ts";
import { createTokenRefresh } from "./mcp/token-refresh.ts";
import { createTokenRequests } from "./mcp/token-request.ts";
import { createHandoffs } from "./handoff/handoff.ts";
import { createMemories } from "./memory/memory.ts";
import { createAboutMe } from "./profile/about-me.ts";
import { createModelPrefs } from "./providers/model-prefs.ts";
import { createProviders } from "./providers/providers.ts";
import { createQueue } from "./queue/queue.ts";
import { startWorker } from "./queue/worker.ts";
import { createSkills } from "./skills/skills.ts";
import { createSearch } from "./search/search.ts";
import { createScheduler } from "./scheduler/scheduler.ts";
import { createToolbox } from "./tools/toolbox.ts";
import { createTriggers } from "./triggers/triggers.ts";
import { createTransfer } from "./transfer/transfer.ts";
import { loadMasterKey } from "./vault/crypto.ts";
import { createCheck } from "./watches/check.ts";
import { createWatches } from "./watches/watches.ts";
import { createMcpTokens, tokenUrl } from "./vault/mcp-tokens.ts";
import { createVault } from "./vault/vault.ts";
import { createApprovalsApi } from "./web/approvals.ts";
import { createAuthApi, newSetupCode } from "./web/auth.ts";
import { createDevicesApi } from "./web/devices.ts";
import { createLinkApi } from "./web/link.ts";
import { loadAssets } from "./web/assets.ts";
import { createMemoriesApi } from "./web/memories.ts";
import { createSchedulesApi } from "./web/schedules.ts";
import { createWebServer } from "./web/server.ts";
import { createWakeApi, WAKE_SECRET_MIN_CHARS } from "./web/wake.ts";
import { createMcpServersApi } from "./web/mcp-servers.ts";
import { createMcpSignInApi } from "./web/mcp-sign-in.ts";
import { createModelsApi } from "./web/models.ts";
import { createSettingsApi } from "./web/settings.ts";
import { createUpdatesApi } from "./web/updates.ts";
import { fetchLatestRelease, RELEASES_URL } from "./updates/updates.ts";
import { createUsageApi } from "./web/usage.ts";
import { createTriggersApi } from "./web/triggers.ts";
import { createWatchesApi } from "./web/watches.ts";

// Configuration comes from the environment, read once here.
const env = process.env;
const dataDir = resolve(env.DEORBITAL_DATA_DIR ?? "data");
const host = env.HOST ?? "127.0.0.1";
const port = Number(env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be a number from 0 to 65535, got "${env.PORT}"`);
// The running version, and where Settings looks for a newer release (a test points this at a stub).
const appVersion = String(JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")).version);
const releasesUrl = env.DEORBITAL_RELEASES_URL || RELEASES_URL;

// Sign-in is on unless DEORBITAL_NO_SIGN_IN=1, which is refused unless HOST is loopback.
const mode = signInMode(env);

// Database backups: every DEORBITAL_BACKUP_HOURS (default 24, 0 turns them off), keeping the newest DEORBITAL_BACKUP_KEEP.
const backupHours = Number(env.DEORBITAL_BACKUP_HOURS ?? 24);
const backupKeep = Number(env.DEORBITAL_BACKUP_KEEP ?? 7);
if (!(backupHours >= 0 && backupHours <= 24 * 24)) throw new Error(`DEORBITAL_BACKUP_HOURS must be from 0 to 576, got "${env.DEORBITAL_BACKUP_HOURS}"`);
if (!Number.isInteger(backupKeep) || backupKeep < 1) throw new Error(`DEORBITAL_BACKUP_KEEP must be a whole number, 1 or more, got "${env.DEORBITAL_BACKUP_KEEP}"`);

// Wake-on-webhook is off until a secret is set. The callers sign every request with it.
const wakeSecret = env.DEORBITAL_WAKE_SECRET || undefined;
if (wakeSecret !== undefined && wakeSecret.length < WAKE_SECRET_MIN_CHARS) throw new Error(`DEORBITAL_WAKE_SECRET must be at least ${WAKE_SECRET_MIN_CHARS} characters`);

// Chat attachments: at most DEORBITAL_ATTACHMENT_MAX_FILES files per message (default 5), each at most
// DEORBITAL_ATTACHMENT_MAX_MB megabytes (default 5), of the types in DEORBITAL_ATTACHMENT_TYPES (extensions, comma separated).
const attachmentMaxFiles = Number(env.DEORBITAL_ATTACHMENT_MAX_FILES ?? 5);
const attachmentMaxMb = Number(env.DEORBITAL_ATTACHMENT_MAX_MB ?? 5);
if (!Number.isInteger(attachmentMaxFiles) || attachmentMaxFiles < 0) throw new Error(`DEORBITAL_ATTACHMENT_MAX_FILES must be a whole number, 0 or more, got "${env.DEORBITAL_ATTACHMENT_MAX_FILES}"`);
if (!(attachmentMaxMb > 0 && attachmentMaxMb <= 100)) throw new Error(`DEORBITAL_ATTACHMENT_MAX_MB must be above 0 and at most 100, got "${env.DEORBITAL_ATTACHMENT_MAX_MB}"`);
const attachmentTypes = env.DEORBITAL_ATTACHMENT_TYPES
  ? env.DEORBITAL_ATTACHMENT_TYPES.split(",").map((t) => `.${t.trim().replace(/^\./, "").toLowerCase()}`).filter((t) => t !== ".")
  : DEFAULT_EXTENSIONS;

const screenshotDays = Number(env.DEORBITAL_SCREENSHOT_DAYS ?? DEFAULT_SCREENSHOT_DAYS);
if (!Number.isInteger(screenshotDays) || screenshotDays < 1 || screenshotDays > 365) throw new Error(`DEORBITAL_SCREENSHOT_DAYS must be a whole number from 1 to 365, got "${env.DEORBITAL_SCREENSHOT_DAYS}"`);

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
cancelAllPending(db); // a question belongs to a run, and no run survives a restart
expireAllPending(db); // so does an approval request
const queue = createQueue(db, {
  onFinish: (job) => {
    if (job.status === "failed") recordJobFailure(db, { ownerId: job.ownerId, botId: job.botId, jobId: job.id, subjectId: String(job.id), message: job.error! });
  },
});
queue.cancelDelegated(); // a handed-over task belongs to a run that waits for it, and no run survives a restart
queue.recover(); // any other job left running was cut off, so it goes back to the front of its bot's line
const vaultKey = loadMasterKey(join(dataDir, "vault.key"));
const vault = createVault(db, vaultKey);
const providers = createProviders(db, vault, {
  claudeCommand: env.DEORBITAL_CLAUDE_COMMAND,
  codexCommand: env.DEORBITAL_CODEX_COMMAND,
  openRouter: env.DEORBITAL_OPENROUTER_URL ? { baseUrl: env.DEORBITAL_OPENROUTER_URL } : undefined,
});
const privateNetworks = env.DEORBITAL_ALLOW_PRIVATE_NETWORKS === "1";
const memories = createMemories(db);
const skills = createSkills(join(dataDir, "skills"));
// An owner's sign-in tokens for their remote MCP servers: sent only with requests for the server each was stored for, and
// renewed at that server's own token endpoint when they run out (#208).
const mcpTokens = createMcpTokens(db, vaultKey);
const mcpTokenRefresh = createTokenRefresh({ tokens: mcpTokens, findClient: (owner, resource) => findMcpClient(db, owner, resource), allowPrivateNetworks: privateNetworks });
// MCP servers listed in <data dir>/mcp.json start now, and stop with the app. A server that fails is logged and skipped.
const mcp = await startMcp(loadMcpConfig(join(dataDir, "mcp.json")), {
  allowPrivateNetworks: privateNetworks,
  signIn: createTokenRequests(mcpTokens, undefined, mcpTokenRefresh.refresh),
  onError: (server, message) => console.error(`Deorbital: MCP server "${server}": ${message}`),
});
// Servers owners added from Settings connect now too, with the same rule: one that is down is logged and the rest go on.
const mcpServers = createMcpServers(db);
await restoreMcpServers(mcpServers, mcp, (server, message) => console.error(`Deorbital: MCP server "${server}": ${message}`));
// Signing in to remote MCP servers from the owner's browser. The callback is at DEORBITAL_PUBLIC_URL when it is set (behind a proxy),
// else at the address the browser used to reach Deorbital.
const publicUrl = env.DEORBITAL_PUBLIC_URL ? new URL(env.DEORBITAL_PUBLIC_URL).origin : undefined;
const mcpSignIn = createSignIn({
  tokens: createMcpTokens(db, vaultKey),
  clientsFor: (redirectUri) => createMcpClients(db, { redirectUri, allowPrivateNetworks: privateNetworks }),
  allowPrivateNetworks: privateNetworks,
});
const mcpServersApi = createMcpServersApi({
  store: mcpServers,
  mcp,
  signOut: (owner, url) => {
    const hadTokens = mcpTokens.remove(owner, url);
    const hadClient = forgetMcpClient(db, owner, tokenUrl(url));
    return hadTokens || hadClient;
  },
});
const bots = createBots(db, vault, { workspacesRoot: join(dataDir, "workspaces") });
const handoffs = createHandoffs(db, {
  queue,
  bots,
  vault,
  providers,
  toolsFor: (owner, helper, signal) => toolbox.forBot(owner, helper, signal, { source: "handoff" }),
});
const devices = createDevices(db, { key: vaultKey });
const link = createLink(db, { devices });
const computerSecrets = createComputerSecrets(db, vaultKey);
const stopScreenshotSweep = startScreenshotSweep(db, {
  days: screenshotDays,
  onError: (err) => console.error(`Deorbital: deleting old screenshots failed: ${err.message}`),
});
const toolbox = createToolbox(db, {
  computer: { link, devices, key: vaultKey, secrets: computerSecrets },
  mcp,
  memories,
  skills,
  handoffs,
  web: { searchEndpoint: env.DEORBITAL_SEARCH_URL, allowPrivateNetworks: privateNetworks },
  http: { allowPrivateNetworks: privateNetworks },
});

const scheduler = createScheduler(db, queue, bots);
const triggers = createTriggers(db, { key: vaultKey, queue, bots });
const watches = createWatches(db, { queue, bots, check: createCheck({ allowPrivateNetworks: privateNetworks }) });

const chat = createChat(db, bots, providers, toolbox, {
  maxFiles: attachmentMaxFiles,
  maxBytes: Math.floor(attachmentMaxMb * 1024 * 1024),
  extensions: attachmentTypes,
});

// With no password yet, a code printed here is needed to set one, so whoever reaches the port first cannot claim the app.
const auth = createAuth(db, mode);
const setupCode = mode.required && !auth.hasPassword(LOCAL_OWNER) ? newSetupCode() : undefined;

const server = createWebServer({
  owner: LOCAL_OWNER,
  auth: createAuthApi({ auth, owner: LOCAL_OWNER, setupCode }),
  bots,
  chat,
  search: createSearch(db),
  settings: createSettingsApi({
    vault,
    bots,
    providers,
    skills,
    starter: createStarter({ db, bots, providers, onError: (message) => console.error(`Deorbital: could not set up the starter bot: ${message}`) }),
  }),
  models: createModelsApi({ vault, providers, prefs: createModelPrefs(db) }),
  mcpServers: mcpServersApi,
  updates: createUpdatesApi({
    current: appVersion,
    latest: () => fetchLatestRelease(releasesUrl),
    onError: (message) => console.error(`Deorbital: could not check for a new version: ${message}`),
  }),
  mcpSignIn: createMcpSignInApi({ signIn: mcpSignIn, publicUrl, onSignedIn: mcpServersApi.reconnect }),
  schedules: createSchedulesApi({ scheduler }),
  watches: createWatchesApi({ watches }),
  triggers: createTriggersApi({ triggers }),
  devices: createDevicesApi({ devices, link, secrets: computerSecrets }),
  link: createLinkApi({ db, devices, link }),
  approvals: createApprovalsApi({ db, bots, key: vaultKey }),
  usage: createUsageApi({ db, bots }),
  memories: createMemoriesApi({ memories, bots }),
  aboutMe: createAboutMe(db),
  transfer: createTransfer({ db, vault, bots, providers }),
  wake: createWakeApi({ secret: wakeSecret, db, bots, chat, queue }),
  assets: loadAssets(),
  allowedHosts: ["localhost", "127.0.0.1", "[::1]", ...(env.DEORBITAL_ALLOWED_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean) ?? [])],
});

// Starting also runs anything that came due while the process was down, once. Watches check their pages on the same footing.
const stopScheduler = scheduler.start();
const stopWatches = watches.start();
const stopWorker = startWorker({ db, queue, chat });

server.listen(port, host, () => {
  const { port: actual } = server.address() as { port: number };
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${actual}`;
  console.log(`Deorbital is running at ${url}  (data in ${dataDir})`);
  if (!mode.required) console.warn("Deorbital: sign-in is off (DEORBITAL_NO_SIGN_IN=1). Anyone who can reach this port acts as you.");
  // A wildcard bind listens everywhere, but the server only answers to its allowed host names, and 0.0.0.0 is not one.
  const wildcard = host === "0.0.0.0" || host === "::";
  if (setupCode !== undefined) console.log(`Open ${wildcard ? `http://127.0.0.1:${actual}` : url}/login and enter this setup code: ${setupCode}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopScheduler();
    stopWatches();
    stopWorker();
    stopScreenshotSweep();
    backups?.stop();
    const mcpClosed = Promise.resolve(mcp.close());
    server.close(() => {
      // A remote MCP server gets up to 2 seconds to hear that its session ended.
      void mcpClosed.finally(() => {
        db.close();
        process.exit(0);
      });
    });
    server.closeAllConnections();
  });
}
