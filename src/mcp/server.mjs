import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { VALID_EFFORTS } from "../models.mjs";
import { VALID_MODES, VALID_RESPONSE_STYLES } from "../presets.mjs";
import { computeTokenSavings } from "../runner/telemetry.mjs";

const SkillsOptionSchema = z
  .union([
    z.enum(["auto", "none", "stage"]),
    z.array(z.string()),
    z.object({
      mode: z.enum(["auto", "explicit", "none", "stage"]).optional(),
      include: z.array(z.string()).optional(),
      exclude: z.array(z.string()).optional(),
      preferredTags: z.array(z.string()).optional(),
      maxSkills: z.number().int().min(0).max(20).optional(),
      tokenBudget: z.number().int().min(200).max(50000).optional(),
      injectionStyle: z.enum(["auto", "full", "summary"]).optional(),
    }),
  ])
  .optional();

const McpsOptionSchema = z
  .union([
    z.enum(["none", "all", "preset"]),
    z.array(z.string()),
    z.object({
      mode: z.enum(["none", "all", "allow", "deny"]).optional(),
      allow: z.array(z.string()).optional(),
      deny: z.array(z.string()).optional(),
      allowTools: z.record(z.string(), z.array(z.string())).optional(),
      denyTools: z.record(z.string(), z.array(z.string())).optional(),
      enableBlackboardTools: z.boolean().optional(),
      forceBridge: z.boolean().optional(),
    }),
  ])
  .optional();

const ContextPatchSchema = z.object({
  goal: z.string().optional(),
  architecture: z.string().optional(),
  tags: z.array(z.string()).optional(),
  conventions: z.array(z.string()).optional(),
  addConventions: z.array(z.string()).optional(),
  addDecisions: z
    .array(
      z.object({
        id: z.string().optional(),
        title: z.string(),
        rationale: z.string(),
        status: z.enum(["proposed", "accepted", "superseded"]).optional(),
      }),
    )
    .optional(),
  pinFiles: z
    .array(
      z.object({
        path: z.string(),
        lines: z.string().optional(),
        note: z.string().optional(),
        snippet: z.string().optional(),
      }),
    )
    .optional(),
  unpinFiles: z.array(z.string()).optional(),
  addFindings: z
    .array(
      z.object({
        topic: z.string(),
        summary: z.string(),
        severity: z.enum(["info", "warn", "high"]).optional(),
      }),
    )
    .optional(),
  addQuestions: z.array(z.union([z.string(), z.object({ id: z.string().optional(), question: z.string() })])).optional(),
  resolveQuestions: z.array(z.object({ id: z.string(), answer: z.string() })).optional(),
});

