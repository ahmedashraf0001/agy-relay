import { DATA_DIR, CONFIG_DIR } from "./utils.mjs";
import { ModelManager } from "./models.mjs";
import { PresetManager } from "./presets.mjs";
import { SkillIndexer } from "./skills/indexer.mjs";
import { SkillRouter } from "./skills/router.mjs";
import { BlackboardStore } from "./context/blackboard.mjs";
import { McpCatalog } from "./mcp/catalog.mjs";
import { McpBridgeManager } from "./mcp/bridge.mjs";
import { AgyRunner } from "./runner/agy-runner.mjs";

export function createRelayCore(options = {}) {
  const dataDir = options.dataDir || DATA_DIR;
  const configDir = options.configDir || CONFIG_DIR;

  const modelManager = new ModelManager({
    dataDir,
    execModels: options.execModels,
    cooldownMs: options.cooldownMs,
  });
  const presetManager = new PresetManager({
    dataDir,
    basePath: options.presetsBasePath || `${configDir}/presets.json`,
  });
  const skillIndexer = new SkillIndexer({
    configPath: options.skillsConfigPath || `${configDir}/skills.json`,
    roots: options.skillRoots,
    workspaceRelativeRoots: options.workspaceSkillRoots,
    autoExclude: options.skillAutoExclude,
  });
  const skillRouter = new SkillRouter(skillIndexer);
  const blackboard = new BlackboardStore({ dataDir });
  const mcpCatalog = new McpCatalog({
    homeDir: options.homeDir,
    relayMcpPath: options.relayMcpPath || `${configDir}/mcps.json`,
    geminiMcpPath: options.geminiMcpPath,
    claudeJsonPath: options.claudeJsonPath,
  });
  const mcpBridge = new McpBridgeManager({ blackboard });

  let bridgeBaseUrl = options.bridgeBaseUrl || null;
  const runner = new AgyRunner({
    modelManager,
    presetManager,
    skillRouter,
    blackboard,
    mcpCatalog,
    mcpBridge,
    dataDir,
    spawnFn: options.spawnFn,
    getBridgeBaseUrl: () => bridgeBaseUrl,
  });

  return {
    dataDir,
    configDir,
    modelManager,
    presetManager,
    skillIndexer,
    skillRouter,
    blackboard,
    mcpCatalog,
    mcpBridge,
    runner,
    setBridgeBaseUrl(url) {
      bridgeBaseUrl = url;
    },
    getBridgeBaseUrl() {
      return bridgeBaseUrl;
    },
  };
}
