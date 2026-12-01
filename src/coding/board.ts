/** The statuses the task queue (#8) gives a job. */
export type JobStatus = "queued" | "running" | "awaiting_approval" | "succeeded" | "failed" | "cancelled";

/** Where a coding job's branch has got to. A job that is not a coding job has no branch state (`null`). */
export const BRANCH_STATES = ["prepared", "empty", "pushed", "pr_open", "merged", "closed"] as const;
export type BranchState = (typeof BRANCH_STATES)[number];

export const BOARD_COLUMNS = ["working", "waiting_on_you", "ready_for_review", "done"] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

/**
 * The column a job sits in on the job board.
 *
 * - Working: the bot has the job (queued, running, or wrapping up its branch).
 * - Waiting on you: only you can move it on. It asks for approval, or it failed and needs a look.
 * - Ready for review: a coding job finished and its branch is pushed. A pull request is open or can be opened.
 * - Done: nothing is left for you. It was cancelled, it needs no review, or its pull request was merged or closed.
 */
export function boardColumn(status: JobStatus, branch: BranchState | null): BoardColumn {
  switch (status) {
    case "queued":
    case "running":
      return "working";
    case "awaiting_approval":
    case "failed":
      return "waiting_on_you";
    case "cancelled":
      return "done";
    case "succeeded":
      switch (branch) {
        case null:
        case "empty":
        case "merged":
        case "closed":
          return "done";
        case "prepared":
          return "working";
        case "pushed":
        case "pr_open":
          return "ready_for_review";
        default: {
          const unhandled: never = branch;
          throw new Error(`unhandled branch state ${unhandled}`);
        }
      }
    default: {
      const unhandled: never = status;
      throw new Error(`unhandled job status ${unhandled}`);
    }
  }
}