export function createRelayMcpServer(core) {
  const server = new McpServer({
    name: "agy-relay",
    version: "1.0.0",
  });

  server.registerTool(
    "agy_dispatch",
    {
      description:
        "Delegate a task to Google Antigravity (agy) as a configurable subagent. Supports presets (quick, scout, review, implement, ui-craft, deep, architect, orchestrator), explicit model/effort overrides (low|medium|high|xhigh|max), safe read-only default or write modes, automatic/explicit Claude skill injection, per-run MCP server & tool scoping, structured shared context blackboard, conversation resumption, JSON schema output, and sync or async execution.",
      inputSchema: {
        task: z.string().min(1).describe("The task brief / instructions for Antigravity"),
        label: z.string().optional().describe("Short 3-8 word task title shown on the live subagent dashboard"),
        cwd: z.string().optional().describe("Absolute path to target workspace/repo (defaults to current working dir)"),
        preset: z.string().optional().describe("Named preset (e.g. quick, scout, review, implement, ui-craft, deep, architect, orchestrator)"),
        model: z.string().optional().describe("Exact agy model ID override (e.g. gemini-4-neon-high)"),
        modelFamily: z.string().optional().describe("Model family (e.g. gemini-4-hydrogen, gemini-4-neon, gemini-4-carbon, claude-sonnet-5-5, claude-opus-5-5; never argon)"),
        effort: z.enum(VALID_EFFORTS).optional().describe("Reasoning effort override: low, medium, high, xhigh, max"),
        mode: z.enum(VALID_MODES).optional().describe("Execution permission mode: read-only (default), sandbox-write, or write"),
        responseStyle: z
          .enum(VALID_RESPONSE_STYLES)
          .optional()
          .describe("Subagent output density: 'terse' (default, telegraphic machine handoff to save tokens), 'json' (minified JSON only), or 'human' (full prose)"),
        compact: z
          .boolean()
          .optional()
          .describe("Return a token-lean MCP payload to Claude Code (default true; pass false for full metadata)"),
        maxResponseChars: z
          .number()
          .int()
          .min(200)
          .max(40000)
          .optional()
          .describe("Max response chars returned inline in compact mode (default 2400; full text always saved to resultPath)"),
        targetFiles: z.array(z.string()).optional().describe("Relevant files to focus on (also boosts skill auto-routing)"),
        doNotTouch: z.array(z.string()).optional().describe("Paths Antigravity must not modify"),
        acceptance: z.array(z.string()).optional().describe("Checkable acceptance criteria"),
        gates: z.array(z.string()).optional().describe("Exact verification commands to run"),
        skills: SkillsOptionSchema.describe("Skill injection control: 'auto' | 'none' | 'stage' | string[] | detailed object"),
        mcps: McpsOptionSchema.describe("Per-run MCP selection: 'none' | 'all' | 'preset' | string[] | {allow, deny, allowTools, denyTools}"),
        contextId: z.string().optional().describe("Shared context blackboard ID (defaults to repo-derived ID)"),
        useContext: z.boolean().optional().describe("Inject & update shared context blackboard (default true)"),
        contextPatch: ContextPatchSchema.optional().describe("Optional context updates to apply before dispatching"),
        contextBudgetTokens: z.number().int().min(300).max(30000).optional(),
        conversationId: z.string().optional().describe("Resume a specific prior agy conversation ID"),
        resumeLast: z.boolean().optional().describe("Resume the most recent agy conversation"),
        jsonSchema: z.union([z.string(), z.record(z.string(), z.any())]).optional().describe("Enforce structured JSON output from agy"),
        timeout: z.union([z.string(), z.number()]).optional().describe("Wall-clock timeout (e.g. '15m' or ms)"),
        stallTimeout: z.union([z.string(), z.number()]).optional().describe("Stall timeout with no stream output (e.g. '5m')"),
        addDirs: z.array(z.string()).optional().describe("Extra workspace directories passed to agy --add-dir"),
        extraInstructions: z.string().optional().describe("Extra directives appended to the task"),
        forceModel: z.boolean().optional().describe("Disable automatic quota fallback chain"),
        async: z.boolean().optional().describe("Return immediately with runId and poll via agy_run_status"),
      },
    },
    async (args) => {
      const result = await core.runner.dispatch(args);
      if (args.compact === false || args.async) {
        return toToolJson(
          args.async
            ? { ...result, dashboardUrl: core.getBridgeBaseUrl() ? `${core.getBridgeBaseUrl()}/` : null }
            : result,
        );
      }
      return toToolJson(
        compactRunView(result, {
          maxResponseChars: args.maxResponseChars ?? 2400,
          dashboardBaseUrl: core.getBridgeBaseUrl(),
        }),
      );
    },
  );

  server.registerTool(
    "agy_run_status",
    {
      description: "Get status, progress, token usage, touched files, and final response for a relay run.",
      inputSchema: {
        runId: z.string().min(1),
        verbose: z.boolean().optional().describe("Return full untruncated record including skillSuggestions and all artifacts (default false)"),
        maxResponseChars: z.number().int().min(200).max(40000).optional(),
      },
    },
    async ({ runId, verbose, maxResponseChars }) => {
      const run = core.runner.getRun(runId);
      if (!run) return toToolError(`Run "${runId}" not found`);
      if (verbose) return toToolJson(run);
      return toToolJson(
        compactRunView(run, {
          maxResponseChars: maxResponseChars ?? 2400,
          dashboardBaseUrl: core.getBridgeBaseUrl(),
        }),
      );
    },
  );

  server.registerTool(
    "agy_run_list",
    {
      description: "List recent and currently active Antigravity subagent runs.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
        status: z.string().optional(),
      },
    },
    async ({ limit, status }) => {
      const runs = core.runner.listRuns({ limit: limit || 20, status: status || null }).map((r) => ({
        runId: r.runId,
        status: r.status,
        preset: r.preset,
        model: r.model,
        effort: r.effort,
        mode: r.mode,
        contextId: r.contextId,
        conversationId: r.conversationId,
        startedAt: r.startedAt,
        durationMs: r.durationMs,
        touchedCount: Array.isArray(r.touchedFiles) ? r.touchedFiles.length : 0,
        error: r.error,
      }));
      return toToolJson({ runs, bridgeBaseUrl: core.getBridgeBaseUrl() });
    },
  );

  server.registerTool(
    "agy_run_cancel",
    {
      description: "Cancel an active running Antigravity subagent job.",
      inputSchema: { runId: z.string().min(1) },
    },
    async ({ runId }) => toToolJson(core.runner.cancelRun(runId)),
  );

  server.registerTool(
    "agy_models",
    {
      description: "List live available Antigravity models (from `agy models`) and current quota cooldown state.",
      inputSchema: {
        refresh: z.boolean().optional().describe("Bypass cache and re-query `agy models`"),
        clearQuota: z.string().optional().describe("Optional model/family to clear from quota cooldown, or '*' for all"),
      },
    },
    async ({ refresh, clearQuota }) => {
      if (clearQuota) {
        core.modelManager.clearQuota(clearQuota === "*" ? null : clearQuota);
      }
      const catalog = core.modelManager.listModels({ refresh: Boolean(refresh) });
      return toToolJson({ ...catalog, quota: core.modelManager.getQuotaState() });
    },
  );

  server.registerTool(
    "agy_presets",
    {
      description: "List, inspect, create/update, or delete named Antigravity execution presets.",
      inputSchema: {
        action: z.enum(["list", "get", "upsert", "delete"]).default("list"),
        name: z.string().optional(),
        config: z.record(z.string(), z.any()).optional(),
        setDefault: z.boolean().optional(),
      },
    },
    async ({ action, name, config, setDefault }) => {
      if (action === "list") return toToolJson(core.presetManager.list());
      if (!name) return toToolError(`action="${action}" requires "name"`);
      if (action === "get") {
        const preset = core.presetManager.get(name);
        return preset ? toToolJson(preset) : toToolError(`Preset "${name}" not found`);
      }
      if (action === "upsert") {
        if (!config) return toToolError('action="upsert" requires "config"');
        return toToolJson(core.presetManager.upsert(name, config, { setDefault: Boolean(setDefault) }));
      }
      const deleted = core.presetManager.remove(name);
      return deleted ? toToolJson({ deleted: name }) : toToolError(`Preset "${name}" not found`);
    },
  );

  server.registerTool(
    "agy_skills",
    {
      description:
        "Inspect indexed Claude/Antigravity/workspace skills or preview which skills will be auto-routed & injected for a given task and file list.",
      inputSchema: {
        action: z.enum(["list", "match"]).default("list"),
        cwd: z.string().optional(),
        task: z.string().optional(),
        targetFiles: z.array(z.string()).optional(),
        skills: SkillsOptionSchema,
      },
    },
    async ({ action, cwd, task, targetFiles, skills }) => {
      if (action === "list") {
        const idx = core.skillIndexer.index({ cwd: cwd || null });
        return toToolJson({
          rootsScanned: idx.rootsScanned,
          autoExclude: idx.autoExclude,
          total: idx.skills.length,
          skills: idx.skills.map((s) => ({
            name: s.name,
            source: s.source,
            estimatedTokens: s.estimatedTokens,
            description: s.description.slice(0, 180),
          })),
        });
      }
      const skillOptions = typeof skills === "object" && !Array.isArray(skills) ? skills : {};
      const matched = core.skillRouter.select({
        cwd: cwd || null,
        task: task || "",
        targetFiles: targetFiles || [],
        skillOptions,
      });
      return toToolJson({
        mode: matched.mode,
        selected: matched.selected,
        missing: matched.missing,
        suggestions: matched.suggestions,
        usedTokens: matched.usedTokens,
        tokenBudget: matched.tokenBudget,
      });
    },
  );

  server.registerTool(
    "agy_mcps",
    {
      description: "Discover MCP servers configured across Antigravity, Claude Code, workspace .mcp.json, and relay registry.",
      inputSchema: {
        cwd: z.string().optional(),
      },
    },
    async ({ cwd }) => {
      const d = core.mcpCatalog.discover({ cwd: cwd || null });
      return toToolJson({
        servers: d.servers,
        antigravityGlobalEnabled: d.antigravityGlobalEnabled,
      });
    },
  );

  server.registerTool(
    "agy_context_get",
    {
      description: "Read the structured shared context blackboard for a repo or explicit contextId.",
      inputSchema: {
        contextId: z.string().optional(),
        cwd: z.string().optional(),
        format: z.enum(["json", "markdown"]).default("json"),
        tokenBudget: z.number().int().min(300).max(30000).optional(),
      },
    },
    async ({ contextId, cwd, format, tokenBudget }) => {
      const id = core.blackboard.resolveId({ contextId, cwd });
      if (format === "markdown") {
        const proj = core.blackboard.renderForBrief(id, { cwd: cwd || null, tokenBudget: tokenBudget || 6000 });
        return toToolJson({ contextId: id, ...proj });
      }
      const doc = core.blackboard.get(id, { createIfMissing: true, repoPath: cwd || null });
      return toToolJson(doc);
    },
  );

  server.registerTool(
    "agy_context_update",
    {
      description:
        "Update the structured shared context blackboard (goal, architecture, conventions, decisions, pinned files, findings, open questions) shared between Claude Code and Antigravity.",
      inputSchema: {
        contextId: z.string().optional(),
        cwd: z.string().optional(),
        expectedRevision: z.number().int().optional().describe("Optional optimistic concurrency guard"),
        patch: ContextPatchSchema,
      },
    },
    async ({ contextId, cwd, expectedRevision, patch }) => {
      const id = core.blackboard.resolveId({ contextId, cwd });
      const updated = core.blackboard.update(id, patch, {
        author: "claude",
        expectedRevision: expectedRevision ?? null,
        repoPath: cwd || null,
      });
      return toToolJson({
        contextId: updated.meta.id,
        revision: updated.meta.revision,
        updatedAt: updated.meta.updatedAt,
        counts: {
          decisions: updated.decisions.length,
          conventions: updated.conventions.length,
          pinnedFiles: updated.pinnedFiles.length,
          findings: updated.findings.length,
          openQuestions: updated.openQuestions.filter((q) => !q.resolved).length,
          runHistory: updated.runHistory.length,
        },
      });
    },
  );

  server.registerTool(
    "agy_context_list",
    {
      description: "List all structured shared context blackboards stored by the relay.",
      inputSchema: {},
    },
    async () => toToolJson({ contexts: core.blackboard.list() }),
  );

  server.registerTool(
    "agy_context_delete",
    {
      description: "Delete a shared context blackboard by ID.",
      inputSchema: { contextId: z.string().min(1) },
    },
    async ({ contextId }) => {
      const deleted = core.blackboard.delete(contextId);
      return deleted ? toToolJson({ deleted: contextId }) : toToolError(`Context "${contextId}" not found`);
    },
  );

  return server;
}

