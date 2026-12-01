import { existsSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  backupOnce, checkNodeVersion, classifyHookCommand, createActionRecorder, extractHookCommands,
  findOnPath, formatBackupTimestamp, HOOK_MODE_VAR, isPlainObject, jsonUnchanged, listBundledSkills,
  normalizeComparePath, PRE_TOOL_MATCHER, readInstallState, readJsonFile, removeClaudeMdSection,
  resolveInstallContext, serializeJson, stripOwnHookEntries, uniqueBackupPath, upsertClaudeMdText,
  validateMcpShape, validateSettingsShape, writeFileAtomic, writeInstallState,
} from "./install-io.mjs";
import { parseAgyModelsOutput } from "./models.mjs";
import { ensureDir } from "./utils.mjs";

const OWN = (ctx) => (command) => classifyHookCommand(command, ctx) !== null;

// Reads and validates every file we may write, before anything is written. All problems are
// collected and thrown together; dry-run goes through the same checks and fails the same way.
function preflight(entries) {
  const errors = [];
  const loaded = {};
  for (const [key, load] of Object.entries(entries)) {
    try {
      loaded[key] = load();
    } catch (err) {
      errors.push(err.message);
    }
  }
  if (errors.length > 0) {
    throw new Error(`Preflight failed, nothing was written:\n  - ${errors.join("\n  - ")}`);
  }
  return loaded;
}

function loadJson(file, validate) {
  const result = readJsonFile(file);
  validate?.(result.obj, file);
  return result;
}

