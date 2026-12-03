import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_SANDBOX } from "../hyprland.ts";
import { hyprlandConfigFile, readHyprlandConfig } from "../hyprland-config.ts";

function home(config?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "deorbital-hypr-"));
  if (config !== undefined) writeFileSync(hyprlandConfigFile(dir), typeof config === "string" ? config : JSON.stringify(config));
  return dir;
}

test("with no file and no environment, nothing is chosen: the default sandbox, no monitor, and no list of panels", () => {
  const dir = home();
  try {
    assert.deepEqual(readHyprlandConfig(dir, {}), { sandbox: DEFAULT_SANDBOX, allowedLayers: undefined });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("the file's monitor, sandbox and allowed panels are read, and an empty list is a choice, not a missing one", () => {
  const dir = home({ monitor: "left", sandbox: "bot", allowedLayers: ["bar", "notifications"] });
  const none = home({ allowedLayers: [] });
  try {
    assert.deepEqual(readHyprlandConfig(dir, {}), { monitor: "left", sandbox: "bot", allowedLayers: ["bar", "notifications"] });
    assert.deepEqual(readHyprlandConfig(none, {}).allowedLayers, []);
  } finally {
    rmSync(dir, { recursive: true });
    rmSync(none, { recursive: true });
  }
});

test("environment variables win over the file, and an empty DEORBITAL_ALLOWED_LAYERS means no panel takes the keyboard", () => {
  const dir = home({ monitor: "left", allowedLayers: ["bar"] });
  try {
    const c = readHyprlandConfig(dir, { DEORBITAL_MONITOR: "right", DEORBITAL_SANDBOX: "other", DEORBITAL_ALLOWED_LAYERS: "a, b ,,c" });
    assert.deepEqual(c, { monitor: "right", sandbox: "other", allowedLayers: ["a", "b", "c"] });
    assert.deepEqual(readHyprlandConfig(dir, { DEORBITAL_ALLOWED_LAYERS: "" }).allowedLayers, []);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a damaged or wrongly shaped file is an error the owner can read, never a silent default", () => {
  for (const bad of ["not json", "[]", { allowedLayers: "bar" }, { allowedLayers: [1] }, { monitor: 3 }, { sandbox: "" }]) {
    const dir = home(bad);
    try {
      assert.throws(() => readHyprlandConfig(dir, {}), /hyprland\.json|must be/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  }
});
