import { spawnSync } from "node:child_process";
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildChildEnv, DATA_DIR, ensureDir, expandHome, PACKAGE_ROOT } from "./utils.mjs";

const VALID_SCOPES = new Set(["user", "project"]);
// Consistent cross-platform hook mode strategy: write AGY_RELAY_HOOK_MODE into settings.json "env"
// on both Windows and POSIX so hook commands never rely on POSIX-only inline env prefixes.
const VALID_HOOK_MODES = new Set(["enforce", "advisory", "off"]);

export const HOOK_MODE_VAR = "AGY_RELAY_HOOK_MODE";
export const HOOK_FILE = "claude-hook.mjs";
export const PRE_TOOL_MATCHER = "Read|Grep|Glob|Edit|Write|NotebookEdit";
export const MARKER_RE = /<!-- agy-relay:start -->[\s\S]*?<!-- agy-relay:end -->/;
export const MARKER_SURROUND_RE = /(?:\r?\n)*<!-- agy-relay:start -->[\s\S]*?<!-- agy-relay:end -->(?:\r?\n)*/;

export const CLAUDE_MD_SECTION = `<!-- agy-relay:start -->
## agy-relay Subagent Delegation

Use \`agy_dispatch\` (MCP server \`agy-relay\`, \`responseStyle: "terse"\`, \`compact: true\`) whenever multi-file search, codebase exploration, code review, UI craft, or bounded/multi-part implementation can run in Antigravity instead of burning Claude context. Seed shared repo facts once with \`agy_context_update\` and keep Claude focused on planning, gate verification, and git commits.

Preset -> model tier routing:
- \`quick\`, \`scout\` -> \`gemini-4-hydrogen\` (fast read-only lookups and codebase exploration)
- \`review\`, \`implement\`, \`ui-craft\` -> \`gemini-4-neon\` (audits, bounded edits, frontend/UI)
- \`deep\`, \`architect\`, \`orchestrator\` -> \`gemini-4-carbon\` (complex engineering, architecture, multi-part orchestration)

Model rule: never use \`Argon\` (\`gemini-4-argon\`).
<!-- agy-relay:end -->`;

const toPosixPath = (filePath) => resolve(filePath).replace(/\\/g, "/");

export function normalizeComparePath(filePath, platform = process.platform) {
  const posix = String(filePath || "").replace(/\\/g, "/");
  return platform === "win32" ? posix.toLowerCase() : posix;
}

export function checkNodeVersion(raw = process.versions.node) {
  const version = String(raw).replace(/^v/i, "");
  const major = Number(version.split(".")[0]);
  return { version, ok: Number.isFinite(major) && major >= 20 };
}

// YYYYMMDDHHmmssSSS (local time, with milliseconds).
export function formatBackupTimestamp(date = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}${pad(date.getMilliseconds(), 3)}`
  );
}

function buildProcessEnv(customEnv) {
  const merged = buildChildEnv(customEnv || {});
  if (customEnv && Object.prototype.hasOwnProperty.call(customEnv, "PATH") && "Path" in merged) {
    delete merged.Path;
  }
  return merged;
}

export function findOnPath(binName, env = buildProcessEnv(), platform = process.platform) {
  const pathVar = env.PATH !== undefined ? env.PATH : env.Path || "";
  if (!pathVar) return null;
  const sep = platform === "win32" ? ";" : ":";
  const exts =
    platform === "win32"
      ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .filter(Boolean)
          .map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`))
      : [""];
  for (const rawDir of pathVar.split(sep)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, "");
    if (!dir) continue;
    const fileNames = platform === "win32" ? [...exts.map((ext) => `${binName}${ext}`), binName] : [binName];
    for (const fileName of fileNames) {
      const candidate = join(dir, fileName);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
      } catch (err) {
        if (!err?.code) throw err;
      }
    }
  }
  return null;
}

function resolveScopedPaths({ scope, opts, env, home, projectDir }) {
  if (scope === "project") {
    const claudeDir = opts.claudeDir ? resolve(expandHome(opts.claudeDir)) : join(projectDir, ".claude");
    const mcpFile = opts.claudeJson ? resolve(expandHome(opts.claudeJson)) : join(projectDir, ".mcp.json");
    // Hooks hold machine-absolute paths, so project scope keeps them out of the committed settings.json.
    return {
      claudeDir,
      mcpFile,
      settingsFile: join(claudeDir, "settings.local.json"),
      claudeMdFile: join(projectDir, "CLAUDE.md"),
    };
  }
  const customDir = opts.claudeDir
    ? resolve(expandHome(opts.claudeDir))
    : env.CLAUDE_CONFIG_DIR
      ? resolve(expandHome(env.CLAUDE_CONFIG_DIR))
      : null;
  const claudeDir = customDir || join(home, ".claude");
  const mcpFile = opts.claudeJson
    ? resolve(expandHome(opts.claudeJson))
    : customDir
      ? join(customDir, ".claude.json")
      : join(home, ".claude.json");
  return { claudeDir, mcpFile, settingsFile: join(claudeDir, "settings.json"), claudeMdFile: join(claudeDir, "CLAUDE.md") };
}

