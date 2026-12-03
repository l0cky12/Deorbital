# Job states

A job is one prompt for one bot. A schedule adds one when it comes due. A bot that hands a task to another bot
adds one too (a handoff). `test/job-states.test.ts` runs every cell of the tables below, and `test/docs-lint.test.ts` checks that this page names every state and every function it mentions.

```
queued -> running <-> awaiting_approval
running | awaiting_approval -> succeeded | failed
queued | running | awaiting_approval -> cancelled
```

## What happens to a job in each state

`worker tick` is one pass of the worker in `src/queue/worker.ts`, which runs every second. At startup `main.ts` calls
`cancelDelegated()` and then `recover()`, then starts the worker.

| State | `recover()` | `cancelDelegated()` | worker tick (bot free) |
| --- | --- | --- | --- |
| `queued`, scheduled | stays queued | stays queued | runs it: the bot answers in a new chat, the job ends `succeeded`, `failed` or `cancelled` |
| `queued`, handoff | stays queued | `cancelled` | never starts it. Only the bot that handed it over does, with `claim` |
| `running`, scheduled | back to `queued`, keeps its id and its place | stays running | bot is busy, nothing starts |
| `running`, handoff | back to `queued` (startup cancels it first) | `cancelled` | nothing |
| `awaiting_approval`, scheduled | back to `queued`: its approval request is closed at startup | stays | bot is busy, nothing starts |
| `awaiting_approval`, handoff | back to `queued` (startup cancels it first) | `cancelled` | nothing |
| `succeeded`, `failed`, `cancelled` | stays | stays | nothing |

Nothing sets `awaiting_approval` in the running app yet: the worker keeps a job `running` while a tool waits for the
owner. `recover()` requeues such a job anyway, because the approval request is closed at startup and the run that
waited for it is gone.

## Handoffs

- A scheduled job never starts ahead of an older queued handoff: `claimNext` returns nothing while a handoff heads
  the line. The bot that handed the task over is waiting for it and claims it by id.
- A handoff cannot hold the line forever. While the process runs, the waiting bot claims its handoff or cancels it
  when its own run is stopped. After a restart nobody waits, so `cancelDelegated()` cancels it. The startup order
  does not matter: `recover()` first requeues a handoff that was running, and `cancelDelegated()` cancels it.
- A handoff may start ahead of an older scheduled job, because its bot is waiting now. The scheduled job loses
  nothing and runs next.

## After a crash

| Where the process died | On restart |
| --- | --- |
| Job `running`, no chat yet | `recover()` requeues it. The worker opens one chat and runs it |
| Chat linked, prompt not posted | The worker posts the prompt in that chat |
| Prompt posted, no reply stored | The worker answers that message again. The prompt is not posted twice |
| Reply stored, job not finished | The worker finishes the job. The provider is not asked again |
