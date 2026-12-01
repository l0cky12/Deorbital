import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "./process.ts";
import { isRecord, type Driver, type ModelInfo } from "./types.ts";

/** Turn `codex debug models` output into the shared shape. Models Codex hides from its own picker are dropped. */
export function parseModels(body: unknown): ModelInfo[] {
  if (!isRecord(body) || !Array.isArray(body.models)) throw new Error("codex model catalog has no models list");
  return body.models.flatMap((m): ModelInfo[] => {
    if (!isRecord(m) || typeof m.slug !== "string" || m.visibility !== "list") return [];
    return [
      {
        id: m.slug,
        name: typeof m.display_name === "string" ? m.display_name : m.slug,
        contextLength: typeof m.context_window === "number" ? m.context_window : null,
      },
    ];
  });
}

/**
 * Runs `codex exec`. Only the model and the output file are set. Sandbox, approvals and the git-repo check
 * stay entirely with the CLI and the user's own Codex config.
 */
export function codexDriver(command = "codex"): Driver {
  return {
    async listModels(signal) {
      const { stdout } = await runProcess(command, ["debug", "models"], { signal });
      return parseModels(JSON.parse(stdout));
    },
    async run({ model, prompt, cwd, signal, onText }) {
      const dir = await mkdtemp(join(tmpdir(), "deorbital-codex-"));
      try {
        const answerFile = join(dir, "answer.txt");
        await runProcess(command, ["exec", "-m", model, "-o", answerFile], { stdin: prompt, cwd, signal });
        const text = await readFile(answerFile, "utf8").catch(() => "");
        if (text === "") throw new Error("codex finished without a final message");
        onText?.(text);
        return { text };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
