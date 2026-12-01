import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  buildChildEnv,
  DATA_DIR,
  ensureDir,
  getGitTouchedFiles,
  getGitWorktreeFingerprint,
  readJsonSafe,
  writeJsonAtomic,
} from "../utils.mjs";
import { buildRelayBrief, extractBlackboardUpdates } from "./brief-builder.mjs";
import {
  BRIDGE_AGY_SERVER_NAME,
  buildAgyArgv,
  killProcessTree,
  stageRelayPlugin,
} from "./process-utils.mjs";
import {
  applyStreamEventToTrace,
  computeTokenSavings,
  createEmptyTrace,
  parseEventsFileToTrace,
} from "./telemetry.mjs";

export { buildAgyArgv };

export class AgyRunner extends EventEmitter {
  constructor({ modelManager, presetManager, skillRouter, blackboard, mcpCatalog, mcpBridge, dataDir, spawnFn, getBridgeBaseUrl }) {
    super();
    this.modelManager = modelManager;
    this.presetManager = presetManager;
    this.skillRouter = skillRouter;
    this.blackboard = blackboard;
    this.mcpCatalog = mcpCatalog;
    this.mcpBridge = mcpBridge;
    this.runsDir = ensureDir(join(dataDir || DATA_DIR, "runs"));
    this.spawnFn = spawnFn || spawn;
    this.getBridgeBaseUrl = getBridgeBaseUrl || (() => null);
    this.activeRuns = new Map(); // runId -> { record, child, cancel(), promise }
  }

  listRuns({ limit = 30, status = null } = {}) {
    const byId = new Map();
    if (existsSync(this.runsDir)) {
      for (const dirName of readdirSync(this.runsDir)) {
        const res = readJsonSafe(join(this.runsDir, dirName, "result.json"), null);
        if (res) byId.set(res.runId, res);
      }
    }
    for (const [id, active] of this.activeRuns.entries()) {
      byId.set(id, active.record);
    }
    let items = [...byId.values()];
    if (status) items = items.filter((r) => r.status === status);
    items.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    return items.slice(0, limit);
  }

  getRun(runId) {
    const active = this.activeRuns.get(runId);
    if (active) return active.record;
    return readJsonSafe(join(this.runsDir, runId, "result.json"), null);
  }

  getRunTrace(runId) {
    const active = this.activeRuns.get(runId);
    const record = active ? active.record : readJsonSafe(join(this.runsDir, runId, "result.json"), null);
    if (!record) return null;
    const trace = active?.trace || parseEventsFileToTrace(record.artifacts?.eventsPath);
    const brief =
      record.artifacts?.briefPath && existsSync(record.artifacts.briefPath)
        ? readFileSync(record.artifacts.briefPath, "utf8")
        : "";
    return {
      run: record,
      trace,
      tokenSavings: computeTokenSavings(record),
      brief,
    };
  }

