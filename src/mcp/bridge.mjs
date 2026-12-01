import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { buildChildEnv } from "../utils.mjs";

const BLACKBOARD_TOOL_DEFS = [
  {
    name: "blackboard_read",
    description: "Read the structured shared context blackboard shared with Claude Code.",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["markdown", "json"], default: "markdown" },
      },
    },
  },
  {
    name: "blackboard_add_decision",
    description: "Record an architectural or implementation decision on the shared context blackboard.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        rationale: { type: "string" },
        status: { type: "string", enum: ["proposed", "accepted", "superseded"], default: "accepted" },
      },
      required: ["title", "rationale"],
    },
  },
  {
    name: "blackboard_add_finding",
    description: "Record a technical finding, bug, or risk on the shared context blackboard.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string" },
        summary: { type: "string" },
        severity: { type: "string", enum: ["info", "warn", "high"], default: "info" },
      },
      required: ["topic", "summary"],
    },
  },
  {
    name: "blackboard_pin_file",
    description: "Pin an important file path (and optional line range/note) to the shared context blackboard.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        lines: { type: "string", description: "Optional line range like 10-80" },
        note: { type: "string" },
      },
      required: ["path"],
    },
  },
  {
    name: "blackboard_resolve_question",
    description: "Resolve an open question on the shared context blackboard by ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        answer: { type: "string" },
      },
      required: ["id", "answer"],
    },
  },
];

export class McpBridgeManager {
  constructor({ blackboard }) {
    this.blackboard = blackboard;
    this.sessions = new Map();
  }

  createSession({ runId, contextId, cwd, bridgedServers = [], enableBlackboardTools = true }) {
    const session = {
      runId,
      contextId,
      cwd,
      bridgedServers,
      enableBlackboardTools,
      upstreams: new Map(), // serverName -> { client, transport, tools }
      toolRoutes: new Map(), // exposedName -> { serverName, originalTool }
      connected: false,
      connectPromise: null,
      errors: [],
    };
    this.sessions.set(runId, session);
    return session;
  }

  getSession(runId) {
    return this.sessions.get(runId) || null;
  }

  async ensureUpstreamsConnected(session) {
    if (session.connected) return;
    if (session.connectPromise) return session.connectPromise;

    session.connectPromise = (async () => {
      for (const srv of session.bridgedServers) {
        try {
          const client = new Client({ name: `agy-relay-bridge-${session.runId}`, version: "1.0.0" });
          const transport =
            srv.transport === "http"
              ? new StreamableHTTPClientTransport(new URL(srv.url), {
                  requestInit: srv.headers ? { headers: srv.headers } : undefined,
                })
              : new StdioClientTransport({
                  command: srv.command,
                  args: srv.args || [],
                  env: buildChildEnv(srv.env || {}),
                  stderr: "pipe",
                });

          await withTimeout(client.connect(transport), 15_000, `MCP connect ${srv.name}`);
          const listed = await withTimeout(client.listTools(), 10_000, `MCP listTools ${srv.name}`);
          const filtered = filterTools(listed.tools || [], srv.allowTools, srv.denyTools);

          session.upstreams.set(srv.name, { client, transport, tools: filtered });
          for (const tool of filtered) {
            const exposedName = makeSafeExposedToolName(srv.name, tool.name);
            session.toolRoutes.set(exposedName, {
              serverName: srv.name,
              originalTool: tool.name,
              definition: {
                name: exposedName,
                description: `[${srv.name}] ${tool.description || tool.name}`,
                inputSchema: tool.inputSchema || { type: "object", properties: {} },
              },
            });
          }
        } catch (err) {
          session.errors.push({ server: srv.name, error: err?.message || String(err) });
        }
      }
      session.connected = true;
    })();

    return session.connectPromise;
  }

  async listToolsForSession(session) {
    await this.ensureUpstreamsConnected(session);
    const tools = [];
    if (session.enableBlackboardTools && session.contextId) {
      tools.push(...BLACKBOARD_TOOL_DEFS);
    }
    for (const route of session.toolRoutes.values()) {
      tools.push(route.definition);
    }
    return tools;
  }

