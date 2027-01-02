import { loadAgentServices } from "../../agents/runtime-services.ts";
import { RouterIntegrations } from "./service/router-integrations.ts";
import { HostDispatchStore } from "./persistence/host-dispatch-store.ts";
import { loadRouterRunSettings, runtimeOptionsFromSettings } from "./service/router-run-settings.ts";
import { assertRunSettingsPlacement } from "../shared/run-settings-contracts.ts";
import { modelPolicyFingerprint } from "../platform/release-policy.ts";
import { executionScope, PlatformError } from "../platform/contracts.ts";
import { createAgentRuntime } from "../platform/runtime-factory.ts";
import { loadAgentHostConfig } from "../platform/deployment-config.ts";
import { stat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertPromptLayout, colorizeTerminalLogLabel, colorizeTerminalLogLine, createStepExecutionStrategyProfile, DEFAULT_MAX_PLANNING_TURNS, DEFAULT_MAX_STEPS, LlmProviderRegistry, MAX_SUPPORTED_PLANNING_TURNS, MAX_SUPPORTED_STEP_TURNS, AppDatabase, openRuntimeState, type RuntimeStateConfig } from "@zhujun/agentloop";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import { loadPracticeProfileConfig, loadSkillDirectoriesConfig, loadStepExecutionStrategyProfileConfig, mergeSkillDirectories, webToolsOptionsFromEnvironment } from "../shared/config.ts";
import { createRuntimeHostHttpServer } from "./api/runtime-host-api.ts";
import {
  assertRequiredRuntimeCommands,
  assertRequiredRuntimeNodeModules,
  assertRequiredRuntimePythonModules,
  requiredRuntimeCommands,
  requiredRuntimeNodeModules,
  requiredRuntimePythonModules,
} from "./service/runtime-command-preflight.ts";
import { RouterSkillCatalog } from "./service/router-skill-catalog.ts";
import { RouterModelCatalog } from "./service/router-model-catalog.ts";

const appRoot = fileURLToPath(new URL("../..", import.meta.url));
const host = process.env.HOST ?? "127.0.0.1";
const port = integer(process.env.PORT, 8791);
const runtimeId = requiredEnv("RUNTIME_ID");
const agentHostConfig = process.env.AGENT_HOST_CONFIG_PATH ? await loadAgentHostConfig(resolve(appRoot, process.env.AGENT_HOST_CONFIG_PATH), runtimeId) : undefined;
if (process.env.SKILL_STARTUP_DIAGNOSTIC_PATH) {
  const { writeFileSync } = await import("node:fs");
  process.on("uncaughtExceptionMonitor", error => {
    const raw = (error as { code?: string }).code ?? error.message;
    const code = typeof raw === "string" && raw.length <= 500 && /^(?:skill_[a-z_]+|runtime_package_hash_mismatch|managed_skill_[a-z_]+)(?::[A-Za-z0-9_.:-]+)*$/.test(raw) ? raw : "skill_runtime_start_failed";
    try { writeFileSync(process.env.SKILL_STARTUP_DIAGNOSTIC_PATH!, JSON.stringify({ code }), { mode: 0o600 }); } catch {}
  });
}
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
const platformRunSettings = await loadRouterRunSettings({ routerUrl, runtimeId, token: runtimeDispatchToken,
  ...(agentHostConfig ? { binding: { ...executionScope(agentHostConfig.deployment), runtimeId, protocolVersion: 2 } } : {}),
});
if (!platformRunSettings) process.stderr.write(`${runtimeId}: Router does not support runtime settings; using deployment policy.\n`);
const deploymentAssessmentMode = configuredAssessmentMode(process.env.AGENTLOOP_STEP_ASSESSMENT_MODE);
const { assessmentMode, promptLayout } = runtimeOptionsFromSettings(platformRunSettings, {
  ...(deploymentAssessmentMode === undefined ? {} : { assessmentMode: deploymentAssessmentMode }),
});
const activeRunSettings = { revision: platformRunSettings?.saved ? platformRunSettings.revision : 0,
  assessmentMode: assessmentMode ?? "advisory", promptLayout };
