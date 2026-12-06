import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { userInfo } from "node:os";
import { recordJobFailure } from "./alerts/alerts.ts";
import { createAuth, signInMode } from "./auth/auth.ts";
import { expireAllPending } from "./approvals/approvals.ts";
import { cancelAllPending } from "./approvals/questions.ts";
import { createBots } from "./bots/bots.ts";
import { createStarter } from "./bots/starter.ts";
import { createChat } from "./chat/chat.ts";
import { backupNow, startBackups } from "./db/backup.ts";
import { openDb } from "./db/open.ts";
import { LOCAL_OWNER } from "./db/owner.ts";
import { createMcpClients, findMcpClient, forgetMcpClient, googleClientFromEnv } from "./mcp/clients.ts";
import { createLoopbackListener } from "./mcp/loopback.ts";
import { loadMcpConfig, startMcp } from "./mcp/mcp.ts";
import { createMcpServers, restoreMcpServers } from "./mcp/servers.ts";
import { createSignIn } from "./mcp/signin.ts";
import { createTokenRefresh } from "./mcp/token-refresh.ts";
import { createTokenRequests } from "./mcp/token-request.ts";
import { createHandoffs, DEFAULT_LIMITS } from "./handoff/handoff.ts";
import { createImprove } from "./improve/improve.ts";
import { createMemories } from "./memory/memory.ts";
import { createModelPrefs } from "./providers/model-prefs.ts";
import { createProviders } from "./providers/providers.ts";
import { createQueue } from "./queue/queue.ts";
import { startWorker } from "./queue/worker.ts";
import { createSkills } from "./skills/skills.ts";
import { createSearch } from "./search/search.ts";
import { createScheduler } from "./scheduler/scheduler.ts";
import { openBrowser } from "./tools/browser.ts";
import { createToolbox } from "./tools/toolbox.ts";
import { startShell } from "./tools/run-command.ts";
import { createTriggers } from "./triggers/triggers.ts";
import { createTransfer } from "./transfer/transfer.ts";
import { loadMasterKey } from "./vault/crypto.ts";
import { createCheck } from "./watches/check.ts";
import { createWatches } from "./watches/watches.ts";
import { createMcpTokens, tokenUrl } from "./vault/mcp-tokens.ts";
import { createVault } from "./vault/vault.ts";
import { createApprovalsApi } from "./web/approvals.ts";
import { createAuthApi, newSetupCode } from "./web/auth.ts";
import { loadAssets } from "./web/assets.ts";
import { createImproveApi } from "./web/improve.ts";
import { createMemoriesApi } from "./web/memories.ts";
import { createSchedulesApi } from "./web/schedules.ts";
import { createWebServer } from "./web/server.ts";
import { createWakeApi, WAKE_SECRET_MIN_CHARS } from "./web/wake.ts";
import { createMcpServersApi } from "./web/mcp-servers.ts";
import { createMcpSignInApi } from "./web/mcp-sign-in.ts";
import { createModelsApi } from "./web/models.ts";
import { createPictureAiApi } from "./web/picture-ai.ts";
import { createRegistry } from "./providers/acp-registry.ts";
import { createSettingsApi } from "./web/settings.ts";
import { createUpdatesApi } from "./web/updates.ts";
import { createSpeechApi } from "./web/speech.ts";
import { createSpeechStore } from "./speech/store.ts";
import { createSpeechPrefs } from "./speech/prefs.ts";
import { createTranscriber } from "./speech/transcribe.ts";
import { about, findService, readInstall } from "./web/about.ts";
import { startUpdate } from "./updates/apply.ts";
import { confirmUpdate, settleInterrupted } from "./updates/confirm.ts";
import { readJournal } from "./updates/journal.ts";
import { answers } from "./updates/probe.ts";
import { fetchLatestRelease, RELEASES_URL } from "./updates/updates.ts";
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
const appRoot = resolve(import.meta.dirname, "..");

// Sign-in is on unless DEORBITAL_NO_SIGN_IN=1, which is refused unless HOST is loopback.
const mode = signInMode(env);

