import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { CONFIG_DIR, estimateTokens, expandHome, readJsonSafe } from "../utils.mjs";

const DEFAULT_CONFIG = {
  roots: [
    { path: "~/.claude/skills", source: "claude-global", priority: 30 },
    { path: "~/.agents/skills", source: "agents-global", priority: 20 },
    { path: "~/.gemini/config/skills", source: "gemini-global", priority: 10 },
  ],
  workspaceRelativeRoots: [
    { path: ".claude/skills", source: "claude-workspace", priority: 100 },
    { path: ".agents/skills", source: "agents-workspace", priority: 90 },
  ],
  autoExclude: [],
};

export function parseSkillFrontmatter(markdown, fallbackName) {
  const text = String(markdown || "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) {
    return {
      name: fallbackName,
      description: extractFirstParagraph(text),
      tags: [],
      body: text.trim(),
      frontmatter: {},
    };
  }
  const rawYaml = match[1];
  const body = match[2].trim();
  const frontmatter = parseSimpleYaml(rawYaml);
  const name = String(frontmatter.name || fallbackName).trim();
  const description = String(frontmatter.description || extractFirstParagraph(body)).trim();
  const tags = Array.isArray(frontmatter.tags)
    ? frontmatter.tags.map(String)
    : typeof frontmatter.tags === "string"
      ? frontmatter.tags.split(/[,\s]+/).filter(Boolean)
      : [];
  return { name, description, tags, body, frontmatter };
}

function parseSimpleYaml(yamlText) {
  const out = {};
  const lines = yamlText.split(/\r?\n/);
  let currentKey = null;
  let blockMode = null;
  let blockLines = [];

  const flushBlock = () => {
    if (currentKey && blockMode) {
      out[currentKey] =
        blockMode === ">"
          ? blockLines.join(" ").replace(/\s+/g, " ").trim()
          : blockLines.join("\n").trim();
    }
    currentKey = null;
    blockMode = null;
    blockLines = [];
  };

  for (const line of lines) {
    if (blockMode) {
      if (/^\s+/.test(line) || line.trim() === "") {
        blockLines.push(line.trim());
        continue;
      }
      flushBlock();
    }
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (val === ">" || val === ">-" || val === "|" || val === "|-") {
      currentKey = key;
      blockMode = val[0];
      blockLines = [];
    } else if (val.startsWith("[") && val.endsWith("]")) {
      out[key] = val
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else if (val !== "") {
      out[key] = val.replace(/^["']|["']$/g, "");
    }
  }
  flushBlock();
  return out;
}

function extractFirstParagraph(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("#")) return trimmed.slice(0, 240);
  }
  return "";
}

function listCompanionFiles(skillDir) {
  const result = { references: [], scripts: [] };
  for (const sub of ["references", "scripts"]) {
    const dir = join(skillDir, sub);
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile()) result[sub].push(join(dir, entry.name));
      }
    } catch {
      // Ignore unreadable companion folders
    }
  }
  return result;
}

export class SkillIndexer {
  constructor(options = {}) {
    this.configPath = options.configPath || join(CONFIG_DIR, "skills.json");
    this.customRoots = options.roots || null;
    this.customWorkspaceRoots = options.workspaceRelativeRoots || null;
    this.customAutoExclude = options.autoExclude || null;
  }

  getConfig() {
    const fileCfg = readJsonSafe(this.configPath, DEFAULT_CONFIG);
    return {
      roots: this.customRoots || fileCfg.roots || DEFAULT_CONFIG.roots,
      workspaceRelativeRoots:
        this.customWorkspaceRoots || fileCfg.workspaceRelativeRoots || DEFAULT_CONFIG.workspaceRelativeRoots,
      autoExclude: this.customAutoExclude || fileCfg.autoExclude || [],
    };
  }

  index({ cwd = null } = {}) {
    const cfg = this.getConfig();
    const scanRoots = [];

    for (const root of cfg.roots) {
      const abs = resolve(expandHome(root.path));
      scanRoots.push({ path: abs, source: root.source || "global", priority: root.priority ?? 10 });
    }
    if (cwd) {
      const absCwd = resolve(cwd);
      for (const rel of cfg.workspaceRelativeRoots) {
        scanRoots.push({
          path: join(absCwd, rel.path),
          source: rel.source || "workspace",
          priority: rel.priority ?? 100,
        });
      }
    }

    scanRoots.sort((a, b) => b.priority - a.priority);
    const byName = new Map();

    for (const root of scanRoots) {
      if (!existsSync(root.path)) continue;
      let entries;
      try {
        entries = readdirSync(root.path, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const skillDir = join(root.path, entry.name);
        const skillFile = join(skillDir, "SKILL.md");
        if (!existsSync(skillFile)) continue;
        try {
          const stat = statSync(skillFile);
          const raw = readFileSync(skillFile, "utf8");
          const parsed = parseSkillFrontmatter(raw, entry.name);
          const key = parsed.name.toLowerCase();
          if (byName.has(key)) continue;
          const companions = listCompanionFiles(skillDir);
          const headingText = extractHeadings(parsed.body);
          byName.set(key, {
            name: parsed.name,
            dirName: entry.name,
            description: parsed.description,
            tags: parsed.tags,
            headings: headingText,
            source: root.source,
            priority: root.priority,
            dirPath: skillDir,
            filePath: skillFile,
            mtimeMs: stat.mtimeMs,
            body: parsed.body,
            raw,
            estimatedTokens: estimateTokens(parsed.body),
            summaryTokens: estimateTokens(`${parsed.name}: ${parsed.description}\nPath: ${skillFile}`),
            companions,
          });
        } catch {
          // Skip malformed/unreadable skill files
        }
      }
    }

    return {
      skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
      autoExclude: cfg.autoExclude,
      rootsScanned: scanRoots.map((r) => ({ path: r.path, source: r.source, exists: existsSync(r.path) })),
    };
  }
}

function extractHeadings(body) {
  return String(body || "")
    .split(/\r?\n/)
    .filter((line) => /^#{1,3}\s+/.test(line))
    .map((line) => line.replace(/^#{1,3}\s+/, "").trim())
    .slice(0, 12);
}

export function extractSkillSummary(skill) {
  const refList =
    skill.companions.references.length > 0
      ? `\nReferences: ${skill.companions.references.map((p) => basename(p)).join(", ")}`
      : "";
  const scriptList =
    skill.companions.scripts.length > 0
      ? `\nScripts: ${skill.companions.scripts.map((p) => basename(p)).join(", ")}`
      : "";
  return [
    `### Skill: ${skill.name} (${skill.source})`,
    skill.description,
    `Full instructions file: ${skill.filePath}${refList}${scriptList}`,
    skill.headings.length ? `Topics: ${skill.headings.join(" | ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
