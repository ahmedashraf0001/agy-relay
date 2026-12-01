export function buildRelayBrief({
  task,
  mode,
  responseStyle = "terse",
  targetFiles = [],
  doNotTouch = [],
  gates = [],
  acceptance = [],
  contextRendered = "",
  contextId = null,
  skillsRendered = "",
  mcpPlan = null,
  bridgeMounted = false,
  bridgeServerName = "relay_hub",
  mcpGuardEnforced = false,
  extraInstructions = "",
  jsonSchema = null,
}) {
  const sections = [];

  const tokenEconomyRule =
    responseStyle === "human"
      ? "- Write clear, human-readable prose where helpful."
      : responseStyle === "json"
        ? "- Caller is Claude Code (an AI orchestrator), NOT a human. Burn ZERO tokens on prose or markdown fences. Emit ONLY a single minified JSON object."
        : "- Caller is Claude Code (an AI orchestrator), NOT a human. Do NOT waste output tokens on greetings, narration, restating the brief, or explaining obvious code. Be telegraphic and machine-dense: exact file paths, symbols, diffs/findings, exit codes + last line, and blockers ONLY. Target <= 250 output tokens unless the task explicitly asks for a longer document.";

  sections.push(
    [
      "<relay_contract>",
      "You are operating as a delegated Antigravity subagent orchestrated by Claude Code via agy-relay.",
      `- Execution mode: ${mode}. ${
        mode === "read-only"
          ? "DO NOT modify repository files; report analysis/findings only."
          : "You may edit files within scope, but NEVER run git commit or git push (Claude Code reviews and commits)."
      }`,
      "- Stay strictly within the requested scope. No fake data, no silent error swallowing, no unrun gate claims.",
      "- Report real command outputs for any verification gates you run.",
      tokenEconomyRule,
      "</relay_contract>",
    ].join("\n"),
  );

  if (mcpPlan) {
    const mcpLines = ["<mcp_scope>"];
    const allowedNames = mcpPlan.selected.map((s) => s.name);
    if (allowedNames.length > 0) {
      mcpLines.push(`Allowed external MCP servers for this run: ${allowedNames.join(", ")}.`);
    } else {
      mcpLines.push("External MCP servers are DISABLED for this run unless explicitly provided by the relay bridge.");
    }
    if (mcpPlan.disallowedGlobalMcps.length > 0) {
      mcpLines.push(
        `DO NOT call tools from these globally installed MCP servers for this task${mcpGuardEnforced ? " (enforced by a PreToolUse hard-deny hook)" : ""}: ${mcpPlan.disallowedGlobalMcps.join(", ")}.`,
      );
    }
    if (bridgeMounted) {
      mcpLines.push(
        `The relay bridge MCP server is mounted as ServerName="${bridgeServerName}" (works in both read-only and write modes). Use it to call blackboard_* tools to read/update shared context and any bridged <server>__<tool> tools.`,
      );
    }
    mcpLines.push("</mcp_scope>");
    sections.push(mcpLines.join("\n"));
  }

  if (contextRendered) {
    sections.push(`<shared_context id="${contextId || "default"}">\n${contextRendered}\n</shared_context>`);
  }

  if (skillsRendered) {
    sections.push(
      `<injected_skills>\nFollow these relevant skills provided by the orchestrator:\n\n${skillsRendered}\n</injected_skills>`,
    );
  }

  const taskBlock = ["<task>", String(task || "").trim()];
  if (targetFiles.length > 0) {
    taskBlock.push("", `Target / focus files:\n${targetFiles.map((f) => `- ${f}`).join("\n")}`);
  }
  if (doNotTouch.length > 0) {
    taskBlock.push("", `Do NOT touch:\n${doNotTouch.map((f) => `- ${f}`).join("\n")}`);
  }
  if (acceptance.length > 0) {
    taskBlock.push("", `Acceptance criteria:\n${acceptance.map((a) => `- ${a}`).join("\n")}`);
  }
  if (gates.length > 0) {
    taskBlock.push("", `Verification gates to run:\n${gates.map((g) => `- ${g}`).join("\n")}`);
  }
  if (extraInstructions) {
    taskBlock.push("", `Additional instructions:\n${extraInstructions}`);
  }
  taskBlock.push("</task>");
  sections.push(taskBlock.join("\n"));

  if (!jsonSchema) {
    if (responseStyle === "json") {
      sections.push(
        [
          "<output_format>",
          'Return ONLY minified JSON: {"done":["path: change"],"gates":[{"cmd":"...","ok":true,"tail":"..."}],"risks":["..."]}',
          "</output_format>",
        ].join("\n"),
      );
    } else if (responseStyle === "terse") {
      sections.push(
        [
          "<output_format>",
          "Strict terse machine-handoff format (no intro/outro prose, no code dumps unless requested):",
          "DONE: <semicolon-separated `path: what changed/found`>",
          "GATES: <`cmd => PASS|FAIL (last line)` or `NOT RUN (reason)`>",
          "RISKS: <`none` or short blockers/decisions>",
          ...(contextId
            ? [
                'Optional shared-context tag if new durable facts were found: <blackboard_updates>{"addDecisions":[...],"addFindings":[...],"pinFiles":[...]}</blackboard_updates>',
              ]
            : []),
          "</output_format>",
        ].join("\n"),
      );
    } else {
      sections.push(
        [
          "<output_format>",
          "End your response with concise sections:",
          "## Done (files changed or analyzed, one bullet each)",
          "## Gates (exact command -> PASS/FAIL and last output line, or NOT RUN + reason)",
          "## Notes / Risks (decisions made, edge cases, follow-ups for Claude Code)",
          ...(contextId
            ? [
                "If you discovered architectural decisions, findings, or key files to preserve in shared context, optionally include at the very end:",
                '<blackboard_updates>{"addDecisions":[{"title":"...","rationale":"..."}],"addFindings":[{"topic":"...","summary":"...","severity":"info|warn|high"}],"pinFiles":[{"path":"...","note":"..."}]}</blackboard_updates>',
              ]
            : []),
          "</output_format>",
        ].join("\n"),
      );
    }
  }

  return sections.join("\n\n");
}

export function extractBlackboardUpdates(text) {
  if (!text) return null;
  const match = /<blackboard_updates>\s*([\s\S]*?)\s*<\/blackboard_updates>/i.exec(String(text));
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