// The update button stops this process and relies on systemd to start the new version. systemd sets INVOCATION_ID for its services,
// but cannot say whether the unit restarts after a clean exit, so the unit says so with DEORBITAL_SYSTEMD_RESTART=1.
const updateBlocked = !mode.required
  ? "updating needs sign-in, and sign-in is off (DEORBITAL_NO_SIGN_IN=1)"
  : !env.INVOCATION_ID
    ? "this server is not running under systemd, so nothing would start it again after an update. Update by hand: git pull, npm ci, then restart it"
    : env.DEORBITAL_SYSTEMD_RESTART !== "1"
      ? "this service is not marked as restarting after an update. Give its systemd unit Restart=always and Environment=DEORBITAL_SYSTEMD_RESTART=1"
      : undefined;

// Database backups: every DEORBITAL_BACKUP_HOURS (default 24, 0 turns them off), keeping the newest DEORBITAL_BACKUP_KEEP.
const backupHours = Number(env.DEORBITAL_BACKUP_HOURS ?? 24);
const backupKeep = Number(env.DEORBITAL_BACKUP_KEEP ?? 7);
if (!(backupHours >= 0 && backupHours <= 24 * 24)) throw new Error(`DEORBITAL_BACKUP_HOURS must be from 0 to 576, got "${env.DEORBITAL_BACKUP_HOURS}"`);
if (!Number.isInteger(backupKeep) || backupKeep < 1) throw new Error(`DEORBITAL_BACKUP_KEEP must be a whole number, 1 or more, got "${env.DEORBITAL_BACKUP_KEEP}"`);

// Wake-on-webhook is off until a secret is set. The callers sign every request with it.
const wakeSecret = env.DEORBITAL_WAKE_SECRET || undefined;
if (wakeSecret !== undefined && wakeSecret.length < WAKE_SECRET_MIN_CHARS) throw new Error(`DEORBITAL_WAKE_SECRET must be at least ${WAKE_SECRET_MIN_CHARS} characters`);

// Chat attachments: at most DEORBITAL_ATTACHMENT_MAX_FILES files per message (default 5), each at most
// DEORBITAL_ATTACHMENT_MAX_MB megabytes (default 100), of any type.
const attachmentMaxFiles = Number(env.DEORBITAL_ATTACHMENT_MAX_FILES ?? 5);
const attachmentMaxMb = Number(env.DEORBITAL_ATTACHMENT_MAX_MB ?? 100);
if (!Number.isInteger(attachmentMaxFiles) || attachmentMaxFiles < 0) throw new Error(`DEORBITAL_ATTACHMENT_MAX_FILES must be a whole number, 0 or more, got "${env.DEORBITAL_ATTACHMENT_MAX_FILES}"`);
if (!(attachmentMaxMb > 0 && attachmentMaxMb <= 100)) throw new Error(`DEORBITAL_ATTACHMENT_MAX_MB must be above 0 and at most 100, got "${env.DEORBITAL_ATTACHMENT_MAX_MB}"`);

// Helpers: how deep a chain of bots may go, how many tasks one bot may have out at once, and what the helpers of one lead turn may spend.
const handoffLimits = {
  maxDepth: Number(env.DEORBITAL_DELEGATE_MAX_DEPTH ?? DEFAULT_LIMITS.maxDepth),
  maxParallel: Number(env.DEORBITAL_DELEGATE_MAX_PARALLEL ?? DEFAULT_LIMITS.maxParallel),
  budgetUsd: Number(env.DEORBITAL_DELEGATE_BUDGET_USD ?? DEFAULT_LIMITS.budgetUsd),
  budgetTokens: Number(env.DEORBITAL_DELEGATE_BUDGET_TOKENS ?? DEFAULT_LIMITS.budgetTokens),
};
if (!Number.isInteger(handoffLimits.maxDepth) || handoffLimits.maxDepth < 1) throw new Error(`DEORBITAL_DELEGATE_MAX_DEPTH must be a whole number, 1 or more, got "${env.DEORBITAL_DELEGATE_MAX_DEPTH}"`);
if (!Number.isInteger(handoffLimits.maxParallel) || handoffLimits.maxParallel < 1) throw new Error(`DEORBITAL_DELEGATE_MAX_PARALLEL must be a whole number, 1 or more, got "${env.DEORBITAL_DELEGATE_MAX_PARALLEL}"`);
if (!(handoffLimits.budgetUsd > 0)) throw new Error(`DEORBITAL_DELEGATE_BUDGET_USD must be above 0, got "${env.DEORBITAL_DELEGATE_BUDGET_USD}"`);
if (!(handoffLimits.budgetTokens > 0)) throw new Error(`DEORBITAL_DELEGATE_BUDGET_TOKENS must be above 0, got "${env.DEORBITAL_DELEGATE_BUDGET_TOKENS}"`);

