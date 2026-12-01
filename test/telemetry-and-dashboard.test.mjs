import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayCore } from "../src/relay-core.mjs";
import { createHttpServer } from "../src/http/server.mjs";
import { buildRelayBrief } from "../src/runner/brief-builder.mjs";
import { compactRunView } from "../src/mcp/server.mjs";
import {
  applyStreamEventToTrace,
  computeTokenSavings,
  createEmptyTrace,
  summarizeToolCall,
} from "../src/runner/telemetry.mjs";

test("telemetry parses tool calls, errors, nested subagents, and token savings accurately", () => {
  const trace = createEmptyTrace();
  applyStreamEventToTrace(trace, { event: "init", init: { model: "gemini-4-argon-medium", tools: ["view_file", "call_mcp_tool"] } });
  applyStreamEventToTrace(trace, {
    event: "step_update",
    step_update: {
      step_index: 1,
      state: "ACTIVE",
      step_type: "tool",
      tool_name: "call_mcp_tool",
      tool_info: { name: "call_mcp_tool", parameters: { ServerName: "playwright", ToolName: "browser_tabs" } },
    },
  });
  assert.equal(trace.currentActivity, "MCP playwright -> browser_tabs");

  applyStreamEventToTrace(trace, {
    event: "step_update",
    step_update: {
      step_index: 1,
      state: "ERROR",
      step_type: "tool",
      tool_name: "call_mcp_tool",
      duration_seconds: 0.42,
      tool_info: { error: { type: "TOOL_ERROR", message: "denied by guard" } },
    },
  });
  applyStreamEventToTrace(trace, {
    event: "step_update",
    step_update: {
      step_index: 2,
      state: "DONE",
      step_type: "tool",
      tool_name: "invoke_subagent",
      duration_seconds: 1.5,
      tool_info: { name: "invoke_subagent", parameters: { Role: "Schema Scout" }, output: "ok" },
    },
  });

  assert.equal(trace.toolCallsCount, 2);
  assert.equal(trace.toolErrorsCount, 1);
  assert.equal(trace.nestedSubagentCount, 1);
  assert.equal(trace.steps[0].durationMs, 420);
  assert.equal(summarizeToolCall("run_command", { CommandLine: "npm test" }), "run: npm test");

  const savings = computeTokenSavings({
    usage: { input_tokens: 12000, output_tokens: 200, thinking_tokens: 300, total_tokens: 12500 },
    response: "DONE: updated auth.ts",
  });
  assert.equal(savings.agyTotalTokens, 12500);
  assert.ok(savings.returnedToClaudeTokens < 20);
  assert.ok(savings.estimatedClaudeSavedTokens > 12400);
});

test("brief-builder enforces terse machine mode by default, supports json/human, and compactRunView caps bloat", () => {
  const terse = buildRelayBrief({ task: "Check auth", mode: "read-only" });
  assert.match(terse, /NOT a human/);
  assert.match(terse, /DONE:/);

  const jsonBrief = buildRelayBrief({ task: "Check auth", mode: "read-only", responseStyle: "json" });
  assert.match(jsonBrief, /minified JSON/);

  const humanBrief = buildRelayBrief({ task: "Write README", mode: "write", responseStyle: "human" });
  assert.match(humanBrief, /human-readable prose/);

  const compact = compactRunView(
    {
      runId: "run-compact-1",
      label: "Audit auth",
      status: "completed",
      model: "gemini-3.8-flash-low",
      mode: "read-only",
      durationMs: 2100,
      usage: { total_tokens: 10000, input_tokens: 9900, output_tokens: 100 },
      response: "x".repeat(4000),
      skillSuggestions: [{ name: "noisy-suggestion" }],
      blockedMcpCalls: [{ serverName: "figma", mcpTool: "get_file" }],
      artifacts: { resultPath: "/tmp/result.json" },
    },
    { maxResponseChars: 500, dashboardBaseUrl: "http://127.0.0.1:4788" },
  );
  assert.equal(compact.skillSuggestions, undefined);
  assert.ok(compact.response.length < 700);
  assert.match(compact.response, /\+3500 chars/);
  assert.deepEqual(compact.blockedMcpCalls, ["figma/get_file"]);
  assert.equal(compact.dashboardUrl, "http://127.0.0.1:4788/?run=run-compact-1");
});

