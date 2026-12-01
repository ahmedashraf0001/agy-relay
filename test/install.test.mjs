import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isMetaPath } from "../bin/claude-hook.mjs";
import { doctor, install, uninstall } from "../src/install.mjs";
import { formatBackupTimestamp } from "../src/install-io.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIN = join(ROOT, "bin", "agy-relay.mjs");
const BIN_POSIX = BIN.replace(/\\/g, "/");
const HOOK_POSIX = join(ROOT, "bin", "claude-hook.mjs").replace(/\\/g, "/");
const SKILL_NAMES = ["agy-conserve", "agy-relay"];
const quiet = () => {};

function sandbox(t) {
  const base = mkdtempSync(join(tmpdir(), "agy-relay-install-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dirs = {
    base,
    claudeDir: join(base, "claude"),
    claudeJson: join(base, "claude.json"),
    project: join(base, "project"),
    dataDir: join(base, "data"),
  };
  mkdirSync(dirs.project, { recursive: true });
  return {
    ...dirs,
    settings: join(dirs.claudeDir, "settings.json"),
    claudeMd: join(dirs.claudeDir, "CLAUDE.md"),
    // Every path is injected and the claude CLI is never used, so the real home is never touched.
    opts: (extra = {}) => ({
      claudeDir: dirs.claudeDir,
      claudeJson: dirs.claudeJson,
      dataDir: dirs.dataDir,
      useCli: false,
      env: { PATH: "" },
      log: quiet,
      warn: quiet,
      ...extra,
    }),
  };
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const writeJson = (file, data) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
};
const commandsOf = (groups) => (groups || []).flatMap((g) => (g.hooks || []).map((h) => h.command));
const ownCommands = (groups) => commandsOf(groups).filter((c) => c.includes(HOOK_POSIX));
const listTree = (dir) =>
  !existsSync(dir)
    ? []
    : readdirSync(dir, { recursive: true }).map((p) => String(p).replace(/\\/g, "/")).sort();
const backupsOf = (dir, name) => readdirSync(dir).filter((f) => f.startsWith(`${name}.bak-`)).sort();

const UNRELATED_HOOKS = {
  UserPromptSubmit: [{ hooks: [{ type: "command", command: "node /tools/other/prompt.mjs", timeout: 9 }] }],
  PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "bash /tools/other/guard.sh" }] }],
};

// ---- FT-portable step 7 cases (a-g) ----

test("a: user-scope install writes the MCP entry pointing at this checkout", (t) => {
  const sb = sandbox(t);
  install(sb.opts());
  const entry = readJson(sb.claudeJson).mcpServers["agy-relay"];
  assert.equal(entry.type, "stdio");
  assert.equal(entry.command, "node");
  assert.deepEqual(entry.args, [BIN_POSIX, "mcp"]);
  assert.deepEqual(entry.env, {});
});

test("b: bundled skills are copied", (t) => {
  const sb = sandbox(t);
  install(sb.opts());
  for (const name of SKILL_NAMES) {
    const dest = join(sb.claudeDir, "skills", name, "SKILL.md");
    assert.equal(readFileSync(dest, "utf8"), readFileSync(join(ROOT, "claude", "skills", name, "SKILL.md"), "utf8"));
  }
  const noSkills = sandbox(t);
  install(noSkills.opts({ skills: false }));
  assert.equal(existsSync(join(noSkills.claudeDir, "skills")), false);
});

