#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { doctor, install, uninstall } from "../src/install.mjs";

const HELP = `agy-relay — MCP + HTTP relay server for delegating work from Claude Code to Antigravity (agy)

Commands:
  agy-relay install [opts]                Wire agy-relay into Claude Code (MCP, skills, optional hooks & CLAUDE.md)
  agy-relay uninstall [opts]              Remove agy-relay MCP, hooks, CLAUDE.md section, and unmodified skills
  agy-relay doctor [opts]                 Check Node, agy CLI/models, MCP entry, hooks, and bundled skills
    Install/Doctor options:
      --scope <user|project>              Target scope (default: user)
      --project <dir>                     Project directory when --scope project (default: cwd)
      --hooks                             Install UserPromptSubmit + PreToolUse Claude hooks (project scope: .claude/settings.local.json)
      --hook-mode <enforce|advisory|off>  Set AGY_RELAY_HOOK_MODE in settings.json env
      --claude-md                         Upsert agy-relay routing section into CLAUDE.md
      --no-skills                         Skip copying bundled Claude skills
      --no-cli                            Edit Claude JSON files directly instead of calling claude CLI
      --claude-dir <dir>                  Override Claude config directory
      --claude-json <file>                Override MCP config JSON file path
      --dry-run                           Print planned install/uninstall actions without writing files
  agy-relay mcp [--port 4788]             Start stdio MCP server for Claude Code + embedded HTTP control/bridge API
  agy-relay serve [--port 4788]           Start standalone HTTP control API + Streamable HTTP MCP + bridge daemon
  agy-relay models [--refresh]            List available agy models and quota state
  agy-relay presets                       List configured presets
  agy-relay skills [--cwd <dir>]          List discovered skills
  agy-relay mcps [--cwd <dir>]            List discovered MCP servers
  agy-relay runs [--limit 20]             List recent subagent runs
  agy-relay dispatch --task "..." [opts]  Run a one-shot subagent dispatch from CLI
    Options: --cwd <dir> --preset <name> --model <id> --effort <low|medium|high|xhigh|max>
             --mode <read-only|sandbox-write|write> --skills <auto|none|a,b> --mcps <none|all|a,b>
             --context <id> --brief <file> --async
`;

function parseCli(argv) {
  const opts = { _: [] };
  const boolFlags = new Set([
    "refresh",
    "async",
    "help",
    "no-http",
    "force-model",
    "hooks",
    "claude-md",
    "no-skills",
    "no-cli",
    "dry-run",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h") {
      opts.help = true;
      continue;
    }
    if (!a.startsWith("--")) {
      opts._.push(a);
      continue;
    }
    const eqIdx = a.indexOf("=");
    if (eqIdx !== -1) {
      const key = a.slice(2, eqIdx);
      const val = a.slice(eqIdx + 1);
      opts[key] = boolFlags.has(key) ? val !== "false" && val !== "0" : val;
      continue;
    }
    const key = a.slice(2);
    if (boolFlags.has(key)) {
      opts[key] = true;
    } else {
      opts[key] = argv[++i];
    }
  }
  return opts;
}

function toInstallOptions(opts) {
  return {
    scope: opts.scope || "user",
    project: opts.project,
    claudeDir: opts["claude-dir"],
    claudeJson: opts["claude-json"],
    hooks: Boolean(opts.hooks),
    hookMode: opts["hook-mode"],
    claudeMd: Boolean(opts["claude-md"]),
    skills: !opts["no-skills"],
    useCli: opts["no-cli"] ? false : undefined,
    dryRun: Boolean(opts["dry-run"]),
  };
}

