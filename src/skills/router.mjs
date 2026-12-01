import { cpSync, mkdirSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { estimateTokens, truncateToTokens } from "../utils.mjs";
import { extractSkillSummary } from "./indexer.mjs";

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "your", "when", "use", "using",
  "should", "will", "have", "make", "code", "file", "files", "task", "work", "need", "also",
  "more", "than", "only", "must", "can", "are", "not", "all", "any", "new", "add", "update",
  "change", "create", "build", "run", "check", "about", "after", "before", "where", "which",
]);

const EXT_HINTS = {
  ".tsx": ["react", "frontend", "ui", "component", "web", "design", "tailwind"],
  ".jsx": ["react", "frontend", "ui", "component", "web"],
  ".css": ["css", "design", "ui", "animation", "frontend", "web"],
  ".scss": ["css", "design", "ui", "animation", "frontend"],
  ".html": ["html", "web", "frontend", "ui", "a11y"],
  ".sql": ["sql", "postgres", "supabase", "database", "migration"],
  ".swift": ["swift", "ios", "mobile", "apple", "native"],
  ".kt": ["android", "kotlin", "mobile", "compose"],
  ".test": ["test", "testing", "tdd", "verification"],
  ".spec": ["test", "testing", "tdd", "verification"],
};

export function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9_/-]+/g, " ")
    .split(/[\s/_-]+/)
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok));
}

