#!/usr/bin/env node
// Claude Code hook for agy-relay token conservation & Orchestrator-mode enforcement.
//   UserPromptSubmit -> `node claude-hook.mjs prompt` (resets turn budget, checks #inline bypass, primes once/session)
//   PreToolUse       -> `node claude-hook.mjs guard`  (hard-denies project edits, large unbounded reads, >3 explore calls/turn)
// Override with AGY_RELAY_HOOK_MODE=advisory|off, or reply with `#inline` / "do it yourself" for one-turn inline bypass.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOME_NORM = homedir().replace(/\\/g, "/").toLowerCase();
// Paths treated as "meta" (tooling/config, never project code) and exempt from the guard.
// The defaults below are fixed. Extra markers are added at call time from:
//   - the directory CLAUDE_CONFIG_DIR resolves to (when set), and
//   - AGY_RELAY_META_PATHS: directories separated by the OS path delimiter (";" on Windows, ":" elsewhere).
const META_PATH_MARKERS = [
  `${HOME_NORM}/orchestra/`,
  `${HOME_NORM}/.claude/`,
  `${HOME_NORM}/.agents/`,
  `${HOME_NORM}/.gemini/`,
  `${HOME_NORM}/.codex/`,
  "/appdata/local/temp/",
  "/scratch-workspaces/",
];