assertPromptLayout(promptLayout);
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
if (agentHostConfig?.preparedSkills) {
  const { verifySkillRequirements } = await import("../platform/skills/skill-runtime-requirements.ts");
  await verifySkillRequirements(agentHostConfig.preparedSkills, agentHostConfig.moduleConfig?.python as string | undefined);
}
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

const backend = process.env.AGENTLOOP_RUNTIME_STATE_BACKEND ?? "redis";
if (backend !== "sqlite" && backend !== "redis") throw new TypeError("AGENTLOOP_RUNTIME_STATE_BACKEND must be sqlite or redis");
const stateConfig: RuntimeStateConfig = backend === "sqlite" ? { backend, filename: databasePath } : {
  backend, url: process.env.AGENTLOOP_RUNTIME_REDIS_URL ?? "redis://127.0.0.1:6379",
  namespace: process.env.AGENTLOOP_RUNTIME_REDIS_NAMESPACE ?? "agentloop-runtime-state",
};
// Host catalogue is local/control data. Router and business database settings remain independent.
const database = new AppDatabase(resolve(appRoot, process.env.RUNTIME_CATALOGUE_FILE ?? `./data/${runtimeId}/catalogue.db`));
const runtimeState = await openRuntimeState(stateConfig);

const centralModels = process.env.PLATFORM_MODEL_CATALOG_ENABLED === "1" ? new RouterModelCatalog({
  routerUrl, runtimeId, token: runtimeDispatchToken, state: runtimeState,
  ...(agentHostConfig ? { binding: { ...executionScope(agentHostConfig.deployment), runtimeId, protocolVersion: 2 } } : {}),
}) : undefined;

const initialCentralProviders = await centralModels?.refresh();
const policyFingerprint = centralModels ? undefined : modelPolicyFingerprint(JSON.parse(await readFile(providerConfigPath, "utf8")));
if (agentHostConfig && !centralModels) {
  const scope = "platform-release-model-policy/v1", id = agentHostConfig.release.releaseId;
  const prior = (await runtimeState.records.find("runtime_observations", { scope, id }))[0];
  if (prior && JSON.parse(prior.payload_json).fingerprint !== policyFingerprint) throw new Error("immutable_release_model_policy_changed");
  if (!prior) await runtimeState.records.insert("runtime_observations", { scope, id, category: "config", created_at: Date.now(), payload_json: JSON.stringify({ fingerprint: policyFingerprint }) });
}
let providers = initialCentralProviders ?? await LlmProviderRegistry.fromConfigFile(providerConfigPath);
assertRunSettingsPlacement(activeRunSettings, initialCentralProviders
  ? (await centralModels!.configurationForValidation()) : JSON.parse(await readFile(providerConfigPath, "utf8")));
let providerConfigMtimeMs = centralModels ? 0 : (await stat(providerConfigPath)).mtimeMs;
// The Router owns registration/credentials; only the bound Host materializes MCP tools.
const integrationLedger = new HostDispatchStore(runtimeState, runtimeId);
const executionForRun = async (runId: string, actorUserId: string) =>
  actorUserId && await integrationLedger.ownerForRun(runId) === actorUserId ? integrationLedger.envelopeForRun(runId) : undefined;
const integrationClient = new RouterIntegrations({ routerUrl, runtimeId, token: runtimeDispatchToken, executionForRun,
  ...(agentHostConfig ? { binding: { ...executionScope(agentHostConfig.deployment), runtimeId, protocolVersion: 2 } } : {}) });
const hostIntegrations = await loadAgentServices(agentHostConfig, { runtimeId, state: runtimeState, executionForRun, models: centralModels }, {
  client: integrationClient, mcpConfigPath: mcpServersConfigPath,
  webDisabled: process.env.WEB_SEARCH_DISABLED === "1", webOptions: webToolsOptionsFromEnvironment(process.env),
  warn: message => process.stderr.write(`${runtimeId}: ${message}\n`) });
