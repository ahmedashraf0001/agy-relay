import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  DATA_DIR,
  ensureDir,
  estimateTokens,
  readJsonSafe,
  sanitizeId,
  slugifyRepoPath,
  truncateToTokens,
  writeJsonAtomic,
} from "../utils.mjs";

export class BlackboardStore {
  constructor(options = {}) {
    this.dir = ensureDir(join(options.dataDir || DATA_DIR, "contexts"));
  }

  resolveId({ contextId, cwd } = {}) {
    if (contextId) return sanitizeId(contextId);
    if (cwd) return slugifyRepoPath(cwd);
    return "default";
  }

  _path(id) {
    return join(this.dir, `${sanitizeId(id)}.json`);
  }

  list() {
    ensureDir(this.dir);
    const items = [];
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith(".json")) continue;
      const doc = readJsonSafe(join(this.dir, file), null);
      if (!doc || !doc.meta) continue;
      items.push({
        id: doc.meta.id,
        repoPath: doc.meta.repoPath,
        revision: doc.meta.revision,
        updatedAt: doc.meta.updatedAt,
        goal: doc.goal || "",
        counts: {
          decisions: (doc.decisions || []).length,
          conventions: (doc.conventions || []).length,
          pinnedFiles: (doc.pinnedFiles || []).length,
          findings: (doc.findings || []).length,
          openQuestions: (doc.openQuestions || []).filter((q) => !q.resolved).length,
          runHistory: (doc.runHistory || []).length,
        },
      });
    }
    items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return items;
  }

  get(id, { createIfMissing = false, repoPath = null } = {}) {
    const safeId = sanitizeId(id);
    const existing = readJsonSafe(this._path(safeId), null);
    if (existing) return existing;
    if (!createIfMissing) return null;
    const now = new Date().toISOString();
    const fresh = {
      schema: "agy-relay.blackboard.v1",
      meta: {
        id: safeId,
        repoPath: repoPath ? resolve(repoPath) : null,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        tags: [],
      },
      goal: "",
      architecture: "",
      decisions: [],
      conventions: [],
      pinnedFiles: [],
      findings: [],
      openQuestions: [],
      runHistory: [],
    };
    writeJsonAtomic(this._path(safeId), fresh);
    return fresh;
  }

  delete(id) {
    const p = this._path(id);
    if (!existsSync(p)) return false;
    rmSync(p, { force: true });
    return true;
  }

  update(id, patch = {}, { author = "claude", expectedRevision = null, repoPath = null } = {}) {
    const doc = this.get(id, { createIfMissing: true, repoPath });
    if (expectedRevision !== null && expectedRevision !== undefined && doc.meta.revision !== expectedRevision) {
      const err = new Error(
        `Revision conflict on context "${doc.meta.id}": expected ${expectedRevision}, current is ${doc.meta.revision}`,
      );
      err.code = "REVISION_CONFLICT";
      err.currentRevision = doc.meta.revision;
      throw err;
    }

    const now = new Date().toISOString();
    if (repoPath && !doc.meta.repoPath) doc.meta.repoPath = resolve(repoPath);
    if (patch.repoPath) doc.meta.repoPath = resolve(patch.repoPath);
    if (Array.isArray(patch.tags)) doc.meta.tags = [...new Set(patch.tags.map(String))];
    if (typeof patch.goal === "string") doc.goal = patch.goal;
    if (typeof patch.architecture === "string") doc.architecture = patch.architecture;

    if (Array.isArray(patch.conventions)) {
      doc.conventions = [...new Set(patch.conventions.map(String))];
    } else if (Array.isArray(patch.addConventions)) {
      doc.conventions = [...new Set([...doc.conventions, ...patch.addConventions.map(String)])];
    }

    if (Array.isArray(patch.addDecisions)) {
      for (const d of patch.addDecisions) {
        doc.decisions.push({
          id: d.id || `dec-${randomUUID().slice(0, 8)}`,
          title: String(d.title || "Decision"),
          rationale: String(d.rationale || ""),
          status: d.status || "accepted",
          author: d.author || author,
          ts: now,
        });
      }
      if (doc.decisions.length > 50) doc.decisions = doc.decisions.slice(-50);
    }

    if (Array.isArray(patch.pinFiles)) {
      for (const pf of patch.pinFiles) {
        const filePath = String(pf.path || "").trim();
        if (!filePath) continue;
        const idx = doc.pinnedFiles.findIndex((p) => p.path === filePath);
        const entry = {
          path: filePath,
          lines: pf.lines || null,
          note: String(pf.note || ""),
          snippet: typeof pf.snippet === "string" ? pf.snippet : null,
          pinnedBy: pf.pinnedBy || author,
          ts: now,
        };
        if (idx >= 0) doc.pinnedFiles[idx] = entry;
        else doc.pinnedFiles.push(entry);
      }
    }

    if (Array.isArray(patch.unpinFiles)) {
      const removeSet = new Set(patch.unpinFiles.map(String));
      doc.pinnedFiles = doc.pinnedFiles.filter((p) => !removeSet.has(p.path));
    }

    if (Array.isArray(patch.addFindings)) {
      for (const f of patch.addFindings) {
        doc.findings.push({
          id: f.id || `find-${randomUUID().slice(0, 8)}`,
          topic: String(f.topic || "general"),
          summary: String(f.summary || ""),
          severity: f.severity || "info",
          author: f.author || author,
          runId: f.runId || null,
          ts: now,
        });
      }
      if (doc.findings.length > 80) doc.findings = doc.findings.slice(-80);
    }

    if (Array.isArray(patch.addQuestions)) {
      for (const q of patch.addQuestions) {
        const text = typeof q === "string" ? q : String(q.question || "");
        if (!text) continue;
        doc.openQuestions.push({
          id: (typeof q === "object" && q.id) || `q-${randomUUID().slice(0, 8)}`,
          question: text,
          resolved: false,
          answer: null,
          author,
          ts: now,
        });
      }
    }

    if (Array.isArray(patch.resolveQuestions)) {
      for (const rq of patch.resolveQuestions) {
        const target = doc.openQuestions.find((q) => q.id === rq.id);
        if (target) {
          target.resolved = true;
          target.answer = String(rq.answer || "");
          target.resolvedAt = now;
        }
      }
    }

    doc.meta.revision += 1;
    doc.meta.updatedAt = now;
    writeJsonAtomic(this._path(doc.meta.id), doc);
    return doc;
  }

  recordRun(id, entry, { repoPath = null } = {}) {
    const doc = this.get(id, { createIfMissing: true, repoPath });
    doc.runHistory.push({
      runId: entry.runId,
      conversationId: entry.conversationId || null,
      preset: entry.preset || null,
      model: entry.model || null,
      status: entry.status,
      task: String(entry.task || "").slice(0, 240),
      touchedFiles: Array.isArray(entry.touchedFiles) ? entry.touchedFiles.slice(0, 40) : [],
      summary: String(entry.summary || "").slice(0, 600),
      ts: new Date().toISOString(),
    });
    if (doc.runHistory.length > 25) doc.runHistory = doc.runHistory.slice(-25);
    doc.meta.revision += 1;
    doc.meta.updatedAt = new Date().toISOString();
    writeJsonAtomic(this._path(doc.meta.id), doc);
    return doc;
  }

  renderForBrief(id, { cwd = null, tokenBudget = 5000 } = {}) {
    const doc = this.get(id, { createIfMissing: false });
    if (!doc) return { rendered: "", tokens: 0, revision: 0 };

    const baseDir = cwd ? resolve(cwd) : doc.meta.repoPath;
    const sections = [];

    sections.push(
      `# Shared Context Blackboard (id: ${doc.meta.id}, rev: ${doc.meta.revision})`,
    );
    if (doc.goal) sections.push(`## Goal\n${doc.goal}`);
    if (doc.architecture) sections.push(`## Architecture\n${doc.architecture}`);
    if (doc.conventions.length > 0) {
      sections.push(`## Conventions & Constraints\n${doc.conventions.map((c) => `- ${c}`).join("\n")}`);
    }
    if (doc.decisions.length > 0) {
      const recentDecisions = doc.decisions.slice(-12);
      sections.push(
        `## Decisions\n${recentDecisions
          .map((d) => `- [${d.status}] ${d.title} (by ${d.author}): ${d.rationale}`)
          .join("\n")}`,
      );
    }
    const openQs = doc.openQuestions.filter((q) => !q.resolved);
    if (openQs.length > 0) {
      sections.push(`## Open Questions\n${openQs.map((q) => `- (${q.id}) ${q.question}`).join("\n")}`);
    }
    if (doc.findings.length > 0) {
      const recentFindings = doc.findings.slice(-10);
      sections.push(
        `## Recent Findings\n${recentFindings
          .map((f) => `- [${f.severity}] ${f.topic} (${f.author}): ${f.summary}`)
          .join("\n")}`,
      );
    }
    if (doc.runHistory.length > 0) {
      const recentRuns = doc.runHistory.slice(-5);
      sections.push(
        `## Prior Subagent Runs\n${recentRuns
          .map(
            (r) =>
              `- ${r.runId} [${r.status}] (${r.model || r.preset || "default"}): ${r.task}${
                r.touchedFiles.length ? ` | touched: ${r.touchedFiles.slice(0, 8).join(", ")}` : ""
              }`,
          )
          .join("\n")}`,
      );
    }

    if (doc.pinnedFiles.length > 0) {
      const pinLines = [];
      for (const pf of doc.pinnedFiles) {
        const snippet = pf.snippet || readPinnedSnippet(pf, baseDir);
        const header = `- ${pf.path}${pf.lines ? ` (lines ${pf.lines})` : ""}${pf.note ? ` — ${pf.note}` : ""}`;
        pinLines.push(snippet ? `${header}\n\`\`\`\n${truncateToTokens(snippet, 400)}\n\`\`\`` : header);
      }
      sections.push(`## Pinned Files\n${pinLines.join("\n")}`);
    }

    const joined = truncateToTokens(sections.join("\n\n"), tokenBudget);
    return {
      rendered: joined,
      tokens: estimateTokens(joined),
      revision: doc.meta.revision,
    };
  }
}

function readPinnedSnippet(pf, baseDir) {
  try {
    const abs = isAbsolute(pf.path) ? pf.path : baseDir ? resolve(baseDir, pf.path) : null;
    if (!abs || !existsSync(abs)) return null;
    const content = readFileSync(abs, "utf8");
    const lines = content.split(/\r?\n/);
    if (pf.lines && /^\d+-\d+$/.test(String(pf.lines))) {
      const [start, end] = String(pf.lines).split("-").map(Number);
      return lines.slice(Math.max(0, start - 1), Math.max(start, end)).join("\n");
    }
    return lines.slice(0, 60).join("\n");
  } catch {
    return null;
  }
}