export function compactRunView(run, { maxResponseChars = 2400, dashboardBaseUrl = null } = {}) {
  const savings = computeTokenSavings(run);
  const fullResp = String(run.response || "");
  const truncated = fullResp.length > maxResponseChars;
  const response = truncated
    ? `${fullResp.slice(0, maxResponseChars)}\n...[+${fullResp.length - maxResponseChars} chars; call agy_run_status(runId, {verbose:true}) or inspect resultPath]`
    : fullResp;

  return {
    runId: run.runId,
    status: run.status,
    ...(run.label ? { label: run.label } : {}),
    model: run.model,
    mode: run.mode,
    ...(run.preset ? { preset: run.preset } : {}),
    ...(run.conversationId ? { conversationId: run.conversationId } : {}),
    durationMs: run.durationMs,
    ...(run.status === "running" && run.progress ? { progress: run.progress } : {}),
    tokens: {
      agyTotal: savings.agyTotalTokens,
      returned: savings.returnedToClaudeTokens,
      estClaudeSaved: savings.estimatedClaudeSavedTokens,
    },
    ...(Array.isArray(run.touchedFiles) && run.touchedFiles.length > 0 ? { touchedFiles: run.touchedFiles } : {}),
    ...(run.readOnlyViolation ? { readOnlyViolation: true } : {}),
    ...(Array.isArray(run.blockedMcpCalls) && run.blockedMcpCalls.length > 0
      ? { blockedMcpCalls: run.blockedMcpCalls.map((b) => `${b.serverName}/${b.mcpTool || "*"}`) }
      : {}),
    ...(run.selectedSkills?.length ? { skills: run.selectedSkills.map((s) => s.name) } : {}),
    ...(run.structuredOutput !== null && run.structuredOutput !== undefined
      ? { structuredOutput: run.structuredOutput }
      : { response }),
    ...(run.error ? { error: run.error } : {}),
    ...(run.artifacts?.resultPath ? { resultPath: run.artifacts.resultPath } : {}),
    ...(dashboardBaseUrl ? { dashboardUrl: `${dashboardBaseUrl}/?run=${encodeURIComponent(run.runId)}` } : {}),
  };
}

function toToolJson(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
  };
}

function toToolError(message) {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: message }) }],
  };
}
