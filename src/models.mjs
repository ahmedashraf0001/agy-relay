import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { buildChildEnv, DATA_DIR, readJsonSafe, writeJsonAtomic } from "./utils.mjs";

export const VALID_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const MODEL_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 60 * 60 * 1000;
const QUOTA_ERROR_RE =
  /quota|resource[_ ]exhausted|rate.?limit|\b429\b|exceeded your|out of credits|usage limit/i;

export class ModelManager {
  constructor(options = {}) {
    this.dataDir = options.dataDir || DATA_DIR;
    this.cachePath = join(this.dataDir, "models-cache.json");
    this.quotaPath = join(this.dataDir, "quota.json");
    this.execModels = options.execModels || defaultFetchAgyModels;
    this.cooldownMs = options.cooldownMs || DEFAULT_QUOTA_COOLDOWN_MS;
    this._memoryCache = null;
  }

  listModels({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && this._memoryCache && now - this._memoryCache.fetchedAt < MODEL_CACHE_TTL_MS) {
      return this._memoryCache;
    }
    if (!refresh) {
      const disk = readJsonSafe(this.cachePath, null);
      if (disk && Array.isArray(disk.models) && disk.models.length > 0 && now - disk.fetchedAt < MODEL_CACHE_TTL_MS) {
        this._memoryCache = disk;
        return disk;
      }
    }

    const fetched = this.execModels();
    if (fetched.models.length > 0) {
      const payload = {
        fetchedAt: now,
        fetchedAtIso: new Date(now).toISOString(),
        source: "agy models",
        models: fetched.models,
      };
      this._memoryCache = payload;
      writeJsonAtomic(this.cachePath, payload);
      return payload;
    }

    const stale = this._memoryCache || readJsonSafe(this.cachePath, null);
    if (stale && Array.isArray(stale.models) && stale.models.length > 0) {
      return { ...stale, stale: true, error: fetched.error || "agy models returned empty output" };
    }

    return {
      fetchedAt: now,
      fetchedAtIso: new Date(now).toISOString(),
      source: "unavailable",
      models: [],
      error: fetched.error || "Unable to fetch models from agy CLI",
    };
  }

  getQuotaState() {
    const raw = readJsonSafe(this.quotaPath, { exhausted: {} });
    const now = Date.now();
    const active = {};
    for (const [key, entry] of Object.entries(raw.exhausted || {})) {
      if (entry && entry.until > now) {
        active[key] = entry;
      }
    }
    return { exhausted: active };
  }

  markQuotaExhausted(modelId, reason = "quota exceeded") {
    const state = this.getQuotaState();
    const family = extractModelFamily(modelId);
    const now = Date.now();
    const entry = {
      model: modelId,
      family,
      reason: String(reason).slice(0, 300),
      at: new Date(now).toISOString(),
      until: now + this.cooldownMs,
      untilIso: new Date(now + this.cooldownMs).toISOString(),
    };
    state.exhausted[modelId] = entry;
    if (family) state.exhausted[family] = entry;
    writeJsonAtomic(this.quotaPath, state);
    return entry;
  }

  clearQuota(modelOrFamily = null) {
    if (!modelOrFamily) {
      writeJsonAtomic(this.quotaPath, { exhausted: {} });
      return { exhausted: {} };
    }
    const state = this.getQuotaState();
    delete state.exhausted[modelOrFamily];
    const family = extractModelFamily(modelOrFamily);
    if (family) delete state.exhausted[family];
    writeJsonAtomic(this.quotaPath, state);
    return state;
  }

  isQuotaExhausted(modelId) {
    if (!modelId) return false;
    const { exhausted } = this.getQuotaState();
    const family = extractModelFamily(modelId);
    return Boolean(exhausted[modelId] || (family && exhausted[family]));
  }

  detectQuotaError(text) {
    return Boolean(text && QUOTA_ERROR_RE.test(String(text)));
  }