test("c: hooks merge keeps unrelated hooks and re-install leaves exactly one of each", (t) => {
  const sb = sandbox(t);
  writeJson(sb.settings, { theme: "dark", hooks: structuredClone(UNRELATED_HOOKS) });
  install(sb.opts({ hooks: true }));
  install(sb.opts({ hooks: true }));
  const settings = readJson(sb.settings);
  assert.equal(settings.theme, "dark");
  assert.equal(ownCommands(settings.hooks.UserPromptSubmit).length, 1);
  assert.equal(ownCommands(settings.hooks.PreToolUse).length, 1);
  assert.deepEqual(ownCommands(settings.hooks.UserPromptSubmit), [`node "${HOOK_POSIX}" prompt`]);
  assert.deepEqual(ownCommands(settings.hooks.PreToolUse), [`node "${HOOK_POSIX}" guard`]);
  assert.deepEqual(settings.hooks.UserPromptSubmit[0], UNRELATED_HOOKS.UserPromptSubmit[0]);
  assert.deepEqual(settings.hooks.PreToolUse[0], UNRELATED_HOOKS.PreToolUse[0]);
  assert.equal(settings.hooks.PreToolUse.length, 2);
  assert.equal(settings.hooks.PreToolUse[1].matcher, "Read|Grep|Glob|Edit|Write|NotebookEdit");
});

test("d: CLAUDE.md section is upserted, not duplicated", (t) => {
  const sb = sandbox(t);
  mkdirSync(sb.claudeDir, { recursive: true });
  writeFileSync(sb.claudeMd, "# My rules\n\nBe nice.\n");
  install(sb.opts({ claudeMd: true }));
  install(sb.opts({ claudeMd: true }));
  const text = readFileSync(sb.claudeMd, "utf8");
  assert.equal(text.split("<!-- agy-relay:start -->").length - 1, 1);
  assert.equal(text.split("<!-- agy-relay:end -->").length - 1, 1);
  assert.ok(text.startsWith("# My rules\n\nBe nice.\n"));
  assert.match(text, /never use `Argon`/);
});

test("e: project scope writes .mcp.json and project skills", (t) => {
  const sb = sandbox(t);
  install({ scope: "project", project: sb.project, useCli: false, dataDir: sb.dataDir, env: { PATH: "" }, log: quiet, warn: quiet });
  assert.deepEqual(readJson(join(sb.project, ".mcp.json")).mcpServers["agy-relay"].args, [BIN_POSIX, "mcp"]);
  for (const name of SKILL_NAMES) assert.ok(existsSync(join(sb.project, ".claude", "skills", name, "SKILL.md")));
});

test("f: uninstall removes only our entries and keeps unrelated hooks", (t) => {
  const sb = sandbox(t);
  writeJson(sb.claudeJson, { mcpServers: { other: { command: "x" } }, keep: 1 });
  writeJson(sb.settings, { hooks: structuredClone(UNRELATED_HOOKS) });
  writeFileSync(sb.claudeMd, "# Mine\n");
  install(sb.opts({ hooks: true, claudeMd: true }));
  uninstall(sb.opts());
  assert.deepEqual(readJson(sb.claudeJson), { mcpServers: { other: { command: "x" } }, keep: 1 });
  assert.deepEqual(readJson(sb.settings), { hooks: UNRELATED_HOOKS });
  assert.equal(readFileSync(sb.claudeMd, "utf8"), "# Mine\n");
  for (const name of SKILL_NAMES) assert.equal(existsSync(join(sb.claudeDir, "skills", name)), false);
  // L1: uninstall backs up before writing.
  assert.ok(backupsOf(sb.claudeDir, "settings.json").length >= 1);
  assert.ok(backupsOf(sb.claudeDir, "CLAUDE.md").length >= 1);
  assert.ok(backupsOf(sb.base, "claude.json").length >= 1);
});

test("g: dryRun writes nothing", (t) => {
  const sb = sandbox(t);
  const logged = [];
  const dry = sb.opts({ dryRun: true, hooks: true, claudeMd: true, hookMode: "advisory", log: (l) => logged.push(l) });
  install(dry);
  assert.equal(existsSync(sb.claudeDir), false);
  assert.equal(existsSync(sb.claudeJson), false);
  assert.equal(existsSync(sb.dataDir), false);
  assert.ok(logged.some((l) => l.startsWith("[would-do] mcp")));
  uninstall(dry);
  assert.equal(existsSync(sb.claudeDir), false);
  assert.equal(existsSync(sb.claudeJson), false);
});

