import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelManager, parseAgyModelsOutput } from "../src/models.mjs";
import { PresetManager } from "../src/presets.mjs";

const SAMPLE_MODELS_OUT = `
Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-argon-medium\tGemini 4 Argon (Medium)
gemini-3.8-flash-low\tGemini 3.8 Flash (Low)
gemini-3.8-flash-high\tGemini 3.8 Flash (High)
`;

test("parseAgyModelsOutput parses real tab-delimited agy output", () => {
  const models = parseAgyModelsOutput(SAMPLE_MODELS_OUT);
  assert.equal(models.length, 5);
  assert.deepEqual(models[1], {
    id: "gemini-4-neon-xhigh",
    label: "Gemini 4 Neon (XHigh)",
    family: "gemini-4-neon",
    effort: "xhigh",
  });
});

test("ModelManager resolves family+effort, quota fallback, and rejects invalid effort", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-relay-models-"));
  try {
    const mm = new ModelManager({
      dataDir: dir,
      execModels: () => ({ models: parseAgyModelsOutput(SAMPLE_MODELS_OUT), error: null }),
    });

    const exact = mm.resolveModelAndEffort({ modelFamily: "gemini-4-neon", effort: "xhigh" });
    assert.equal(exact.selected.model, "gemini-4-neon-xhigh");
    assert.equal(exact.selected.effortFlag, null);

    // Unsupported suffix effort falls back to passing --effort flag
    const maxEff = mm.resolveModelAndEffort({ modelFamily: "gemini-4-neon", effort: "max" });
    assert.equal(maxEff.selected.model, "gemini-4-neon-high");
    assert.equal(maxEff.selected.effortFlag, "max");

    // Quota exhaustion skips exhausted family and routes to fallback
    mm.markQuotaExhausted("gemini-4-argon-medium", "429 quota exceeded");
    const routed = mm.resolveModelAndEffort({
      modelFamily: "gemini-4-argon",
      effort: "medium",
      fallbackChain: ["gemini-3.8-flash-high"],
    });
    assert.equal(routed.quotaSkipped, "gemini-4-argon-medium");
    assert.equal(routed.selected.model, "gemini-3.8-flash-high");

    // forceModel bypasses quota skipping
    const forced = mm.resolveModelAndEffort({
      modelFamily: "gemini-4-argon",
      effort: "medium",
      fallbackChain: ["gemini-3.8-flash-high"],
      forceModel: true,
    });
    assert.equal(forced.selected.model, "gemini-4-argon-medium");
    assert.equal(forced.quotaSkipped, null);

    // Invalid effort throws loudly
    assert.throws(() => mm.resolveModelAndEffort({ effort: "turbo" }), /Invalid effort/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PresetManager defaults to safe read-only, supports CRUD, and validates errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-relay-presets-"));
  try {
    const pm = new PresetManager({ dataDir: dir });

    // Default resolves to scout (read-only)
    const def = pm.resolveRunConfig({});
    assert.equal(def.presetName, "scout");
    assert.equal(def.mode, "read-only");

    // Explicit model without preset stays safe read-only
    const safeExplicit = pm.resolveRunConfig({ model: "gemini-4-neon-high" });
    assert.equal(safeExplicit.presetName, null);
    assert.equal(safeExplicit.mode, "read-only");

    // Custom preset CRUD
    const created = pm.upsert("db-audit", {
      description: "Postgres audit",
      modelFamily: "gemini-4-argon",
      effort: "high",
      mode: "read-only",
      mcps: ["supabase"],
    });
    assert.equal(created.name, "db-audit");
    assert.equal(created.mcps.mode, "allow");
    assert.deepEqual(created.mcps.allow, ["supabase"]);

    const resolvedCustom = pm.resolveRunConfig({ preset: "db-audit", effort: "xhigh" });
    assert.equal(resolvedCustom.effort, "xhigh");
    assert.equal(resolvedCustom.mode, "read-only");

    assert.equal(pm.remove("db-audit"), true);
    assert.equal(pm.get("db-audit"), null);

    // Error paths
    assert.throws(() => pm.resolveRunConfig({ preset: "does-not-exist" }), /Unknown preset/);
    assert.throws(() => pm.resolveRunConfig({ mode: "root-shell" }), /Invalid mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
