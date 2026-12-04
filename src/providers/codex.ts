import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envWith, runProcess } from "./process.ts";
import { isRecord, type Driver, type ModelInfo } from "./types.ts";

const effortNames = (v: unknown): string[] =>
  Array.isArray(v) ? v.flatMap((l) => (isRecord(l) && typeof l.effort === "string" ? [l.effort] : [])) : [];

/** Turn `codex debug models` output into the shared shape. A model Codex hides from its own picker has `listed: false`. */
export function parseModels(body: unknown): ModelInfo[] {
  if (!isRecord(body) || !Array.isArray(body.models)) throw new Error("codex model catalog has no models list");
  return body.models.flatMap((m): ModelInfo[] => {
    if (!isRecord(m) || typeof m.slug !== "string") return [];
    return [
      {
        id: m.slug,
        name: typeof m.display_name === "string" ? m.display_name : m.slug,
        contextLength: typeof m.context_window === "number" ? m.context_window : null,
        listed: m.visibility === "list",
        efforts: effortNames(m.supported_reasoning_levels),
        defaultEffort: typeof m.default_reasoning_level === "string" ? m.default_reasoning_level : null,
      },
    ];
  });
}

/**
 * Runs `codex exec`. Only the model, its effort and the output file are set, plus `--skip-git-repo-check`: a bot's
 * workspace is a plain folder, and no Codex setting lets `exec` start outside a git repo without it. Sandbox and
 * approvals stay entirely with the CLI and the user's own Codex config. With an `apiKey` the CLI gets it as `CODEX_API_KEY`,
 * which `exec` prefers over the login on the machine (it ignores `OPENAI_API_KEY`). Without one it uses that login.
 */
export function codexDriver(command = "codex", apiKey?: string): Driver {
  return {
    async listModels(signal) {
      const { stdout } = await runProcess(command, ["debug", "models"], { signal });
      return parseModels(JSON.parse(stdout));
    },
    async run({ model, effort, prompt, cwd, signal, onText }) {
      const dir = await mkdtemp(join(tmpdir(), "deorbital-codex-"));
      let text: string;
      try {
        const answerFile = join(dir, "answer.txt");
        const args = ["exec", "-m", model, ...(effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : []), "--skip-git-repo-check", "-o", answerFile];
        await runProcess(command, args, { stdin: prompt, cwd, signal, env: envWith("CODEX_API_KEY", apiKey) });
        text = await readFile(answerFile, "utf8").catch(() => "");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      if (text === "") throw new Error("codex finished without a final message");
      onText?.(text);
      return { text };
    },
  };
}
