import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CONFIG_DIR, readJsonSafe } from "../utils.mjs";

const SELF_SERVER_NAMES = new Set(["agy-relay", "agy_relay", "antigravity-relay"]);

export class McpCatalog {
  constructor(options = {}) {
    this.homeDir = options.homeDir || homedir();
    this.relayMcpPath = options.relayMcpPath || join(CONFIG_DIR, "mcps.json");
    this.geminiMcpPath = options.geminiMcpPath || join(this.homeDir, ".gemini", "config", "mcp_config.json");
    this.claudeJsonPath = options.claudeJsonPath || join(this.homeDir, ".claude.json");
  }

  discover({ cwd = null } = {}) {
    const servers = new Map();

    const addFromMap = (mapObj, source, priority) => {
      if (!mapObj || typeof mapObj !== "object") return;
      for (const [name, raw] of Object.entries(mapObj)) {
        if (!raw || typeof raw !== "object") continue;
        if (SELF_SERVER_NAMES.has(name.toLowerCase())) continue;
        const normalized = normalizeServerDef(name, raw, source, priority);
        if (!normalized) continue;
        const existing = servers.get(name);
        if (!existing || priority >= existing.priority) {
          servers.set(name, normalized);
        }
      }
    };

    // Priority: workspace .mcp.json (100) > relay config/mcps.json (80) > claude ~/.claude.json (60) > gemini mcp_config.json (40)
    const geminiCfg = readJsonSafe(this.geminiMcpPath, {});
    addFromMap(geminiCfg?.mcpServers, "antigravity-global", 40);

    const claudeCfg = readJsonSafe(this.claudeJsonPath, {});
    addFromMap(claudeCfg?.mcpServers, "claude-global", 60);
    if (cwd && claudeCfg?.projects) {
      const absCwd = resolve(cwd);
      for (const [projPath, projCfg] of Object.entries(claudeCfg.projects)) {
        if (resolve(projPath).toLowerCase() === absCwd.toLowerCase()) {
          addFromMap(projCfg?.mcpServers, "claude-project", 90);
        }
      }
    }

    const relayCfg = readJsonSafe(this.relayMcpPath, {});
    addFromMap(relayCfg?.servers || relayCfg?.mcpServers, "relay-registry", 80);

    if (cwd) {
      const wsMcp = join(resolve(cwd), ".mcp.json");
      if (existsSync(wsMcp)) {
        const wsCfg = readJsonSafe(wsMcp, {});
        addFromMap(wsCfg?.mcpServers || wsCfg?.servers, "workspace-.mcp.json", 100);
      }
    }

    const list = [...servers.values()].sort((a, b) => a.name.localeCompare(b.name));
    const antigravityGlobalNames = Object.entries(geminiCfg?.mcpServers || {})
      .filter(([, cfg]) => cfg && !cfg.disabled)
      .map(([name]) => name);

    return {
      servers: list,
      byName: servers,
      antigravityGlobalEnabled: antigravityGlobalNames,
    };
  }

  resolveForRun({ cwd = null, mcpOptions = {} } = {}) {
    const discovered = this.discover({ cwd });
    const mode = mcpOptions.mode || "none";
    const allow = new Set((mcpOptions.allow || []).map(String));
    const deny = new Set((mcpOptions.deny || []).map(String));
    const allowTools = mcpOptions.allowTools || {};
    const denyTools = mcpOptions.denyTools || {};
    const enableBlackboardTools = mcpOptions.enableBlackboardTools !== false;

    let selected = [];
    const missing = [];

    if (mode === "none") {
      selected = [];
    } else if (mode === "all") {
      selected = discovered.servers.filter((s) => !s.disabled && !deny.has(s.name));
    } else if (mode === "deny") {
      selected = discovered.servers.filter((s) => !s.disabled && !deny.has(s.name));
    } else if (mode === "allow") {
      for (const name of allow) {
        if (deny.has(name)) continue;
        const found = discovered.byName.get(name);
        if (!found) {
          missing.push(name);
          continue;
        }
        selected.push(found);
      }
    }

    const selectedNames = new Set(selected.map((s) => s.name));
    const disallowedGlobalMcps = discovered.antigravityGlobalEnabled.filter(
      (name) => !selectedNames.has(name),
    );

    // Servers already natively loaded in Antigravity global config can be used directly unless
    // tool-level filtering is requested; non-global (e.g. Claude-only or workspace) or tool-filtered
    // servers are proxied via the relay MCP bridge!
    const nativeGlobalAllowed = [];
    const bridgedServers = [];

    for (const srv of selected) {
      const hasToolFilter =
        (Array.isArray(allowTools[srv.name]) && allowTools[srv.name].length > 0) ||
        (Array.isArray(denyTools[srv.name]) && denyTools[srv.name].length > 0);
      const isNativeGlobal = discovered.antigravityGlobalEnabled.includes(srv.name);
      if (isNativeGlobal && !hasToolFilter && !mcpOptions.forceBridge) {
        nativeGlobalAllowed.push(srv);
      } else {
        bridgedServers.push({
          ...srv,
          allowTools: allowTools[srv.name] || null,
          denyTools: denyTools[srv.name] || null,
        });
      }
    }

    return {
      mode,
      enableBlackboardTools,
      selected,
      nativeGlobalAllowed,
      bridgedServers,
      disallowedGlobalMcps,
      missing,
    };
  }
}

function normalizeServerDef(name, raw, source, priority) {
  const url = raw.url || raw.serverUrl || null;
  const command = raw.command || null;
  if (!url && !command) return null;

  const transport = url ? "http" : "stdio";
  return {
    name,
    source,
    priority,
    transport,
    disabled: Boolean(raw.disabled),
    ...(transport === "http"
      ? {
          url: String(url),
          headers: raw.headers && typeof raw.headers === "object" ? raw.headers : {},
        }
      : {
          command: String(command),
          args: Array.isArray(raw.args) ? raw.args.map(String) : [],
          env: raw.env && typeof raw.env === "object" ? raw.env : {},
        }),
  };
}