  async callToolForSession(session, name, args = {}) {
    if (session.enableBlackboardTools && session.contextId && name.startsWith("blackboard_")) {
      return this._handleBlackboardTool(session, name, args);
    }
    await this.ensureUpstreamsConnected(session);
    const route = session.toolRoutes.get(name);
    if (!route) {
      return {
        isError: true,
        content: [{ type: "text", text: `Tool "${name}" is not enabled for run ${session.runId}` }],
      };
    }
    const upstream = session.upstreams.get(route.serverName);
    if (!upstream) {
      return {
        isError: true,
        content: [{ type: "text", text: `Upstream MCP "${route.serverName}" is not connected` }],
      };
    }
    try {
      return await withTimeout(
        upstream.client.callTool({ name: route.originalTool, arguments: args || {} }),
        60_000,
        `MCP callTool ${route.serverName}/${route.originalTool}`,
      );
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: `Upstream MCP error (${route.serverName}): ${err?.message || err}` }],
      };
    }
  }

  _handleBlackboardTool(session, name, args) {
    const cid = session.contextId;
    if (name === "blackboard_read") {
      if (args.format === "json") {
        const doc = this.blackboard.get(cid, { createIfMissing: true, repoPath: session.cwd });
        return { content: [{ type: "text", text: JSON.stringify(doc, null, 2) }] };
      }
      const rendered = this.blackboard.renderForBrief(cid, { cwd: session.cwd, tokenBudget: 8000 });
      return { content: [{ type: "text", text: rendered.rendered || "(empty blackboard)" }] };
    }
    if (name === "blackboard_add_decision") {
      const doc = this.blackboard.update(
        cid,
        { addDecisions: [{ title: args.title, rationale: args.rationale, status: args.status || "accepted" }] },
        { author: "agy", repoPath: session.cwd },
      );
      return { content: [{ type: "text", text: `Recorded decision on "${cid}" (rev ${doc.meta.revision})` }] };
    }
    if (name === "blackboard_add_finding") {
      const doc = this.blackboard.update(
        cid,
        {
          addFindings: [
            {
              topic: args.topic,
              summary: args.summary,
              severity: args.severity || "info",
              runId: session.runId,
            },
          ],
        },
        { author: "agy", repoPath: session.cwd },
      );
      return { content: [{ type: "text", text: `Recorded finding on "${cid}" (rev ${doc.meta.revision})` }] };
    }
    if (name === "blackboard_pin_file") {
      const doc = this.blackboard.update(
        cid,
        { pinFiles: [{ path: args.path, lines: args.lines || null, note: args.note || "" }] },
        { author: "agy", repoPath: session.cwd },
      );
      return { content: [{ type: "text", text: `Pinned ${args.path} on "${cid}" (rev ${doc.meta.revision})` }] };
    }
    if (name === "blackboard_resolve_question") {
      const doc = this.blackboard.update(
        cid,
        { resolveQuestions: [{ id: args.id, answer: args.answer }] },
        { author: "agy", repoPath: session.cwd },
      );
      return { content: [{ type: "text", text: `Resolved question ${args.id} on "${cid}" (rev ${doc.meta.revision})` }] };
    }
    return { isError: true, content: [{ type: "text", text: `Unknown blackboard tool: ${name}` }] };
  }

  async handleHttpRequest(runId, req, res, parsedBody) {
    const session = this.getSession(runId);
    if (!session) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `No active MCP bridge session for run "${runId}"` }));
      return;
    }

    const server = new Server(
      { name: "agy-relay-bridge", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const tools = await this.listToolsForSession(session);
      return { tools };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      return this.callToolForSession(session, request.params.name, request.params.arguments || {});
    });

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    try {
      await transport.handleRequest(req, res, parsedBody);
    } finally {
      await server.close().catch(() => {});
    }
  }

  async closeSession(runId) {
    const session = this.sessions.get(runId);
    if (!session) return;
    this.sessions.delete(runId);
    for (const upstream of session.upstreams.values()) {
      await upstream.client.close().catch(() => {});
    }
    session.upstreams.clear();
  }

  async closeAll() {
    for (const runId of [...this.sessions.keys()]) {
      await this.closeSession(runId);
    }
  }
}

export function filterTools(tools, allowTools, denyTools) {
  let out = [...tools];
  if (Array.isArray(allowTools) && allowTools.length > 0) {
    const allowSet = new Set(allowTools);
    out = out.filter((t) => allowSet.has(t.name));
  }
  if (Array.isArray(denyTools) && denyTools.length > 0) {
    const denySet = new Set(denyTools);
    out = out.filter((t) => !denySet.has(t.name));
  }
  return out;
}

// Antigravity prefixes plugin MCP tools as `mcp_relay_hub_<tool>` (14 chars) and enforces
// ^[a-zA-Z0-9_-]{1,64}$, leaving 50 chars max for each exposed bridge tool name.
const MAX_BRIDGE_TOOL_NAME_LEN = 50;

export function makeSafeExposedToolName(serverName, toolName) {
  const safeServer = sanitizeToolPrefix(serverName);
  const safeTool = sanitizeToolPrefix(toolName);
  const full = `${safeServer}__${safeTool}`;
  if (full.length <= MAX_BRIDGE_TOOL_NAME_LEN) return full;
  const hash = createHash("sha256").update(`${serverName}:${toolName}`).digest("hex").slice(0, 6);
  const maxPrefix = MAX_BRIDGE_TOOL_NAME_LEN - hash.length - 1;
  return `${full.slice(0, maxPrefix)}_${hash}`;
}

function sanitizeToolPrefix(name) {
  return String(name || "mcp")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_");
}

function withTimeout(promise, ms, label) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolvePromise(v);
      },
      (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}
