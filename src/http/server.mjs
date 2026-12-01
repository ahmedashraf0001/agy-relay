import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createRelayMcpServer } from "../mcp/server.mjs";

const DASHBOARD_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard");

export function createHttpServer(core, options = {}) {
  const host = options.host || "127.0.0.1";
  const preferredPort = options.port ?? 4788;
  const fallbackEphemeral = Boolean(options.fallbackEphemeral);

  const server = http.createServer(async (req, res) => {
    try {
      await routeRequest(core, req, res);
    } catch (err) {
      if (!res.headersSent) {
        const status = err?.code === "REVISION_CONFLICT" ? 409 : err?.statusCode || 500;
        sendJson(res, status, {
          error: err?.message || String(err),
          ...(err?.code ? { code: err.code } : {}),
        });
      }
    }
  });

  return {
    server,
    async start() {
      const listenOn = (port) =>
        new Promise((resolveListen, rejectListen) => {
          const onError = (err) => {
            server.off("listening", onListening);
            rejectListen(err);
          };
          const onListening = () => {
            server.off("error", onError);
            const addr = server.address();
            resolveListen({ host, port: addr.port, url: `http://${host}:${addr.port}` });
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(port, host);
        });

      let bound;
      try {
        bound = await listenOn(preferredPort);
      } catch (err) {
        if (fallbackEphemeral && err?.code === "EADDRINUSE") {
          bound = await listenOn(0);
        } else {
          throw err;
        }
      }
      core.setBridgeBaseUrl(bound.url);
      return bound;
    },
    async close() {
      await core.mcpBridge.closeAll();
      await new Promise((done) => server.close(() => done()));
    },
  };
}

async function routeRequest(core, req, res) {
  const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  const path = url.pathname;
  const method = req.method || "GET";

  res.setHeader("Access-Control-Allow-Origin", "http://127.0.0.1");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id");
  if (method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Per-run scoped MCP bridge for Antigravity subagents
  const bridgeMatch = /^\/mcp\/bridge\/([^/]+)$/.exec(path);
  if (bridgeMatch) {
    const body = method === "POST" ? await readJsonBody(req) : undefined;
    await core.mcpBridge.handleHttpRequest(decodeURIComponent(bridgeMatch[1]), req, res, body);
    return;
  }

  // Streamable HTTP MCP server endpoint for external MCP clients
  if (path === "/mcp") {
    const body = method === "POST" ? await readJsonBody(req) : undefined;
    const mcpServer = createRelayMcpServer(core);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcpServer.connect(transport);
    try {
      await transport.handleRequest(req, res, body);
    } finally {
      await mcpServer.close().catch(() => {});
    }
    return;
  }

  if (method === "GET" && (path === "/" || path === "/dashboard")) {
    return serveDashboardHtml(res);
  }
  if (method === "GET" && path === "/dashboard/app.css") {
    return serveDashboardAsset(res, "app.css", "text/css; charset=utf-8");
  }
  if (method === "GET" && path === "/dashboard/app.js") {
    return serveDashboardAsset(res, "app.js", "application/javascript; charset=utf-8");
  }

  if (method === "GET" && path === "/api/dashboard") {
    const limit = Number(url.searchParams.get("limit") || 40);
    return sendJson(res, 200, core.runner.getDashboardSnapshot({ limit }));
  }

  if (method === "GET" && path === "/api/events") {
    return streamGlobalEvents(core, req, res);
  }

  if (method === "GET" && path === "/api/health") {
    return sendJson(res, 200, {
      ok: true,
      service: "agy-relay",
      bridgeBaseUrl: core.getBridgeBaseUrl(),
      activeRuns: core.runner.activeRuns.size,
      ts: new Date().toISOString(),
    });
  }

  if (method === "GET" && path === "/api/models") {
    const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    const catalog = core.modelManager.listModels({ refresh });
    return sendJson(res, 200, { ...catalog, quota: core.modelManager.getQuotaState() });
  }

  if (method === "POST" && path === "/api/quota/clear") {
    const body = await readJsonBody(req);
    return sendJson(res, 200, core.modelManager.clearQuota(body?.model || null));
  }

  if (method === "GET" && path === "/api/presets") {
    return sendJson(res, 200, core.presetManager.list());
  }

  const presetMatch = /^\/api\/presets\/([^/]+)$/.exec(path);
  if (presetMatch) {
    const name = decodeURIComponent(presetMatch[1]);
    if (method === "GET") {
      const preset = core.presetManager.get(name);
      return preset ? sendJson(res, 200, preset) : sendJson(res, 404, { error: `Preset "${name}" not found` });
    }
    if (method === "POST" || method === "PUT") {
      const body = await readJsonBody(req);
      const saved = core.presetManager.upsert(name, body, { setDefault: Boolean(body?.setDefault) });
      return sendJson(res, 200, saved);
    }
    if (method === "DELETE") {
      const removed = core.presetManager.remove(name);
      return removed ? sendJson(res, 200, { deleted: name }) : sendJson(res, 404, { error: `Preset "${name}" not found` });
    }
  }

  if (method === "GET" && path === "/api/skills") {
    const cwd = url.searchParams.get("cwd") || null;
    const indexed = core.skillIndexer.index({ cwd });
    return sendJson(res, 200, {
      rootsScanned: indexed.rootsScanned,
      autoExclude: indexed.autoExclude,
      skills: indexed.skills.map((s) => ({
        name: s.name,
        description: s.description,
        source: s.source,
        filePath: s.filePath,
        estimatedTokens: s.estimatedTokens,
        tags: s.tags,
      })),
    });
  }

  if (method === "POST" && path === "/api/skills/match") {
    const body = await readJsonBody(req);
    const result = core.skillRouter.select({
      cwd: body?.cwd || null,
      task: body?.task || "",
      targetFiles: body?.targetFiles || [],
      skillOptions: body?.skills || body?.skillOptions || {},
    });
    return sendJson(res, 200, {
      mode: result.mode,
      selected: result.selected,
      missing: result.missing,
      suggestions: result.suggestions,
      usedTokens: result.usedTokens,
      tokenBudget: result.tokenBudget,
    });
  }

  if (method === "GET" && path === "/api/mcps") {
    const cwd = url.searchParams.get("cwd") || null;
    const discovered = core.mcpCatalog.discover({ cwd });
    return sendJson(res, 200, {
      servers: discovered.servers,
      antigravityGlobalEnabled: discovered.antigravityGlobalEnabled,
    });
  }

  if (method === "GET" && path === "/api/contexts") {
    return sendJson(res, 200, { contexts: core.blackboard.list() });
  }

  const ctxRenderMatch = /^\/api\/contexts\/([^/]+)\/render$/.exec(path);
  if (method === "GET" && ctxRenderMatch) {
    const id = decodeURIComponent(ctxRenderMatch[1]);
    const cwd = url.searchParams.get("cwd") || null;
    const budget = Number(url.searchParams.get("tokenBudget") || 5000);
    return sendJson(res, 200, core.blackboard.renderForBrief(id, { cwd, tokenBudget: budget }));
  }

  const ctxMatch = /^\/api\/contexts\/([^/]+)$/.exec(path);
  if (ctxMatch) {
    const id = decodeURIComponent(ctxMatch[1]);
    if (method === "GET") {
      const doc = core.blackboard.get(id, { createIfMissing: url.searchParams.get("create") === "1" });
      return doc ? sendJson(res, 200, doc) : sendJson(res, 404, { error: `Context "${id}" not found` });
    }
    if (method === "PATCH" || method === "POST" || method === "PUT") {
      const body = await readJsonBody(req);
      const updated = core.blackboard.update(id, body || {}, {
        author: body?.author || "http",
        expectedRevision: body?.expectedRevision ?? null,
        repoPath: body?.repoPath || null,
      });
      return sendJson(res, 200, updated);
    }
    if (method === "DELETE") {
      const deleted = core.blackboard.delete(id);
      return deleted ? sendJson(res, 200, { deleted: id }) : sendJson(res, 404, { error: `Context "${id}" not found` });
    }
  }

  if (method === "GET" && path === "/api/runs") {
    const limit = Number(url.searchParams.get("limit") || 30);
    const status = url.searchParams.get("status") || null;
    return sendJson(res, 200, { runs: core.runner.listRuns({ limit, status }) });
  }

  if (method === "POST" && path === "/api/runs") {
    const body = await readJsonBody(req);
    const result = await core.runner.dispatch(body || {});
    return sendJson(res, body?.async ? 202 : 200, result);
  }

  const runTraceMatch = /^\/api\/runs\/([^/]+)\/trace$/.exec(path);
  if (method === "GET" && runTraceMatch) {
    const runId = decodeURIComponent(runTraceMatch[1]);
    const trace = core.runner.getRunTrace(runId);
    return trace ? sendJson(res, 200, trace) : sendJson(res, 404, { error: `Run "${runId}" not found` });
  }

  const runEventsMatch = /^\/api\/runs\/([^/]+)\/events$/.exec(path);
  if (method === "GET" && runEventsMatch) {
    const runId = decodeURIComponent(runEventsMatch[1]);
    return streamRunEvents(core, runId, req, res);
  }

  const runCancelMatch = /^\/api\/runs\/([^/]+)\/cancel$/.exec(path);
  if (method === "POST" && runCancelMatch) {
    const runId = decodeURIComponent(runCancelMatch[1]);
    return sendJson(res, 200, core.runner.cancelRun(runId));
  }

  const runMatch = /^\/api\/runs\/([^/]+)$/.exec(path);
  if (method === "GET" && runMatch) {
    const runId = decodeURIComponent(runMatch[1]);
    const rec = core.runner.getRun(runId);
    return rec ? sendJson(res, 200, rec) : sendJson(res, 404, { error: `Run "${runId}" not found` });
  }

  sendJson(res, 404, { error: `Route not found: ${method} ${path}` });
}

function serveDashboardHtml(res) {
  const htmlPath = join(DASHBOARD_DIR, "index.html");
  if (!existsSync(htmlPath)) {
    return sendJson(res, 404, { error: "Dashboard assets not found" });
  }
  const nonce = randomBytes(16).toString("base64");
  const html = readFileSync(htmlPath, "utf8").replaceAll("__CSP_NONCE__", nonce);
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": [
      `script-src 'nonce-${nonce}' 'strict-dynamic' 'report-sample'`,
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "require-trusted-types-for 'script'",
    ].join("; "),
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), geolocation=(), microphone=()",
  });
  res.end(html);
}

