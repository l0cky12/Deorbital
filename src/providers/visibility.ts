import type { ModelInfo } from "./types.ts";

/**
 * What the owner chose to show for one provider. `over` holds a switch per model id. A model with no switch follows `base`:
 * "default" shows what the provider lists, "none" (Hide all) shows nothing, including models the provider adds later.
 */
export type Prefs = { base: "default" | "none"; over: Record<string, boolean> };

type Visible = Pick<ModelInfo, "id" | "listed">;

/** What shows with no saved choice. */
export const defaultShown = (m: Pick<ModelInfo, "listed">): boolean => m.listed;

export function isShown(prefs: Prefs | null, m: Visible): boolean {
  if (prefs && Object.hasOwn(prefs.over, m.id)) return prefs.over[m.id]!;
  return prefs?.base === "none" ? false : defaultShown(m);
}

/** Sets one model's switch. Under Hide all an off switch equals the base, so its key is dropped. */
export function withModel(prefs: Prefs | null, id: string, on: boolean): Prefs {
  const { base, over } = prefs ?? { base: "default", over: {} };
  const { [id]: _, ...rest } = over;
  return { base, over: base === "none" && !on ? rest : { ...rest, [id]: on } };
}

export const HIDE_ALL: Prefs = { base: "none", over: {} };