const mcpIntegration = hostIntegrations.mcp;
for (const skill of agentHostConfig?.preparedSkills ?? []) for (const key of skill.declaration.requirements?.mcpServers ?? []) {
  if (!hostIntegrations.mcp.tools.some(tool => tool.source?.id === key)) throw new Error(`skill_mcp_missing:${skill.name}:${key}`);
}
const historyUrl = process.env.RUNTIME_HISTORY_DATABASE_URL ?? process.env.RUNTIME_HISTORY_TIDB_URL ?? process.env.RUNTIME_SUMMARY_TIDB_URL;
const runtime = await createAgentRuntime({ runtimeId, state: runtimeState, catalogue: database,
  namespace: stateConfig.backend === "redis" ? stateConfig.namespace : stateConfig.filename, workspaceRoot,
  archiveRoot: resolve(appRoot, process.env.RUNTIME_ARCHIVE_ROOT ?? "./data/runtime-archives"),
  skillOptions: { packageStoreRoot: skillPackageStoreRoot, skillDirectories },
  runOptions: {
    computerCommandEnvironment: {
      RUNTIME_PYTHON: process.env.RUNTIME_PYTHON ?? "python3",
      NODE_PATH: process.env.NODE_PATH ?? "",
    },
    stepCandidateControl: true,
    ...(assessmentMode === undefined ? {} : { assessmentMode }),
    promptLayout,
    requireExplicitModel: true,
    ...(process.env.AGENT_TIME_ZONE ? { timeZone: process.env.AGENT_TIME_ZONE } : {}),
    modelFactory: (onRetry, modelKey) => { if (!modelKey) throw new Error("model_required"); return centralModels ? centralModels.create(modelKey, onRetry) : providers.create(modelKey, onRetry); },
    maxPlanningTurns: planningMaxTurns, maxSteps: stepMaxTurns, modelKeys: providers.modelKeys(),
    stepExecutionStrategy, practiceProfileCatalog,
    runEventLogSink: line => process.stdout.write(`${runtimeLogLabel} ${colorizeTerminalLogLine(line, logColorOptions)}\n`),
  },
  executorRequirements: {
    pythonModules: requiredRuntimePythonModules(process.env.RUNTIME_REQUIRED_PYTHON_MODULES),
    nodeModules: requiredRuntimeNodeModules(process.env.RUNTIME_REQUIRED_NODE_MODULES),
    commands: requiredRuntimeCommands(process.env.RUNTIME_REQUIRED_COMMANDS),
  },
  platformTools: hostIntegrations.tools,
  maxConcurrentRuns, attachmentToken: agentHostConfig ? runtimeDispatchToken : routerAttachmentToken, attachmentBaseUrl: routerUrl,
  ...(stateConfig.backend === "redis" && historyUrl ? { historyConfig: { url: historyUrl,
    timeoutMs: positiveInteger(process.env.RUNTIME_HISTORY_TIMEOUT_MS, 3000), connectionLimit: positiveInteger(process.env.RUNTIME_HISTORY_CONNECTION_LIMIT, 2),
    batchSize: positiveInteger(process.env.RUNTIME_HISTORY_BATCH_SIZE, 100), intervalMs: positiveInteger(process.env.RUNTIME_HISTORY_INTERVAL_MS, 1000),
    retryBaseMs: positiveInteger(process.env.RUNTIME_HISTORY_RETRY_BASE_MS, 1000), retryMaxMs: positiveInteger(process.env.RUNTIME_HISTORY_RETRY_MAX_MS, 60000) } } : {}),
  ...(agentHostConfig ? { ...agentHostConfig, module: hostIntegrations.module, modelKeys: () => centralModels?.retainedModelKeys() ?? providers.modelKeys(), moduleAccess: async subject => {
    const response = await fetch(new URL("/v1/internal/module-access", routerUrl), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${runtimeDispatchToken}` },
      body: JSON.stringify({ runtimeId, subject }), signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw await routerAuthorizationError(response, "module_access_denied"); return await response.json();
  }, authorize: async envelope => {
    const response = await fetch(new URL("/v1/internal/agent-authorization", routerUrl), { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${runtimeDispatchToken}` }, body: JSON.stringify(envelope), signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw await routerAuthorizationError(response, "agent_authorization_denied");
  } } : {}),
});
const { runs, ledger: dispatchStore, host: runtimeHost, skillSync: skillDirectorySync } = runtime;
const routerSkills = agentHostConfig ? new RouterSkillCatalog({ routerUrl,
  binding: { ...executionScope(agentHostConfig.deployment), runtimeId, protocolVersion: 2 }, skills: runtime.skillCatalog, token: runtimeDispatchToken,
  warn: message => process.stderr.write(`${runtimeLogLabel} ${message}\n`),
}) : undefined;
async function refreshProviderConfiguration(): Promise<LlmProviderRegistry> {
  if (centralModels) { providers = await centralModels.refresh(); assertRunSettingsPlacement(activeRunSettings, centralModels.configurationForValidation()); runs.setModelKeys(providers.modelKeys()); return providers; }
  const currentMtimeMs = (await stat(providerConfigPath)).mtimeMs;
  if (currentMtimeMs === providerConfigMtimeMs) return providers;
  if (agentHostConfig && modelPolicyFingerprint(JSON.parse(await readFile(providerConfigPath, "utf8"))) !== policyFingerprint) throw new Error("immutable_release_model_policy_changed");
  assertRunSettingsPlacement(activeRunSettings, JSON.parse(await readFile(providerConfigPath, "utf8")));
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
const server = createRuntimeHostHttpServer(runtimeHost, {
  executorVerification: runtime.executorVerification,
  dispatchToken: runtimeDispatchToken,
  capabilityCatalog: runtime.capabilityCatalog,
  integrationProbe: { runtimeId, ...(agentHostConfig ? { binding: { ...executionScope(agentHostConfig.deployment), runtimeId, protocolVersion: 2 } } : {}) },
  refresh: async () => { await refreshProviderConfiguration(); },
  providers: async () => { await refreshProviderConfiguration(); return centralModels ?? providers; },
  models: async () => (await refreshProviderConfiguration()).modelCatalog().map(({ key, displayName }) => ({ key, displayName, ...(centralModels ? { isDefault: key === centralModels.defaultModelKey() } : {}), supportsRuntimePromptLayout: true, supportedPromptLayouts: ["legacy", "stable-prefix-v1", "history-prefix-v1", "history-prefix-v2"] as const })),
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
const heartbeatTimer = setInterval(() => { void sendHeartbeat(closing ? "draining" : "ready"); }, heartbeatIntervalMs);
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
  runtime.drain();
  void sendHeartbeat("draining");
  // Keep controls/HIL/SSE reachable while draining. Never silently retire paused or recoverable Runs.
  const drainTimer = setInterval(() => {
    void runtime.canRetire().then(async ready => {
      await sendHeartbeat("draining");
      if (!ready) return;
      clearInterval(drainTimer); clearInterval(heartbeatTimer); clearInterval(reconciliationTimer);
      server.close(() => {
        void runtime.close().then(() => mcpIntegration.close?.()).then(() => runtimeState.close()).then(() => database.close())
          .then(() => { process.exitCode = 0; }).catch(error => { process.stderr.write(`Runtime retained: ${String(error)}\n`); process.exitCode = 1; });
      });
    }).catch(error => process.stderr.write(`Runtime drain check failed: ${String(error)}\n`));
  }, 1000);

}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function integer(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) throw new Error("PORT must be a valid TCP port");
  return parsed;
}

function configuredAssessmentMode(value: string | undefined): "auto_approve" | "advisory" | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "auto_approve" || value === "advisory") return value;
  throw new TypeError("AGENTLOOP_STEP_ASSESSMENT_MODE must be auto_approve or advisory");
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

async function sendHeartbeat(status: "ready" | "draining" = "ready"): Promise<void> {
  try {
    await routerSkills?.synchronize();
    const response = await fetch(new URL(`/v1/internal/runtimes/${encodeURIComponent(runtimeId)}/heartbeat`, `${routerUrl.replace(/\/$/, "")}/`), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${runtimeDispatchToken}` },
      body: JSON.stringify({
        status,
        ...(agentHostConfig ? { binding: { ...executionScope(agentHostConfig.deployment), runtimeId, protocolVersion: 2 } } : {}),
        activeRunCount: await activeRunCount(),
        runSettings: activeRunSettings,
        queuedRunCount: 0,
        maxConcurrentRuns,
      }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    process.stderr.write(`Runtime Host ${runtimeId} heartbeat failed: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

async function routerAuthorizationError(response: Response, fallback: string): Promise<PlatformError> {
  const body = await response.json().catch(() => ({})) as {error?: unknown};
  const code = typeof body.error === "string" && /^[A-Za-z0-9_.:-]{1,250}$/.test(body.error) ? body.error : fallback;
  return new PlatformError(code, response.status);
}