async function main() {
  const [cmd = "help", ...rest] = process.argv.slice(2);
  const opts = parseCli(rest);
  if (cmd === "help" || cmd === "--help" || cmd === "-h" || opts.help) {
    process.stdout.write(HELP);
    return;
  }

  if (cmd === "install") {
    install(toInstallOptions(opts));
    return;
  }

  if (cmd === "uninstall") {
    uninstall(toInstallOptions(opts));
    return;
  }

  if (cmd === "doctor") {
    // doctor reports problems and always exits 0, even on bad arguments.
    try {
      doctor(toInstallOptions(opts));
    } catch (err) {
      process.stdout.write(`doctor error: ${err?.message || err}
`);
    }
    process.exitCode = 0;
    return;
  }

  const [{ StdioServerTransport }, { createRelayCore }, { createHttpServer }, { createRelayMcpServer }] =
    await Promise.all([
      import("@modelcontextprotocol/sdk/server/stdio.js"),
      import("../src/relay-core.mjs"),
      import("../src/http/server.mjs"),
      import("../src/mcp/server.mjs"),
    ]);

  const core = createRelayCore();
  const port = Number(opts.port || process.env.AGY_RELAY_PORT || 4788);
  const host = opts.host || process.env.AGY_RELAY_HOST || "127.0.0.1";

  if (cmd === "mcp") {
    let httpHandle = null;
    if (!opts["no-http"]) {
      httpHandle = createHttpServer(core, { host, port, fallbackEphemeral: true });
      const bound = await httpHandle.start();
      process.stderr.write(`[agy-relay] HTTP control & MCP bridge listening on ${bound.url}\n`);
    }
    const mcpServer = createRelayMcpServer(core);
    const transport = new StdioServerTransport();
    await mcpServer.connect(transport);
    process.stderr.write("[agy-relay] Stdio MCP server ready\n");

    const shutdown = async () => {
      await mcpServer.close().catch(() => {});
      if (httpHandle) await httpHandle.close().catch(() => {});
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (cmd === "serve") {
    const httpHandle = createHttpServer(core, { host, port, fallbackEphemeral: false });
    const bound = await httpHandle.start();
    process.stdout.write(
      `agy-relay server listening on ${bound.url}\n` +
        `  Dashboard:    ${bound.url}/\n` +
        `  Control API:  ${bound.url}/api/health\n` +
        `  MCP endpoint: ${bound.url}/mcp\n` +
        `  Bridge base:  ${bound.url}/mcp/bridge/:runId\n`,
    );
    const shutdown = async () => {
      await httpHandle.close().catch(() => {});
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (cmd === "models") {
    const catalog = core.modelManager.listModels({ refresh: Boolean(opts.refresh) });
    console.log(JSON.stringify({ ...catalog, quota: core.modelManager.getQuotaState() }, null, 2));
    return;
  }

  if (cmd === "presets") {
    console.log(JSON.stringify(core.presetManager.list(), null, 2));
    return;
  }

  if (cmd === "skills") {
    const idx = core.skillIndexer.index({ cwd: opts.cwd || process.cwd() });
    console.log(
      JSON.stringify(
        {
          total: idx.skills.length,
          rootsScanned: idx.rootsScanned,
          skills: idx.skills.map((s) => ({ name: s.name, source: s.source, tokens: s.estimatedTokens })),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "mcps") {
    const d = core.mcpCatalog.discover({ cwd: opts.cwd || process.cwd() });
    console.log(JSON.stringify({ servers: d.servers, antigravityGlobalEnabled: d.antigravityGlobalEnabled }, null, 2));
    return;
  }

  if (cmd === "runs") {
    console.log(JSON.stringify(core.runner.listRuns({ limit: Number(opts.limit || 20) }), null, 2));
    return;
  }

  if (cmd === "dispatch") {
    const task = opts.brief ? readFileSync(opts.brief, "utf8") : opts.task;
    if (!task) throw new Error("dispatch requires --task <text> or --brief <file>");
    const httpHandle = createHttpServer(core, { host, port: 0, fallbackEphemeral: true });
    await httpHandle.start();
    try {
      const skills =
        opts.skills && !["auto", "none", "stage"].includes(opts.skills)
          ? opts.skills.split(",").map((s) => s.trim()).filter(Boolean)
          : opts.skills;
      const mcps =
        opts.mcps && !["none", "all", "preset"].includes(opts.mcps)
          ? opts.mcps.split(",").map((s) => s.trim()).filter(Boolean)
          : opts.mcps;
      const res = await core.runner.dispatch({
        task,
        label: opts.label,
        cwd: opts.cwd || process.cwd(),
        preset: opts.preset,
        model: opts.model,
        effort: opts.effort,
        mode: opts.mode,
        responseStyle: opts.style,
        skills,
        mcps,
        contextId: opts.context,
        forceModel: Boolean(opts["force-model"]),
        async: Boolean(opts.async),
      });
      console.log(JSON.stringify(res, null, 2));
      process.exitCode = res.status === "completed" || res.status === "running" ? 0 : 1;
    } finally {
      await httpHandle.close().catch(() => {});
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run "agy-relay help" for usage.`);
}

main().catch((err) => {
  process.stderr.write(`agy-relay error: ${err?.message || err}\n`);
  process.exit(1);
});
