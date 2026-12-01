import { join } from "node:path";
import { CONFIG_DIR, DATA_DIR, parseDurationMs, readJsonSafe, sanitizeId, writeJsonAtomic } from "./utils.mjs";
import { VALID_EFFORTS } from "./models.mjs";

export const VALID_MODES = ["read-only", "sandbox-write", "write"];
export const VALID_RESPONSE_STYLES = ["terse", "json", "human"];

export class PresetManager {
  constructor(options = {}) {
    this.basePath = options.basePath || join(CONFIG_DIR, "presets.json");
    this.userPath = options.userPath || join(options.dataDir || DATA_DIR, "presets.user.json");
  }

  _loadBase() {
    const raw = readJsonSafe(this.basePath, { defaultPreset: "scout", presets: {} });
    return {
      defaultPreset: raw.defaultPreset || "scout",
      presets: raw.presets || {},
    };
  }

  _loadUser() {
    return readJsonSafe(this.userPath, { defaultPreset: null, presets: {}, deleted: [] });
  }

  list() {
    const base = this._loadBase();
    const user = this._loadUser();
    const deleted = new Set(user.deleted || []);
    const merged = {};

    for (const [name, cfg] of Object.entries(base.presets)) {
      if (!deleted.has(name)) {
        merged[name] = { ...cfg, name, source: "builtin" };
      }
    }
    for (const [name, cfg] of Object.entries(user.presets || {})) {
      merged[name] = {
        ...cfg,
        name,
        source: base.presets[name] ? "override" : "custom",
      };
    }

    const defaultPreset =
      user.defaultPreset && merged[user.defaultPreset]
        ? user.defaultPreset
        : merged[base.defaultPreset]
          ? base.defaultPreset
          : Object.keys(merged)[0] || "scout";

    return { defaultPreset, presets: merged };
  }

  get(name) {
    const { presets } = this.list();
    return presets[name] || null;
  }

  upsert(name, config, { setDefault = false } = {}) {
    const id = sanitizeId(name, "");
    if (!id) throw new Error("Preset name must be a non-empty alphanumeric/hyphen identifier");
    const validated = validatePresetConfig(config);
    const user = this._loadUser();
    user.presets = user.presets || {};
    user.presets[id] = validated;
    user.deleted = (user.deleted || []).filter((d) => d !== id);
    if (setDefault) user.defaultPreset = id;
    writeJsonAtomic(this.userPath, user);
    return this.get(id);
  }

  remove(name) {
    const base = this._loadBase();
    const user = this._loadUser();
    const existed = Boolean((user.presets && user.presets[name]) || base.presets[name]);
    if (!existed) return false;
    if (user.presets) delete user.presets[name];
    if (base.presets[name]) {
      user.deleted = [...new Set([...(user.deleted || []), name])];
    }
    if (user.defaultPreset === name) user.defaultPreset = null;
    writeJsonAtomic(this.userPath, user);
    return true;
  }

  resolveRunConfig(request = {}) {
    const { defaultPreset, presets } = this.list();
    let preset = null;
    let presetName = null;

    if (request.preset) {
      preset = presets[request.preset];
      if (!preset) {
        throw new Error(
          `Unknown preset "${request.preset}". Available presets: ${Object.keys(presets).join(", ")}`,
        );
      }
      presetName = request.preset;
    } else if (!request.model && !request.modelFamily) {
      presetName = defaultPreset;
      preset = presets[defaultPreset] || null;
    }

    const mode = request.mode || preset?.mode || "read-only";
    if (!VALID_MODES.includes(mode)) {
      throw new Error(`Invalid mode "${mode}". Expected one of: ${VALID_MODES.join(", ")}`);
    }

    const effort = request.effort ?? preset?.effort ?? null;
    if (effort !== null && !VALID_EFFORTS.includes(effort)) {
      throw new Error(`Invalid effort "${effort}". Expected one of: ${VALID_EFFORTS.join(", ")}`);
    }

    const timeoutMs = parseDurationMs(request.timeout ?? request.timeoutMs, preset?.timeoutMs ?? 900_000);
    const stallTimeoutMs = parseDurationMs(
      request.stallTimeout ?? request.stallTimeoutMs,
      preset?.stallTimeoutMs ?? 300_000,
    );

    const skills = mergeSkillOptions(preset?.skills, request.skills);
    const mcps = mergeMcpOptions(preset?.mcps, request.mcps);
    const responseStyle = request.responseStyle || preset?.responseStyle || "terse";
    if (!VALID_RESPONSE_STYLES.includes(responseStyle)) {
      throw new Error(
        `Invalid responseStyle "${responseStyle}". Expected one of: ${VALID_RESPONSE_STYLES.join(", ")}`,
      );
    }

    return {
      presetName,
      model: request.model || null,
      modelFamily: request.model ? null : request.modelFamily || preset?.modelFamily || null,
      effort,
      mode,
      responseStyle,
      timeoutMs,
      stallTimeoutMs,
      fallbackChain: request.fallbackChain || preset?.fallbackChain || [],
      forceModel: Boolean(request.forceModel),
      skills,
      mcps,
      contextBudgetTokens: request.contextBudgetTokens ?? preset?.contextBudgetTokens ?? 5000,
    };
  }
}

