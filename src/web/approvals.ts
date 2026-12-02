import { listActivity, OUTCOMES, type Decision, type Outcome } from "../activity/log.ts";
import { clearRule, getApproval, listPending, listRules, resolveApproval, RULES, setRule, type Approval, type Rule } from "../approvals/approvals.ts";
import { answerQuestion, listPendingQuestions, type Question } from "../approvals/questions.ts";
import type { BotId, Bots } from "../bots/bots.ts";
import { TOOLS } from "../bots/tools.ts";
import type { OwnerId } from "../db/owner.ts";
import { COMPUTER_TOOL } from "../devices/link.ts";
import { windowName, type WindowInfo } from "../devices/actions.ts";
import { getScreenshot, storedScreenshots, type StoredScreenshot } from "../devices/screenshots.ts";
import { inTransaction } from "../db/transaction.ts";
import { listNotifications, type Notification } from "../notifications/notifications.ts";
import { isRecord } from "../providers/types.ts";
import type { DatabaseSync } from "node:sqlite";
import { HttpError } from "./http.ts";

/** One line of a bot's permissions. `rule` is null when the person set none and the tool's default applies. */
export type RuleView = { tool: string; rule: Rule | null };

/**
 * One line of a bot's activity, as the page shows it. `asked` is the summary the person was shown for the call,
 * or null when the entry has none (a wake). An approval that nobody answered in time is recorded as denied.
 * `screenshotId` is the screen a computer action left behind, or null, also once it was deleted for its age. `window` is
 * the window a computer action reached or aimed at, in words, and `reason` why it was refused.
 */
export type ActivityView = { id: number; at: string; tool: string; asked: string | null } & (
  | { kind: "action"; outcome: Outcome | null; screenshotId: number | null; window: string | null; reason: string | null }
  | { kind: "approval"; decision: Decision; timedOut: boolean }
);

/** A page of activity, newest first. Pass `before` back to get the next one; it is null when there is no more. */
export type ActivityPage = { entries: ActivityView[]; before: number | null };

const ACTIVITY_LIMIT = { default: 50, max: 100 };

/** Reads `before`, `limit` and `kind` from the address. Anything else there is ignored. */
function activityQuery(params: URLSearchParams): { before?: number; limit: number; kind?: "action" | "approval" } {
  const whole = (name: string, min: number, max: number): number | undefined => {
    const raw = params.get(name);
    if (raw === null) return undefined;
    const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
    if (!(n >= min && n <= max)) throw new HttpError(400, `${name} must be a whole number from ${min} to ${max}`);
    return n;
  };
  const kind = params.get("kind");
  if (kind !== null && kind !== "action" && kind !== "approval") throw new HttpError(400, 'kind must be "action" or "approval"');
  return { before: whole("before", 1, Number.MAX_SAFE_INTEGER), limit: whole("limit", 1, ACTIVITY_LIMIT.max) ?? ACTIVITY_LIMIT.default, kind: kind ?? undefined };
}

/**
 * Whether an approval card may offer Always allow. `shared_rule`: every MCP tool shares the one rule `mcp`, so
 * allowing one would allow them all. `every_tool_run`: the run asks before every tool, so a saved rule would not
 * have spared this request. `every_action`: the computer tool asks before every action, whatever its rule.
 * The chat page only switches on this value.
 */
export type AlwaysAllow = "offered" | "shared_rule" | "every_tool_run" | "every_action";

function alwaysAllow(a: Approval): AlwaysAllow {
  if (a.tool === COMPUTER_TOOL) return "every_action";
  if (a.tool === "mcp") return "shared_rule";
  if (!a.followsRules) return "every_tool_run";
  return "offered";
}

const NOT_OFFERED: Record<Exclude<AlwaysAllow, "offered">, string> = {
  shared_rule: "All MCP tools share one rule. Change it in Settings.",
  every_tool_run: "This run asks before every tool, so a saved rule would not change that. Approve or deny this request instead.",
  every_action: "Every action on a laptop asks you first, whatever the rule says. Approve or deny this request instead.",
};