mkdirSync(dataDir, { recursive: true });
settleInterrupted(dataDir); // an update the last process died in the middle of is over, and Settings should say so
// If an update restarted this process, the update is done once this server answers on the version it installed. The wait starts now,
// not when the server listens, so a start that hangs before it listens is rolled back too.
let listening: { address: string; port: number } | undefined;
void confirmUpdate({
  dataDir,
  root: appRoot,
  appVersion,
  probe: () => (listening ? answers(listening.address, listening.port) : Promise.resolve(false)),
  restart: () => process.kill(process.pid, "SIGTERM"),
}).catch((err) => console.error(`Deorbital: could not confirm the update: ${err instanceof Error ? err.message : String(err)}`));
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
const vaultKey = loadMasterKey(join(dataDir, "vault.key"));
const vault = createVault(db, vaultKey);
const openRouterOptions = env.DEORBITAL_OPENROUTER_URL ? { baseUrl: env.DEORBITAL_OPENROUTER_URL } : undefined;
const providers = createProviders(db, vault, {
  claudeCommand: env.DEORBITAL_CLAUDE_COMMAND,
  codexCommand: env.DEORBITAL_CODEX_COMMAND,
  openRouter: openRouterOptions,
  keyCheck: { anthropicBaseUrl: env.DEORBITAL_ANTHROPIC_URL, openaiBaseUrl: env.DEORBITAL_OPENAI_URL },
});
const privateNetworks = env.DEORBITAL_ALLOW_PRIVATE_NETWORKS === "1";
const memories = createMemories(db);
const skills = createSkills(join(dataDir, "skills"));
// An owner's sign-in tokens for their remote MCP servers: sent only with requests for the server each was stored for, and
// renewed at that server's own token endpoint when they run out (#208).
const mcpTokens = createMcpTokens(db, vaultKey);
// Deorbital's own Google client (type Desktop app), when the operator set it: an owner then signs in to Google Calendar with no client of their own (#411).
const googleClient = googleClientFromEnv(env);
const mcpTokenRefresh = createTokenRefresh({ tokens: mcpTokens, findClient: (owner, resource) => findMcpClient(db, owner, resource, vaultKey), shipped: googleClient, allowPrivateNetworks: privateNetworks });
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
  clientsFor: (redirectUri) => createMcpClients(db, { redirectUri, allowPrivateNetworks: privateNetworks, key: vaultKey, shipped: googleClient }),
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
  signedIn: (owner, url) => mcpTokens.has(owner, url),
});
const workspacesRoot = join(dataDir, "workspaces");
const bots = createBots(db, vault, { workspacesRoot, picturesRoot: join(dataDir, "bot-pictures") });
const handoffs = createHandoffs(db, {
  queue,
  bots,
  vault,
  providers,
  toolsFor: (owner, helper, signal, delegation) => toolbox.forBot(owner, helper, signal, { source: "handoff", delegation }),
  limits: handoffLimits,
});
handoffs.interrupted(); // a helper run lives in the process that started it, so a restart fails what it cut off, and tells whoever asked
queue.recover(); // any other job left running was cut off, so it goes back to the front of its bot's line
// `run_command` is offered only if bubblewrap can start a sandbox here. If it cannot, bots simply do not get the tool.
const shell = await startShell({ workspacesRoot });
if (!shell) console.error("Deorbital: bubblewrap (bwrap) is missing or cannot start here, so bots are not offered run_command");
// The browser tool needs Playwright and its Chromium, which are optional: without them `browser` is undefined and no bot is offered the tool.
const browser = await openBrowser({ profilesRoot: join(dataDir, "browser-profiles"), allowPrivateNetworks: privateNetworks });
const toolbox = createToolbox(db, {
  shell,
  mcp,
  browser,
  memories,
  skills,
  handoffs,
  web: { searchEndpoint: env.DEORBITAL_SEARCH_URL, allowPrivateNetworks: privateNetworks },
  http: { allowPrivateNetworks: privateNetworks },
});

const scheduler = createScheduler(db, queue, bots);
const triggers = createTriggers(db, { key: vaultKey, queue, bots });
const watches = createWatches(db, { queue, bots, check: createCheck({ allowPrivateNetworks: privateNetworks }) });

const chat = createChat(
  db,
  bots,
  providers,
  toolbox,
  { maxFiles: attachmentMaxFiles, maxBytes: Math.floor(attachmentMaxMb * 1024 * 1024) },
  memories,
);