function createCommandRunner({ childEnv, platform, projectDir, spawnFn }) {
  return (binPath, args, { cwd = projectDir, timeout = 15_000 } = {}) => {
    if (spawnFn) return spawnFn(binPath, args, { cwd, env: childEnv, timeout, encoding: "utf8" });
    if (platform === "win32" && /\.(cmd|bat)$/i.test(binPath)) {
      const quote = (arg) => `"${String(arg).replace(/"/g, '""')}"`;
      const commandLine = `"${[binPath, ...args].map(quote).join(" ")}"`;
      return spawnSync(childEnv.ComSpec || "cmd.exe", ["/d", "/s", "/c", commandLine], {
        cwd,
        env: childEnv,
        timeout,
        encoding: "utf8",
        windowsVerbatimArguments: true,
        windowsHide: true,
      });
    }
    return spawnSync(binPath, args, { cwd, env: childEnv, timeout, encoding: "utf8", windowsHide: true });
  };
}

const quoteFlagValue = (value) => (/[\s"]/.test(String(value)) ? `"${String(value).replace(/"/g, '\\"')}"` : String(value));

// Override flags the user passed, echoed back so doctor hints target the same files.
function buildFlagHint(opts, scope) {
  const parts = [];
  if (scope === "project") parts.push("--scope project");
  if (opts.project) parts.push(`--project ${quoteFlagValue(opts.project)}`);
  if (opts.claudeDir) parts.push(`--claude-dir ${quoteFlagValue(opts.claudeDir)}`);
  if (opts.claudeJson) parts.push(`--claude-json ${quoteFlagValue(opts.claudeJson)}`);
  if (opts.useCli === false) parts.push("--no-cli");
  return parts.length ? ` ${parts.join(" ")}` : "";
}

export function resolveInstallContext(opts = {}) {
  const scope = opts.scope || "user";
  if (!VALID_SCOPES.has(scope)) throw new Error(`Invalid scope "${scope}". Expected "user" or "project".`);
  const hookMode = opts.hookMode ? String(opts.hookMode).trim().toLowerCase() : null;
  if (hookMode && !VALID_HOOK_MODES.has(hookMode)) {
    throw new Error(`Invalid hookMode "${opts.hookMode}". Expected one of: enforce, advisory, off.`);
  }
  const env = opts.env || process.env;
  const childEnv = buildProcessEnv(opts.env);
  const platform = opts.platform || process.platform;
  const home = opts.homeDir ? resolve(opts.homeDir) : homedir();
  const packageRoot = resolve(opts.packageRoot || PACKAGE_ROOT);
  const projectDir = resolve(expandHome(opts.project || process.cwd()));
  const { claudeDir, mcpFile, settingsFile, claudeMdFile } = resolveScopedPaths({ scope, opts, env, home, projectDir });
  const hasCustomPathOverride = Boolean(opts.claudeDir || opts.claudeJson);
  const claudeBin =
    opts.useCli === false || (opts.useCli === undefined && hasCustomPathOverride)
      ? null
      : findOnPath("claude", childEnv, platform);
  const dataDir = opts.dataDir ? resolve(expandHome(opts.dataDir)) : DATA_DIR;

  return {
    scope,
    hookMode,
    childEnv,
    platform,
    packageRoot,
    projectDir,
    claudeDir,
    mcpFile,
    skillsDir: join(claudeDir, "skills"),
    settingsFile,
    claudeMdFile,
    dataDir,
    stateFile: join(dataDir, "install-state.json"),
    flagHint: buildFlagHint(opts, scope),
    binMjs: toPosixPath(join(packageRoot, "bin", "agy-relay.mjs")),
    hookMjs: toPosixPath(join(packageRoot, "bin", HOOK_FILE)),
    claudeBin,
    dryRun: Boolean(opts.dryRun),
    log: opts.log || ((line) => process.stdout.write(`${line}\n`)),
    warn: opts.warn || ((line) => process.stderr.write(`${line}\n`)),
    exec: createCommandRunner({ childEnv, platform, projectDir, spawnFn: opts.spawnFn }),
  };
}

export const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// Returns { raw, obj }: raw is null when the file does not exist (obj is then {}).
export function readJsonFile(filePath) {
  if (!existsSync(filePath)) return { raw: null, obj: {} };
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) return { raw, obj: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Refusing to overwrite malformed JSON in ${filePath}: ${err.message}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`Expected top-level JSON object in ${filePath}`);
  return { raw, obj: parsed };
}

export function readExistingJsonObject(filePath) {
  return readJsonFile(filePath).obj;
}

const describeType = (value) => (Array.isArray(value) ? "an array" : value === null ? "null" : `a ${typeof value}`);

export function validateMcpShape(obj, file) {
  if (obj.mcpServers !== undefined && !isPlainObject(obj.mcpServers)) {
    throw new Error(`${file}: "mcpServers" must be a JSON object (found ${describeType(obj.mcpServers)}); refusing to modify.`);
  }
}

export function validateSettingsShape(obj, file, { touchEnv = false } = {}) {
  if (obj.hooks !== undefined) {
    if (!isPlainObject(obj.hooks)) {
      throw new Error(`${file}: "hooks" must be a JSON object (found ${describeType(obj.hooks)}); refusing to modify.`);
    }
    for (const event of ["UserPromptSubmit", "PreToolUse"]) {
      if (obj.hooks[event] !== undefined && !Array.isArray(obj.hooks[event])) {
        throw new Error(`${file}: "hooks.${event}" must be an array (found ${describeType(obj.hooks[event])}); refusing to modify.`);
      }
    }
  }
  if (touchEnv && obj.env !== undefined && !isPlainObject(obj.env)) {
    throw new Error(`${file}: "env" must be a JSON object (found ${describeType(obj.env)}); refusing to modify.`);
  }
}

export const serializeJson = (data) => `${JSON.stringify(data, null, 2)}\n`;

// True when writing `next` would not change the file: identical text, or identical parsed content.
export function jsonUnchanged(raw, next) {
  if (raw === null) return false;
  if (raw === serializeJson(next)) return true;
  try {
    return JSON.stringify(JSON.parse(raw)) === JSON.stringify(next);
  } catch {
    return false;
  }
}

// A backup path that never overwrites: <file>.bak-<ts>, then <file>.bak-<ts>-1, -2, ...
export function uniqueBackupPath(filePath, timestamp) {
  const base = `${filePath}.bak-${timestamp}`;
  if (!existsSync(base)) return base;
  for (let n = 1; ; n += 1) {
    if (!existsSync(`${base}-${n}`)) return `${base}-${n}`;
  }
}

// Copies the file to a fresh backup once per run (per file). Never overwrites an existing backup.
export function backupOnce(filePath, backedUpSet, timestamp) {
  if (!existsSync(filePath) || backedUpSet.has(filePath)) return null;
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const dest = uniqueBackupPath(filePath, timestamp);
    try {
      copyFileSync(filePath, dest, fsConstants.COPYFILE_EXCL);
      backedUpSet.add(filePath);
      return dest;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
  throw new Error(`Could not allocate a backup name for ${filePath}`);
}

function resolveWriteTarget(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    try {
      if (lstatSync(filePath).isSymbolicLink()) return resolve(dirname(filePath), readlinkSync(filePath));
    } catch {
      // not a symlink / does not exist: write to filePath itself
    }
    return filePath;
  }
}

// Atomic write: follows symlinks (the real file is replaced, not the link), keeps the original
// POSIX mode, and creates new secret-bearing files (e.g. .claude.json) as 0600.
export function writeFileAtomic(filePath, content, { secret = false } = {}) {
  const target = resolveWriteTarget(filePath);
  let mode = null;
  try {
    mode = statSync(target).mode & 0o7777;
  } catch {
    mode = secret ? 0o600 : null;
  }
  ensureDir(dirname(target));
  const tmpFile = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, content, "utf8");
  if (mode !== null && process.platform !== "win32") chmodSync(tmpFile, mode);
  renameSync(tmpFile, target);
}

export const writeTextAtomic = writeFileAtomic;

export function listBundledSkills(packageRoot) {
  const root = join(packageRoot, "claude", "skills");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "SKILL.md")))
    .map((entry) => ({ name: entry.name, filePath: join(root, entry.name, "SKILL.md") }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Hook ownership rule (what install replaces and uninstall removes). A hook command is ours when:
//   "current": it references <this package>/bin/claude-hook.mjs (slashes normalized, case-folded on win32); or
//   "stale":   it references a claude-hook.mjs under some other <dir>/bin/ that is an old copy of this package:
//     - the script still exists and <dir>/package.json is named "agy-relay"; or
//     - the script no longer exists, and the command is exactly `node "<path>" prompt|guard` (our own shape).
// Anything else, including other tools' same-named hooks, is left alone.
const HOOK_PATH_RE = /"([^"]*claude-hook\.mjs)"|'([^']*claude-hook\.mjs)'|([^\s"']*claude-hook\.mjs)/g;
const HOOK_SHAPE_RE = /^node\s+(?:"([^"]+)"|(\S+))\s+(?:prompt|guard)$/;