export function validatePresetConfig(cfg) {
  if (!cfg || typeof cfg !== "object") throw new Error("Preset config must be an object");
  const mode = cfg.mode || "read-only";
  if (!VALID_MODES.includes(mode)) {
    throw new Error(`Invalid preset mode "${mode}" (expected: ${VALID_MODES.join(", ")})`);
  }
  if (cfg.effort && !VALID_EFFORTS.includes(cfg.effort)) {
    throw new Error(`Invalid preset effort "${cfg.effort}" (expected: ${VALID_EFFORTS.join(", ")})`);
  }
  return {
    description: String(cfg.description || "Custom preset"),
    ...(cfg.model ? { model: String(cfg.model) } : {}),
    ...(cfg.modelFamily ? { modelFamily: String(cfg.modelFamily) } : {}),
    effort: cfg.effort || "medium",
    mode,
    timeoutMs: parseDurationMs(cfg.timeoutMs ?? cfg.timeout, 900_000),
    stallTimeoutMs: parseDurationMs(cfg.stallTimeoutMs ?? cfg.stallTimeout, 300_000),
    fallbackChain: Array.isArray(cfg.fallbackChain) ? cfg.fallbackChain.map(String) : [],
    skills: mergeSkillOptions(null, cfg.skills),
    mcps: mergeMcpOptions(null, cfg.mcps),
    contextBudgetTokens: Number(cfg.contextBudgetTokens) > 0 ? Number(cfg.contextBudgetTokens) : 5000,
  };
}

function mergeSkillOptions(base, override) {
  const def = {
    mode: "auto",
    include: [],
    exclude: [],
    preferredTags: [],
    maxSkills: 4,
    tokenBudget: 5000,
    injectionStyle: "auto",
  };
  if (typeof override === "string") {
    if (override === "none" || override === "auto" || override === "stage") {
      return { ...def, ...(base || {}), mode: override };
    }
    return { ...def, ...(base || {}), mode: "explicit", include: [override] };
  }
  if (Array.isArray(override)) {
    return { ...def, ...(base || {}), mode: "explicit", include: override.map(String) };
  }
  const merged = { ...def, ...(base || {}), ...(override || {}) };
  merged.include = [...new Set([...(base?.include || []), ...(override?.include || [])])];
  merged.exclude = [...new Set([...(base?.exclude || []), ...(override?.exclude || [])])];
  merged.preferredTags = [...new Set([...(base?.preferredTags || []), ...(override?.preferredTags || [])])];
  return merged;
}

function mergeMcpOptions(base, override) {
  const def = {
    mode: "none",
    allow: [],
    deny: [],
    allowTools: {},
    denyTools: {},
    enableBlackboardTools: true,
  };
  if (override === undefined || override === null) {
    return { ...def, ...(base || {}) };
  }
  if (override === "none") {
    return { ...def, mode: "none", enableBlackboardTools: true };
  }
  if (override === "all") {
    return { ...def, mode: "all", enableBlackboardTools: true };
  }
  if (override === "preset") {
    return { ...def, ...(base || {}) };
  }
  if (Array.isArray(override)) {
    return {
      ...def,
      mode: override.length > 0 ? "allow" : "none",
      allow: override.map(String),
      enableBlackboardTools: true,
    };
  }
  const mode =
    override.mode ||
    (Array.isArray(override.allow) && override.allow.length > 0
      ? "allow"
      : Array.isArray(override.deny) && override.deny.length > 0
        ? "deny"
        : base?.mode || "none");
  return {
    ...def,
    ...(base || {}),
    ...override,
    mode,
    allow: override.allow ?? base?.allow ?? [],
    deny: override.deny ?? base?.deny ?? [],
    allowTools: { ...(base?.allowTools || {}), ...(override.allowTools || {}) },
    denyTools: { ...(base?.denyTools || {}), ...(override.denyTools || {}) },
  };
}