  getDashboardSnapshot({ limit = 40 } = {}) {
    const runs = this.listRuns({ limit });
    const enriched = runs.map((run) => {
      const active = this.activeRuns.get(run.runId);
      const trace = active?.trace || parseEventsFileToTrace(run.artifacts?.eventsPath);
      const tokenSavings = computeTokenSavings(run);
      return {
        runId: run.runId,
        label: run.label || "",
        task: run.task || "",
        status: run.status,
        cwd: run.cwd,
        preset: run.preset,
        model: run.model,
        effort: run.effort,
        mode: run.mode,
        responseStyle: run.responseStyle || "terse",
        contextId: run.contextId,
        conversationId: run.conversationId,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        durationMs: run.status === "running" ? Date.now() - Date.parse(run.startedAt) : run.durationMs,
        currentActivity:
          run.status === "running"
            ? trace.currentActivity
            : run.status === "completed"
              ? "Completed"
              : run.error || run.status,
        toolCallsCount: trace.toolCallsCount,
        toolErrorsCount: trace.toolErrorsCount,
        nestedSubagentCount: trace.nestedSubagentCount,
        stepsCount: trace.steps.length,
        recentSteps: trace.steps.slice(-6).map((s) => ({
          stepIndex: s.stepIndex,
          stepType: s.stepType,
          state: s.state,
          toolName: s.toolName,
          summary: s.summary,
          durationMs: s.durationMs,
          error: s.error,
        })),
        selectedSkills: (run.selectedSkills || []).map((s) => s.name),
        selectedMcps: (run.selectedMcps || []).map((m) => m.name),
        blockedMcpCalls: run.blockedMcpCalls || [],
        touchedFiles: run.touchedFiles || [],
        readOnlyViolation: run.readOnlyViolation,
        usage: run.usage,
        tokenSavings,
        error: run.error,
      };
    });

    const activeRuns = enriched.filter((r) => r.status === "running");
    const totals = enriched.reduce(
      (acc, r) => {
        acc.totalRuns += 1;
        if (r.status === "completed") acc.completedRuns += 1;
        if (r.status === "failed" || r.status === "timeout" || r.status === "stalled") acc.failedRuns += 1;
        acc.agyTotalTokens += r.tokenSavings.agyTotalTokens;
        acc.returnedToClaudeTokens += r.tokenSavings.returnedToClaudeTokens;
        acc.estimatedClaudeSavedTokens += r.tokenSavings.estimatedClaudeSavedTokens;
        acc.totalToolCalls += r.toolCallsCount;
        acc.blockedMcpCalls += r.blockedMcpCalls.length;
        return acc;
      },
      {
        activeCount: activeRuns.length,
        totalRuns: 0,
        completedRuns: 0,
        failedRuns: 0,
        agyTotalTokens: 0,
        returnedToClaudeTokens: 0,
        estimatedClaudeSavedTokens: 0,
        totalToolCalls: 0,
        blockedMcpCalls: 0,
      },
    );

    return {
      ts: new Date().toISOString(),
      bridgeBaseUrl: this.getBridgeBaseUrl(),
      totals,
      activeRuns,
      runs: enriched,
      quota: this.modelManager.getQuotaState(),
      contexts: this.blackboard.list(),
    };
  }

  cancelRun(runId) {
    const active = this.activeRuns.get(runId);
    if (!active) return { cancelled: false, reason: "Run is not active" };
    active.cancel("Cancelled by caller");
    return { cancelled: true, runId };
  }

  async dispatch(request) {
    if (!request || !String(request.task || "").trim()) {
      throw new Error("dispatch requires a non-empty 'task'");
    }
    const started = this._prepareAndLaunch(request);
    if (request.async) {
      return {
        runId: started.record.runId,
        status: "running",
        preset: started.record.preset,
        model: started.record.model,
        effort: started.record.effort,
        mode: started.record.mode,
        contextId: started.record.contextId,
        selectedSkills: started.record.selectedSkills,
        selectedMcps: started.record.selectedMcps,
        startedAt: started.record.startedAt,
      };
    }
    return started.promise;
  }

  _prepareAndLaunch(request) {
    const cwd = resolve(request.cwd || process.cwd());
    if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);

    const runId = `run-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}-${randomUUID().slice(0, 6)}`;
    const runDir = ensureDir(join(this.runsDir, runId));
    const resolved = this.presetManager.resolveRunConfig(request);

    const modelPlan = this.modelManager.resolveModelAndEffort({
      model: resolved.model,
      modelFamily: resolved.modelFamily,
      effort: resolved.effort,
      fallbackChain: resolved.fallbackChain,
      forceModel: resolved.forceModel,
    });

    const useContext = request.useContext !== false;
    const contextId = useContext
      ? this.blackboard.resolveId({ contextId: request.contextId, cwd })
      : null;

    let contextProj = { rendered: "", tokens: 0, revision: 0 };
    if (contextId) {
      if (request.contextPatch && typeof request.contextPatch === "object") {
        this.blackboard.update(contextId, request.contextPatch, { author: "claude", repoPath: cwd });
      }
      contextProj = this.blackboard.renderForBrief(contextId, {
        cwd,
        tokenBudget: resolved.contextBudgetTokens,
      });
    }

