import { RuntimeHistoryView } from "@zhujun/agentloop";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { colorizeTerminalLogLabel, colorizeTerminalLogLine, createStepExecutionStrategyProfile, createWebTools, DEFAULT_MAX_PLANNING_TURNS, DEFAULT_MAX_STEPS, LlmProviderRegistry, loadOptionalMcpToolsFromConfigFile, MAX_SUPPORTED_PLANNING_TURNS, MAX_SUPPORTED_STEP_TURNS, RunService, SkillService, AppDatabase, openRuntimeState, RuntimeRecordMaintenance, FileRuntimeArchiveStore, createRuntimeHistory, type RuntimeStateConfig } from "@zhujun/agentloop";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import { loadPracticeProfileConfig, loadSkillDirectoriesConfig, loadStepExecutionStrategyProfileConfig, mergeSkillDirectories, webToolsOptionsFromEnvironment } from "../shared/config.ts";
import { HttpResourceImporter } from "./infrastructure/http-resource-importer.ts";
import { AgentLoopRuntimeRunPort } from "./infrastructure/agentloop-runtime-run-port.ts";
import { HostDispatchStore } from "./persistence/host-dispatch-store.ts";
import { createRuntimeHostHttpServer } from "./api/runtime-host-api.ts";
import { RuntimeHostService } from "./service/runtime-host-service.ts";
import {
  assertRequiredRuntimeCommands,
  assertRequiredRuntimeNodeModules,
  assertRequiredRuntimePythonModules,
  requiredRuntimeCommands,
  requiredRuntimeNodeModules,
  requiredRuntimePythonModules,
} from "./service/runtime-command-preflight.ts";
import { loadOptionalPlanTemplateObserver } from "./plan-template-observer.ts";

const appRoot = fileURLToPath(new URL("../..", import.meta.url));
const host = process.env.HOST ?? "127.0.0.1";
const port = integer(process.env.PORT, 8791);
const runtimeId = requiredEnv("RUNTIME_ID");
if (process.env.AGENTLOOP_RUNTIME_STATE_BACKEND === undefined && (process.env.AGENTLOOP_RUNTIME_STATE_DRIVER || process.env.AGENTLOOP_RUNTIME_STATE_DATABASE_URL))
  throw new Error("Legacy Runtime SQL history requires offline migration and an explicit AGENTLOOP_RUNTIME_STATE_BACKEND selection");
