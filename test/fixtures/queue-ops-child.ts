// Test helper: act as a process that runs a random script of queue and approval operations until the kill-at
// preload ends it. Args: <db path> <seed>. After the random steps it walks one job through every transition, so a kill point comes
// up for any seed. Exits 0 if the script finishes without being killed.
import { checkTool, resolveApproval } from "../../src/approvals/approvals.ts";
import { openDb } from "../../src/db/open.ts";
import { LOCAL_OWNER } from "../../src/db/owner.ts";
import { createQueue } from "../../src/queue/queue.ts";
import { rng } from "./seeded.ts";

const db = openDb(process.argv[2]!);
const r = rng(Number(process.argv[3]));
const queue = createQueue(db);
const owner = LOCAL_OWNER;
const BOTS = ["b1", "b2"];

const jobs = (status: string): { id: number; bot_id: string; approval_id: number | null }[] =>
  db.prepare("SELECT id, bot_id, approval_id FROM jobs WHERE status = ? ORDER BY id").all(status) as never;

for (let step = 0; step < 150; step++) {
  switch (r.int(8)) {
    case 0:
    case 1:
      queue.enqueue({ ownerId: owner, botId: r.pick(BOTS), prompt: `job ${step}`, source: "schedule" });
      break;
    case 2:
      queue.claimNext({ ownerId: owner, botId: r.pick(BOTS) });
      break;
    case 3: {
      const running = jobs("running");
      if (running.length === 0) break;
      const job = r.pick(running);
      const verdict = checkTool(db, { ownerId: owner, botId: job.bot_id, tool: "send_email", risk: "internet", summary: "email", requireApproval: true });
      if (verdict.outcome === "pending") queue.awaitApproval({ ownerId: owner, id: job.id, approvalId: verdict.approvalId });
      break;
    }
    case 4: {
      const pending = db.prepare("SELECT id FROM approvals WHERE status = 'pending' ORDER BY id").all() as { id: number }[];
      if (pending.length > 0) resolveApproval(db, { ownerId: owner, id: r.pick(pending).id, decision: r.pick(["approved", "denied"] as const) });
      break;
    }
    case 5: {
      const waiting = jobs("awaiting_approval");
      if (waiting.length > 0) queue.resume({ ownerId: owner, id: r.pick(waiting).id });
      break;
    }
    case 6: {
      const active = [...jobs("running"), ...jobs("awaiting_approval")];
      if (active.length === 0) break;
      const job = r.pick(active);
      queue.finish({ ownerId: owner, id: job.id, outcome: r.chance(0.5) ? { status: "succeeded" } : { status: "failed", error: "boom" } });
      break;
    }
    default: {
      const open = [...jobs("queued"), ...jobs("running"), ...jobs("awaiting_approval")];
      if (open.length > 0) queue.finish({ ownerId: owner, id: r.pick(open).id, outcome: { status: "cancelled" } });
    }
  }
}

// Whatever the random steps reached, each transition happens at least once: a seed may never have parked a job on an approval.
const last = "b3";
const id = queue.enqueue({ ownerId: owner, botId: last, prompt: "tail", source: "schedule" }).id;
queue.claimNext({ ownerId: owner, botId: last });
const verdict = checkTool(db, { ownerId: owner, botId: last, tool: "send_email", risk: "internet", summary: "email", requireApproval: true });
if (verdict.outcome === "pending") {
  queue.awaitApproval({ ownerId: owner, id, approvalId: verdict.approvalId });
  resolveApproval(db, { ownerId: owner, id: verdict.approvalId, decision: "approved" });
  queue.resume({ ownerId: owner, id });
}
queue.finish({ ownerId: owner, id, outcome: { status: "succeeded" } });
const doomed = queue.enqueue({ ownerId: owner, botId: last, prompt: "tail cancel", source: "schedule" }).id;
queue.finish({ ownerId: owner, id: doomed, outcome: { status: "cancelled" } });
