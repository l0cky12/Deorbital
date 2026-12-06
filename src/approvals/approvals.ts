import type { DatabaseSync } from "node:sqlite";
import type { OwnerId } from "../db/owner.ts";

/**
 * Tool approvals. A bot's rule for a tool, or the tool's risk, decides whether a call runs, waits for a person
 * or is refused. Invariants, each checked after every step of random operation sequences against a plain model in
 * test/queue-approvals-model.test.ts ("the queue and approvals agree with a plain model"):
 *
 * 1. A run nobody watches (`asksForEveryTool(source)`) never gets `allow`: it asks before every tool, even when
 *    the rule is `allow`. A chat or schedule follows the bot's rules ("a run nobody watches asks before every tool").
 * 2. A `block` rule is never bypassed, by any source or status.
 * 3. A pending request times out `DEFAULT_APPROVAL_TTL_MS` (15 minutes) after it was made, unless the caller sets
 *    a `ttlMs`, and a late answer never overrides the timeout. A bad `ttlMs` is refused before anything is stored
 *    ("an invalid ttl is refused").
 * 4. `expireAllPending` expires only requests that are still pending, and returns how many.
 * 5. A request resolves once: after `approved`, `denied` or `timed_out` its status never changes, and a second
 *    answer returns false.
 * 6. A `shell` call never gets `allow`, whatever the rule or the source: it asks a person every time ("a shell call
 *    asks every time, whatever the rule says"). Only `block` changes that.
 *
 * test/restart-safety.test.ts kills the real app around a request and checks none is lost or applied twice.
 */
export const RULES = ["allow", "approval", "block"] as const;
export type Rule = (typeof RULES)[number];

/** The rule an ACP tool's own permission requests are filed under. They carry the `shell` risk, so only `block` changes anything. */
export const ACP_RULE = "acp";

/**
 * What a tool does to the world. A tool that declares none is uncategorized and treated as risky.
 * `shell` runs a command a model wrote. It is the highest level: an `allow` rule is ignored, so it asks every call.
 */
export type Risk = "local" | "internet" | "irreversible" | "shell";

export type ApprovalStatus = "pending" | "approved" | "denied" | "timed_out";

/** Used when a rule is missing, so a tool nobody categorized still stops for a person. */
const DEFAULT_RULE: Record<Risk, Rule> = {
  local: "allow",
  internet: "approval",
  irreversible: "approval",
  shell: "approval",
};

export const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;

/** Where a run came from. The code that starts a run names it, never anything in the prompt. */
export type RunSource = "chat" | "schedule" | "wake" | "watch" | "trigger" | "handoff";

/**
 * How each source's tool calls are approved. `bot_rules`: the bot's rules decide, as in a chat the owner
 * started. A schedule's prompt is the owner's own text. `ask_every_tool`: even an `allow` waits for the
 * owner, because somebody else wrote the message: an outside caller, a page a watch read, an event a trigger received, or another bot.
 */
const APPROVAL_BY_SOURCE: Record<RunSource, "bot_rules" | "ask_every_tool"> = {
  chat: "bot_rules",
  schedule: "bot_rules",
  wake: "ask_every_tool",
  watch: "ask_every_tool",
  trigger: "ask_every_tool",
  handoff: "ask_every_tool",
};

export const asksForEveryTool = (source: RunSource): boolean => APPROVAL_BY_SOURCE[source] === "ask_every_tool";

type Subject = { ownerId: OwnerId; botId: string; tool: string };

export type Verdict =
  | { outcome: "allow" }
  | { outcome: "block" }
  | { outcome: "pending"; approvalId: number; expiresAt: string };

export type Approval = Subject & {
  id: number;
  /** What the bot wants to do, in words the person answering will read. */
  summary: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  /** The run that asked follows the bot's tool rules, so an `allow` rule would stop the next ask. False for runs that ask before every tool, and for requests saved before this was recorded. */
  followsRules: boolean;
  /** What the card shows besides the summary, as the tool gave it, or null. */
  detail: unknown;
};

type Row = {
  id: number;
  owner_id: string;
  bot_id: string;
  tool: string;
  summary: string;
  status: ApprovalStatus;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  follows_rules: number;
  detail: string | null;
};

/** Set a bot's rule for one tool, replacing any earlier rule. */
export function setRule(db: DatabaseSync, s: Subject & { rule: Rule }): void {
  db.prepare(
    `INSERT INTO tool_rules (owner_id, bot_id, tool, rule) VALUES (?, ?, ?, ?)
     ON CONFLICT (owner_id, bot_id, tool) DO UPDATE SET rule = excluded.rule`,
  ).run(s.ownerId, s.botId, s.tool, s.rule);
}

/** Remove a bot's explicit rule for one tool, so the tool's default applies again. False if it had none. */
export function clearRule(db: DatabaseSync, s: Subject): boolean {
  const result = db
    .prepare("DELETE FROM tool_rules WHERE owner_id = ? AND bot_id = ? AND tool = ?")
    .run(s.ownerId, s.botId, s.tool);
  return result.changes === 1;
}