function serveDashboardAsset(res, fileName, contentType) {
  const assetPath = join(DASHBOARD_DIR, fileName);
  if (!existsSync(assetPath)) {
    return sendJson(res, 404, { error: `Asset "${fileName}" not found` });
  }
  res.writeHead(200, {
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "no-cache",
  });
  res.end(readFileSync(assetPath, "utf8"));
}

function streamGlobalEvents(core, req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(`event: hello\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
  const onEvt = (payload) => {
    res.write(`event: ${payload.type || "event"}\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  const heartbeat = setInterval(() => {
    res.write(": ping\n\n");
  }, 20_000);
  core.runner.on("event", onEvt);
  req.on("close", () => {
    clearInterval(heartbeat);
    core.runner.off("event", onEvt);
  });
}

function streamRunEvents(core, runId, req, res) {
  const existing = core.runner.getRun(runId);
  if (!existing) {
    return sendJson(res, 404, { error: `Run "${runId}" not found` });
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(`event: snapshot\ndata: ${JSON.stringify({ runId, status: existing.status, progress: existing.progress })}\n\n`);
  if (existing.status !== "running") {
    res.write(`event: done\ndata: ${JSON.stringify({ runId, status: existing.status })}\n\n`);
    res.end();
    return;
  }
  const onEvt = (payload) => {
    if (payload.runId !== runId) return;
    res.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
    if (payload.type === "done") {
      core.runner.off("event", onEvt);
      res.end();
    }
  };
  core.runner.on("event", onEvt);
  req.on("close", () => core.runner.off("event", onEvt));
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 4 * 1024 * 1024) {
        const err = new Error("Request body exceeds 4MB limit");
        err.statusCode = 413;
        rejectBody(err);
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        const err = new Error("Invalid JSON request body");
        err.statusCode = 400;
        rejectBody(err);
      }
    });
    req.on("error", rejectBody);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload, null, 2));
}
