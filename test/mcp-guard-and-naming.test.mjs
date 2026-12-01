import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateMcpGuardPolicy } from "../src/runner/mcp-guard-hook.mjs";
import { BRIDGE_AGY_SERVER_NAME, stageRelayPlugin } from "../src/runner/process-utils.mjs";
import { makeSafeExposedToolName } from "../src/mcp/bridge.mjs";

test("evaluateMcpGuardPolicy hard-blocks disallowed servers, enforces allowTools/denyTools, and passes safe calls", () => {
  const policy = {
    allowedServers: ["relay_hub", "playwright"],
    disallowedServers: ["figma"],
    allowTools: { playwright: ["browser_snapshot", "browser_navigate"] },
    denyTools: { relay_hub: ["blackboard_resolve_question"] },
    strict: true,
  };

  // Disallowed global MCP -> deny
  const figmaCall = evaluateMcpGuardPolicy(
    { name: "call_mcp_tool", args: { ServerName: "figma", ToolName: "get_file" } },
    policy,
  );
  assert.equal(figmaCall.decision, "deny");
  assert.match(figmaCall.reason, /figma/);

  // Unlisted server in strict mode -> deny
  const unknownCall = evaluateMcpGuardPolicy(
    { name: "call_mcp_tool", args: { ServerName: "secret_db", ToolName: "query" } },
    policy,
  );
  assert.equal(unknownCall.decision, "deny");

  // Allowed server + disallowed tool (allowTools) -> deny
  const pwBlockedTool = evaluateMcpGuardPolicy(
    { name: "call_mcp_tool", args: { ServerName: "playwright", ToolName: "browser_evaluate" } },
    policy,
  );
  assert.equal(pwBlockedTool.decision, "deny");
  assert.match(pwBlockedTool.reason, /allowTools/);

  // Allowed server + allowed tool -> allow
  const pwAllowedTool = evaluateMcpGuardPolicy(
    { name: "call_mcp_tool", args: { ServerName: "playwright", ToolName: "browser_snapshot" } },
    policy,
  );
  assert.equal(pwAllowedTool.decision, "allow");

  // denyTools check -> deny
  const deniedBridgeTool = evaluateMcpGuardPolicy(
    { name: "call_mcp_tool", args: { ServerName: "relay_hub", ToolName: "blackboard_resolve_question" } },
    policy,
  );
  assert.equal(deniedBridgeTool.decision, "deny");

  // Resource read on disallowed server -> deny
  const resBlocked = evaluateMcpGuardPolicy(
    { name: "read_resource", args: { ServerName: "figma", Uri: "figma://1" } },
    policy,
  );
  assert.equal(resBlocked.decision, "deny");

  // Missing ServerName fails closed
  const missingSrv = evaluateMcpGuardPolicy({ name: "call_mcp_tool", args: {} }, policy);
  assert.equal(missingSrv.decision, "deny");

  // Direct mcp_<server>_<tool> call on disallowed server -> deny
  const directMcp = evaluateMcpGuardPolicy({ name: "mcp_figma_get_design", args: {} }, policy);
  assert.equal(directMcp.decision, "deny");

  // Non-MCP tool -> allow
  const nonMcp = evaluateMcpGuardPolicy({ name: "view_file", args: { Path: "a.txt" } }, policy);
  assert.equal(nonMcp.decision, "allow");
});

test("stageRelayPlugin writes working PreToolUse hook CLI and audit log", () => {
  const tmp = mkdtempSync(join(tmpdir(), "agy-relay-guard-cli-"));
  try {
    const auditLogPath = join(tmp, "mcp-guard.jsonl");
    const { pluginDir, serverName } = stageRelayPlugin(tmp, {
      bridgeUrl: "http://127.0.0.1:4788/mcp/bridge/test-run",
      guardPolicy: {
        allowedServers: [BRIDGE_AGY_SERVER_NAME],
        disallowedServers: ["figma", "playwright"],
        strict: true,
        auditLogPath,
      },
    });
    assert.equal(serverName, "relay_hub");
    assert.ok(existsSync(join(pluginDir, "plugin.json")));
    assert.ok(existsSync(join(pluginDir, "mcp_config.json")));
    assert.ok(existsSync(join(pluginDir, "hooks.json")));
    assert.ok(existsSync(join(pluginDir, "guard.mjs")));

    const hooksCfg = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8"));
    assert.equal(hooksCfg["relay-mcp-guard"].PreToolUse[0].hooks[0].command, "node guard.mjs");

    // Execute hook CLI directly as Antigravity does (cwd = pluginDir, JSON on stdin)
    const deniedRun = spawnSync(process.execPath, ["guard.mjs"], {
      cwd: pluginDir,
      input: JSON.stringify({
        toolCall: { name: "call_mcp_tool", args: { ServerName: "playwright", ToolName: "browser_tabs" } },
      }),
      encoding: "utf8",
    });
    assert.equal(deniedRun.status, 0);
    const decision = JSON.parse(deniedRun.stdout.trim());
    assert.equal(decision.decision, "deny");

    const allowedRun = spawnSync(process.execPath, ["guard.mjs"], {
      cwd: pluginDir,
      input: JSON.stringify({
        toolCall: { name: "call_mcp_tool", args: { ServerName: "relay_hub", ToolName: "blackboard_read" } },
      }),
      encoding: "utf8",
    });
    assert.equal(allowedRun.status, 0);
    assert.equal(JSON.parse(allowedRun.stdout.trim()).decision, "allow");

    const auditLines = readFileSync(auditLogPath, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(auditLines.length, 2);
    assert.equal(auditLines[0].decision, "deny");
    assert.equal(auditLines[1].decision, "allow");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("makeSafeExposedToolName respects Antigravity 64-char limit (50 chars after mcp_relay_hub_)", () => {
  const shortName = makeSafeExposedToolName("echo", "add");
  assert.equal(shortName, "echo__add");

  const longA = makeSafeExposedToolName("very-long-upstream-mcp-server", "extremely_verbose_database_migration_tool_alpha");
  const longB = makeSafeExposedToolName("very-long-upstream-mcp-server", "extremely_verbose_database_migration_tool_beta");
  assert.ok(longA.length <= 50, `Expected <= 50 chars, got ${longA.length}`);
  assert.ok(`mcp_relay_hub_${longA}`.length <= 64);
  assert.match(longA, /^[a-zA-Z0-9_-]{1,50}$/);
  assert.notEqual(longA, longB);
});