const databasePath = resolve(appRoot, process.env.DATABASE_PATH ?? `./data/${runtimeId}/agentloop.db`);
// The task workspace is a cluster-wide volume. RunService keeps each conversation
// below conversations/<conversationId>, while runtime-local state stays under data/.
const workspaceRoot = resolve(appRoot, process.env.WORKSPACE_ROOT ?? "./workspace");
const skillPackageStoreRoot = resolve(appRoot, process.env.SKILL_PACKAGE_STORE_ROOT ?? `./data/${runtimeId}/skill-packages`);
const providerConfigPath = resolve(appRoot, process.env.LLM_PROVIDER_CONFIG_PATH ?? "./config/llm-providers.json");
const skillDirectoriesConfigPath = resolve(appRoot, process.env.SKILL_DIRECTORIES_CONFIG_PATH ?? "./config/skill-directories.json");
const stepExecutionStrategyConfigPath = resolve(appRoot, process.env.STEP_EXECUTION_STRATEGY_CONFIG_PATH ?? "./config/step-execution-strategy.json");
const practiceProfileConfigPath = resolve(appRoot, process.env.PRACTICE_PROFILE_CONFIG_PATH ?? "./config/practice-profiles.json");
const mcpServersConfigPath = resolve(appRoot, process.env.MCP_SERVERS_CONFIG_PATH ?? "./config/mcp-servers.json");
const routerAttachmentToken = requiredEnv("RUNTIME_ATTACHMENT_TOKEN");
const runtimeDispatchToken = requiredEnv("RUNTIME_DISPATCH_TOKEN");
const routerUrl = process.env.ROUTER_URL ?? "http://127.0.0.1:8788";
const maxConcurrentRuns = positiveInteger(process.env.MAX_CONCURRENT_RUNS, 2);
const planningMaxTurns = boundedPositiveInteger(
  process.env.PLANNING_MAX_TURNS,
  DEFAULT_MAX_PLANNING_TURNS,
  MAX_SUPPORTED_PLANNING_TURNS,
  "PLANNING_MAX_TURNS",
);
const stepMaxTurns = boundedPositiveInteger(
  process.env.STEP_MAX_TURNS,
  DEFAULT_MAX_STEPS,
  MAX_SUPPORTED_STEP_TURNS,
  "STEP_MAX_TURNS",
);
const assessmentMode = configuredAssessmentMode(process.env.AGENTLOOP_STEP_ASSESSMENT_MODE);
const heartbeatIntervalMs = positiveInteger(process.env.HEARTBEAT_INTERVAL_MS, 5_000);
const logColorOptions = terminalLogColorOptions();
const runtimeLogLabel = colorizeTerminalLogLabel(`[${runtimeId}]`, runtimeId, logColorOptions);
// Deployment-owned requirements fail before state initialization or Run dispatch.
// A Skill may use a command only after the Runtime Host has proved it exists.
assertRequiredRuntimeCommands(requiredRuntimeCommands(process.env.RUNTIME_REQUIRED_COMMANDS));
assertRequiredRuntimePythonModules(requiredRuntimePythonModules(process.env.RUNTIME_REQUIRED_PYTHON_MODULES));
assertRequiredRuntimeNodeModules(requiredRuntimeNodeModules(process.env.RUNTIME_REQUIRED_NODE_MODULES));
// Skill roots are application configuration, not a Router or task input. Load
// them before creating runtime state so a bad deployment fails without a
// partially initialized Host database.
const customSkillDirectories = await loadSkillDirectoriesConfig({ appRoot, configPath: skillDirectoriesConfigPath });
const skillDirectories = mergeSkillDirectories(bundledSkillDirectories(), customSkillDirectories);
const stepExecutionStrategyConfig = await loadStepExecutionStrategyProfileConfig(stepExecutionStrategyConfigPath);
const practiceProfileCatalog = await loadPracticeProfileConfig(practiceProfileConfigPath);
const stepExecutionStrategy = createStepExecutionStrategyProfile(
  stepExecutionStrategyConfig.profile,
  stepExecutionStrategyConfig.projection,
);
// Web research is a generic Host capability. Source-provider Skills consume it
// through their declared workflow, rather than an incidental shell command or
// a Router-specific integration.
const integrationTools = process.env.WEB_SEARCH_DISABLED === "1" ? [] : createWebTools(webToolsOptionsFromEnvironment(process.env));
const backend = process.env.AGENTLOOP_RUNTIME_STATE_BACKEND ?? "redis";
if (backend !== "sqlite" && backend !== "redis") throw new TypeError("AGENTLOOP_RUNTIME_STATE_BACKEND must be sqlite or redis");
const stateConfig: RuntimeStateConfig = backend === "sqlite" ? { backend, filename: databasePath } : {
  backend, url: process.env.AGENTLOOP_RUNTIME_REDIS_URL ?? "redis://127.0.0.1:6379",
  namespace: process.env.AGENTLOOP_RUNTIME_REDIS_NAMESPACE ?? "agentloop-runtime-state",
};
// Host catalogue is local/control data. Router and business database settings remain independent.
const database = new AppDatabase(resolve(appRoot, process.env.RUNTIME_CATALOGUE_FILE ?? `./data/${runtimeId}/catalogue.db`));
const runtimeState = await openRuntimeState(stateConfig);
const dispatchStore = new HostDispatchStore(runtimeState, runtimeId);
await dispatchStore.ready();
let providers = await LlmProviderRegistry.fromConfigFile(providerConfigPath);
let providerConfigMtimeMs = (await stat(providerConfigPath)).mtimeMs;
const skills = new SkillService(database, {
  // Do not make Skill package synchronization contend on the shared task volume.
  packageStoreRoot: skillPackageStoreRoot,
  skillDirectories,
});
const skillDirectorySync = await skills.syncSkillDirectories();
// MCP connections are Host-owned deployment integrations. The Router selects a
// Host but never receives MCP credentials or materializes its tool catalog.
const mcpIntegration = await loadOptionalMcpToolsFromConfigFile(mcpServersConfigPath);
const planTemplateObserver = await loadOptionalPlanTemplateObserver({
  appRoot,
  enabled: process.env.PLAN_TEMPLATE_ENABLED,
  ...(process.env.PLAN_TEMPLATE_CONFIG_PATH === undefined
    ? {}
    : { configPath: process.env.PLAN_TEMPLATE_CONFIG_PATH }),
});
const archiveStore = new FileRuntimeArchiveStore(resolve(appRoot, process.env.RUNTIME_ARCHIVE_ROOT ?? "./data/runtime-archives"));
const runs = new RunService({
  artifactArchiveStore: archiveStore,
  enableGoalEvaluationContract: process.env.AGENTLOOP_GOAL_EVALUATION_CONTRACT_ENABLED === "true",
  ...(assessmentMode === undefined ? {} : { assessmentMode }),
  executionRuntimeId: runtimeId,
  requireExplicitModel: true,
  database: runtimeState,
  skills,
  modelFactory: (onRetry, modelKey) => {
    if (modelKey === undefined || modelKey.length === 0) throw new Error("model_required");
    return providers.create(modelKey, onRetry);
  },
  maxPlanningTurns: planningMaxTurns,
  maxSteps: stepMaxTurns,
  modelKeys: providers.modelKeys(),
  workspaceRoot,
  stepExecutionStrategy,
  practiceProfileCatalog,
  tools: [...integrationTools, ...mcpIntegration.tools],
  ...(planTemplateObserver === undefined ? {} : { planningExtensions: [planTemplateObserver.extension()] }),
  runEventLogSink: (line) => process.stdout.write(`${runtimeLogLabel} ${colorizeTerminalLogLine(line, logColorOptions)}\n`),
});
const historyUrl = process.env.RUNTIME_HISTORY_DATABASE_URL ?? process.env.RUNTIME_HISTORY_TIDB_URL ?? process.env.RUNTIME_SUMMARY_TIDB_URL;
const history = createRuntimeHistory({ state: runtimeState, namespace: stateConfig.backend === "redis" ? stateConfig.namespace : stateConfig.filename,
  ...(stateConfig.backend === "redis" && historyUrl ? { config: { url: historyUrl,
    timeoutMs: positiveInteger(process.env.RUNTIME_HISTORY_TIMEOUT_MS, 3000), connectionLimit: positiveInteger(process.env.RUNTIME_HISTORY_CONNECTION_LIMIT, 2),
    batchSize: positiveInteger(process.env.RUNTIME_HISTORY_BATCH_SIZE, 100), intervalMs: positiveInteger(process.env.RUNTIME_HISTORY_INTERVAL_MS, 1000),
    retryBaseMs: positiveInteger(process.env.RUNTIME_HISTORY_RETRY_BASE_MS, 1000), retryMaxMs: positiveInteger(process.env.RUNTIME_HISTORY_RETRY_MAX_MS, 60000) } } : {}),
  content: archiveStore, onError: error => process.stderr.write(`Runtime history projection: ${error.message}\n`) });