// ---- regressions ----

test("M1: uninstall deletes only our SKILL.md and keeps the user's backup beside it", (t) => {
  const sb = sandbox(t);
  const skillDir = join(sb.claudeDir, "skills", "agy-relay");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), "my own skill\n");
  install(sb.opts());
  const baks = readdirSync(skillDir).filter((f) => f.startsWith("SKILL.md.bak-"));
  assert.equal(baks.length, 1);
  assert.equal(readFileSync(join(skillDir, baks[0]), "utf8"), "my own skill\n");
  uninstall(sb.opts());
  assert.equal(existsSync(join(skillDir, "SKILL.md")), false);
  assert.equal(readFileSync(join(skillDir, baks[0]), "utf8"), "my own skill\n");
  // The other skill had nothing extra: its dir goes away entirely.
  assert.equal(existsSync(join(sb.claudeDir, "skills", "agy-conserve")), false);
});

test("M1: a modified SKILL.md is left alone", (t) => {
  const sb = sandbox(t);
  install(sb.opts());
  const skillMd = join(sb.claudeDir, "skills", "agy-conserve", "SKILL.md");
  writeFileSync(skillMd, "edited\n");
  uninstall(sb.opts());
  assert.equal(readFileSync(skillMd, "utf8"), "edited\n");
});

test("M4: backups never overwrite an earlier backup from the same timestamp", (t) => {
  const sb = sandbox(t);
  const original = { a: 1 };
  writeJson(sb.claudeJson, original);
  const now = new Date(2026, 0, 2, 3, 4, 5, 678);
  assert.match(formatBackupTimestamp(now), /^20260102030405678$/);
  install(sb.opts({ now }));
  const afterInstall = readFileSync(sb.claudeJson, "utf8");
  uninstall(sb.opts({ now }));
  const baks = backupsOf(sb.base, "claude.json");
  assert.equal(baks.length, 2);
  const bodies = baks.map((f) => readFileSync(join(sb.base, f), "utf8"));
  assert.ok(bodies.includes(`${JSON.stringify(original, null, 2)}\n`), "original content survives");
  assert.ok(bodies.includes(afterInstall), "second backup holds the post-install file");
});

test("M5: hook matching never strips other tools' same-named hooks", (t) => {
  const sb = sandbox(t);
  const otherDir = join(sb.base, "other-tool");
  const oldCopy = join(sb.base, "old-agy-relay");
  for (const [dir, name] of [[otherDir, "other-tool"], [oldCopy, "agy-relay"]]) {
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeJson(join(dir, "package.json"), { name });
    writeFileSync(join(dir, "bin", "claude-hook.mjs"), "// hook\n");
  }
  const posix = (p) => p.replace(/\\/g, "/");
  const foreign = [
    `node "${posix(join(otherDir, "bin", "claude-hook.mjs"))}" prompt`,
    `node "${posix(join(sb.base, "gone", "hooks", "claude-hook.mjs"))}" prompt`,
    `bash wrap.sh "${posix(join(sb.base, "gone2", "bin", "claude-hook.mjs"))}" prompt`,
  ];
  const stale = [
    `node "${posix(join(oldCopy, "bin", "claude-hook.mjs"))}" prompt`,
    `node "${posix(join(sb.base, "gone3", "agy-relay", "bin", "claude-hook.mjs"))}" prompt`,
  ];
  writeJson(sb.settings, {
    hooks: { UserPromptSubmit: [...foreign, ...stale].map((command) => ({ hooks: [{ type: "command", command }] })) },
  });
  install(sb.opts({ hooks: true }));
  let commands = commandsOf(readJson(sb.settings).hooks.UserPromptSubmit);
  for (const cmd of foreign) assert.ok(commands.includes(cmd), `kept foreign: ${cmd}`);
  for (const cmd of stale) assert.equal(commands.includes(cmd), false, `replaced stale: ${cmd}`);
  assert.equal(ownCommands(readJson(sb.settings).hooks.UserPromptSubmit).length, 1);
  uninstall(sb.opts());
  commands = commandsOf(readJson(sb.settings).hooks?.UserPromptSubmit);
  assert.deepEqual(commands, foreign);
});

