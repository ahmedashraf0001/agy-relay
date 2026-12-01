import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SkillIndexer } from "../src/skills/indexer.mjs";
import { SkillRouter } from "../src/skills/router.mjs";
import { BlackboardStore } from "../src/context/blackboard.mjs";
import { extractBlackboardUpdates } from "../src/runner/brief-builder.mjs";

function writeSkill(root, dirName, content) {
  const dir = join(root, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), content, "utf8");
}

test("SkillIndexer & SkillRouter score, prioritize workspace, respect autoExclude and token budgets", () => {
  const tmp = mkdtempSync(join(tmpdir(), "agy-relay-skills-"));
  try {
    const globalDir = join(tmp, "global-skills");
    const repoDir = join(tmp, "repo");
    const repoSkills = join(repoDir, ".claude", "skills");

    writeSkill(
      globalDir,
      "react-ui",
      `---\nname: react-ui\ndescription: >-\n  Build accessible React UI components with crisp Tailwind CSS animations.\n---\n# React UI\nUse semantic buttons and clean focus rings.`,
    );
    writeSkill(
      globalDir,
      "postgres-tuning",
      `---\nname: postgres-tuning\ndescription: Optimize Postgres indexes, SQL migrations, and query plans.\n---\n# Postgres Tuning\n${"Always analyze query plans before indexing. ".repeat(120)}`,
    );
    writeSkill(
      globalDir,
      "orchestrator",
      `---\nname: orchestrator\ndescription: Claude orchestrator meta workflow for delegating React UI tasks.\n---\n# Orchestrator\nDo not auto-inject me.`,
    );
    // Workspace override of react-ui
    writeSkill(
      repoSkills,
      "react-ui",
      `---\nname: react-ui\ndescription: Workspace-specific React UI design system tokens.\n---\n# Repo React UI\nUse DesignButton.`,
    );

    const indexer = new SkillIndexer({
      roots: [{ path: globalDir, source: "claude-global", priority: 30 }],
      workspaceRelativeRoots: [{ path: ".claude/skills", source: "claude-workspace", priority: 100 }],
      autoExclude: ["orchestrator"],
    });
    const router = new SkillRouter(indexer);

    // Auto-route for React UI task: picks workspace react-ui, skips autoExclude orchestrator
    const uiMatch = router.select({
      cwd: repoDir,
      task: "Build a responsive React UI dialog component",
      targetFiles: ["src/components/Dialog.tsx"],
      skillOptions: { mode: "auto", maxSkills: 2, tokenBudget: 2000 },
    });
    assert.equal(uiMatch.selected[0].name, "react-ui");
    assert.equal(uiMatch.selected[0].source, "claude-workspace");
    assert.ok(!uiMatch.selected.some((s) => s.name === "orchestrator"));
    assert.match(uiMatch.rendered, /Use DesignButton/);

    // Explicit include overrides autoExclude and tracks missing skills
    const explicit = router.select({
      cwd: repoDir,
      task: "Check SQL migration",
      skillOptions: {
        mode: "explicit",
        include: ["orchestrator", "postgres-tuning", "nonexistent-skill"],
        tokenBudget: 400,
        injectionStyle: "auto",
      },
    });
    assert.deepEqual(explicit.missing, ["nonexistent-skill"]);
    assert.equal(explicit.selected.find((s) => s.name === "orchestrator")?.reason, "explicitly included");
    // Large skill falls back to summary under tight budget
    assert.equal(explicit.selected.find((s) => s.name === "postgres-tuning")?.injectionStyle, "summary");

    // Staging writes .agents/skills/<name>/SKILL.md
    const stageRoot = join(tmp, "stage");
    const staged = router.stageSkillsToDir(uiMatch._selectedSkills, stageRoot);
    assert.ok(existsSync(join(staged.skillsDir, "react-ui", "SKILL.md")));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("BlackboardStore handles revisions, pinned file snippets, run history, and markdown projection", () => {
  const tmp = mkdtempSync(join(tmpdir(), "agy-relay-bb-"));
  try {
    const repoDir = join(tmp, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "sample.txt"), "line1\nline2\nline3\nline4\n", "utf8");

    const store = new BlackboardStore({ dataDir: tmp });
    const ctxId = store.resolveId({ cwd: repoDir });
    const v2 = store.update(
      ctxId,
      {
        goal: "Ship relay server",
        conventions: ["Keep files under 300 lines"],
        addDecisions: [{ title: "Use stream-json", rationale: "Real-time token and step telemetry" }],
        pinFiles: [{ path: "sample.txt", lines: "2-3", note: "Core fixture" }],
        addQuestions: [{ id: "q1", question: "Should default mode be read-only?" }],
      },
      { author: "claude", repoPath: repoDir },
    );
    assert.equal(v2.meta.revision, 2);

    // Optimistic concurrency conflict check
    assert.throws(
      () => store.update(ctxId, { goal: "Stale edit" }, { expectedRevision: 1 }),
      (err) => err.code === "REVISION_CONFLICT",
    );

    store.update(ctxId, { resolveQuestions: [{ id: "q1", answer: "Yes, safe by default." }] }, { author: "agy" });
    store.recordRun(ctxId, {
      runId: "run-1",
      preset: "scout",
      model: "gemini-3.8-flash-medium",
      status: "completed",
      task: "Inspect sample.txt",
      touchedFiles: [],
      summary: "Verified lines 2-3",
    });

    const rendered = store.renderForBrief(ctxId, { cwd: repoDir, tokenBudget: 4000 });
    assert.match(rendered.rendered, /Ship relay server/);
    assert.match(rendered.rendered, /Use stream-json/);
    assert.match(rendered.rendered, /line2\nline3/);
    assert.ok(!rendered.rendered.includes("Should default mode be read-only?")); // resolved!

    // Extract <blackboard_updates> gracefully handles valid and malformed JSON
    const parsed = extractBlackboardUpdates(
      'Done.\n<blackboard_updates>{"addFindings":[{"topic":"auth","summary":"checked"}]}</blackboard_updates>',
    );
    assert.equal(parsed.addFindings[0].topic, "auth");
    assert.equal(extractBlackboardUpdates("<blackboard_updates>{bad json}</blackboard_updates>"), null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
