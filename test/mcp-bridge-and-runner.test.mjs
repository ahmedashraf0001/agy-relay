import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRelayCore } from "../src/relay-core.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { McpCatalog } from "../src/mcp/catalog.mjs";

const ECHO_FIXTURE = resolve("test/fixtures/echo-mcp.mjs");

test("McpCatalog discovers across sources, excludes self, and separates native vs bridged", () => {
  const tmp = mkdtempSync(join(tmpdir(), "agy-relay-catalog-"));
  try {
    const geminiMcp = join(tmp, "gemini-mcp.json");
    const claudeJson = join(tmp, "claude.json");
    const relayMcp = join(tmp, "relay-mcp.json");
    const repoDir = join(tmp, "repo");
    rmSync(repoDir, { recursive: true, force: true });
    writeFileSync(
      geminiMcp,
      JSON.stringify({
        mcpServers: {
          figma: { serverUrl: "https://mcp.figma.com/mcp", disabled: false },
          playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"], disabled: false },
        },
      }),
    );
    writeFileSync(
      claudeJson,
      JSON.stringify({
        mcpServers: {
          "agy-relay": { command: "node", args: ["bin/agy-relay.mjs", "mcp"] },
          supabase: { command: "npx", args: ["supabase-mcp"] },
        },
      }),
    );
    writeFileSync(relayMcp, JSON.stringify({ servers: {} }));

    const cat = new McpCatalog({ geminiMcpPath: geminiMcp, claudeJsonPath: claudeJson, relayMcpPath: relayMcp });
    const disc = cat.discover();
    assert.ok(!disc.byName.has("agy-relay"));
    assert.ok(disc.byName.has("supabase"));

    // Allow playwright (with tool filter -> bridged) + supabase (Claude-only -> bridged); figma becomes disallowedGlobal
    const plan = cat.resolveForRun({
      mcpOptions: {
        mode: "allow",
        allow: ["playwright", "supabase", "missing-srv"],
        allowTools: { playwright: ["browser_snapshot"] },
      },
    });
    assert.deepEqual(plan.missing, ["missing-srv"]);
    assert.deepEqual(plan.disallowedGlobalMcps, ["figma"]);
    assert.deepEqual(
      plan.bridgedServers.map((s) => s.name).sort(),
      ["playwright", "supabase"],
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("HTTP server + per-run MCP Bridge proxies filtered stdio MCP tools and live blackboard tools", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "agy-relay-bridge-"));
  const relayMcp = join(tmp, "mcps.json");
  writeFileSync(
    relayMcp,
    JSON.stringify({
      servers: {
        echo: { command: process.execPath, args: [ECHO_FIXTURE] },
      },
    }),
  );

  const core = createRelayCore({
    dataDir: tmp,
    relayMcpPath: relayMcp,
    geminiMcpPath: join(tmp, "none-gemini.json"),
    claudeJsonPath: join(tmp, "none-claude.json"),
    execModels: () => ({ models: [], error: null }),
  });
  const httpHandle = createHttpServer(core, { port: 0 });
  const bound = await httpHandle.start();

  try {
    // 1. Health & Context HTTP API
    const health = await fetch(`${bound.url}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const ctxRes = await fetch(`${bound.url}/api/contexts/demo-ctx`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal: "Bridge test goal" }),
    }).then((r) => r.json());
    assert.equal(ctxRes.goal, "Bridge test goal");

    // 2. Create per-run MCP bridge with tool allowlist (allow only "add", hide "secret_op")
    const plan = core.mcpCatalog.resolveForRun({
      mcpOptions: { mode: "allow", allow: ["echo"], allowTools: { echo: ["add"] } },
    });
    core.mcpBridge.createSession({
      runId: "run-bridge-1",
      contextId: "demo-ctx",
      cwd: tmp,
      bridgedServers: plan.bridgedServers,
      enableBlackboardTools: true,
    });

    const client = new Client({ name: "test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${bound.url}/mcp/bridge/run-bridge-1`));
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      assert.ok(names.includes("echo__add"));
      assert.ok(!names.includes("echo__secret_op"));
      assert.ok(names.includes("blackboard_read"));
      assert.ok(names.includes("blackboard_add_decision"));

      const sum = await client.callTool({ name: "echo__add", arguments: { a: 19, b: 23 } });
      assert.equal(sum.content[0].text, "42");

      await client.callTool({
        name: "blackboard_add_decision",
        arguments: { title: "Bridge verified", rationale: "Proxied MCP + blackboard works over HTTP" },
      });

      const updatedCtx = core.blackboard.get("demo-ctx");
      assert.equal(updatedCtx.decisions[0].title, "Bridge verified");
      assert.equal(updatedCtx.decisions[0].author, "agy");
    } finally {
      await client.close();
      await core.mcpBridge.closeSession("run-bridge-1");
    }

    // 3. Test main Relay MCP endpoint (/mcp) end-to-end as Claude Code would
    const mainClient = new Client({ name: "claude-sim", version: "1.0.0" });
    const mainTransport = new StreamableHTTPClientTransport(new URL(`${bound.url}/mcp`));
    await mainClient.connect(mainTransport);
    try {
      const listed = await mainClient.listTools();
      assert.ok(listed.tools.some((t) => t.name === "agy_dispatch"));
      assert.ok(listed.tools.some((t) => t.name === "agy_context_update"));

      const presetRes = await mainClient.callTool({ name: "agy_presets", arguments: { action: "list" } });
      const presetJson = JSON.parse(presetRes.content[0].text);
      assert.ok(presetJson.presets.implement);
      assert.equal(presetJson.defaultPreset, "scout");
    } finally {
      await mainClient.close();
    }
  } finally {
    await httpHandle.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgyRunner executes stdin->stream-json, handles quota fallback, and persists blackboard updates", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "agy-relay-runner-"));
  const fakeAgyScript = join(tmp, "fake-agy.mjs");
  writeFileSync(
    fakeAgyScript,
    `
import { readFileSync } from "node:fs";
const args = process.argv.slice(2);
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "default";
const prompt = readFileSync(0, "utf8");
if (model.includes("neon")) {
  process.stderr.write("Error: 429 RESOURCE_EXHAUSTED quota limit reached\\n");
  process.exit(1);
}
console.log(JSON.stringify({ event: "init", conversation_id: "conv-123", init: { model } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "OK", usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } }));
const resp = "Completed task (" + prompt.length + " chars)\\n<blackboard_updates>{\\"addFindings\\":[{\\"topic\\":\\"runner\\",\\"summary\\":\\"fallback succeeded\\",\\"severity\\":\\"info\\"}]}</blackboard_updates>";
console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv-123", status: "SUCCESS", response: resp, usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } } }));
`,
    "utf8",
  );

  const core = createRelayCore({
    dataDir: tmp,
    geminiMcpPath: join(tmp, "none-gemini.json"),
    claudeJsonPath: join(tmp, "none-claude.json"),
    execModels: () => ({
      models: [
        { id: "gemini-4-neon-medium", label: "Neon Medium", family: "gemini-4-neon", effort: "medium" },
        { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)", family: "claude-sonnet-5-5", effort: "medium" },
      ],
      error: null,
    }),
    spawnFn: (_cmd, argv, opts) => spawn(process.execPath, [fakeAgyScript, ...argv], opts),
  });

  try {
    const result = await core.runner.dispatch({
      task: "Analyze architecture",
      cwd: tmp,
      preset: "review",
      contextId: "runner-ctx",
    });
    assert.equal(result.status, "completed");
    assert.equal(result.attempts.length, 2);
    assert.equal(result.attempts[0].model, "gemini-4-neon-medium");
    assert.equal(result.attempts[1].model, "claude-sonnet-5-5-medium");
    assert.equal(result.conversationId, "conv-123");
    assert.equal(result.usage.total_tokens, 120);
    assert.equal(core.modelManager.isQuotaExhausted("gemini-4-neon-medium"), true);

    const ctx = core.blackboard.get("runner-ctx");
    assert.equal(ctx.findings[0].summary, "fallback succeeded");
    assert.equal(ctx.runHistory.length, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
