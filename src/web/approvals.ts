import { clearRule, getApproval, listPending, listRules, resolveApproval, RULES, setRule, type Approval, type Rule } from "../approvals/approvals.ts";
import { answerQuestion, listPendingQuestions, type Question } from "../approvals/questions.ts";
import type { BotId, Bots } from "../bots/bots.ts";
import { TOOLS } from "../bots/tools.ts";
import type { OwnerId } from "../db/owner.ts";
import { listNotifications, type Notification } from "../notifications/notifications.ts";
import { isRecord } from "../providers/types.ts";
import type { DatabaseSync } from "node:sqlite";
import { HttpError } from "./http.ts";

/** One line of a bot's permissions. `rule` is null when the person set none and the tool's default applies. */
export type RuleView = { tool: string; rule: Rule | null };

export type ApprovalsDeps = { db: DatabaseSync; bots: Pick<Bots, "get"> };

/**
 * The calls behind the approval prompt, the bot's questions, the notification list and the tool-permission settings. Every call takes the owner and
 * only ever touches that owner's records, the same as the settings API.
 */
export function createApprovalsApi({ db, bots }: ApprovalsDeps) {
  function ownedBot(owner: OwnerId, id: BotId): void {
    if (!bots.get(owner, id)) throw new HttpError(404, "no such bot");
  }
  function knownTool(tool: string): string {
    if (!(TOOLS as readonly string[]).includes(tool)) throw new HttpError(404, `no such tool "${tool}"`);
    return tool;
  }

  return {
    /** Requests from this bot still waiting for an answer, oldest first. */
    pending(owner: OwnerId, botId: BotId): Approval[] {
      ownedBot(owner, botId);
      return listPending(db, { ownerId: owner }).filter((a) => a.botId === botId);
    },

    /** Records the person's answer. A request that is already decided or past its deadline cannot be answered again. */
    answer(owner: OwnerId, id: number, body: unknown): Approval {
      if (!isRecord(body) || (body.decision !== "approved" && body.decision !== "denied")) throw new HttpError(400, 'decision must be "approved" or "denied"');
      if (!resolveApproval(db, { ownerId: owner, id, decision: body.decision })) {
        const current = getApproval(db, { ownerId: owner, id });
        if (!current) throw new HttpError(404, "no such approval request");
        throw new HttpError(409, current.status === "timed_out" ? "this request expired before anyone answered it" : `this request was already ${current.status}`);
      }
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