export function scoreSkills({ skills, task = "", targetFiles = [], preferredTags = [], autoExclude = [], exclude = [] }) {
  const excludedSet = new Set([...autoExclude, ...exclude].map((s) => s.toLowerCase()));
  const taskTokens = new Set(tokenize(task));
  const fileHints = new Set();

  for (const fp of targetFiles || []) {
    const lower = String(fp).toLowerCase();
    for (const tok of tokenize(basename(lower))) fileHints.add(tok);
    const ext = extname(lower);
    for (const hint of EXT_HINTS[ext] || []) fileHints.add(hint);
    if (lower.includes(".test.") || lower.includes(".spec.") || lower.includes("__tests__")) {
      for (const h of EXT_HINTS[".test"]) fileHints.add(h);
    }
  }
  const prefTokens = new Set((preferredTags || []).flatMap((t) => tokenize(t)));

  const scored = [];
  for (const skill of skills) {
    if (excludedSet.has(skill.name.toLowerCase())) continue;

    const nameTokens = new Set(tokenize(skill.name));
    const descTokens = new Set(tokenize(`${skill.description} ${skill.tags.join(" ")} ${skill.headings.join(" ")}`));

    let score = 0;
    const reasons = [];

    const taskLower = String(task || "").toLowerCase();
    if (taskLower.includes(skill.name.toLowerCase())) {
      score += 12;
      reasons.push(`explicitly mentioned "${skill.name}"`);
    }

    let nameHits = 0;
    for (const t of nameTokens) {
      if (taskTokens.has(t)) {
        score += 4.5;
        nameHits += 1;
      } else if (fileHints.has(t)) {
        score += 3;
        nameHits += 1;
      }
    }
    if (nameHits > 0) reasons.push(`name match (${nameHits})`);

    const matchedDesc = [];
    for (const t of descTokens) {
      if (taskTokens.has(t)) {
        score += 1.6;
        matchedDesc.push(t);
      } else if (fileHints.has(t)) {
        score += 1.1;
        matchedDesc.push(t);
      }
    }
    if (matchedDesc.length > 0) {
      reasons.push(`keywords: ${[...new Set(matchedDesc)].slice(0, 5).join(", ")}`);
    }

    let tagHits = 0;
    for (const pt of prefTokens) {
      if (nameTokens.has(pt) || descTokens.has(pt)) {
        score += 2.2;
        tagHits += 1;
      }
    }
    if (tagHits > 0) reasons.push(`preset tag affinity (${tagHits})`);

    if (skill.source.includes("workspace") && score > 0) {
      score += 1.5;
      reasons.push("workspace skill boost");
    }

    if (score >= 3.0) {
      scored.push({ skill, score: Number(score.toFixed(2)), reasons });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  return scored;
}

export class SkillRouter {
  constructor(indexer) {
    this.indexer = indexer;
  }

  select({ cwd = null, task = "", targetFiles = [], skillOptions = {} }) {
    const mode = skillOptions.mode || "auto";
    const include = (skillOptions.include || []).map((s) => String(s).trim()).filter(Boolean);
    const exclude = (skillOptions.exclude || []).map((s) => String(s).trim()).filter(Boolean);
    const maxSkills = Number.isInteger(skillOptions.maxSkills) ? skillOptions.maxSkills : 4;
    const tokenBudget = Number(skillOptions.tokenBudget) > 0 ? Number(skillOptions.tokenBudget) : 5000;
    const injectionStyle = skillOptions.injectionStyle || "auto";
    const preferredTags = skillOptions.preferredTags || [];

    const { skills, autoExclude } = this.indexer.index({ cwd });
    const byLowerName = new Map(skills.map((s) => [s.name.toLowerCase(), s]));

    if (mode === "none") {
      return {
        mode,
        selected: [],
        missing: [],
        suggestions: [],
        rendered: "",
        usedTokens: 0,
        tokenBudget,
      };
    }

    const selectedEntries = [];
    const selectedSet = new Set();
    const missing = [];

    for (const reqName of include) {
      const found = byLowerName.get(reqName.toLowerCase());
      if (!found) {
        missing.push(reqName);
        continue;
      }
      if (!selectedSet.has(found.name.toLowerCase())) {
        selectedSet.add(found.name.toLowerCase());
        selectedEntries.push({
          skill: found,
          score: 100,
          reason: "explicitly included",
          explicit: true,
        });
      }
    }

    const autoMatches = scoreSkills({
      skills,
      task,
      targetFiles,
      preferredTags,
      autoExclude,
      exclude,
    });

    if (mode === "auto" || mode === "stage") {
      for (const match of autoMatches) {
        if (selectedEntries.length >= maxSkills) break;
        const key = match.skill.name.toLowerCase();
        if (selectedSet.has(key)) continue;
        selectedSet.add(key);
        selectedEntries.push({
          skill: match.skill,
          score: match.score,
          reason: match.reasons.join("; "),
          explicit: false,
        });
      }
    }

    const renderedParts = [];
    let usedTokens = 0;
    const finalSelected = [];

    for (const entry of selectedEntries) {
      const { skill } = entry;
      const remaining = tokenBudget - usedTokens;
      if (remaining < 80 && !entry.explicit) break;

      let styleUsed = injectionStyle;
      let chunk = "";

      if (injectionStyle === "summary") {
        chunk = extractSkillSummary(skill);
      } else if (injectionStyle === "full") {
        const header = `### Skill: ${skill.name} (${skill.source}, file: ${skill.filePath})\n`;
        chunk = truncateToTokens(`${header}${skill.body}`, Math.max(remaining, 300));
      } else {
        // "auto": inline full skill when it comfortably fits budget, else concise summary + pointer
        const fullBlock = `### Skill: ${skill.name} (${skill.source}, file: ${skill.filePath})\n${skill.body}`;
        const fullToks = estimateTokens(fullBlock);
        if (fullToks <= Math.min(remaining, Math.floor(tokenBudget * 0.6))) {
          styleUsed = "full";
          chunk = fullBlock;
        } else {
          styleUsed = "summary";
          chunk = extractSkillSummary(skill);
        }
      }

      const chunkTokens = estimateTokens(chunk);
      usedTokens += chunkTokens;
      renderedParts.push(chunk);
      finalSelected.push({
        name: skill.name,
        source: skill.source,
        filePath: skill.filePath,
        score: entry.score,
        reason: entry.reason,
        injectionStyle: styleUsed,
        tokens: chunkTokens,
      });
    }

    const suggestions = autoMatches
      .filter((m) => !selectedSet.has(m.skill.name.toLowerCase()))
      .slice(0, 6)
      .map((m) => ({
        name: m.skill.name,
        source: m.skill.source,
        score: m.score,
        reason: m.reasons.join("; "),
        estimatedTokens: m.skill.estimatedTokens,
      }));

    return {
      mode,
      selected: finalSelected,
      missing,
      suggestions,
      rendered: renderedParts.join("\n\n---\n\n"),
      usedTokens,
      tokenBudget,
      _selectedSkills: finalSelected.map((s) => byLowerName.get(s.name.toLowerCase())).filter(Boolean),
    };
  }

  stageSkillsToDir(selectedSkills, stagingRoot) {
    if (!selectedSkills || selectedSkills.length === 0) return null;
    const skillsDest = join(stagingRoot, ".agents", "skills");
    mkdirSync(skillsDest, { recursive: true });
    const stagedNames = [];
    for (const skill of selectedSkills) {
      const target = join(skillsDest, skill.dirName || skill.name);
      cpSync(skill.dirPath, target, { recursive: true });
      stagedNames.push(skill.name);
    }
    return { skillsDir: skillsDest, stagedNames };
  }
}
