// Times createSearch (src/search/search.ts) on a database of synthetic messages.
// Usage: npm run bench:search [-- --messages 50000 --runs 30]
// Reads only a throwaway database in the OS temp dir. Not part of `npm test`: the default build is 50,000 inserts.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBots } from "../src/bots/bots.ts";
import { openDb } from "../src/db/open.ts";
import { LOCAL_OWNER } from "../src/db/owner.ts";
import { MARK_END, MARK_START, createSearch, toMatchQuery } from "../src/search/search.ts";
import { loadMasterKey } from "../src/vault/crypto.ts";
import { createVault } from "../src/vault/vault.ts";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const MESSAGES = arg("messages", 50_000);
const RUNS = arg("runs", 30);
const PER_CONVERSATION = 20;

// A vocabulary with a few very common words and a long tail, so one query word matches about half the messages, one a
// few thousand, and one a single message.
let seed = 12345;
const rand = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const COMMON = ["the", "and", "you", "with", "that", "this", "have", "will", "from", "about"];
const TAIL = Array.from({ length: 5000 }, (_, i) => `w${(i * 7919).toString(36)}`);
const word = () => (rand() < 0.5 ? COMMON[Math.floor(rand() * COMMON.length)] : TAIL[Math.floor(rand() ** 3 * TAIL.length)]);
const sentence = (n) => Array.from({ length: n }, word).join(" ");

const tmp = mkdtempSync(join(tmpdir(), "deorbital-bench-search-"));
try {
  const db = openDb(join(tmp, "app.db"));
  const vault = createVault(db, loadMasterKey(join(tmp, "vault.key")));
  const bots = createBots(db, vault, { workspacesRoot: join(tmp, "workspaces") });
  const provider = vault.add(LOCAL_OWNER, { name: "claude", kind: "claude_cli" });
  const bot = bots.create(LOCAL_OWNER, { name: "Helper", instructions: "x", selection: { providerId: provider.id, model: "sonnet" }, tools: [] });

  const conversations = Math.ceil(MESSAGES / PER_CONVERSATION);
  const newConversation = db.prepare("INSERT INTO conversations (id, owner_id, bot_id) VALUES (?, ?, ?)");
  const newMessage = db.prepare("INSERT INTO messages (owner_id, conversation_id, role, content) VALUES (?, ?, ?, ?)");
  const t0 = performance.now();
  db.exec("BEGIN");
  for (let c = 0; c < conversations; c++) {
    const id = `bench-${c}`;
    newConversation.run(id, LOCAL_OWNER, bot.id);
    for (let m = 0; m < PER_CONVERSATION && c * PER_CONVERSATION + m < MESSAGES; m++) {
      let body = sentence(m % 2 ? 80 : 20);
      if (c === 7 && m === 3) body += " zebrafinch"; // one rare word, in one message
      newMessage.run(LOCAL_OWNER, id, m % 2 ? "assistant" : "user", body);
    }
  }
  db.exec("COMMIT");
  const indexed = db.prepare("SELECT count(*) AS n FROM message_search").get().n;
  const bytes = db.prepare("SELECT sum(length(content)) AS n FROM messages").get().n;
  console.log(`database: ${MESSAGES} messages in ${conversations} conversations, ${(bytes / 1e6).toFixed(1)} MB of text, ${indexed} indexed rows (built in ${Math.round(performance.now() - t0)} ms)`);

  const search = createSearch(db);
  const time = (fn) => {
    for (let i = 0; i < 3; i++) fn(); // warm the page cache and the statement
    const ms = [];
    for (let i = 0; i < RUNS; i++) {
      const s = performance.now();
      fn();
      ms.push(performance.now() - s);
    }
    ms.sort((a, b) => a - b);
    return { median: ms[Math.floor(ms.length / 2)], p95: ms[Math.floor(ms.length * 0.95)] };
  };
  const fmt = ({ median, p95 }) => `median ${median.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`;

  const QUERIES = [
    ["one word in nearly every message", "the"],
    ["two common words", "the and"],
    ["a long-tail word", TAIL[1500]],
    ["a rare word, one message", "zebrafinch"],
    ["a prefix while typing", "zebraf"],
    ["a word with no match", "qqqqqqqq"],
  ];
  console.log("\ncreateSearch().search, as the app calls it (LIMIT 300, snippet on every row):");
  for (const [label, text] of QUERIES) {
    const hits = search.search(LOCAL_OWNER, text);
    const matches = db.prepare("SELECT count(*) AS n FROM message_search WHERE message_search MATCH ?").get(toMatchQuery(text)).n;
    console.log(`  ${label} (${JSON.stringify(text)}): ${matches} matching messages, ${hits.length} conversations, ${fmt(time(() => search.search(LOCAL_OWNER, text)))}`);
  }

  // The same statement with the window and the snippet changed, to price MESSAGE_WINDOW and snippet().
  const variant = (limit, withSnippet) =>
    db.prepare(
      `SELECT s.rowid AS message_id, s.conversation_id, c.bot_id, m.role, m.created_at,
              ${withSnippet ? "snippet(message_search, 0, ?, ?, '…', 16)" : "? || ? || ''"} AS snippet
         FROM message_search s
         JOIN messages m ON m.id = s.rowid
         JOIN conversations c ON c.id = s.conversation_id AND c.owner_id = s.owner_id
        WHERE message_search MATCH ? AND s.owner_id = ?
        ORDER BY s.rank
        ${limit === null ? "" : "LIMIT ?"}`,
    );
  console.log("\nMESSAGE_WINDOW cost (median ms; 300 is the app's value; none = every match):");
  for (const [label, text] of QUERIES.slice(0, 3)) {
    const match = text.split(" ").map((w, i, a) => `"${w}"${i === a.length - 1 ? "*" : ""}`).join(" ");
    const cells = [];
    for (const limit of [20, 300, 3000, null]) {
      const stmt = variant(limit, true);
      const args = limit === null ? [MARK_START, MARK_END, match, LOCAL_OWNER] : [MARK_START, MARK_END, match, LOCAL_OWNER, limit];
      const rows = stmt.all(...args).length;
      cells.push(`${limit ?? "none"}: ${time(() => stmt.all(...args)).median.toFixed(2)} (${rows} rows)`);
    }
    console.log(`  ${label}: ${cells.join(" | ")}`);
    const bare = variant(300, false);
    console.log(`    LIMIT 300 without snippet(): ${time(() => bare.all(MARK_START, MARK_END, match, LOCAL_OWNER, 300)).median.toFixed(2)}`);
  }

  console.log("\nEXPLAIN QUERY PLAN for the app's statement:");
  const plan = db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT s.rowid AS message_id, s.conversation_id, c.bot_id, m.role, m.created_at,
              snippet(message_search, 0, ?, ?, '…', 16) AS snippet
         FROM message_search s
         JOIN messages m ON m.id = s.rowid
         JOIN conversations c ON c.id = s.conversation_id AND c.owner_id = s.owner_id
        WHERE message_search MATCH ? AND s.owner_id = ?
        ORDER BY s.rank
        LIMIT ?`,
    )
    .all(MARK_START, MARK_END, '"the"*', LOCAL_OWNER, 300);
  for (const row of plan) console.log(`  ${row.detail}`);

  const rebuild = performance.now();
  search.rebuild();
  console.log(`\nrebuild(): ${Math.round(performance.now() - rebuild)} ms`);
  db.close();
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