test("Dashboard serves CSP-hardened HTML/assets, snapshot API, trace API, and global SSE", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "agy-relay-dash-"));
  const fakeAgy = join(tmp, "fake-agy.mjs");
  writeFileSync(
    fakeAgy,
    `
import { readFileSync } from "node:fs";
readFileSync(0, "utf8");
console.log(JSON.stringify({ event: "init", conversation_id: "c-dash", init: { model: "gemini-3.8-flash-low" } }));
console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "view_file", duration_seconds: 0.12, tool_info: { name: "view_file", parameters: { Path: "src/index.js" }, output: "ok" } } }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "c-dash", status: "SUCCESS", response: "DONE: checked src/index.js\\nGATES: NOT RUN\\nRISKS: none", usage: { input_tokens: 8000, output_tokens: 30, total_tokens: 8030 } } }));
`,
    "utf8",
  );

  const core = createRelayCore({
    dataDir: tmp,
    geminiMcpPath: join(tmp, "none-g.json"),
    claudeJsonPath: join(tmp, "none-c.json"),
    execModels: () => ({ models: [], error: null }),
    spawnFn: (_cmd, argv, opts) => spawn(process.execPath, [fakeAgy, ...argv], opts),
  });
  const httpHandle = createHttpServer(core, { port: 0 });
  const bound = await httpHandle.start();

  try {
    // 1. HTML + security headers + color-scheme meta + nonce
    const htmlRes = await fetch(`${bound.url}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get("content-security-policy") || "";
    assert.match(csp, /require-trusted-types-for 'script'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    const html = await htmlRes.text();
    assert.match(html, /<meta name="color-scheme" content="light dark"/);
    assert.ok(!html.includes("__CSP_NONCE__"));

    const cssRes = await fetch(`${bound.url}/dashboard/app.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type"), /text\/css/);

    const jsRes = await fetch(`${bound.url}/dashboard/app.js`);
    assert.equal(jsRes.status, 200);
    const jsText = await jsRes.text();
    assert.ok(!jsText.includes("innerHTML"), "Dashboard JS must never assign innerHTML");

    // 2. Dispatch a run and verify /api/dashboard + /api/runs/:id/trace
    const run = await core.runner.dispatch({
      label: "Inspect entry file",
      task: "Check src/index.js",
      cwd: tmp,
      preset: "quick",
      contextId: "dash-ctx",
    });
    assert.equal(run.status, "completed");

    const dash = await fetch(`${bound.url}/api/dashboard`).then((r) => r.json());
    assert.equal(dash.totals.totalRuns, 1);
    assert.equal(dash.totals.totalToolCalls, 1);
    assert.ok(dash.totals.estimatedClaudeSavedTokens > 7900);
    assert.equal(dash.runs[0].label, "Inspect entry file");
    assert.equal(dash.runs[0].recentSteps[0].summary, "view_file index.js");

    const traceRes = await fetch(`${bound.url}/api/runs/${run.runId}/trace`).then((r) => r.json());
    assert.equal(traceRes.trace.steps.length, 1);
    assert.equal(traceRes.trace.steps[0].toolName, "view_file");

    const missingTrace = await fetch(`${bound.url}/api/runs/does-not-exist/trace`);
    assert.equal(missingTrace.status, 404);

    // 3. Invalid responseStyle throws loudly
    assert.throws(() => core.presetManager.resolveRunConfig({ responseStyle: "essay" }), /Invalid responseStyle/);
  } finally {
    await httpHandle.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