    const skillResult = this.skillRouter.select({
      cwd,
      task: request.task,
      targetFiles: request.targetFiles || [],
      skillOptions: resolved.skills,
    });

    const mcpPlan = this.mcpCatalog.resolveForRun({
      cwd,
      mcpOptions: resolved.mcps,
    });

    const bridgeBaseUrl = this.getBridgeBaseUrl();
    const shouldMountBridge = Boolean(
      bridgeBaseUrl &&
        this.mcpBridge &&
        (mcpPlan.bridgedServers.length > 0 || (mcpPlan.enableBlackboardTools && contextId)),
    );

    const stagingDir = join(runDir, "staging");
    const guardAuditPath = join(runDir, "mcp-guard.jsonl");
    let hasStagingDir = false;

    const nativeAllowedNames = mcpPlan.nativeGlobalAllowed.map((s) => s.name);
    const bridgedNamesSet = new Set(mcpPlan.bridgedServers.map((s) => s.name));
    const allowedGuardServers = [
      ...nativeAllowedNames,
      ...(shouldMountBridge ? [BRIDGE_AGY_SERVER_NAME] : []),
    ];
    // Block both explicitly disallowed global MCPs AND any global MCP routed via bridge (so tool filters cannot be bypassed natively)
    const disallowedGuardServers = [
      ...new Set([
        ...mcpPlan.disallowedGlobalMcps,
        ...mcpPlan.bridgedServers.map((s) => s.name).filter((n) => !nativeAllowedNames.includes(n)),
      ]),
    ];

    const guardPolicy = {
      allowedServers: allowedGuardServers,
      disallowedServers: disallowedGuardServers,
      allowTools: resolved.mcps.allowTools || {},
      denyTools: resolved.mcps.denyTools || {},
      strict: resolved.mcps.mode !== "all",
      auditLogPath: guardAuditPath,
    };

    if (shouldMountBridge) {
      this.mcpBridge.createSession({
        runId,
        contextId,
        cwd,
        bridgedServers: mcpPlan.bridgedServers,
        enableBlackboardTools: mcpPlan.enableBlackboardTools,
      });
    }

    const shouldStageRelayPlugin = Boolean(
      shouldMountBridge || disallowedGuardServers.length > 0 || guardPolicy.strict,
    );
    if (shouldStageRelayPlugin) {
      stageRelayPlugin(stagingDir, {
        bridgeUrl: shouldMountBridge ? `${bridgeBaseUrl}/mcp/bridge/${runId}` : null,
        guardPolicy,
      });
      hasStagingDir = true;
    }

    if (resolved.skills.mode === "stage" && skillResult._selectedSkills?.length > 0) {
      this.skillRouter.stageSkillsToDir(skillResult._selectedSkills, stagingDir);
      hasStagingDir = true;
    }

    const brief = buildRelayBrief({
      task: request.task,
      mode: resolved.mode,
      responseStyle: resolved.responseStyle,
      targetFiles: request.targetFiles || [],
      doNotTouch: request.doNotTouch || [],
      gates: request.gates || [],
      acceptance: request.acceptance || [],
      contextRendered: contextProj.rendered,
      contextId,
      skillsRendered: resolved.skills.mode === "stage" ? "" : skillResult.rendered,
      mcpPlan,
      bridgeMounted: shouldMountBridge,
      bridgeServerName: BRIDGE_AGY_SERVER_NAME,
      mcpGuardEnforced: shouldStageRelayPlugin,
      extraInstructions: request.extraInstructions || "",
      jsonSchema: request.jsonSchema || null,
    });

    const briefPath = join(runDir, "brief.txt");
    writeFileSync(briefPath, brief, "utf8");