test("L2: a malformed file aborts before any write (install, dry-run and uninstall)", (t) => {
  const sb = sandbox(t);
  mkdirSync(sb.claudeDir, { recursive: true });
  writeFileSync(sb.settings, "{ not json");
  const before = listTree(sb.base);
  for (const dryRun of [false, true]) {
    assert.throws(() => install(sb.opts({ hooks: true, claudeMd: true, dryRun })), /Preflight failed.*settings\.json/s);
  }
  assert.throws(() => uninstall(sb.opts()), /Preflight failed/);
  assert.deepEqual(listTree(sb.base), before);
  assert.equal(existsSync(sb.claudeJson), false);
  assert.equal(readFileSync(sb.settings, "utf8"), "{ not json");

  const bad = sandbox(t);
  writeFileSync(bad.claudeJson, "[1,2]");
  assert.throws(() => install(bad.opts()), /Expected top-level JSON object/);
  assert.equal(existsSync(bad.claudeDir), false);
});

test("L3: wrong-typed hooks/env/mcpServers values error out and nothing is written", (t) => {
  const cases = [
    { file: "settings", data: { hooks: [] }, opts: { hooks: true }, re: /"hooks" must be a JSON object/ },
    { file: "settings", data: { hooks: { PreToolUse: "x" } }, opts: { hooks: true }, re: /"hooks\.PreToolUse" must be an array/ },
    { file: "settings", data: { hooks: { UserPromptSubmit: {} } }, opts: { hooks: true }, re: /"hooks\.UserPromptSubmit" must be an array/ },
    { file: "settings", data: { env: "str" }, opts: { hooks: true, hookMode: "off" }, re: /"env" must be a JSON object/ },
    { file: "claudeJson", data: { mcpServers: [] }, opts: {}, re: /"mcpServers" must be a JSON object/ },
  ];
  for (const c of cases) {
    const sb = sandbox(t);
    writeJson(c.file === "settings" ? sb.settings : sb.claudeJson, c.data);
    const before = listTree(sb.base);
    const snapshot = readFileSync(c.file === "settings" ? sb.settings : sb.claudeJson, "utf8");
    assert.throws(() => install(sb.opts(c.opts)), c.re);
    assert.deepEqual(listTree(sb.base), before);
    assert.equal(readFileSync(c.file === "settings" ? sb.settings : sb.claudeJson, "utf8"), snapshot);
  }
});

test("L4: a no-op re-run neither rewrites nor re-backs-up", (t) => {
  const sb = sandbox(t);
  writeJson(sb.claudeJson, { x: 1 });
  writeJson(sb.settings, { hooks: structuredClone(UNRELATED_HOOKS) });
  writeFileSync(sb.claudeMd, "# Mine\n");
  const full = { hooks: true, claudeMd: true, hookMode: "advisory" };
  install(sb.opts(full));
  const treeBefore = listTree(sb.base);
  const contents = (files) => files.map((f) => readFileSync(f, "utf8"));
  const files = [sb.claudeJson, sb.settings, sb.claudeMd];
  const before = contents(files);
  const mtimes = files.map((f) => statSync(f).mtimeMs);
  const res = install(sb.opts(full));
  assert.deepEqual(listTree(sb.base), treeBefore, "no new backup files");
  assert.deepEqual(contents(files), before);
  assert.deepEqual(files.map((f) => statSync(f).mtimeMs), mtimes, "files not rewritten");
  assert.equal(res.actions.filter((a) => a.status === "done").length, 0);
});