function isAgyRelayPackageDir(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))?.name === "agy-relay";
  } catch {
    return false;
  }
}

export function classifyHookCommand(command, ctx) {
  if (typeof command !== "string" || !command.includes(HOOK_FILE)) return null;
  const norm = (p) => normalizeComparePath(p, ctx.platform);
  const binDir = `${norm(ctx.hookMjs.slice(0, ctx.hookMjs.lastIndexOf("/")))}/`;
  const shape = HOOK_SHAPE_RE.exec(command.trim());
  const shapePath = shape ? shape[1] || shape[2] : null;
  let stale = false;
  for (const match of command.matchAll(HOOK_PATH_RE)) {
    const rawPath = match[1] || match[2] || match[3];
    const posixPath = rawPath.replace(/\\/g, "/");
    if (norm(posixPath).startsWith(binDir)) return "current";
    const segments = posixPath.split("/");
    if (segments[segments.length - 2] !== "bin") continue;
    if (existsSync(rawPath)) {
      if (isAgyRelayPackageDir(dirname(dirname(rawPath)))) stale = true;
    } else if (shapePath !== null && shapePath === rawPath) {
      stale = true;
    }
  }
  return stale ? "stale" : null;
}

// Removes our hook commands from a hook-group array. `firstIndex` is where the first removed
// entry sat in `cleaned`, so a fresh entry can be put back in the same spot (stable re-runs).
export function stripOwnHookEntries(entries, isOwn) {
  if (!Array.isArray(entries)) return { cleaned: [], removed: 0, firstIndex: -1 };
  const cleaned = [];
  let removed = 0;
  let firstIndex = -1;
  const hit = (hook) => typeof hook?.command === "string" && isOwn(hook.command);
  for (const group of entries) {
    if (hit(group)) {
      if (firstIndex < 0) firstIndex = cleaned.length;
      removed += 1;
      continue;
    }
    if (Array.isArray(group?.hooks) && group.hooks.some(hit)) {
      if (firstIndex < 0) firstIndex = cleaned.length;
      const remaining = group.hooks.filter((hook) => !hit(hook));
      removed += group.hooks.length - remaining.length;
      if (remaining.length > 0) cleaned.push({ ...group, hooks: remaining });
      continue;
    }
    cleaned.push(group);
  }
  return { cleaned, removed, firstIndex };
}