    const record = {
      schema: "agy-relay.run.v1",
      runId,
      label: request.label ? String(request.label).slice(0, 120) : "",
      task: String(request.task || "").trim().slice(0, 500),
      status: "running",
      cwd,
      preset: resolved.presetName,
      model: modelPlan.selected.model,
      effort: modelPlan.selected.resolvedEffort,
      mode: resolved.mode,
      responseStyle: resolved.responseStyle,
      contextId,
      contextRevisionBefore: contextProj.revision,
      quotaSkipped: modelPlan.quotaSkipped,
      selectedSkills: skillResult.selected,
      skillSuggestions: skillResult.suggestions,
      missingSkills: skillResult.missing,
      selectedMcps: mcpPlan.selected.map((s) => ({ name: s.name, source: s.source, transport: s.transport })),
      bridgedMcps: [...bridgedNamesSet],
      disallowedGlobalMcps: mcpPlan.disallowedGlobalMcps,
      missingMcps: mcpPlan.missing,
      bridgeMounted: shouldMountBridge,
      bridgeServerName: shouldMountBridge ? BRIDGE_AGY_SERVER_NAME : null,
      mcpGuardEnforced: shouldStageRelayPlugin,
      blockedMcpCalls: [],
      conversationId: request.conversationId || null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: 0,
      attempts: [],
      progress: { steps: 0, lastStepType: null, lastEventAt: new Date().toISOString() },
      usage: null,
      response: "",
      structuredOutput: null,
      touchedFiles: null,
      readOnlyViolation: null,
      error: null,
      artifacts: {
        runDir,
        briefPath,
        eventsPath: join(runDir, "events.jsonl"),
        stderrPath: join(runDir, "stderr.txt"),
        guardAuditPath,
        resultPath: join(runDir, "result.json"),
      },
    };

    writeJsonAtomic(record.artifacts.resultPath, record);

    let cancelRequested = false;
    let cancelReason = null;
    let currentKill = null;

    const trace = createEmptyTrace();
    const activeEntry = {
      record,
      trace,
      cancel: (reason) => {
        cancelRequested = true;
        cancelReason = reason || "Cancelled";
        if (currentKill) currentKill();
      },
      promise: null,
    };
    this.activeRuns.set(runId, activeEntry);
    this.emit("event", {
      runId,
      type: "run_started",
      label: record.label,
      task: record.task,
      model: record.model,
      preset: record.preset,
      mode: record.mode,
    });