  resolveModelAndEffort({ model, modelFamily, effort, fallbackChain = [], forceModel = false } = {}) {
    if (effort !== undefined && effort !== null && !VALID_EFFORTS.includes(effort)) {
      throw new Error(`Invalid effort "${effort}". Expected one of: ${VALID_EFFORTS.join(", ")}`);
    }

    const catalog = this.listModels().models;
    const knownIds = new Set(catalog.map((m) => m.id));

    const resolveSingle = (targetModel, targetFamily, targetEffort) => {
      if (targetModel) {
        const stripped = extractModelFamily(targetModel);
        if (targetEffort && stripped && knownIds.has(`${stripped}-${targetEffort}`)) {
          return {
            model: `${stripped}-${targetEffort}`,
            effortFlag: null,
            resolvedEffort: targetEffort,
          };
        }
        const suffixEffort = extractEffortSuffix(targetModel);
        return {
          model: targetModel,
          effortFlag: targetEffort && targetEffort !== suffixEffort ? targetEffort : null,
          resolvedEffort: targetEffort || suffixEffort || null,
        };
      }

      if (targetFamily) {
        const eff = targetEffort || "medium";
        const candidate = `${targetFamily}-${eff}`;
        if (knownIds.size === 0 || knownIds.has(candidate)) {
          return { model: candidate, effortFlag: null, resolvedEffort: eff };
        }
        const familyMatches = catalog.filter((m) => extractModelFamily(m.id) === targetFamily);
        if (familyMatches.length > 0) {
          const fallbackMatch =
            familyMatches.find((m) => m.id.endsWith("-high")) ||
            familyMatches.find((m) => m.id.endsWith("-medium")) ||
            familyMatches[0];
          return {
            model: fallbackMatch.id,
            effortFlag: eff !== extractEffortSuffix(fallbackMatch.id) ? eff : null,
            resolvedEffort: eff,
          };
        }
        return { model: targetFamily, effortFlag: targetEffort || null, resolvedEffort: targetEffort || null };
      }

      return { model: null, effortFlag: targetEffort || null, resolvedEffort: targetEffort || null };
    };

    const primary = resolveSingle(model, modelFamily, effort);
    const candidates = [primary];

    if (!forceModel && Array.isArray(fallbackChain)) {
      for (const fb of fallbackChain) {
        const fbResolved = resolveSingle(fb, null, null);
        if (fbResolved.model && !candidates.some((c) => c.model === fbResolved.model)) {
          candidates.push(fbResolved);
        }
      }
    }

    if (!forceModel && primary.model && this.isQuotaExhausted(primary.model)) {
      const availableIdx = candidates.findIndex((c) => c.model && !this.isQuotaExhausted(c.model));
      if (availableIdx > 0) {
        const [chosen] = candidates.splice(availableIdx, 1);
        return {
          selected: chosen,
          fallbacks: candidates,
          quotaSkipped: primary.model,
        };
      }
    }

    return {
      selected: candidates[0],
      fallbacks: candidates.slice(1),
      quotaSkipped: null,
    };
  }
}

export function extractEffortSuffix(modelId) {
  if (!modelId) return null;
  const match = /-(low|medium|high|xhigh|max)$/i.exec(String(modelId));
  return match ? match[1].toLowerCase() : null;
}

export function extractModelFamily(modelId) {
  if (!modelId) return null;
  return String(modelId).replace(/-(low|medium|high|xhigh|max)$/i, "");
}

export function parseAgyModelsOutput(stdout) {
  const models = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Fetching ") || line.startsWith("Available ")) continue;
    const parts = line.split(/\t+|\s{2,}/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) continue;
    const id = parts[0];
    if (!/^[a-z0-9][a-z0-9._-]+$/i.test(id)) continue;
    const label = parts[1] || id;
    models.push({
      id,
      label,
      family: extractModelFamily(id),
      effort: extractEffortSuffix(id),
    });
  }
  return models;
}

function defaultFetchAgyModels() {
  const result = spawnSync("agy", ["models"], {
    encoding: "utf8",
    timeout: 15_000,
    env: buildChildEnv(),
    windowsHide: true,
  });
  if (result.error) {
    return { models: [], error: result.error.message };
  }
  const models = parseAgyModelsOutput(result.stdout);
  if (models.length === 0 && result.status !== 0) {
    return { models: [], error: (result.stderr || `agy models exited ${result.status}`).trim() };
  }
  return { models, error: null };
}
