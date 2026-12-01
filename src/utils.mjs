import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = process.env.AGY_RELAY_DATA_DIR
  ? resolve(process.env.AGY_RELAY_DATA_DIR)
  : join(PACKAGE_ROOT, "data");
export const CONFIG_DIR = process.env.AGY_RELAY_CONFIG_DIR
  ? resolve(process.env.AGY_RELAY_CONFIG_DIR)
  : join(PACKAGE_ROOT, "config");

export function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data) {
  ensureDir(dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

export function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

export function truncateToTokens(text, maxTokens, suffix = "\n...[truncated]") {
  if (!text) return "";
  const maxChars = Math.max(0, Math.floor(maxTokens * 4));
  if (text.length <= maxChars) return text;
  if (maxChars <= suffix.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - suffix.length)}${suffix}`;
}

export function sanitizeId(raw, fallback = "default") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return cleaned || fallback;
}

export function slugifyRepoPath(repoPath) {
  const abs = resolve(repoPath || process.cwd());
  const base = sanitizeId(basename(abs), "workspace");
  const hash = createHash("sha256").update(abs.toLowerCase()).digest("hex").slice(0, 8);
  return `${base}-${hash}`;
}

export function parseDurationMs(value, fallbackMs = null) {
  if (value === undefined || value === null || value === "") return fallbackMs;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  const str = String(value).trim();
  if (/^\d+$/.test(str)) return Number(str);
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(str);
  if (!match || (!match[1] && !match[2] && !match[3])) {
    throw new Error(`Invalid duration "${value}" (expected milliseconds or h/m/s like "15m", "1h30m")`);
  }
  const ms =
    (Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)) * 1000;
  if (ms <= 0) throw new Error(`Duration must be > 0: "${value}"`);
  return ms;
}

export function formatAgyDuration(ms) {
  const totalSec = Math.max(1, Math.ceil(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h ? `${h}h` : ""}${m ? `${m}m` : ""}${s || (!h && !m) ? `${s}s` : ""}`;
}

export function getGitTouchedFiles(cwd) {
  try {
    const out = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 32 * 1024 * 1024,
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean);
  } catch {
    return null;
  }
}

export function getGitWorktreeFingerprint(cwd, excludedPaths = []) {
  try {
    const git = (args) =>
      execFileSync("git", args, {
        cwd,
        timeout: 10_000,
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 32 * 1024 * 1024,
      });
    const root = realpathSync.native(
      git(["rev-parse", "--show-toplevel"]).toString("utf8").replace(/\r?\n$/, ""),
    );
    const exclusions = excludedPaths
      .map((p) => {
        const abs = resolve(p);
        try {
          return relative(root, realpathSync.native(abs));
        } catch {
          try {
            return relative(root, join(realpathSync.native(dirname(abs)), basename(abs)));
          } catch {
            return "";
          }
        }
      })
      .filter(
        (p) =>
          p &&
          p !== ".." &&
          !p.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
          !isAbsolute(p),
      )
      .map((p) => `:(exclude,top,literal)${p.replaceAll("\\", "/")}`);

    const pathspec = [":(top)", ...exclusions];
    const status = git([
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--no-renames",
      "--",
      ...pathspec,
    ]);
    const hash = createHash("sha256").update("status\0").update(status);
    hash
      .update("\0index\0")
      .update(git(["diff", "--cached", "--raw", "--full-index", "--no-renames", "-z", "--", ...pathspec]));
    hash
      .update("\0worktree\0")
      .update(git(["diff", "--raw", "--full-index", "--no-renames", "-z", "--", ...pathspec]));

    const paths = [
      ...new Set(
        status
          .toString("utf8")
          .split("\0")
          .filter(Boolean)
          .map((entry) => entry.slice(3)),
      ),
    ].sort();

    for (const relPath of paths) {
      const fullPath = join(cwd, relPath);
      hash.update("\0path\0").update(relPath).update("\0");
      let stat;
      try {
        stat = lstatSync(fullPath);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
        hash.update("missing");
        continue;
      }
      hash.update(String(stat.mode)).update("\0");
      if (stat.isSymbolicLink()) {
        hash.update(readlinkSync(fullPath));
      } else if (stat.isFile()) {
        hash.update(git(["hash-object", "--no-filters", "--", relPath]));
      } else if (stat.isDirectory()) {
        const sub = spawnSync("git", ["-C", fullPath, "rev-parse", "--verify", "HEAD"], {
          timeout: 5_000,
          stdio: ["ignore", "pipe", "ignore"],
        });
        hash.update("dir\0").update(sub.stdout || Buffer.alloc(0));
      }
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

export function buildChildEnv(extra = {}) {
  const home = homedir();
  const agyBin = join(home, "AppData", "Local", "agy", "bin");
  const localBin = join(home, ".local", "bin");
  const sep = process.platform === "win32" ? ";" : ":";
  const currentPath = process.env.PATH || "";
  const additions = [agyBin, localBin].filter((p) => existsSync(p) && !currentPath.includes(p));
  return {
    ...process.env,
    PATH: additions.length ? `${additions.join(sep)}${sep}${currentPath}` : currentPath,
    ...extra,
  };
}