    const runPromise = (async () => {
      const beforeFp =
        resolved.mode === "read-only" ? getGitWorktreeFingerprint(cwd, [runDir]) : null;
      const candidates = [modelPlan.selected, ...modelPlan.fallbacks];
      const t0 = Date.now();
      let finalOutcome = null;

      try {
        for (let idx = 0; idx < candidates.length; idx += 1) {
          if (cancelRequested) break;
          const cand = candidates[idx];
          record.model = cand.model;
          record.effort = cand.resolvedEffort;

          const outcome = await this._executeAttempt({
            record,
            candidate: cand,
            resolved,
            request,
            brief,
            cwd,
            stagingDir: hasStagingDir ? stagingDir : null,
            attemptNum: idx + 1,
            onKillRegister: (fn) => {
              currentKill = fn;
            },
            isCancelled: () => cancelRequested,
          });

          record.attempts.push({
            attempt: idx + 1,
            model: cand.model,
            effort: cand.resolvedEffort,
            status: outcome.status,
            exitCode: outcome.exitCode,
            durationMs: outcome.durationMs,
            error: outcome.error,
          });
          finalOutcome = outcome;

          const quotaText = `${outcome.error || ""}\n${outcome.stderrTail.join("\n")}\n${outcome.response || ""}`;
          const isQuota =
            outcome.status !== "completed" &&
            !cancelRequested &&
            this.modelManager.detectQuotaError(quotaText);

          if (isQuota && cand.model && !resolved.forceModel && idx + 1 < candidates.length) {
            this.modelManager.markQuotaExhausted(cand.model, outcome.error || "quota limit");
            this.emit("event", { runId, type: "fallback", from: cand.model, to: candidates[idx + 1].model });
            continue;
          }
          break;
        }

        if (cancelRequested) {
          record.status = "cancelled";
          record.error = cancelReason || "Cancelled";
        } else if (finalOutcome) {
          record.status = finalOutcome.status;
          record.response = finalOutcome.response;
          record.usage = finalOutcome.usage;
          record.error = finalOutcome.error;
          record.conversationId = finalOutcome.conversationId || record.conversationId;
          if (request.jsonSchema && finalOutcome.response) {
            try {
              record.structuredOutput = JSON.parse(finalOutcome.response);
            } catch {
              record.structuredOutput = null;
            }
          }
        }

        record.touchedFiles = getGitTouchedFiles(cwd);
        if (resolved.mode === "read-only" && beforeFp !== null) {
          const afterFp = getGitWorktreeFingerprint(cwd, [runDir]);
          record.readOnlyViolation = afterFp !== null ? beforeFp !== afterFp : null;
        }

        if (existsSync(guardAuditPath)) {
          record.blockedMcpCalls = readFileSync(guardAuditPath, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
              try {
                return JSON.parse(line);
              } catch {
                return null;
              }
            })
            .filter((entry) => entry && entry.decision === "deny");
        }

        if (contextId && record.response) {
          const bbPatch = extractBlackboardUpdates(record.response);
          if (bbPatch) {
            try {
              this.blackboard.update(contextId, bbPatch, { author: "agy", repoPath: cwd });
            } catch {
              // Non-fatal: keep run result intact even if agy emitted malformed update fields
            }
          }
          this.blackboard.recordRun(
            contextId,
            {
              runId,
              conversationId: record.conversationId,
              preset: record.preset,
              model: record.model,
              status: record.status,
              task: request.task,
              touchedFiles: record.touchedFiles || [],
              summary: record.response || record.error || "",
            },
            { repoPath: cwd },
          );
        }
      } finally {
        record.finishedAt = new Date().toISOString();
        record.durationMs = Date.now() - t0;
        writeJsonAtomic(record.artifacts.resultPath, record);
        this.activeRuns.delete(runId);
        if (shouldMountBridge) {
          await this.mcpBridge.closeSession(runId).catch(() => {});
        }
        if (hasStagingDir && existsSync(stagingDir)) {
          rmSync(stagingDir, { recursive: true, force: true });
        }
        this.emit("event", { runId, type: "done", status: record.status });
      }

      return record;
    })();

    activeEntry.promise = runPromise;
    return { record, promise: runPromise };
  }

  _executeAttempt({ record, candidate, resolved, request, brief, cwd, stagingDir, attemptNum, onKillRegister, isCancelled }) {
    return new Promise((resolveAttempt) => {
      const argv = buildAgyArgv({
        cwd,
        stagingDir,
        addDirs: request.addDirs || [],
        candidate,
        mode: resolved.mode,
        conversationId: request.conversationId || null,
        resumeLast: Boolean(request.resumeLast),
        printTimeoutMs: resolved.timeoutMs,
        jsonSchema: request.jsonSchema || null,
        logPath: join(record.artifacts.runDir, `agy-attempt-${attemptNum}.log`),
      });

      const startedAt = Date.now();
      let settled = false;
      let timedOut = false;
      let stalled = false;
      let lastActivityAt = Date.now();
      let responseText = "";
      let streamDeltaText = "";
      let conversationId = record.conversationId;
      let usage = null;
      let resultEventStatus = null;
      const stderrTail = [];

      const child = this.spawnFn("agy", argv, {
        cwd,
        env: buildChildEnv({ PWD: cwd }),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      const killTree = () => killProcessTree(child);
      onKillRegister(killTree);

      const watchdog = setTimeout(() => {
        timedOut = true;
        killTree();
      }, resolved.timeoutMs + 30_000);

      const stallTimer =
        resolved.stallTimeoutMs > 0
          ? setInterval(() => {
              if (Date.now() - lastActivityAt >= resolved.stallTimeoutMs) {
                stalled = true;
                killTree();
              }
            }, Math.min(5000, Math.max(500, Math.floor(resolved.stallTimeoutMs / 4))))
          : null;

      const cleanupTimers = () => {
        clearTimeout(watchdog);
        if (stallTimer) clearInterval(stallTimer);
      };

      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let lineBuf = "";

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        lastActivityAt = Date.now();
        appendFileSync(record.artifacts.eventsPath, `${trimmed}\n`, "utf8");

        let evt;
        try {
          evt = JSON.parse(trimmed);
        } catch {
          streamDeltaText += `${trimmed}\n`;
          return;
        }

        if (evt.conversation_id) {
          conversationId = evt.conversation_id;
          record.conversationId = conversationId;
        }
        const activeEntry = this.activeRuns.get(record.runId);
        if (activeEntry?.trace) {
          applyStreamEventToTrace(activeEntry.trace, evt);
        }
        if (evt.event === "step_update" && evt.step_update) {
          const su = evt.step_update;
          record.progress = {
            steps: Math.max(record.progress.steps, (su.step_index ?? 0) + 1),
            lastStepType: su.step_type || record.progress.lastStepType,
            currentActivity: activeEntry?.trace?.currentActivity || record.progress.currentActivity || null,
            lastEventAt: new Date().toISOString(),
          };
          if (typeof su.text_delta === "string") streamDeltaText += su.text_delta;
          if (su.usage) usage = su.usage;
        } else if (evt.event === "result" && evt.result) {
          resultEventStatus = evt.result.status || null;
          if (typeof evt.result.response === "string") responseText = evt.result.response;
          if (evt.result.usage) usage = evt.result.usage;
          if (evt.result.conversation_id) conversationId = evt.result.conversation_id;
        }

        this.emit("event", {
          runId: record.runId,
          type: "agy_event",
          event: evt,
          currentActivity: activeEntry?.trace?.currentActivity || null,
        });
      };

      child.stdout.on("data", (chunk) => {
        lastActivityAt = Date.now();
        lineBuf += stdoutDecoder.write(chunk);
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop() ?? "";
        for (const l of lines) handleLine(l);
      });

      child.stderr.on("data", (chunk) => {
        lastActivityAt = Date.now();
        appendFileSync(record.artifacts.stderrPath, chunk);
        const txt = stderrDecoder.write(chunk);
        for (const line of txt.split(/\r?\n/)) {
          if (line.trim()) {
            stderrTail.push(line.trim());
            if (stderrTail.length > 30) stderrTail.shift();
          }
        }
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        resolveAttempt({
          status: err?.code === "ENOENT" ? "agy_unavailable" : "failed",
          exitCode: err?.code === "ENOENT" ? 127 : 1,
          durationMs: Date.now() - startedAt,
          response: responseText || streamDeltaText.trim(),
          conversationId,
          usage,
          stderrTail,
          error: err?.message || String(err),
        });
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        if (lineBuf.trim()) handleLine(lineBuf);

        const finalText = (responseText || streamDeltaText).trim();
        let status = "completed";
        let error = null;

        if (isCancelled()) {
          status = "cancelled";
          error = "Cancelled by caller";
        } else if (timedOut) {
          status = "timeout";
          error = `Run exceeded timeout of ${resolved.timeoutMs}ms`;
        } else if (stalled) {
          status = "stalled";
          error = `Run stalled with no output for ${resolved.stallTimeoutMs}ms`;
        } else if (code !== 0 || (resultEventStatus && resultEventStatus !== "SUCCESS")) {
          status = "failed";
          error = stderrTail.slice(-5).join(" | ") || `agy exited with code ${code} (${resultEventStatus || "error"})`;
        }

        resolveAttempt({
          status,
          exitCode: code,
          durationMs: Date.now() - startedAt,
          response: finalText,
          conversationId,
          usage,
          stderrTail,
          error,
        });
      });

      try {
        child.stdin.write(brief, "utf8");
        child.stdin.end();
      } catch (err) {
        stderrTail.push(`stdin write error: ${err?.message || err}`);
      }
    });
  }
}