export type ApprovalsDeps = {
  db: DatabaseSync;
  bots: Pick<Bots, "get">;
  /** The vault key, which unseals screenshots. */
  key: Buffer;
};

function windowOf(v: unknown): string | null {
  if (!isRecord(v) || typeof v.title !== "string" || typeof v.class !== "string" || typeof v.program !== "string") return null;
  return windowName(v as WindowInfo);
}

/**
 * The calls behind the approval prompt, the bot's questions, the notification list, the activity log and the tool-permission settings. Every call takes the owner and
 * only ever touches that owner's records, the same as the settings API.
 */
export function createApprovalsApi({ db, bots, key }: ApprovalsDeps) {
  function ownedBot(owner: OwnerId, id: BotId): void {
    if (!bots.get(owner, id)) throw new HttpError(404, "no such bot");
  }
  /** Why `resolveApproval` decided nothing: the request is not this owner's, or it was already settled. */
  function refuseAnswer(owner: OwnerId, id: number): never {
    const current = getApproval(db, { ownerId: owner, id });
    if (!current) throw new HttpError(404, "no such approval request");
    throw new HttpError(409, current.status === "timed_out" ? "this request expired before anyone answered it" : `this request was already ${current.status}`);
  }
  /** Approve the request and save an allow rule for its bot and tool, both or neither. */
  function approveAndAllow(owner: OwnerId, id: number): Approval {
    const a = getApproval(db, { ownerId: owner, id });
    if (!a) throw new HttpError(404, "no such approval request");
    ownedBot(owner, a.botId as BotId);
    knownTool(a.tool);
    const offer = alwaysAllow(a);
    if (offer !== "offered") throw new HttpError(409, NOT_OFFERED[offer]);
    if (listRules(db, { ownerId: owner, botId: a.botId }).get(a.tool) === "block") {
      throw new HttpError(409, "This tool is blocked in Settings, so nothing was approved or saved.");
    }
    if (!resolveApproval(db, { ownerId: owner, id, decision: "approved" })) refuseAnswer(owner, id);
    setRule(db, { ownerId: owner, botId: a.botId, tool: a.tool, rule: "allow" });
    return getApproval(db, { ownerId: owner, id })!;
  }
  function knownTool(tool: string): string {
    if (!(TOOLS as readonly string[]).includes(tool)) throw new HttpError(404, `no such tool "${tool}"`);
    return tool;
  }

  return {
    /** Requests from this bot still waiting for an answer, oldest first. */
    pending(owner: OwnerId, botId: BotId): (Approval & { alwaysAllow: AlwaysAllow })[] {
      ownedBot(owner, botId);
      return listPending(db, { ownerId: owner })
        .filter((a) => a.botId === botId)
        .map((a) => ({ ...a, alwaysAllow: alwaysAllow(a) }));
    },

    /**
     * Records the person's answer. A request that is already decided or past its deadline cannot be answered again.
     * `always_allow` also saves an allow rule for the bot and tool, in one transaction with the approval.
     */
    answer(owner: OwnerId, id: number, body: unknown): Approval {
      const decision = isRecord(body) ? body.decision : undefined;
      if (decision === "always_allow") {
        try {
          return inTransaction(db, () => approveAndAllow(owner, id));
        } catch (err) {
          if (err instanceof HttpError) throw err;
          console.error("always allow: could not save the rule", err);
          throw new HttpError(500, "Could not save the rule, so the request was not approved. Nothing changed.");
        }
      }
      if (decision !== "approved" && decision !== "denied") throw new HttpError(400, 'decision must be "approved", "denied" or "always_allow"');
      if (!resolveApproval(db, { ownerId: owner, id, decision })) refuseAnswer(owner, id);
      return getApproval(db, { ownerId: owner, id })!;
    },

    /** Questions from this bot still waiting for an answer, oldest first. */
    questions(owner: OwnerId, botId: BotId): Question[] {
      ownedBot(owner, botId);
      return listPendingQuestions(db, { ownerId: owner }).filter((q) => q.botId === botId);
    },

    /** Records the person's pick. It applies only while the bot is still waiting and the pick is one of its options. */
    answerQuestion(owner: OwnerId, id: number, body: unknown): { id: number; answer: string } {
      if (!isRecord(body) || typeof body.answer !== "string") throw new HttpError(400, "answer must be one of the question's options");
      const result = answerQuestion(db, { ownerId: owner, id, answer: body.answer });
      if (!result.ok) {
        if (result.reason === "not_found") throw new HttpError(404, "no such question");
        if (result.reason === "not_an_option") throw new HttpError(400, "answer must be one of the question's options");
        throw new HttpError(409, result.status === "answered" ? "this question was already answered" : "the bot is no longer waiting for this answer");
      }
      return { id, answer: body.answer };
    },

    /** What needs the person now, and the latest finished jobs, newest first. */
    notifications(owner: OwnerId): Notification[] {
      return listNotifications(db, { ownerId: owner });
    },

    /** What the bot did and what the person decided, newest first, one page at a time. */
    activity(owner: OwnerId, botId: BotId, params: URLSearchParams): ActivityPage {
      ownedBot(owner, botId);
      const q = activityQuery(params);
      const found = listActivity(db, { ownerId: owner, botId, kind: q.kind, before: q.before, limit: q.limit + 1 });
      const details = found.slice(0, q.limit).map((e) => (isRecord(e.detail) ? e.detail : {}));
      const kept = storedScreenshots(db, owner, details.flatMap((d) => (typeof d.screenshotId === "number" ? [d.screenshotId] : [])));
      const entries = found.slice(0, q.limit).map((e, i): ActivityView => {
        const detail = details[i]!;
        const base = { id: e.id, at: e.createdAt, tool: e.action, asked: typeof detail.summary === "string" ? detail.summary : null };
        if (e.kind === "approval") return { ...base, kind: "approval", decision: e.decision, timedOut: detail.status === "timed_out" };
        const screenshotId = typeof detail.screenshotId === "number" && kept.has(detail.screenshotId) ? detail.screenshotId : null;
        return {
          ...base,
          kind: "action",
          outcome: OUTCOMES.find((o) => o === detail.outcome) ?? null,
          screenshotId,
          window: windowOf(detail.target),
          reason: typeof detail.reason === "string" ? detail.reason : null,
        };
      });
      return { entries, before: found.length > q.limit ? entries.at(-1)!.id : null };
    },

    /** A screenshot a laptop sent after one of the owner's bots acted on it, for the approval card and the activity log. */
    screenshot(owner: OwnerId, id: number): StoredScreenshot {
      const shot = getScreenshot(db, key, owner, id);
      if (!shot) throw new HttpError(404, "no such screenshot: Deorbital deletes screenshots after a few days");
      return shot;
    },

    /** Every tool the bot could be given, with the person's rule for it or null for the default. */
    rules(owner: OwnerId, botId: BotId): RuleView[] {
      ownedBot(owner, botId);
      const explicit = listRules(db, { ownerId: owner, botId });
      return TOOLS.map((tool) => ({ tool, rule: explicit.get(tool) ?? null }));
    },

    setRule(owner: OwnerId, botId: BotId, tool: string, body: unknown): RuleView {
      ownedBot(owner, botId);
      knownTool(tool);
      const rule = isRecord(body) ? RULES.find((r) => r === body.rule) : undefined;
      if (!rule) throw new HttpError(400, `rule must be one of ${RULES.join(", ")}`);
      setRule(db, { ownerId: owner, botId, tool, rule });
      return { tool, rule };
    },

    /** Puts the tool back on its default. Clearing a rule that was never set is not an error. */
    clearRule(owner: OwnerId, botId: BotId, tool: string): RuleView {
      ownedBot(owner, botId);
      knownTool(tool);
      clearRule(db, { ownerId: owner, botId, tool });
      return { tool, rule: null };
    },
  };
}

export type ApprovalsApi = ReturnType<typeof createApprovalsApi>;