const LARGE_FILE_BYTES = 12 * 1024; // ~3,000 tokens
const MAX_BOUNDED_READ_LINES = 120;
const MAX_EXPLORE_CALLS_PER_TURN = 3;
const INLINE_BYPASS_RE =
  /\b(do it yourself|edit directly|edit inline|work inline|no delegate|don'?t delegate|bypass hook)\b|#inline/i;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".ico", ".avif"]);

export function isImagePath(filePath) {
  if (!filePath) return false;
  return IMAGE_EXTS.has(extname(String(filePath)).toLowerCase());
}

function toMarker(dirPath) {
  const norm = resolve(String(dirPath)).replace(/\\/g, "/").toLowerCase();
  return norm.endsWith("/") ? norm : `${norm}/`;
}

function metaPathMarkers(env = process.env) {
  const extra = [];
  if (env.CLAUDE_CONFIG_DIR) extra.push(toMarker(env.CLAUDE_CONFIG_DIR));
  for (const entry of String(env.AGY_RELAY_META_PATHS || "").split(delimiter)) {
    if (entry.trim()) extra.push(toMarker(entry.trim()));
  }
  return [...META_PATH_MARKERS, ...extra];
}

export function isMetaPath(filePath) {
  if (!filePath) return false;
  const norm = String(filePath).replace(/\\/g, "/").toLowerCase();
  return metaPathMarkers().some((marker) => norm.startsWith(marker) || norm.includes(marker));
}

function guardDecision(mode, reason) {
  if (mode === "advisory") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: reason,
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

export function evaluateClaudeHook(phase, input = {}, options = {}) {
  const mode = String(options.mode || process.env.AGY_RELAY_HOOK_MODE || "block").toLowerCase();
  if (mode === "off") return null;

  const dataDir =
    options.dataDir ||
    (process.env.AGY_RELAY_DATA_DIR ? join(resolve(process.env.AGY_RELAY_DATA_DIR), "claude-sessions") : null) ||
    resolve(fileURLToPath(new URL("../data/claude-sessions", import.meta.url)));
  mkdirSync(dataDir, { recursive: true });

  // Subagent calls carry agent_id; only enforce on the top-level Claude session.
  if (input.agent_id) return null;

  const sid = String(input.session_id || "default").replace(/[^\w-]/g, "").slice(0, 48) || "default";
  const statePath = join(dataDir, `${sid}.json`);
  const state = readJsonSafe(statePath, {
    primed: false,
    allowInlineThisTurn: false,
    exploreCalls: 0,
    editCalls: 0,
    largeReadCalls: 0,
  });

  if (phase === "prompt") {
    const prompt = String(input.prompt || "").trim();
    if (!prompt || /^<task-notification|^<system-reminder/.test(prompt)) return null;

    state.exploreCalls = 0;
    state.allowInlineThisTurn = INLINE_BYPASS_RE.test(prompt);
    const shouldPrime = !state.primed;
    if (shouldPrime) state.primed = true;
    writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");

    if (!shouldPrime) return null;

    const dashboardUrl = options.dashboardUrl || "http://127.0.0.1:4788/";
    return {
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: [
          "AGY-RELAY ORCHESTRATOR MODE ENFORCED: Stay in Orchestrator mode (plan, split, delegate, verify, commit) to conserve Claude tokens.",
          "Inline project edits, large reads (>=12 KB without limit <= 120), and >3 exploration calls/turn are hard-blocked unless the user includes `#inline` or `\"do it yourself\"`.",
          "Prefer `agy_dispatch` (MCP `agy-relay`, default `responseStyle: \"terse\"`, `compact: true`) with a short `label`:",
          "- Model/preset selection: `orchestrator` (recommended for multi-part workstreams where agy coordinates its own subagents), `quick`/`scout` (reads/search), `implement` (bounded code), `ui-craft` (frontend + playwright/figma), `review` (audit), `deep`/`architect` (complex engineering).",
          `- Store shared repo facts once via \`agy_context_update\` instead of repeating context. Live dashboard: ${dashboardUrl}`,
        ].join("\n"),
      },
    };
  }

  if (phase === "guard") {
    if (state.allowInlineThisTurn) return null;

    const tool = String(input.tool_name || "");
    const ti = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
    const targetPath = String(ti.file_path || ti.notebook_path || ti.path || "");

    if (tool === "Edit" || tool === "Write" || tool === "NotebookEdit") {
      if (!targetPath || isMetaPath(targetPath)) return null;
      state.editCalls += 1;
      writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
      const reason =
        `Blocked by agy-relay Orchestrator guard (edit #${state.editCalls}): do not edit project file ${targetPath} inline in Claude. ` +
        `Delegate via \`agy_dispatch({ preset: "orchestrator" | "implement", label: "...", targetFiles: [${JSON.stringify(targetPath)}], responseStyle: "terse" })\`. ` +
        `(User can include \`#inline\` or "do it yourself" to allow inline edits for one turn.)`;
      return guardDecision(mode, reason);
    }

    if (tool === "Read") {
      if (!targetPath || isMetaPath(targetPath) || isImagePath(targetPath)) return null;
      const sizeBytes = getFileSizeSafe(targetPath, options.statFn);
      const parsedLimit = Number(ti.limit);
      const hasNarrowLimit =
        ti.limit !== undefined &&
        ti.limit !== null &&
        Number.isFinite(parsedLimit) &&
        parsedLimit > 0 &&
        parsedLimit <= MAX_BOUNDED_READ_LINES;
      const isLarge = sizeBytes >= LARGE_FILE_BYTES && !hasNarrowLimit;

      state.exploreCalls += 1;
      if (isLarge) state.largeReadCalls += 1;
      writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");

      if (isLarge) {
        const kb = (sizeBytes / 1024).toFixed(1);
        const reason =
          `Blocked by agy-relay token guard: ${targetPath} is ${kb} KB and exceeds the bounded read limit (<= ${MAX_BOUNDED_READ_LINES} lines). ` +
          `Pass \`limit <= ${MAX_BOUNDED_READ_LINES}\` for a targeted slice or offload to \`agy_dispatch({ preset: "scout", targetFiles: [${JSON.stringify(targetPath)}], responseStyle: "terse" })\`.`;
        return guardDecision(mode, reason);
      }

      if (state.exploreCalls > MAX_EXPLORE_CALLS_PER_TURN) {
        const reason =
          `Blocked by agy-relay Orchestrator guard (${state.exploreCalls} exploration calls this turn, max ${MAX_EXPLORE_CALLS_PER_TURN}). ` +
          `Switch to Orchestrator mode and delegate multi-file discovery to \`agy_dispatch({ preset: "scout" | "orchestrator", label: "...", responseStyle: "terse" })\`.`;
        return guardDecision(mode, reason);
      }
      return null;
    }

    if (tool === "Grep" || tool === "Glob") {
      if (targetPath && isMetaPath(targetPath)) return null;
      state.exploreCalls += 1;
      writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");

      if (state.exploreCalls > MAX_EXPLORE_CALLS_PER_TURN) {
        const reason =
          `Blocked by agy-relay Orchestrator guard (${state.exploreCalls} exploration calls this turn, max ${MAX_EXPLORE_CALLS_PER_TURN}). ` +
          `Delegate discovery to \`agy_dispatch({ preset: "scout" | "orchestrator", label: "...", responseStyle: "terse" })\` and persist findings via \`agy_context_update\`.`;
        return guardDecision(mode, reason);
      }
      return null;
    }
  }

  return null;
}

function getFileSizeSafe(filePath, statFn) {
  try {
    if (statFn) return statFn(filePath)?.size || 0;
    if (!existsSync(filePath)) return 0;
    return statSync(filePath).size || 0;
  } catch {
    return 0;
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function runCli() {
  const phase = process.argv[2] || "guard";
  let input = {};
  try {
    const raw = readFileSync(0, "utf8").trim();
    if (raw) input = JSON.parse(raw);
  } catch {
    // Malformed hook input must never break Claude Code
  }
  try {
    const out = evaluateClaudeHook(phase, input);
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    // Structured JSON responses must exit 0
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = resolve(fileURLToPath(import.meta.url));
  const entryPath = resolve(process.argv[1]);
  return process.platform === "win32"
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isMainModule()) {
  runCli();
}
