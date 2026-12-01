import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDir, formatAgyDuration, writeJsonAtomic } from "../utils.mjs";

export const BRIDGE_PLUGIN_NAME = "relay";
export const BRIDGE_SERVER_KEY = "hub";
export const BRIDGE_AGY_SERVER_NAME = `${BRIDGE_PLUGIN_NAME}_${BRIDGE_SERVER_KEY}`;

const GUARD_SOURCE_PATH = join(dirname(fileURLToPath(import.meta.url)), "mcp-guard-hook.mjs");

export function buildAgyArgv({
  cwd,
  stagingDir,
  addDirs = [],
  candidate,
  mode,
  conversationId,
  resumeLast,
  printTimeoutMs,
  jsonSchema,
  logPath,
}) {
  const argv = [];
  if (conversationId) {
    argv.push("--conversation", conversationId);
  } else if (resumeLast) {
    argv.push("--continue");
  } else {
    argv.push("--new-project");
  }

  if (!conversationId && !resumeLast) {
    argv.push("--add-dir", resolve(cwd));
    if (stagingDir) argv.push("--add-dir", resolve(stagingDir));
    for (const d of addDirs) argv.push("--add-dir", resolve(cwd, d));
  }

  if (candidate?.model) argv.push("--model", candidate.model);
  if (candidate?.effortFlag) argv.push("--effort", candidate.effortFlag);

  if (mode === "read-only" || mode === "sandbox-write") {
    argv.push("--sandbox", "--dangerously-skip-permissions");
  } else if (mode === "write") {
    argv.push("--dangerously-skip-permissions");
  }

  argv.push("--output-format", "stream-json");
  if (printTimeoutMs > 0) argv.push("--print-timeout", formatAgyDuration(printTimeoutMs));
  if (jsonSchema) {
    const schemaStr = typeof jsonSchema === "string" ? jsonSchema : JSON.stringify(jsonSchema);
    argv.push("--json-schema", schemaStr);
  }
  if (logPath) argv.push("--log-file", logPath);
  return argv;
}

export function stageRelayPlugin(stagingDir, { bridgeUrl = null, guardPolicy = null } = {}) {
  const pluginDir = ensureDir(join(stagingDir, ".agents", "plugins", BRIDGE_PLUGIN_NAME));
  writeJsonAtomic(join(pluginDir, "plugin.json"), {
    name: BRIDGE_PLUGIN_NAME,
    description: "Per-run scoped MCP bridge, shared context blackboard, and hard MCP guard for agy-relay",
  });

  if (bridgeUrl) {
    writeJsonAtomic(join(pluginDir, "mcp_config.json"), {
      mcpServers: {
        [BRIDGE_SERVER_KEY]: {
          url: bridgeUrl,
        },
      },
    });
  }

  if (guardPolicy) {
    copyFileSync(GUARD_SOURCE_PATH, join(pluginDir, "guard.mjs"));
    writeJsonAtomic(join(pluginDir, "policy.json"), guardPolicy);
    writeJsonAtomic(join(pluginDir, "hooks.json"), {
      "relay-mcp-guard": {
        PreToolUse: [
          {
            matcher: "call_mcp_tool|list_resources|read_resource|mcp_.*",
            hooks: [
              {
                type: "command",
                command: "node guard.mjs",
                timeout: 10,
              },
            ],
          },
        ],
      },
    });
  }

  return { pluginDir, serverName: BRIDGE_AGY_SERVER_NAME };
}

export function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    } catch {
      // Process already exited
    }
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // Process already exited
  }
}