export function extractHookCommands(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((hookGroup) => [
    ...(typeof hookGroup?.command === "string" ? [hookGroup.command] : []),
    ...(Array.isArray(hookGroup?.hooks)
      ? hookGroup.hooks.filter((hook) => typeof hook?.command === "string").map((hook) => hook.command)
      : []),
  ]);
}

export function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(?<!\r)\n/g) || []).length;
  return crlf > 0 && crlf >= lf ? "\r\n" : "\n";
}

// Upserts the marker section using the file's own line endings.
export function upsertClaudeMdText(existing) {
  const eol = detectEol(existing);
  const section = CLAUDE_MD_SECTION.replace(/\n/g, eol);
  if (MARKER_RE.test(existing)) return existing.replace(MARKER_RE, () => section);
  if (existing.trim()) return `${existing.replace(/\s+$/, "")}${eol}${eol}${section}${eol}`;
  return `${section}${eol}`;
}

// Returns null when the markers are absent, "" when nothing but our section was there, else the cleaned text.
export function removeClaudeMdSection(existing) {
  const match = MARKER_SURROUND_RE.exec(existing);
  if (!match) return null;
  const eol = detectEol(existing);
  const before = existing.slice(0, match.index).replace(/\s+$/, "");
  const after = existing.slice(match.index + match[0].length);
  if (!before.trim() && !after.trim()) return "";
  if (!after.trim()) return `${before}${eol}`;
  if (!before.trim()) return after;
  return `${before}${eol}${eol}${after}`;
}

// Install state: remembers env.AGY_RELAY_HOOK_MODE values we wrote, so uninstall never removes a user's own.
export function readInstallState(stateFile) {
  try {
    const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
    if (isPlainObject(parsed)) return { hookModeEnv: isPlainObject(parsed.hookModeEnv) ? parsed.hookModeEnv : {} };
  } catch {
    // missing or unreadable state means "we recorded nothing"
  }
  return { hookModeEnv: {} };
}

export function writeInstallState(stateFile, state) {
  writeFileAtomic(stateFile, serializeJson(state));
}

export function createActionRecorder(ctx) {
  const actions = [];
  return {
    actions,
    record(step, status, detail) {
      actions.push({ step, status, detail });
      ctx.log(`[${status}] ${step}: ${detail}`);
    },
  };
}