history.worker?.start();
const maintenance = new RuntimeRecordMaintenance({ state: runtimeState, namespace: stateConfig.backend === "redis" ? stateConfig.namespace : stateConfig.filename,
  archive: archiveStore, artifacts: async runId => {
    const run = (await runtimeState.records.find("runs", { id: runId }))[0];
    return run ? await runs.processArtifacts(run.owner_user_id, runId) : [];
  }, artifactContent: async artifact => {
    const run = (await runtimeState.records.find("runs", { id: artifact.runId }))[0];
    if (!run) throw new Error("Artifact Run is unavailable");
    return (await runs.readProcessArtifact(run.owner_user_id,artifact.runId,artifact.id)).content;
  } });
maintenance.start();
async function refreshProviderConfiguration(): Promise<LlmProviderRegistry> {
  const currentMtimeMs = (await stat(providerConfigPath)).mtimeMs;
  if (currentMtimeMs === providerConfigMtimeMs) return providers;
  const next = await LlmProviderRegistry.fromConfigFile(providerConfigPath);
  providers = next;
  providerConfigMtimeMs = currentMtimeMs;
  runs.setModelKeys(next.modelKeys());
  process.stdout.write(`${runtimeLogLabel} Reloaded ${next.modelKeys().length} model(s) from ${providerConfigPath}\n`);
  return providers;
}
const reconcileOwnedRuns = async (): Promise<void> => {
  await runs.reconcileInterruptedRuns(await dispatchStore.ownedRunIds());
};
await reconcileOwnedRuns();
const runtimeHost = new RuntimeHostService(new AgentLoopRuntimeRunPort(runs, new RuntimeHistoryView(runtimeState, history.reader, runs, archiveStore)), new HttpResourceImporter(runs, routerAttachmentToken), {
  maxConcurrentRuns,
  activeRunCount: activeRunCount,
}, dispatchStore);
const server = createRuntimeHostHttpServer(runtimeHost, {
  dispatchToken: runtimeDispatchToken,
  refresh: async () => { await refreshProviderConfiguration(); },
  providers: refreshProviderConfiguration,
  models: async () => (await refreshProviderConfiguration()).modelCatalog().map(({ key, displayName }) => ({ key, displayName, supportsRuntimePromptLayout: true, supportedPromptLayouts: ["legacy", "stable-prefix-v1", "history-prefix-v1"] as const })),
});
server.listen(port, host, () => {
  process.stdout.write(`AgentLoop Runtime Host ${runtimeId} listening on http://${host}:${port}; discovered ${skillDirectorySync.discoveredSkills.length} Skill package(s) from ${skillDirectories.join(", ")}\n`);
  void sendHeartbeat();
  if (mcpIntegration.loadedServers.length > 0 || mcpIntegration.failedServers.length > 0) {
    process.stdout.write(`${runtimeLogLabel} MCP sources loaded ${mcpIntegration.loadedServers.length} server(s) and skipped ${mcpIntegration.failedServers.length} failed server(s)\n`);
    for (const failedServer of mcpIntegration.failedServers) {
      process.stderr.write(`${runtimeLogLabel} MCP server ${failedServer.key} failed: ${failedServer.message}\n`);
    }
  }
});
const heartbeatTimer = setInterval(() => { void sendHeartbeat(); }, heartbeatIntervalMs);
let reconciliationInFlight = false;
const reconciliationTimer = setInterval(() => {
  if (reconciliationInFlight) return;
  reconciliationInFlight = true;
  void reconcileOwnedRuns()
    .catch((error) => process.stderr.write(`Runtime interruption reconciliation failed: ${error instanceof Error ? error.message : String(error)}\n`))
    .finally(() => { reconciliationInFlight = false; });
}, heartbeatIntervalMs);