function loadText(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function ensureDependencies({ ctx, record }) {
  if (existsSync(join(ctx.packageRoot, "node_modules", "@modelcontextprotocol"))) {
    record("dependencies", "skipped", "node_modules/@modelcontextprotocol already present");
    return;
  }
  if (ctx.dryRun) {
    record("dependencies", "would-do", `npm install --omit=dev in ${ctx.packageRoot}`);
    return;
  }
  const npmBin = findOnPath("npm", ctx.childEnv, ctx.platform) || (ctx.platform === "win32" ? "npm.cmd" : "npm");
  const spawnRes = ctx.exec(npmBin, ["install", "--omit=dev"], { cwd: ctx.packageRoot, timeout: 180_000 });
  if (spawnRes.error || spawnRes.status !== 0) {
    throw new Error(`npm install --omit=dev failed: ${spawnRes.error?.message || spawnRes.stderr || spawnRes.status}`);
  }
  record("dependencies", "done", "installed production dependencies");
}

function mcpEntryMatches(entry, ctx) {
  if (!isPlainObject(entry) || entry.command !== "node" || !Array.isArray(entry.args) || entry.args.length !== 2) return false;
  const norm = (value) => normalizeComparePath(value, ctx.platform);
  return norm(entry.args[0]) === norm(ctx.binMjs) && entry.args[1] === "mcp";
}

function registerMcpServer({ ctx, record, backedUp, timestamp }, mcp) {
  const current = mcp.obj.mcpServers?.["agy-relay"];
  if (mcpEntryMatches(current, ctx)) {
    record("mcp", "skipped", `agy-relay already registered in ${ctx.mcpFile}`);
    return;
  }
  if (ctx.dryRun) {
    record("mcp", "would-do", `register agy-relay (${ctx.binMjs}) via ${ctx.claudeBin ? `claude CLI (${ctx.scope})` : ctx.mcpFile}`);
    return;
  }
  if (ctx.claudeBin) {
    backupOnce(ctx.mcpFile, backedUp, timestamp);
    ctx.exec(ctx.claudeBin, ["mcp", "remove", "agy-relay", "-s", ctx.scope]);
    const addRes = ctx.exec(ctx.claudeBin, ["mcp", "add", "-s", ctx.scope, "agy-relay", "--", "node", ctx.binMjs, "mcp"]);
    if (!addRes.error && addRes.status === 0) {
      record("mcp", "done", `registered agy-relay via claude CLI (${ctx.scope})`);
      return;
    }
  }
  // JSON path (also the fallback when the CLI failed): re-read, since the CLI may have touched the file.
  const fresh = loadJson(ctx.mcpFile, validateMcpShape);
  const servers = fresh.obj.mcpServers || {};
  const prevEnv = isPlainObject(servers["agy-relay"]?.env) ? servers["agy-relay"].env : {};
  const entry = { type: "stdio", command: "node", args: [ctx.binMjs, "mcp"], env: prevEnv };
  const next = { ...fresh.obj, mcpServers: { ...servers, "agy-relay": entry } };
  if (jsonUnchanged(fresh.raw, next)) {
    record("mcp", "skipped", `agy-relay already registered in ${ctx.mcpFile}`);
    return;
  }
  backupOnce(ctx.mcpFile, backedUp, timestamp);
  writeFileAtomic(ctx.mcpFile, serializeJson(next), { secret: true });
  record("mcp", "done", `wrote agy-relay entry to ${ctx.mcpFile}`);
}

function syncBundledSkills({ ctx, record, timestamp }) {
  const bundled = listBundledSkills(ctx.packageRoot);
  let updatedCount = 0;
  for (const skill of bundled) {
    const srcText = readFileSync(skill.filePath, "utf8");
    const destFile = join(ctx.skillsDir, skill.name, "SKILL.md");
    const alreadyExists = existsSync(destFile);
    if (alreadyExists && readFileSync(destFile, "utf8") === srcText) continue;
    updatedCount += 1;
    if (!ctx.dryRun) {
      ensureDir(dirname(destFile));
      if (alreadyExists) renameSync(destFile, uniqueBackupPath(destFile, timestamp));
      writeFileSync(destFile, srcText, "utf8");
    }
  }
  const status = updatedCount === 0 ? "skipped" : ctx.dryRun ? "would-do" : "done";
  const detail =
    updatedCount === 0
      ? `all ${bundled.length} skills up to date in ${ctx.skillsDir}`
      : `${updatedCount}/${bundled.length} skill(s) -> ${ctx.skillsDir}`;
  record("skills", status, detail);
}

function mergeClaudeHooks({ ctx, record, backedUp, timestamp }, settings, state) {
  const isOwn = OWN(ctx);
  const prevHooks = settings.obj.hooks || {};
  const place = (existing, entry) => {
    const { cleaned, firstIndex } = stripOwnHookEntries(existing, isOwn);
    const at = firstIndex < 0 ? cleaned.length : firstIndex;
    return [...cleaned.slice(0, at), entry, ...cleaned.slice(at)];
  };
  const next = {
    ...settings.obj,
    hooks: {
      ...prevHooks,
      UserPromptSubmit: place(prevHooks.UserPromptSubmit, {
        hooks: [{ type: "command", command: `node "${ctx.hookMjs}" prompt`, timeout: 5 }],
      }),
      PreToolUse: place(prevHooks.PreToolUse, {
        matcher: PRE_TOOL_MATCHER,
        hooks: [{ type: "command", command: `node "${ctx.hookMjs}" guard`, timeout: 5 }],
      }),
    },
  };

  let nextState = null;
  if (ctx.hookMode) {
    const currentValue = settings.obj.env?.[HOOK_MODE_VAR];
    if (currentValue !== ctx.hookMode) {
      next.env = { ...(settings.obj.env || {}), [HOOK_MODE_VAR]: ctx.hookMode };
      const key = normalizeComparePath(ctx.settingsFile, ctx.platform);
      const entry = state.hookModeEnv[key];
      const previous = entry && entry.written === currentValue ? entry.previous : currentValue === undefined ? null : currentValue;
      nextState = { ...state, hookModeEnv: { ...state.hookModeEnv, [key]: { written: ctx.hookMode, previous } } };
    }
  }

  if (jsonUnchanged(settings.raw, next)) {
    record("hooks", "skipped", `prompt & guard hooks already configured in ${ctx.settingsFile}`);
    return;
  }
  if (ctx.dryRun) {
    record("hooks", "would-do", `merge prompt & guard hooks into ${ctx.settingsFile}${ctx.hookMode ? ` (mode=${ctx.hookMode})` : ""}`);
    return;
  }
  backupOnce(ctx.settingsFile, backedUp, timestamp);
  writeFileAtomic(ctx.settingsFile, serializeJson(next), { secret: true });
  if (nextState) writeInstallState(ctx.stateFile, nextState);
  record("hooks", "done", `configured prompt & guard hooks in ${ctx.settingsFile}`);
}

function upsertClaudeMdSection({ ctx, record, backedUp, timestamp }, existing) {
  const nextText = upsertClaudeMdText(existing);
  if (nextText === existing) record("claudeMd", "skipped", `already up to date in ${ctx.claudeMdFile}`);
  else if (ctx.dryRun) record("claudeMd", "would-do", `upsert agy-relay section in ${ctx.claudeMdFile}`);
  else {
    backupOnce(ctx.claudeMdFile, backedUp, timestamp);
    writeFileAtomic(ctx.claudeMdFile, nextText);
    record("claudeMd", "done", `upserted agy-relay section in ${ctx.claudeMdFile}`);
  }
}

export function install(opts = {}) {
  const ctx = resolveInstallContext(opts);
  const nodeCheck = checkNodeVersion(opts.nodeVersion);
  if (!nodeCheck.ok) throw new Error(`Node.js >= 20 is required (found v${nodeCheck.version}).`);

  const { actions, record } = createActionRecorder(ctx);
  const state = { ctx, record, backedUp: new Set(), timestamp: formatBackupTimestamp(opts.now || new Date()) };
  const agyPath = findOnPath("agy", ctx.childEnv, ctx.platform);
  if (!agyPath) ctx.warn("[warn] agy CLI not found on PATH. Install Antigravity CLI and sign in before dispatching.");

  const loaded = preflight({
    mcp: () => loadJson(ctx.mcpFile, validateMcpShape),
    settings: () =>
      opts.hooks ? loadJson(ctx.settingsFile, (obj, file) => validateSettingsShape(obj, file, { touchEnv: Boolean(ctx.hookMode) })) : null,
    claudeMd: () => (opts.claudeMd ? loadText(ctx.claudeMdFile) : null),
  });

  ensureDependencies(state);
  registerMcpServer(state, loaded.mcp);
  if (opts.skills === false) record("skills", "skipped", "disabled via --no-skills");
  else syncBundledSkills(state);
  if (!opts.hooks) record("hooks", "skipped", "pass --hooks to configure UserPromptSubmit & PreToolUse hooks");
  else mergeClaudeHooks(state, loaded.settings, readInstallState(ctx.stateFile));
  if (!opts.claudeMd) record("claudeMd", "skipped", "pass --claude-md to add agy-relay section to CLAUDE.md");
  else upsertClaudeMdSection(state, loaded.claudeMd);

  return { scope: ctx.scope, dryRun: ctx.dryRun, agyPath, actions };
}

function removeMcpServer({ ctx, record, backedUp, timestamp }, mcp) {
  const wasPresent = Boolean(mcp.obj.mcpServers && Object.prototype.hasOwnProperty.call(mcp.obj.mcpServers, "agy-relay"));
  if (ctx.dryRun) {
    record("mcp", wasPresent ? "would-do" : "skipped", wasPresent ? `remove agy-relay from ${ctx.mcpFile}` : `agy-relay not present in ${ctx.mcpFile}`);
    return;
  }
  if (!wasPresent) {
    record("mcp", "skipped", `agy-relay not present in ${ctx.mcpFile}`);
    return;
  }
  if (ctx.claudeBin) {
    backupOnce(ctx.mcpFile, backedUp, timestamp);
    ctx.exec(ctx.claudeBin, ["mcp", "remove", "agy-relay", "-s", ctx.scope]);
  }
  // Verify against the file itself: the CLI may be absent, fail, or target a different file.
  const fresh = loadJson(ctx.mcpFile, validateMcpShape);
  if (fresh.obj.mcpServers && Object.prototype.hasOwnProperty.call(fresh.obj.mcpServers, "agy-relay")) {
    const remainingServers = { ...fresh.obj.mcpServers };
    delete remainingServers["agy-relay"];
    backupOnce(ctx.mcpFile, backedUp, timestamp);
    writeFileAtomic(ctx.mcpFile, serializeJson({ ...fresh.obj, mcpServers: remainingServers }), { secret: true });
    record("mcp", "done", `removed agy-relay from ${ctx.mcpFile}`);
  } else if (wasPresent) {
    record("mcp", "done", `removed agy-relay via claude CLI (${ctx.scope})`);
  } else {
    record("mcp", "skipped", `agy-relay not present in ${ctx.mcpFile}`);
  }
}

// Only the files we installed are deleted, and only if unmodified; the dir goes only if then empty.
// No backup is taken for an unmodified skill file: its content is the bundled copy, and a leftover
// .bak would stop the (otherwise empty) skill dir from being removed.
function removeBundledSkills({ ctx, record }) {
  for (const skill of listBundledSkills(ctx.packageRoot)) {
    const targetDir = join(ctx.skillsDir, skill.name);
    const targetMd = join(targetDir, "SKILL.md");
    if (!existsSync(targetMd)) {
      record(`skill:${skill.name}`, "skipped", existsSync(targetDir) ? `kept ${targetDir} (no SKILL.md of ours in it)` : "not installed");
      continue;
    }
    if (readFileSync(targetMd, "utf8") !== readFileSync(skill.filePath, "utf8")) {
      record(`skill:${skill.name}`, "skipped", `kept ${targetDir} (SKILL.md differs from bundled version)`);
      continue;
    }
    if (ctx.dryRun) {
      record(`skill:${skill.name}`, "would-do", `remove ${targetMd}`);
      continue;
    }
    rmSync(targetMd, { force: true });
    if (readdirSync(targetDir).length === 0) {
      rmdirSync(targetDir);
      record(`skill:${skill.name}`, "done", `removed ${targetDir}`);
    } else {
      record(`skill:${skill.name}`, "done", `removed ${targetMd}; kept ${targetDir} (other files remain)`);
    }
  }
}

function removeClaudeHooks({ ctx, record, backedUp, timestamp }, settings, installState) {
  if (settings.raw === null) {
    record("hooks", "skipped", `${ctx.settingsFile} not found`);
    return;
  }
  const isOwn = OWN(ctx);
  const prevHooks = isPlainObject(settings.obj.hooks) ? { ...settings.obj.hooks } : null;
  const promptStrip = prevHooks ? stripOwnHookEntries(prevHooks.UserPromptSubmit, isOwn) : { cleaned: [], removed: 0 };
  const guardStrip = prevHooks ? stripOwnHookEntries(prevHooks.PreToolUse, isOwn) : { cleaned: [], removed: 0 };

  // env.AGY_RELAY_HOOK_MODE is removed only if we recorded writing it and the value is still ours.
  const stateKey = normalizeComparePath(ctx.settingsFile, ctx.platform);
  const recorded = installState.hookModeEnv[stateKey];
  const envNow = settings.obj.env?.[HOOK_MODE_VAR];
  const ownsEnv = Boolean(recorded) && envNow === recorded.written;
  const staleRecord = Boolean(recorded) && !ownsEnv;
  if (promptStrip.removed === 0 && guardStrip.removed === 0 && !ownsEnv) {
    record("hooks", "skipped", `no agy-relay hooks in ${ctx.settingsFile}`);
    return;
  }
  if (ctx.dryRun) {
    record("hooks", "would-do", `remove agy-relay hooks from ${ctx.settingsFile}`);
    return;
  }
  const nextConfig = { ...settings.obj };
  if (prevHooks) {
    if (promptStrip.removed > 0) promptStrip.cleaned.length > 0 ? (prevHooks.UserPromptSubmit = promptStrip.cleaned) : delete prevHooks.UserPromptSubmit;
    if (guardStrip.removed > 0) guardStrip.cleaned.length > 0 ? (prevHooks.PreToolUse = guardStrip.cleaned) : delete prevHooks.PreToolUse;
    Object.keys(prevHooks).length > 0 ? (nextConfig.hooks = prevHooks) : delete nextConfig.hooks;
  }
  if (ownsEnv) {
    const nextEnv = { ...settings.obj.env };
    if (recorded.previous !== null && recorded.previous !== undefined) nextEnv[HOOK_MODE_VAR] = recorded.previous;
    else delete nextEnv[HOOK_MODE_VAR];
    Object.keys(nextEnv).length > 0 ? (nextConfig.env = nextEnv) : delete nextConfig.env;
  }
  backupOnce(ctx.settingsFile, backedUp, timestamp);
  writeFileAtomic(ctx.settingsFile, serializeJson(nextConfig), { secret: true });
  if (ownsEnv || staleRecord) {
    const hookModeEnv = { ...installState.hookModeEnv };
    delete hookModeEnv[stateKey];
    writeInstallState(ctx.stateFile, { ...installState, hookModeEnv });
  }
  record("hooks", "done", `removed agy-relay hooks from ${ctx.settingsFile}${envNow !== undefined && !ownsEnv ? ` (kept env.${HOOK_MODE_VAR}: not written by agy-relay)` : ""}`);
}

function removeClaudeMd({ ctx, record, backedUp, timestamp }, existing) {
  if (!existsSync(ctx.claudeMdFile)) {
    record("claudeMd", "skipped", `${ctx.claudeMdFile} not found`);
    return;
  }
  const cleaned = removeClaudeMdSection(existing);
  if (cleaned === null) {
    record("claudeMd", "skipped", `no agy-relay markers in ${ctx.claudeMdFile}`);
    return;
  }
  if (ctx.dryRun) {
    record("claudeMd", "would-do", `remove agy-relay section from ${ctx.claudeMdFile}`);
    return;
  }
  backupOnce(ctx.claudeMdFile, backedUp, timestamp);
  if (!cleaned) rmSync(ctx.claudeMdFile, { force: true });
  else writeFileAtomic(ctx.claudeMdFile, cleaned);
  record("claudeMd", "done", `removed agy-relay section from ${ctx.claudeMdFile}`);
}

export function uninstall(opts = {}) {
  const ctx = resolveInstallContext(opts);
  const { actions, record } = createActionRecorder(ctx);
  const state = { ctx, record, backedUp: new Set(), timestamp: formatBackupTimestamp(opts.now || new Date()) };
  const installState = readInstallState(ctx.stateFile);
  const recordsEnv = Boolean(installState.hookModeEnv[normalizeComparePath(ctx.settingsFile, ctx.platform)]);

  const loaded = preflight({
    mcp: () => loadJson(ctx.mcpFile, validateMcpShape),
    settings: () => loadJson(ctx.settingsFile, (obj, file) => validateSettingsShape(obj, file, { touchEnv: recordsEnv })),
    claudeMd: () => loadText(ctx.claudeMdFile),
  });

  removeMcpServer(state, loaded.mcp);
  if (opts.skills !== false) removeBundledSkills(state);
  removeClaudeHooks(state, loaded.settings, installState);
  removeClaudeMd(state, loaded.claudeMd);
  return { scope: ctx.scope, dryRun: ctx.dryRun, actions };
}

function probeAgyModels(ctx, agyPath, hints) {
  if (!agyPath) {
    hints.push("Install Antigravity CLI (`agy`) and ensure it is on PATH.");
    return { path: null, modelsCount: 0, error: "agy not found on PATH" };
  }
  const spawnRes = ctx.exec(agyPath, ["models"], { cwd: ctx.packageRoot, timeout: 5_000 });
  if (spawnRes.error) {
    hints.push("Verify `agy models` succeeds and your Antigravity account is signed in.");
    return { path: agyPath, modelsCount: 0, error: spawnRes.error.message };
  }
  const modelsCount = parseAgyModelsOutput(spawnRes.stdout).length;
  if (modelsCount === 0 && spawnRes.status !== 0) {
    hints.push("Run `agy models` to sign in or diagnose Antigravity CLI connectivity.");
    return { path: agyPath, modelsCount: 0, error: (spawnRes.stderr || `exit ${spawnRes.status}`).trim() };
  }
  return { path: agyPath, modelsCount, error: null };
}

function runDoctor(opts) {
  const ctx = resolveInstallContext(opts);
  const nodeCheck = checkNodeVersion(opts.nodeVersion);
  const hints = [];
  if (!nodeCheck.ok) hints.push("Upgrade Node.js to >= 20.");

  const agy = probeAgyModels(ctx, findOnPath("agy", ctx.childEnv, ctx.platform), hints);
  const installCmd = `node bin/agy-relay.mjs install${ctx.flagHint}`;

  let mcp = { file: ctx.mcpFile, exists: false, pointsHere: false, configuredPath: null };
  try {
    const serverEntry = readJsonFile(ctx.mcpFile).obj?.mcpServers?.["agy-relay"];
    if (serverEntry && typeof serverEntry === "object") {
      const args = Array.isArray(serverEntry.args) ? serverEntry.args.map(String) : [];
      mcp = {
        file: ctx.mcpFile,
        exists: true,
        configuredPath: args.find((arg) => arg.endsWith("agy-relay.mjs")) || args[0] || null,
        pointsHere: args.some((arg) => normalizeComparePath(arg, ctx.platform) === normalizeComparePath(ctx.binMjs, ctx.platform)),
      };
    }
  } catch (err) {
    hints.push(`Fix malformed JSON in ${ctx.mcpFile}: ${err.message}`);
  }
  if (!mcp.exists || !mcp.pointsHere) hints.push(`Run \`${installCmd}\` to point MCP at this checkout.`);

  let hooksPresent = false;
  let hooksStale = false;
  try {
    const settingsHooks = readJsonFile(ctx.settingsFile).obj?.hooks;
    const kinds = (entries) => extractHookCommands(entries).map((cmd) => classifyHookCommand(cmd, ctx));
    const promptKinds = kinds(settingsHooks?.UserPromptSubmit);
    const guardKinds = kinds(settingsHooks?.PreToolUse);
    hooksPresent = promptKinds.includes("current") && guardKinds.includes("current");
    hooksStale = [...promptKinds, ...guardKinds].includes("stale");
  } catch (err) {
    hints.push(`Fix malformed JSON in ${ctx.settingsFile}: ${err.message}`);
  }
  if (!hooksPresent) hints.push(`Optional: run \`${installCmd} --hooks\` to enable Claude hooks.`);
  if (hooksStale) hints.push(`Hooks from an old agy-relay copy found in ${ctx.settingsFile}; run \`${installCmd} --hooks\` to repoint them.`);

  const bundled = listBundledSkills(ctx.packageRoot);
  const skillStates = bundled.map((skill) => {
    const dest = join(ctx.skillsDir, skill.name, "SKILL.md");
    const installed = existsSync(dest);
    return { name: skill.name, installed, upToDate: installed && readFileSync(dest, "utf8") === readFileSync(skill.filePath, "utf8") };
  });
  const skillsInstalled = bundled.length > 0 && skillStates.every((s) => s.installed);
  const skillsUpToDate = bundled.length > 0 && skillStates.every((s) => s.upToDate);
  if (!skillsInstalled || !skillsUpToDate) hints.push(`Run \`${installCmd}\` to install/sync bundled skills.`);

  ctx.log(`Node.js: v${nodeCheck.version} (${nodeCheck.ok ? "ok" : "requires >=20"})`);
  ctx.log(`agy CLI: ${agy.path || "not found"}`);
  ctx.log(`agy models: ${agy.error ? `${agy.modelsCount} (${agy.error})` : `${agy.modelsCount} available`}`);
  ctx.log(`MCP (${ctx.mcpFile}): ${!mcp.exists ? "no" : mcp.pointsHere ? "yes (this checkout)" : `mismatch (${mcp.configuredPath})`}`);
  ctx.log(`Hooks (${ctx.settingsFile}): ${hooksPresent ? "yes" : "no"}`);
  ctx.log(`Skills (${ctx.skillsDir}): installed=${skillsInstalled ? "yes" : "no"}, up-to-date=${skillsUpToDate ? "yes" : "no"}`);
  if (hints.length > 0) {
    ctx.log("Hints:");
    for (const hint of hints) ctx.log(`  - ${hint}`);
  }

  return {
    node: nodeCheck,
    agy,
    mcp,
    hooks: { file: ctx.settingsFile, present: hooksPresent, stale: hooksStale },
    skills: { dir: ctx.skillsDir, installed: skillsInstalled, upToDate: skillsUpToDate, items: skillStates },
    hints,
  };
}

// doctor never throws: bad args or unreadable files are reported, and the caller exits 0.
export function doctor(opts = {}) {
  try {
    return runDoctor(opts);
  } catch (err) {
    const message = err?.message || String(err);
    (opts.log || ((line) => process.stdout.write(`${line}\n`)))(`doctor error: ${message}`);
    return { error: message, hints: [] };
  }
}