test("L5: doctor never throws and the CLI exits 0 even on bad arguments", (t) => {
  const sb = sandbox(t);
  const lines = [];
  const result = doctor(sb.opts({ scope: "bogus", log: (l) => lines.push(l) }));
  assert.ok(result.error);
  assert.ok(lines.some((l) => l.includes("doctor error")));
  const run = (args) =>
    spawnSync(process.execPath, [BIN, "doctor", ...args], {
      encoding: "utf8",
      env: { ...process.env, AGY_RELAY_DATA_DIR: sb.dataDir, PATH: "" },
    });
  for (const args of [["--scope", "bogus"], ["--hook-mode", "nope", "--claude-dir", sb.claudeDir, "--claude-json", sb.claudeJson, "--no-cli"]]) {
    const res = run(args);
    assert.equal(res.status, 0, res.stderr);
  }
});

test("L6: CRLF CLAUDE.md gets a CRLF section and round-trips", (t) => {
  const sb = sandbox(t);
  mkdirSync(sb.claudeDir, { recursive: true });
  const original = "# Rules\r\n\r\nBe nice.\r\n";
  writeFileSync(sb.claudeMd, original);
  install(sb.opts({ claudeMd: true }));
  const text = readFileSync(sb.claudeMd, "utf8");
  assert.ok(text.includes("<!-- agy-relay:start -->\r\n## agy-relay"));
  assert.equal(/(?<!\r)\n/.test(text), false, "no bare LF");
  install(sb.opts({ claudeMd: true }));
  assert.equal(readFileSync(sb.claudeMd, "utf8"), text);
  uninstall(sb.opts());
  assert.equal(readFileSync(sb.claudeMd, "utf8"), original);
});

test("L7: project scope keeps hooks out of the committed settings.json", (t) => {
  const sb = sandbox(t);
  const projectOpts = { scope: "project", project: sb.project, useCli: false, dataDir: sb.dataDir, env: { PATH: "" }, log: quiet, warn: quiet };
  install({ ...projectOpts, hooks: true });
  const local = join(sb.project, ".claude", "settings.local.json");
  assert.equal(ownCommands(readJson(local).hooks.PreToolUse).length, 1);
  assert.equal(existsSync(join(sb.project, ".claude", "settings.json")), false);
  assert.ok(readFileSync(join(sb.project, ".mcp.json"), "utf8").includes(BIN_POSIX));
  uninstall(projectOpts);
  assert.equal(readJson(local).hooks, undefined);
});

test("L8: doctor hints echo the override flags", (t) => {
  const sb = sandbox(t);
  const res = doctor(sb.opts({ spawnFn: () => ({ status: 0, stdout: "" }) }));
  const hint = res.hints.find((h) => h.includes("point MCP"));
  assert.ok(hint.includes(`--claude-dir ${sb.claudeDir}`) || hint.includes(`--claude-dir "${sb.claudeDir}"`), hint);
  assert.ok(hint.includes("--claude-json"), hint);
  assert.ok(hint.includes("--no-cli"), hint);
});

test("L9: env.AGY_RELAY_HOOK_MODE is removed only when install wrote it", (t) => {
  // We wrote it: removed on uninstall.
  const a = sandbox(t);
  install(a.opts({ hooks: true, hookMode: "enforce" }));
  assert.equal(readJson(a.settings).env.AGY_RELAY_HOOK_MODE, "enforce");
  uninstall(a.opts());
  assert.equal(readJson(a.settings).env, undefined);

  // The user's own value, install without --hook-mode: kept.
  const b = sandbox(t);
  writeJson(b.settings, { env: { AGY_RELAY_HOOK_MODE: "advisory" } });
  install(b.opts({ hooks: true }));
  uninstall(b.opts());
  assert.equal(readJson(b.settings).env.AGY_RELAY_HOOK_MODE, "advisory");

  // The user overrode our value after install: kept.
  const c = sandbox(t);
  install(c.opts({ hooks: true, hookMode: "off" }));
  const edited = readJson(c.settings);
  edited.env.AGY_RELAY_HOOK_MODE = "advisory";
  writeJson(c.settings, edited);
  uninstall(c.opts());
  assert.equal(readJson(c.settings).env.AGY_RELAY_HOOK_MODE, "advisory");

  // The user had a value and install replaced it: uninstall restores it.
  const d = sandbox(t);
  writeJson(d.settings, { env: { AGY_RELAY_HOOK_MODE: "advisory", KEEP: "1" } });
  install(d.opts({ hooks: true, hookMode: "off" }));
  assert.equal(readJson(d.settings).env.AGY_RELAY_HOOK_MODE, "off");
  uninstall(d.opts());
  assert.deepEqual(readJson(d.settings).env, { AGY_RELAY_HOOK_MODE: "advisory", KEEP: "1" });
});