let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  clearInterval(heartbeatTimer);
  clearInterval(reconciliationTimer);
  server.close(() => {
    if (planTemplateObserver === undefined) {
      void runs.closeRunEvents().then(() => maintenance.close()).then(() => history.close()).then(() => runtimeState.close()).then(() => database.close());
      process.exitCode = 0;
      return;
    }
    void planTemplateObserver.close()
      .catch((error) => process.stderr.write(`PlanTemplate observer shutdown failed: ${String(error)}\n`))
      .finally(() => {
        void runs.closeRunEvents().then(() => maintenance.close()).then(() => history.close()).then(() => runtimeState.close()).then(() => database.close());
        process.exitCode = 0;
      });
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function integer(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) throw new Error("PORT must be a valid TCP port");
  return parsed;
}

function configuredAssessmentMode(value: string | undefined): "auto_approve" | "model" | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "auto_approve" || value === "model") return value;
  throw new TypeError("AGENTLOOP_STEP_ASSESSMENT_MODE must be auto_approve or model");
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new Error(`${name} must be configured`);
  return value;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 3_600_000) throw new Error("value must be a positive integer");
  return parsed;
}

function boundedPositiveInteger(value: string | undefined, fallback: number, maximum: number, name: string): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${name} must be a positive integer no greater than ${maximum}`);
  }
  return parsed;
}

function terminalLogColorOptions(): { readonly colorMode: string | undefined; readonly isTTY: boolean | undefined; readonly noColor: string | undefined } {
  return {
    colorMode: process.env.AGENTLOOP_LOG_COLOR,
    isTTY: process.stdout.isTTY,
    noColor: process.env.NO_COLOR,
  };
}

async function activeRunCount(): Promise<number> {
  return await dispatchStore.activeRunCount();
}

async function sendHeartbeat(): Promise<void> {
  try {
    const response = await fetch(new URL(`/v1/internal/runtimes/${encodeURIComponent(runtimeId)}/heartbeat`, `${routerUrl.replace(/\/$/, "")}/`), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${runtimeDispatchToken}` },
      body: JSON.stringify({
        status: "ready",
        activeRunCount: await activeRunCount(),
        queuedRunCount: 0,
        maxConcurrentRuns,
      }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    process.stderr.write(`Runtime Host ${runtimeId} heartbeat failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}
