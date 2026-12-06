import { listActivity, OUTCOMES, type Decision, type Outcome } from "../activity/log.ts";
import { MAX_REASON_CHARS, saveLesson } from "../approvals/lesson.ts";
import { clearRule, getApproval, listPending, listRules, resolveApproval, RULES, setRule, type Approval, type Rule } from "../approvals/approvals.ts";
import { answerQuestion, getQuestion, listPendingQuestions, type Question } from "../approvals/questions.ts";
import type { BotId, Bots } from "../bots/bots.ts";
import { RULE_TOOLS } from "../bots/tools.ts";
import { SETUP_OPTIONS } from "../chat/setup.ts";
import { inTransaction } from "../db/transaction.ts";
import type { OwnerId } from "../db/owner.ts";
import { createMemories, type Memories } from "../memory/memory.ts";
import { listNotifications, type Notification } from "../notifications/notifications.ts";
import { isRecord } from "../providers/types.ts";
import type { DatabaseSync } from "node:sqlite";
import { HttpError } from "./http.ts";

/** One line of a bot's permissions. `rule` is null when the person set none and the tool's default applies. */
export type RuleView = { tool: string; rule: Rule | null };

/**
 * One line of a bot's activity, as the page shows it. `asked` is the summary the person was shown for the call,
 * or null when the entry has none (a wake). An approval that nobody answered in time is recorded as denied.
 */
export type ActivityView = { id: number; at: string; tool: string; asked: string | null } & (
  | { kind: "action"; outcome: Outcome | null }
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

/** The reason sent with a denial, trimmed, or undefined for none. A reason with an approval, or one that is not text or is too long, is refused before anything is recorded. */
function reasonOf(body: unknown, decision: "approved" | "denied"): string | undefined {
  const raw = isRecord(body) ? body.reason : undefined;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new HttpError(400, "reason must be text");
  if (decision !== "denied") throw new HttpError(400, "a reason goes with a denial");
  const reason = raw.trim();
  if (reason.length > MAX_REASON_CHARS) throw new HttpError(400, `a reason is at most ${MAX_REASON_CHARS} characters`);
  return reason === "" ? undefined : reason;
}

export type ApprovalsDeps = {
  db: DatabaseSync;
  bots: Pick<Bots, "get" | "completeSetup">;
  /** Where a denial's reason is saved. Left out, the notes of the same database. */
  memories?: Pick<Memories, "add">;
};

/** The answer to a request. After a denial that came with a reason, `lesson` says whether the reason was saved. */
export type Answered = Approval & { lesson?: { saved: true; memoryId: number } | { saved: false; message: string } };

/**
 * The calls behind the approval prompt, the bot's questions, the notification list, the activity log and the tool-permission settings. Every call takes the owner and
 * only ever touches that owner's records, the same as the settings API.
 */
export function createApprovalsApi({ db, bots, memories = createMemories(db) }: ApprovalsDeps) {
  function ownedBot(owner: OwnerId, id: BotId): void {
    if (!bots.get(owner, id)) throw new HttpError(404, "no such bot");
  }
  /** Why `resolveApproval` decided nothing: the request is not this owner's, or it was already settled. */
  function refuseAnswer(owner: OwnerId, id: number): never {
    const current = getApproval(db, { ownerId: owner, id });
    if (!current) throw new HttpError(404, "no such approval request");
    throw new HttpError(409, current.status === "timed_out" ? "this request expired before anyone answered it" : `this request was already ${current.status}`);
  }
  function knownTool(tool: string): string {
    if (!(RULE_TOOLS as readonly string[]).includes(tool)) throw new HttpError(404, `no such tool "${tool}"`);
    return tool;
  }

  return {
    /** Requests from this bot still waiting for an answer, oldest first. */
    pending(owner: OwnerId, botId: BotId): Approval[] {
      ownedBot(owner, botId);
      return listPending(db, { ownerId: owner }).filter((a) => a.botId === botId);
    },

    /**
     * Records the person's answer. A request that is already decided or past its deadline cannot be answered again.
     * A denial may carry a `reason`. It is saved as a lesson note for the bot once the denial is recorded, so a full memory never turns a denial into an error.
     */
    answer(owner: OwnerId, id: number, body: unknown): Answered {
      const decision = isRecord(body) ? body.decision : undefined;
      if (decision !== "approved" && decision !== "denied") throw new HttpError(400, 'decision must be "approved" or "denied"');
      const reason = reasonOf(body, decision);
      if (!resolveApproval(db, { ownerId: owner, id, decision })) refuseAnswer(owner, id);
      const answered = getApproval(db, { ownerId: owner, id })!;
      if (reason === undefined) return answered;
      const result = saveLesson(db, memories, answered, reason);
      return { ...answered, lesson: "saved" in result ? { saved: true, memoryId: result.saved.id } : { saved: false, message: result.failed } };
    },

    /** Questions from this bot still waiting for an answer, oldest first. */
    questions(owner: OwnerId, botId: BotId): Question[] {
      ownedBot(owner, botId);
      return listPendingQuestions(db, { ownerId: owner }).filter((q) => q.botId === botId);
    },

    /**
     * Records the person's pick. It applies only while the bot is still waiting and the pick is one of its options.
     * Picking Save on a setup confirmation saves its draft as the bot's instructions in the same transaction as the answer,
     * so the answer is recorded exactly when the instructions are. If they cannot be saved, the question stays open.
     */
    answerQuestion(owner: OwnerId, id: number, body: unknown): { id: number; answer: string } {
      if (!isRecord(body) || typeof body.answer !== "string") throw new HttpError(400, "answer must be one of the question's options");
      const answer = body.answer;
      const result = inTransaction(db, () => {
        const asked = answer === SETUP_OPTIONS.save ? getQuestion(db, { ownerId: owner, id }) : undefined;
        const recorded = answerQuestion(db, { ownerId: owner, id, answer });
        if (recorded.ok && asked?.draft != null && !bots.completeSetup(owner, asked.botId as BotId, asked.draft)) {
          throw !bots.get(owner, asked.botId as BotId) ? new HttpError(404, "no such bot") : new HttpError(409, "this bot's setup is already over, so the draft was not saved");
        }
        return recorded;
      });
      if (!result.ok) {
        if (result.reason === "not_found") throw new HttpError(404, "no such question");
        if (result.reason === "not_an_option") throw new HttpError(400, "answer must be one of the question's options");
        throw new HttpError(409, result.status === "answered" ? "this question was already answered" : "the bot is no longer waiting for this answer");
      }
      return { id, answer };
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
      const entries = found.slice(0, q.limit).map((e, i): ActivityView => {
        const detail = details[i]!;
        const base = { id: e.id, at: e.createdAt, tool: e.action, asked: typeof detail.summary === "string" ? detail.summary : null };
        if (e.kind === "approval") return { ...base, kind: "approval", decision: e.decision, timedOut: detail.status === "timed_out" };
        return { ...base, kind: "action", outcome: OUTCOMES.find((o) => o === detail.outcome) ?? null };
      });
      return { entries, before: found.length > q.limit ? entries.at(-1)!.id : null };
    },

    /** Every tool the bot could be given, and the ACP rule, with the person's rule for each or null for the default. */
    rules(owner: OwnerId, botId: BotId): RuleView[] {
      ownedBot(owner, botId);
      const explicit = listRules(db, { ownerId: owner, botId });
      return RULE_TOOLS.map((tool) => ({ tool, rule: explicit.get(tool) ?? null }));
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