// With no password yet, a code printed here is needed to set one, so whoever reaches the port first cannot claim the app.
const auth = createAuth(db, mode);
const setupCode = mode.required && !auth.hasPassword(LOCAL_OWNER) ? newSetupCode() : undefined;

/** The user this process runs as. A uid with no passwd entry, as in some containers, has no name to look up. */
const serverUser = () => {
  try {
    return userInfo().username;
  } catch {
    return env.USER || String(process.getuid?.() ?? "");
  }
};
// Settings > About builds the uninstall command from these. The service is looked up once: it does not change while this process runs.
const service = findService(env, appRoot);

const updates = createUpdatesApi({
  current: appVersion,
  latest: () => fetchLatestRelease(releasesUrl),
  onError: (message) => console.error(`Deorbital: ${message}`),
  start: (tag) => startUpdate({ root: appRoot, dataDir, tag, fromVersion: appVersion, restart: () => process.kill(process.pid, "SIGTERM"), snapshotDb: () => backupNow(db, join(dataDir, "backups"), { keep: backupKeep }) }),
  progress: () => readJournal(dataDir),
  blocked: updateBlocked,
});

const speechStore = createSpeechStore({ root: join(dataDir, "speech") });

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
    registry: createRegistry(env.DEORBITAL_ACP_REGISTRY_URL ? { url: env.DEORBITAL_ACP_REGISTRY_URL } : {}),
    starter: createStarter({ db, bots, providers, onError: (message) => console.error(`Deorbital: could not set up the starter bot: ${message}`) }),
  }),
  models: createModelsApi({ vault, providers, prefs: createModelPrefs(db) }),
  pictureAi: createPictureAiApi({ vault, openRouter: openRouterOptions }),
  mcpServers: mcpServersApi,
  updates,
  speech: createSpeechApi({ store: speechStore, prefs: createSpeechPrefs(db), transcriber: createTranscriber({ tmp: join(dataDir, "speech", "tmp"), engine: speechStore.engine }) }),
  about: () => about(appVersion, readInstall({ root: appRoot, dataDir, user: serverUser(), service, env })),
  mcpSignIn: createMcpSignInApi({ signIn: mcpSignIn, loopback: createLoopbackListener(), publicUrl, onSignedIn: mcpServersApi.reconnect }),
  schedules: createSchedulesApi({ scheduler }),
  skills,
  watches: createWatchesApi({ watches }),
  triggers: createTriggersApi({ triggers }),
  approvals: createApprovalsApi({ db, bots, memories }),
  memories: createMemoriesApi({ memories, bots }),
  improve: createImproveApi({ improve: createImprove(db, { bots, memories, queue, vault, providers }) }),
  transfer: createTransfer({ db, vault, bots, providers }),
  wake: createWakeApi({ secret: wakeSecret, db, bots, chat, queue }),
  assets: loadAssets(),
  allowedHosts: ["localhost", "127.0.0.1", "[::1]", ...(env.DEORBITAL_ALLOWED_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean) ?? [])],
});

// Starting also runs anything that came due while the process was down, once. Watches check their pages on the same footing.
const stopScheduler = scheduler.start();
const stopWatches = watches.start();
const stopWorker = startWorker({ db, queue, chat });
const stopUpdateChecks = updates.schedule();

server.listen(port, host, () => {
  const { port: actual } = server.address() as { port: number };
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${actual}`;
  console.log(`Deorbital is running at ${url}  (data in ${dataDir})`);
  if (!mode.required) console.warn("Deorbital: sign-in is off (DEORBITAL_NO_SIGN_IN=1). Anyone who can reach this port acts as you.");
  // A wildcard bind listens everywhere, but the server only answers to its allowed host names, and 0.0.0.0 is not one.
  const wildcard = host === "0.0.0.0" || host === "::";
  if (setupCode !== undefined) console.log(`Open ${wildcard ? `http://127.0.0.1:${actual}` : url}/login and enter this setup code: ${setupCode}`);
  listening = { address: wildcard ? (host === "::" ? "[::1]" : "127.0.0.1") : host, port: actual };
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    speechStore.saveProgress();
    stopScheduler();
    stopWatches();
    stopWorker();
    stopUpdateChecks();
    backups?.stop();
    const mcpClosed = Promise.all([mcp.close(), browser?.close()]);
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