/** Every explicit rule a bot has, by tool. A tool absent from the result follows its default. */
export function listRules(db: DatabaseSync, q: { ownerId: OwnerId; botId: string }): Map<string, Rule> {
  const rows = db
    .prepare("SELECT tool, rule FROM tool_rules WHERE owner_id = ? AND bot_id = ?")
    .all(q.ownerId, q.botId) as { tool: string; rule: Rule }[];
  return new Map(rows.map((r) => [r.tool, r.rule]));
}

/**
 * Ask whether a bot may run a tool now. The tool layer calls this before every gated call.
 *
 * An explicit rule wins. Otherwise the default comes from `risk`, and no risk means approval.
 * `requireApproval` turns an `allow` into a request for a person, for a run whose source `asksForEveryTool`.
 * A `shell` risk does the same for every source, so no saved rule lets a command run unasked.
 * Neither loosens a `block`.
 * `pending` means the action must not run yet: wait for `getApproval` to say `approved`.
 */
export function checkTool(
  db: DatabaseSync,
  req: Subject & { risk?: Risk; summary: string; detail?: unknown; ttlMs?: number; now?: Date; requireApproval?: boolean },
): Verdict {
  const configured = explicitRule(db, req) ?? (req.risk ? DEFAULT_RULE[req.risk] : "approval");
  const rule = configured === "allow" && (req.requireApproval || req.risk === "shell") ? "approval" : configured;
  if (rule !== "approval") return { outcome: rule };

  const ttl = req.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  if (!Number.isFinite(ttl) || ttl <= 0) throw new RangeError(`ttlMs must be a positive number, got ${ttl}`);
  const now = req.now ?? new Date();
  const expiresAt = new Date(now.getTime() + ttl).toISOString();
  const result = db
    .prepare(
      "INSERT INTO approvals (owner_id, bot_id, tool, summary, created_at, expires_at, follows_rules, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(req.ownerId, req.botId, req.tool, req.summary, now.toISOString(), expiresAt, req.requireApproval ? 0 : 1, req.detail === undefined ? null : JSON.stringify(req.detail));
  return { outcome: "pending", approvalId: Number(result.lastInsertRowid), expiresAt };
}

/**
 * Record a person's answer. Returns true when this call decided the request, and false when the id is
 * unknown, already decided, or past its deadline. A late answer never overrides a timeout.
 */
export function resolveApproval(
  db: DatabaseSync,
  q: { ownerId: OwnerId; id: number; decision: "approved" | "denied"; now?: Date },
): boolean {
  const now = (q.now ?? new Date()).toISOString();
  expireDue(db, q.ownerId, now);
  const result = db
    .prepare(
      "UPDATE approvals SET status = ?, decided_at = ? WHERE owner_id = ? AND id = ? AND status = 'pending'",
    )
    .run(q.decision, now, q.ownerId, q.id);
  return result.changes === 1;
}

/** Read one request. A request whose deadline has passed reads as `timed_out`. Only `approved` may proceed. */
export function getApproval(
  db: DatabaseSync,
  q: { ownerId: OwnerId; id: number; now?: Date },
): Approval | undefined {
  expireDue(db, q.ownerId, (q.now ?? new Date()).toISOString());
  const row = db.prepare("SELECT * FROM approvals WHERE owner_id = ? AND id = ?").get(q.ownerId, q.id) as
    | Row
    | undefined;
  return row && toApproval(row);
}

/**
 * Close every pending request of every owner as `timed_out`. Call once at startup. A request belongs to the
 * run that waits for it, and no run survives a restart, so an answer would reach nobody. Returns how many.
 */
export function expireAllPending(db: DatabaseSync, now: Date = new Date()): number {
  const result = db.prepare("UPDATE approvals SET status = 'timed_out', decided_at = MIN(expires_at, ?) WHERE status = 'pending'").run(now.toISOString());
  return Number(result.changes);
}

/** Requests still waiting for an answer, oldest first. The queue shows these to the person. */
export function listPending(db: DatabaseSync, q: { ownerId: OwnerId; now?: Date }): Approval[] {
  expireDue(db, q.ownerId, (q.now ?? new Date()).toISOString());
  const rows = db
    .prepare("SELECT * FROM approvals WHERE owner_id = ? AND status = 'pending' ORDER BY id")
    .all(q.ownerId) as Row[];
  return rows.map(toApproval);
}

function explicitRule(db: DatabaseSync, s: Subject): Rule | undefined {
  const row = db
    .prepare("SELECT rule FROM tool_rules WHERE owner_id = ? AND bot_id = ? AND tool = ?")
    .get(s.ownerId, s.botId, s.tool) as { rule: Rule } | undefined;
  return row?.rule;
}

/** Deny every request whose deadline has passed. Rerunning it changes nothing. */
function expireDue(db: DatabaseSync, ownerId: OwnerId, now: string): void {
  db.prepare(
    `UPDATE approvals SET status = 'timed_out', decided_at = expires_at
     WHERE owner_id = ? AND status = 'pending' AND expires_at <= ?`,
  ).run(ownerId, now);
}

function toApproval(r: Row): Approval {
  return {
    id: r.id,
    ownerId: r.owner_id as OwnerId,
    botId: r.bot_id,
    tool: r.tool,
    summary: r.summary,
    status: r.status,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    decidedAt: r.decided_at,
    followsRules: r.follows_rules === 1,
    detail: r.detail === null ? null : JSON.parse(r.detail),
  };
}
