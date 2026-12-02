// Test helper: act as a queue process that dies mid-job. Args: <db path>.
// Enqueues two jobs for bot "b1", claims the first, reports it, then hangs until the parent kills it.
import { openDb } from "../../src/db/open.ts";
import { LOCAL_OWNER } from "../../src/db/owner.ts";
import { createQueue } from "../../src/queue/queue.ts";

const queue = createQueue(openDb(process.argv[2]!));
queue.enqueue({ ownerId: LOCAL_OWNER, botId: "b1", prompt: "first", source: "schedule" });
queue.enqueue({ ownerId: LOCAL_OWNER, botId: "b1", prompt: "second", source: "schedule" });
const job = queue.claimNext({ ownerId: LOCAL_OWNER, botId: "b1" });
console.log(`claimed ${job?.id}`);
setInterval(() => {}, 1000);