test("L9: uninstall verifies the MCP entry is gone when the claude CLI did not remove it", (t) => {
  const sb = sandbox(t);
  install(sb.opts());
  assert.ok(readJson(sb.claudeJson).mcpServers["agy-relay"]);
  const calls = [];
  const fakeClaude = join(sb.base, process.platform === "win32" ? "claude.cmd" : "claude");
  writeFileSync(fakeClaude, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
  chmodSync(fakeClaude, 0o755);
  // The stubbed claude CLI reports success but leaves the file untouched.
  uninstall(
    sb.opts({
      useCli: true,
      env: { PATH: sb.base },
      spawnFn: (bin, args) => {
        calls.push(args.join(" "));
        return { status: 0, stdout: "", stderr: "" };
      },
    }),
  );
  assert.ok(calls.some((c) => c.startsWith("mcp remove agy-relay")));
  assert.equal(readJson(sb.claudeJson).mcpServers["agy-relay"], undefined);
});

test("M6: atomic write keeps file mode, follows symlinks, and creates secrets as 0600", { skip: process.platform === "win32" }, (t) => {
  const sb = sandbox(t);
  const realDir = join(sb.base, "real");
  mkdirSync(realDir);
  const realFile = join(realDir, "claude.json");
  writeFileSync(realFile, "{}\n");
  chmodSync(realFile, 0o640);
  const link = join(sb.base, "link.json");
  symlinkSync(realFile, link);
  install(sb.opts({ claudeJson: link }));
  assert.ok(lstatSync(link).isSymbolicLink(), "symlink preserved");
  assert.ok(readJson(realFile).mcpServers["agy-relay"], "real file updated");
  assert.equal(statSync(realFile).mode & 0o777, 0o640, "mode preserved");

  const fresh = sandbox(t);
  install(fresh.opts());
  assert.equal(statSync(fresh.claudeJson).mode & 0o777, 0o600);
});

test("L11: hook meta paths honor CLAUDE_CONFIG_DIR and AGY_RELAY_META_PATHS", (t) => {
  const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, AGY_RELAY_META_PATHS: process.env.AGY_RELAY_META_PATHS };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  // isMetaPath is a pure string check, so these directories need not exist (and sit outside the OS temp dir).
  const custom = resolve("/zz-agy-meta/custom-claude");
  const extraA = resolve("/zz-agy-meta/extra-a");
  const extraB = resolve("/zz-agy-meta/extra-b");
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.AGY_RELAY_META_PATHS;
  assert.equal(isMetaPath(join(custom, "x.md")), false);
  assert.equal(isMetaPath(join(extraA, "x.md")), false);
  process.env.CLAUDE_CONFIG_DIR = custom;
  process.env.AGY_RELAY_META_PATHS = [extraA, extraB].join(delimiter);
  assert.equal(isMetaPath(join(custom, "skills", "x.md")), true);
  assert.equal(isMetaPath(join(extraA, "f.txt")), true);
  assert.equal(isMetaPath(join(extraB, "deep", "f.txt")), true);
  assert.equal(isMetaPath(resolve("/zz-agy-meta/unrelated/f.txt")), false);
  assert.equal(isMetaPath(join(homedir(), ".claude", "x.md")), true, "defaults kept");
});
