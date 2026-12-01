import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { estimateTokens } from "../utils.mjs";

export function summarizeToolCall(toolName, params = {}) {
  if (!toolName) return "tool";
  const p = params && typeof params === "object" ? params : {};
  if (toolName === "call_mcp_tool") {
    const srv = p.ServerName || p.serverName || "mcp";
    const fn = p.ToolName || p.toolName || "call";
    return `MCP ${srv} -> ${fn}`;
  }
  if (toolName === "view_file" || toolName === "read_file" || toolName === "write_to_file" || toolName === "write_file") {
    const target = p.AbsolutePath || p.TargetFile || p.Path || p.file_path || "";
    return `${toolName} ${target ? basename(String(target)) : ""}`.trim();
  }
  if (toolName === "replace_file_content" || toolName === "multi_replace_file_content" || toolName === "edit_file") {
    const target = p.TargetFile || p.Path || "";
    return `${toolName} ${target ? basename(String(target)) : ""}`.trim();
  }
  if (toolName === "run_command") {
    const cmd = String(p.CommandLine || p.command || "").trim();
    return cmd ? `run: ${cmd.slice(0, 72)}${cmd.length > 72 ? "..." : ""}` : "run_command";
  }
  if (toolName === "grep_search" || toolName === "find_by_name") {
    const q = p.Query || p.Pattern || p.query || "";
    return `${toolName} ${q ? `"${String(q).slice(0, 48)}"` : ""}`.trim();
  }
  if (toolName === "invoke_subagent") {
    const role = p.Role || p.TypeName || "subagent";
    return `nested subagent: ${role}`;
  }
  if (toolName === "browser_subagent") {
    return `browser subagent: ${String(p.TaskName || p.Task || "").slice(0, 56)}`;
  }
  return toolName;
}

export function applyStreamEventToTrace(trace, evt, nowIso = new Date().toISOString()) {
  if (!evt || typeof evt !== "object") return trace;
  if (evt.event === "init" && evt.init) {
    trace.model = evt.init.model || trace.model;
    trace.availableToolsCount = Array.isArray(evt.init.tools) ? evt.init.tools.length : trace.availableToolsCount;
    trace.currentActivity = "Initialized session";
    return trace;
  }

  if (evt.event === "step_update" && evt.step_update) {
    const su = evt.step_update;
    const idx = Number.isInteger(su.step_index) ? su.step_index : trace.steps.length;
    let step = trace.steps.find((s) => s.stepIndex === idx);
    if (!step) {
      step = {
        stepIndex: idx,
        stepType: su.step_type || "unknown",
        state: su.state || "ACTIVE",
        toolName: su.tool_name || su.tool_info?.name || null,
        summary: "",
        parameters: null,
        outputPreview: null,
        error: null,
        textPreview: "",
        durationMs: null,
        usage: null,
        startedAt: nowIso,
        updatedAt: nowIso,
      };
      trace.steps.push(step);
      trace.steps.sort((a, b) => a.stepIndex - b.stepIndex);
    }

    step.stepType = su.step_type || step.stepType;
    step.state = su.state || step.state;
    step.updatedAt = nowIso;
    if (typeof su.duration_seconds === "number") {
      step.durationMs = Math.round(su.duration_seconds * 1000);
    }
    if (su.usage) {
      step.usage = su.usage;
    }

    if (step.stepType === "tool") {
      const info = su.tool_info || {};
      step.toolName = su.tool_name || info.name || step.toolName;
      if (info.parameters) step.parameters = info.parameters;
      step.summary = summarizeToolCall(step.toolName, step.parameters);
      if (typeof info.output === "string") {
        step.outputPreview = info.output.slice(0, 500);
      }
      if (info.error) {
        step.error = info.error.message || JSON.stringify(info.error);
      }
      if (step.state === "ACTIVE") {
        trace.currentActivity = step.summary;
      } else if (step.state === "ERROR") {
        trace.currentActivity = `Error in ${step.summary}`;
      } else {
        trace.currentActivity = `Finished ${step.summary}`;
      }
    } else if (step.stepType === "agent_response") {
      if (typeof su.text_delta === "string") {
        step.textPreview = `${step.textPreview}${su.text_delta}`.slice(-1200);
      }
      step.summary = step.state === "ACTIVE" ? "Streaming response" : "Agent response";
      if (step.state === "ACTIVE") trace.currentActivity = "Writing response";
    } else if (step.stepType === "user_input") {
      step.summary = "Received brief";
    } else {
      step.summary = step.stepType;
      if (step.state === "ACTIVE") trace.currentActivity = step.stepType;
    }
  } else if (evt.event === "result" && evt.result) {
    trace.currentActivity = evt.result.status === "SUCCESS" ? "Completed" : `Ended (${evt.result.status})`;
  }

  trace.toolCallsCount = trace.steps.filter((s) => s.stepType === "tool").length;
  trace.toolErrorsCount = trace.steps.filter((s) => s.stepType === "tool" && s.state === "ERROR").length;
  trace.nestedSubagentCount = trace.steps.filter(
    (s) => s.toolName === "invoke_subagent" || s.toolName === "browser_subagent",
  ).length;
  return trace;
}

export function createEmptyTrace() {
  return {
    model: null,
    availableToolsCount: 0,
    currentActivity: "Starting",
    toolCallsCount: 0,
    toolErrorsCount: 0,
    nestedSubagentCount: 0,
    steps: [],
  };
}

export function parseEventsFileToTrace(eventsPath) {
  const trace = createEmptyTrace();
  if (!eventsPath || !existsSync(eventsPath)) return trace;
  const raw = readFileSync(eventsPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      applyStreamEventToTrace(trace, JSON.parse(trimmed));
    } catch {
      // Skip partial or non-JSON lines while writer is active
    }
  }
  return trace;
}

export function computeTokenSavings(run) {
  const agyInput = Number(run?.usage?.input_tokens || 0);
  const agyOutput = Number(run?.usage?.output_tokens || 0);
  const agyThinking = Number(run?.usage?.thinking_tokens || 0);
  const agyTotal = Number(run?.usage?.total_tokens || agyInput + agyOutput + agyThinking);
  const returnedToClaude = estimateTokens(run?.response || "");
  const estimatedClaudeSaved = Math.max(0, agyTotal - returnedToClaude);
  return {
    agyInputTokens: agyInput,
    agyOutputTokens: agyOutput,
    agyThinkingTokens: agyThinking,
    agyTotalTokens: agyTotal,
    returnedToClaudeTokens: returnedToClaude,
    estimatedClaudeSavedTokens: estimatedClaudeSaved,
  };
}
