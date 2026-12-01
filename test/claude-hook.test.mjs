import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluateClaudeHook, isImagePath, isMetaPath } from "../bin/claude-hook.mjs";
import { PresetManager } from "../src/presets.mjs";

const HOOK_CLI = resolve("bin/claude-hook.mjs");

test("evaluateClaudeHook prompt phase primes once, resets turn budget, and scopes #inline bypass to one turn", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-claude-hook-prompt-"));
  const smallFile = "C:/projects/demo/src/app.ts";
  try {
    // Task notifications / system reminders / subagents are ignored
    assert.equal(
      evaluateClaudeHook("prompt", { session_id: "s1", prompt: "<task-notification>done</task-notification>" }, { dataDir: dir }),
      null,
    );
    assert.equal(
      evaluateClaudeHook("prompt", { session_id: "s1", agent_id: "sub-1", prompt: "hello" }, { dataDir: dir }),
      null,
    );

    // First user prompt emits enforced Orchestrator mode primer
    const first = evaluateClaudeHook("prompt", { session_id: "s1", prompt: "Build feature X" }, { dataDir: dir });
    assert.equal(first.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(first.hookSpecificOutput.additionalContext, /ORCHESTRATOR MODE ENFORCED/i);
    assert.match(first.hookSpecificOutput.additionalContext, /`orchestrator`/);
    assert.match(first.hookSpecificOutput.additionalContext, /#inline/);

    // Second prompt stays silent for primer, enables one-turn bypass via #inline
    const second = evaluateClaudeHook("prompt", { session_id: "s1", prompt: "Fix typo #inline" }, { dataDir: dir });
    assert.equal(second, null);
    assert.equal(
      evaluateClaudeHook("guard", { session_id: "s1", tool_name: "Edit", tool_input: { file_path: smallFile } }, { dataDir: dir }),
      null,
    );

    // Next normal prompt clears #inline bypass and resets exploreCalls budget
    const third = evaluateClaudeHook("prompt", { session_id: "s1", prompt: "Now review routes" }, { dataDir: dir });
    assert.equal(third, null);
    const blockedAgain = evaluateClaudeHook(
      "guard",
      { session_id: "s1", tool_name: "Edit", tool_input: { file_path: smallFile } },
      { dataDir: dir },
    );
    assert.equal(blockedAgain.hookSpecificOutput.permissionDecision, "deny");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluateClaudeHook guard hard-blocks edits, large/over-limit reads, >3 explores, and supports advisory/off", () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-claude-hook-guard-"));
  const repoDir = "C:/projects/demo/src";
  const bigFile = `${repoDir}/big.ts`;
  const smallFile = `${repoDir}/small.ts`;
  const mockStat = (p) => ({ size: p.endsWith("big.ts") ? 15 * 1024 : 120 });

  try {
    // Meta paths & subagents are always skipped
    const claudeSkillPath = join(homedir(), ".claude", "skills", "agy-relay", "SKILL.md");
    assert.equal(isMetaPath(claudeSkillPath), true);
    assert.equal(isMetaPath(join(dir, "temp-note.md")), true);
    assert.equal(isImagePath("C:/projects/demo/screenshots/home-1280.png"), true);
    assert.equal(isImagePath("C:/projects/demo/screenshots/mobile.JPG"), true);
    assert.equal(isImagePath("C:/projects/demo/screenshots/hero.webp"), true);
    assert.equal(isImagePath("C:/projects/demo/src/app.ts"), false);
    assert.equal(isImagePath("C:/projects/demo/data.json"), false);
    assert.equal(isImagePath("C:/projects/demo/icon.svg"), false);
    assert.equal(
      evaluateClaudeHook("guard", { session_id: "s2", tool_name: "Edit", tool_input: { file_path: claudeSkillPath } }, { dataDir: dir }),
      null,
    );
    assert.equal(
      evaluateClaudeHook("guard", { session_id: "s2", agent_id: "sonnet-1", tool_name: "Edit", tool_input: { file_path: smallFile } }, { dataDir: dir }),
      null,
    );

    // Project Edit & Write are hard-denied
    const editDeny = evaluateClaudeHook("guard", { session_id: "s2", tool_name: "Edit", tool_input: { file_path: smallFile } }, { dataDir: dir });
    assert.equal(editDeny.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(editDeny.hookSpecificOutput.permissionDecision, "deny");
    assert.match(editDeny.hookSpecificOutput.permissionDecisionReason, /agy_dispatch/);

    const writeDeny = evaluateClaudeHook("guard", { session_id: "s2", tool_name: "Write", tool_input: { file_path: smallFile } }, { dataDir: dir });
    assert.equal(writeDeny.hookSpecificOutput.permissionDecision, "deny");
    assert.match(writeDeny.hookSpecificOutput.permissionDecisionReason, /edit #2/);

    // Large Read (>=12KB) denied without limit or with limit > 120; allowed with limit <= 120
    const bigNoLimit = evaluateClaudeHook(
      "guard",
      { session_id: "s3", tool_name: "Read", tool_input: { file_path: bigFile } },
      { dataDir: dir, statFn: mockStat },
    );
    assert.equal(bigNoLimit.hookSpecificOutput.permissionDecision, "deny");
    assert.match(bigNoLimit.hookSpecificOutput.permissionDecisionReason, /scout/);

    const bigOverLimit = evaluateClaudeHook(
      "guard",
      { session_id: "s3", tool_name: "Read", tool_input: { file_path: bigFile, limit: 200 } },
      { dataDir: dir, statFn: mockStat },
    );
    assert.equal(bigOverLimit.hookSpecificOutput.permissionDecision, "deny");

    // Fresh turn: 3 bounded/small explore calls allowed, screenshot reads allowed without counting toward explore limit, 4th code explore denied
    const bigScreenshot = `${repoDir}/screenshots/home-1280.png`;
    const bigPngStat = () => ({ size: 250 * 1024 });
    assert.equal(
      evaluateClaudeHook("guard", { session_id: "s4", tool_name: "Read", tool_input: { file_path: bigScreenshot } }, { dataDir: dir, statFn: bigPngStat }),
      null,
    );
    assert.equal(
      evaluateClaudeHook("guard", { session_id: "s4", tool_name: "Read", tool_input: { file_path: bigFile, limit: 80 } }, { dataDir: dir, statFn: mockStat }),
      null,
    );
    assert.equal(
      evaluateClaudeHook("guard", { session_id: "s4", tool_name: "Read", tool_input: { file_path: smallFile } }, { dataDir: dir, statFn: mockStat }),
      null,
    );
    assert.equal(
      evaluateClaudeHook("guard", { session_id: "s4", tool_name: "Grep", tool_input: { pattern: "foo", path: repoDir } }, { dataDir: dir }),
      null,
    );
    // Reading a large screenshot even after 3 explore calls is still allowed and doesn't trigger the 4th-call block
    assert.equal(
      evaluateClaudeHook("guard", { session_id: "s4", tool_name: "Read", tool_input: { file_path: bigScreenshot } }, { dataDir: dir, statFn: bigPngStat }),
      null,
    );
    const fourth = evaluateClaudeHook(
      "guard",
      { session_id: "s4", tool_name: "Glob", tool_input: { pattern: "**/*.ts", path: repoDir } },
      { dataDir: dir },
    );
    assert.equal(fourth.hookSpecificOutput.permissionDecision, "deny");
    assert.match(fourth.hookSpecificOutput.permissionDecisionReason, /4 exploration calls/);

    // "do it yourself" bypasses both edits and large reads for that turn
    evaluateClaudeHook("prompt", { session_id: "s5", prompt: "Please do it yourself on small.ts" }, { dataDir: dir });
    assert.equal(
      evaluateClaudeHook("guard", { session_id: "s5", tool_name: "Edit", tool_input: { file_path: smallFile } }, { dataDir: dir }),
      null,
    );
    assert.equal(
      evaluateClaudeHook("guard", { session_id: "s5", tool_name: "Read", tool_input: { file_path: bigFile } }, { dataDir: dir, statFn: mockStat }),
      null,
    );

    // Advisory and off modes
    const adv = evaluateClaudeHook(
      "guard",
      { session_id: "s6", tool_name: "Edit", tool_input: { file_path: smallFile } },
      { dataDir: dir, mode: "advisory" },
    );
    assert.equal(adv.hookSpecificOutput.permissionDecision, undefined);
    assert.match(adv.hookSpecificOutput.additionalContext, /Blocked by agy-relay/);

    const off = evaluateClaudeHook(
      "guard",
      { session_id: "s6", tool_name: "Edit", tool_input: { file_path: smallFile } },
      { dataDir: dir, mode: "off" },
    );
    assert.equal(off, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claude-hook CLI exits 0 with permissionDecision=deny on Edit and handles malformed stdin; orchestrator preset resolves", () => {
  const tmp = mkdtempSync(join(tmpdir(), "agy-orch-preset-"));
  try {
    const cliEnv = { ...process.env, AGY_RELAY_DATA_DIR: tmp };
    const malformed = spawnSync(process.execPath, [HOOK_CLI, "guard"], {
      input: "{not-valid-json",
      encoding: "utf8",
      env: cliEnv,
    });
    assert.equal(malformed.status, 0);
    assert.equal(malformed.stdout.trim(), "");

    const validEdit = spawnSync(process.execPath, [HOOK_CLI, "guard"], {
      input: JSON.stringify({
        session_id: "cli-test-1",
        tool_name: "Edit",
        tool_input: { file_path: "C:/projects/demo/src/app.ts" },
      }),
      encoding: "utf8",
      env: cliEnv,
    });
    assert.equal(validEdit.status, 0);
    const parsedOut = JSON.parse(validEdit.stdout.trim());
    assert.equal(parsedOut.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(parsedOut.hookSpecificOutput.permissionDecision, "deny");
    assert.match(parsedOut.hookSpecificOutput.permissionDecisionReason, /agy_dispatch/);

    const pm = new PresetManager({ dataDir: tmp });
    const orch = pm.resolveRunConfig({ preset: "orchestrator" });
    assert.equal(orch.presetName, "orchestrator");
    assert.equal(orch.modelFamily, "gemini-4-carbon");
    assert.equal(orch.effort, "high");
    assert.equal(orch.mode, "write");
    assert.equal(orch.responseStyle, "terse");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
