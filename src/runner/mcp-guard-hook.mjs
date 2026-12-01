import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function evaluateMcpGuardPolicy(toolCall, policy) {
  const toolName = String(toolCall?.name || "");
  const args = toolCall?.args && typeof toolCall.args === "object" ? toolCall.args : {};
  const allowedServers = new Set((policy?.allowedServers || []).map(String));
  const disallowedServers = new Set((policy?.disallowedServers || []).map(String));
  const allowTools = policy?.allowTools || {};
  const denyTools = policy?.denyTools || {};
  const strict = policy?.strict !== false;

  let serverName = null;
  let mcpTool = null;

  if (toolName === "call_mcp_tool") {
    serverName = String(args.ServerName ?? args.serverName ?? "").trim();
    mcpTool = String(args.ToolName ?? args.toolName ?? "").trim();
  } else if (toolName === "list_resources" || toolName === "read_resource") {
    serverName = String(args.ServerName ?? args.serverName ?? "").trim();
  } else if (toolName.startsWith("mcp_")) {
    // Direct MCP tool invocation format: mcp_<server>_<tool>
    const rest = toolName.slice(4);
    for (const candidate of [...allowedServers, ...disallowedServers]) {
      if (rest.startsWith(`${candidate}_`)) {
        serverName = candidate;
        mcpTool = rest.slice(candidate.length + 1);
        break;
      }
    }
    if (!serverName) {
      const idx = rest.indexOf("_");
      serverName = idx > 0 ? rest.slice(0, idx) : rest;
      mcpTool = idx > 0 ? rest.slice(idx + 1) : "";
    }
  } else {
    return { decision: "allow", serverName: null, mcpTool: null, reason: null };
  }

  if (!serverName) {
    return {
      decision: "deny",
      serverName: "",
      mcpTool,
      reason: "agy-relay MCP guard: missing ServerName on MCP tool call.",
    };
  }

  if (disallowedServers.has(serverName) || (strict && !allowedServers.has(serverName))) {
    const allowedList = [...allowedServers].join(", ") || "none";
    return {
      decision: "deny",
      serverName,
      mcpTool,
      reason: `agy-relay MCP guard: server "${serverName}" is disabled for this run (allowed: ${allowedList}).`,
    };
  }

  if (mcpTool) {
    const srvAllow = allowTools[serverName];
    if (Array.isArray(srvAllow) && srvAllow.length > 0 && !srvAllow.includes(mcpTool)) {
      return {
        decision: "deny",
        serverName,
        mcpTool,
        reason: `agy-relay MCP guard: tool "${mcpTool}" on server "${serverName}" is not in allowTools.`,
      };
    }
    const srvDeny = denyTools[serverName];
    if (Array.isArray(srvDeny) && srvDeny.includes(mcpTool)) {
      return {
        decision: "deny",
        serverName,
        mcpTool,
        reason: `agy-relay MCP guard: tool "${mcpTool}" on server "${serverName}" is in denyTools.`,
      };
    }
  }

  return { decision: "allow", serverName, mcpTool, reason: null };
}

function runAsHookCli() {
  const here = dirname(fileURLToPath(import.meta.url));
  const policyPath = join(here, "policy.json");
  let policy = { allowedServers: [], disallowedServers: [], strict: true };
  try {
    policy = JSON.parse(readFileSync(policyPath, "utf8"));
  } catch {
    // Fail closed if policy cannot be read
  }

  let input = {};
  try {
    const raw = readFileSync(0, "utf8").trim();
    if (raw) input = JSON.parse(raw);
  } catch {
    // Empty/malformed stdin -> fail safe on MCP calls
  }

  const verdict = evaluateMcpGuardPolicy(input?.toolCall, policy);
  if (policy.auditLogPath) {
    try {
      appendFileSync(
        policy.auditLogPath,
        `${JSON.stringify({
          ts: new Date().toISOString(),
          tool: input?.toolCall?.name || null,
          serverName: verdict.serverName,
          mcpTool: verdict.mcpTool,
          decision: verdict.decision,
          reason: verdict.reason,
        })}\n`,
        "utf8",
      );
    } catch {
      // Never fail hook output on audit log write issues
    }
  }

  const response =
    verdict.decision === "deny"
      ? { decision: "deny", reason: verdict.reason }
      : { decision: "allow" };
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runAsHookCli();
}
