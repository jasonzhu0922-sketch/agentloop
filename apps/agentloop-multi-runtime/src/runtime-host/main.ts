import { RouterIntegrations, loadHostIntegrationTools } from "./service/router-integrations.ts";
import { HostDispatchStore } from "./persistence/host-dispatch-store.ts";
import { loadRouterRunSettings, runtimeOptionsFromSettings } from "./service/router-run-settings.ts";
import { assertRunSettingsPlacement } from "../shared/run-settings-contracts.ts";
import { deploymentFingerprint, modelPolicyFingerprint } from "../platform/release-policy.ts";
import { executionScope, PlatformError } from "../platform/contracts.ts";
import { createAgentRuntime } from "../platform/runtime-factory.ts";
import {bindingKey,type AgentExecutionBinding} from "@zhujun/agentloop-agent";
import { NodeAdmission } from "./service/runtime-host-service.ts";
import { loadAgentInstance,readHostEntries,type HostEntry } from "../platform/deployment-config.ts";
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
const configPath = process.env.AGENT_HOST_CONFIG_PATH ? resolve(appRoot,process.env.AGENT_HOST_CONFIG_PATH) : undefined;

function startupCode(error:unknown) {
    const raw = (error as { code?: string })?.code ?? (error as Error)?.message;
    return typeof raw === "string" && raw.length <= 500 && /^(?:selected_agent_skill_unavailable|duplicate_agent_skill|duplicate_agent_tool|skill_[a-z_]+|mcp_operation_missing|runtime_package_hash_mismatch|managed_skill_[a-z_]+)(?::[A-Za-z0-9_.:-]+)*$/.test(raw) ? raw : "skill_runtime_start_failed";
}
if (process.env.SKILL_STARTUP_DIAGNOSTIC_PATH) {
  const { writeFileSync } = await import("node:fs");
  process.on("uncaughtExceptionMonitor", error => {
    const code = startupCode(error);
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

const runtimeDispatchToken = requiredEnv("RUNTIME_DISPATCH_TOKEN");
const routerUrl = process.env.ROUTER_URL ?? "http://127.0.0.1:8788";
async function registeredGeneral():Promise<HostEntry>{
  const response=await fetch(new URL("/v1/internal/builtin-deployment",routerUrl),{method:"POST",
    headers:{"content-type":"application/json",authorization:"Bearer "+runtimeDispatchToken},
    body:JSON.stringify({runtimeId}),redirect:"error",signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw Error("builtin_deployment_unregistered");
  const entry=await response.json() as HostEntry;
  const {builtinRelease}=await import("../platform/builtin-general.ts");
  const local=await builtinRelease();
  if(entry.deployment.runtimeId!==runtimeId || entry.deployment.agentId!==local.agentId ||
    entry.deployment.releaseId!==local.releaseId) throw Error("builtin_build_mismatch");
  const { discoverSkillDirectory } = await import("@zhujun/agentloop");
  const bundled = (await Promise.all(bundledSkillDirectories().map(dir=>discoverSkillDirectory(dir)))).flat();
  return {deployment:entry.deployment,release:local,moduleConfig:{kernelSkillNames:bundled.map(entry=>entry.inspection.name)}};
}
const entries=configPath?await readHostEntries(configPath,runtimeId):[await registeredGeneral()];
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
const customSkillDirectories: string[] = [];
for (const path of await loadSkillDirectoriesConfig({appRoot,configPath:skillDirectoriesConfigPath})) {
  try {
    if (!(await stat(path)).isDirectory()) throw Error("invalid_skill_directory");
    customSkillDirectories.push(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error;
    process.stderr.write(runtimeId+": custom Skill directory absent, excluded from executor roots: "+path+"\n");
  }
}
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


const ledger = new HostDispatchStore(runtimeState,runtimeId);
// Persist only the generation fence. Health and capacity remain live observations.
const generation=await runtimeState.transaction(async()=>{
  const scope="runtime-start-generation/v1",id=runtimeId;
  const [previous]=await runtimeState.records.find("runtime_observations",{scope,id});
  const value=Math.max(Date.now(),previous ? Number(previous.payload_json)+1:1);
  if(!Number.isSafeInteger(value)) throw Error("invalid_runtime_generation");
  await runtimeState.records.insert("runtime_observations",{scope,id,category:"startup",created_at:Date.now(),payload_json:String(value)},"replace");
  return value;
});
let sequence=0;
const node = new NodeAdmission(maxConcurrentRuns,ledger);
type Runtime = Awaited<ReturnType<typeof createAgentRuntime>>;
let shared: Pick<Runtime,"maintenance"|"history"|"archive">|undefined;
async function mount(entry:HostEntry) {
  const binding = { ...executionScope(entry.deployment), runtimeId,protocolVersion:2 as const };
  const platformRunSettings = await loadRouterRunSettings({ routerUrl, runtimeId, token: runtimeDispatchToken,
    binding, fingerprint:deploymentFingerprint(entry),
  });
  const agentHostConfig = await loadAgentInstance(configPath??appRoot,runtimeId,entry);
  if (!platformRunSettings) throw Error("managed_deployment_verification_unavailable");
  const deploymentAssessmentMode = configuredAssessmentMode(process.env.AGENTLOOP_STEP_ASSESSMENT_MODE);
  const { assessmentMode, promptLayout } = runtimeOptionsFromSettings(platformRunSettings, {
    ...(deploymentAssessmentMode === undefined ? {} : { assessmentMode: deploymentAssessmentMode }),
  });
  const activeRunSettings = { revision: platformRunSettings?.saved ? platformRunSettings.revision : 0,
    assessmentMode: assessmentMode ?? "advisory", promptLayout };
  assertPromptLayout(promptLayout);
  if (agentHostConfig.preparedSkills) {
    const { verifySkillRequirements } = await import("../platform/skills/skill-runtime-requirements.ts");
    await verifySkillRequirements(agentHostConfig.preparedSkills, agentHostConfig.moduleConfig?.python as string | undefined);
  }
  const centralModels = process.env.PLATFORM_MODEL_CATALOG_ENABLED === "1" ? new RouterModelCatalog({
    routerUrl, runtimeId, token: runtimeDispatchToken, state: runtimeState,
    binding,
  }) : undefined;

  const initialCentralProviders = await centralModels?.refresh();
  const policyFingerprint = centralModels ? undefined : modelPolicyFingerprint(JSON.parse(await readFile(providerConfigPath, "utf8")));
  if (!centralModels) {
    const scope = "platform-release-model-policy/v1", id = bindingKey(agentHostConfig.deployment);
    const prior = (await runtimeState.records.find("runtime_observations", { scope, id }))[0];
    if (prior && JSON.parse(prior.payload_json).fingerprint !== policyFingerprint) throw new Error("immutable_release_model_policy_changed");
    if (!prior) await runtimeState.records.insert("runtime_observations", { scope, id, category: "config", created_at: Date.now(), payload_json: JSON.stringify({ fingerprint: policyFingerprint }) });
  }
  let providers = initialCentralProviders ?? await LlmProviderRegistry.fromConfigFile(providerConfigPath);
  assertRunSettingsPlacement(activeRunSettings, initialCentralProviders
    ? (await centralModels!.configurationForValidation()) : JSON.parse(await readFile(providerConfigPath, "utf8")));
  let providerConfigMtimeMs = centralModels ? 0 : (await stat(providerConfigPath)).mtimeMs;
  // The Router owns registration/credentials; only the bound Host materializes MCP tools.
  const integrationLedger = new HostDispatchStore(runtimeState, runtimeId, agentHostConfig.deployment);
  const executionForRun = async (runId: string, actorUserId: string) =>
    actorUserId && await integrationLedger.ownerForRun(runId) === actorUserId ? integrationLedger.envelopeForRun(runId) : undefined;
  const integrationClient = new RouterIntegrations({ routerUrl, runtimeId, token: runtimeDispatchToken, executionForRun,
    binding });
  const hostIntegrations = await loadHostIntegrationTools({ client: integrationClient,
    webDisabled: process.env.WEB_SEARCH_DISABLED === "1", webOptions: webToolsOptionsFromEnvironment(process.env),
    warn: message => process.stderr.write(`${runtimeId}: ${message}\n`) });
  const mcpIntegration = hostIntegrations.mcp;
  try {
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
    platformTools: hostIntegrations.tools, assertCurrentIntegrations: hostIntegrations.assertCurrent, capabilityRevision:hostIntegrations.capabilityRevision,
    imageGeneration: agentHostConfig.deployment.capabilities.includes("image") ? centralModels?.imageGeneration(executionForRun) : undefined,
    node, shared, maintenanceReader: async id => (await forRun(id)).runs,
    maxConcurrentRuns: Math.min(maxConcurrentRuns,entry?.maxConcurrentRuns ?? maxConcurrentRuns), attachmentToken: runtimeDispatchToken, attachmentBaseUrl: routerUrl,
    ...(stateConfig.backend === "redis" && historyUrl ? { historyConfig: { url: historyUrl,
      timeoutMs: positiveInteger(process.env.RUNTIME_HISTORY_TIMEOUT_MS, 3000), connectionLimit: positiveInteger(process.env.RUNTIME_HISTORY_CONNECTION_LIMIT, 2),
      batchSize: positiveInteger(process.env.RUNTIME_HISTORY_BATCH_SIZE, 100), intervalMs: positiveInteger(process.env.RUNTIME_HISTORY_INTERVAL_MS, 1000),
      retryBaseMs: positiveInteger(process.env.RUNTIME_HISTORY_RETRY_BASE_MS, 1000), retryMaxMs: positiveInteger(process.env.RUNTIME_HISTORY_RETRY_MAX_MS, 60000) } } : {}),
    ...agentHostConfig, modelKeys: () => centralModels?.retainedModelKeys() ?? providers.modelKeys(), moduleAccess: async subject => {
      const response = await fetch(new URL("/v1/internal/module-access", routerUrl), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${runtimeDispatchToken}` },
        body: JSON.stringify({ runtimeId, binding, subject }), signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw await routerAuthorizationError(response, "module_access_denied"); return await response.json();
    }, authorize: async envelope => {
      const response = await fetch(new URL("/v1/internal/agent-authorization", routerUrl), { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${runtimeDispatchToken}` }, body: JSON.stringify(envelope), signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw await routerAuthorizationError(response, "agent_authorization_denied");
    },
  });
  const { runs, ledger: dispatchStore, host: runtimeHost, skillSync: skillDirectorySync } = runtime;
  const routerSkills = new RouterSkillCatalog({ routerUrl,
    binding: { ...executionScope(agentHostConfig.deployment), runtimeId, protocolVersion: 2 }, skills: runtime.skillCatalog, token: runtimeDispatchToken,
  });
  async function refreshProviderConfiguration(): Promise<LlmProviderRegistry> {
    if (centralModels) { providers = await centralModels.refresh(); assertRunSettingsPlacement(activeRunSettings, centralModels.configurationForValidation()); runs.setModelKeys(providers.modelKeys()); return providers; }
    const currentMtimeMs = (await stat(providerConfigPath)).mtimeMs;
    if (currentMtimeMs === providerConfigMtimeMs) return providers;
    if (modelPolicyFingerprint(JSON.parse(await readFile(providerConfigPath, "utf8"))) !== policyFingerprint) throw new Error("immutable_release_model_policy_changed");
    assertRunSettingsPlacement(activeRunSettings, JSON.parse(await readFile(providerConfigPath, "utf8")));
    const next = await LlmProviderRegistry.fromConfigFile(providerConfigPath);
    providers = next;
    providerConfigMtimeMs = currentMtimeMs;
    runs.setModelKeys(next.modelKeys());
    process.stdout.write(`${runtimeLogLabel} Reloaded ${next.modelKeys().length} model(s) from ${providerConfigPath}\n`);
    return providers;
  }

  shared ??= runtime;
  return { ...runtime, binding, limit:entry?.maxConcurrentRuns, activeRunSettings, routerSkills,
    mcpIntegration, skillDirectorySync, refresh:refreshProviderConfiguration,
    providers: async () => { await hostIntegrations.assertCurrent(); await refreshProviderConfiguration(); return centralModels ?? providers; },
    models: async () => (await refreshProviderConfiguration()).modelCatalog().map(({ key, displayName }) => ({ key, displayName, ...(centralModels ? { isDefault: key === centralModels.defaultModelKey() } : {}), supportsRuntimePromptLayout: true, supportedPromptLayouts: ["legacy", "stable-prefix-v1", "history-prefix-v1", "history-prefix-v2"] as const })),
  };
  } catch (error) {
    await mcpIntegration.close?.();
    throw error;
  }
}
const live = new Map<string, Awaited<ReturnType<typeof mount>>>();
function forBinding(value:unknown) {
  const instance = value && typeof value==="object" ? live.get(bindingKey(value as AgentExecutionBinding)) : undefined;
  if (!instance || !instance.binding) throw new PlatformError("deployment_binding_denied",403);
  return instance;
}
async function forRun(id:string): Promise<Awaited<ReturnType<typeof mount>>> {
  const receipt=await ledger.envelopeForRun(id);
  return forBinding(receipt?.binding);
}
for (const entry of entries) {
  try {
    const instance = await mount(entry);
    live.set(bindingKey(entry.deployment),instance);
  } catch (error) {
    if (entries.length===1) throw error;
    process.stderr.write(JSON.stringify({runtimeId,agentId:entry?.deployment.agentId,code:startupCode(error)})+"\n");
  }
}
const instances=[...live.values()];
const primary=instances[0];
if (!primary) throw new Error("no_ready_instances");
primary.history.worker?.start(); primary.maintenance.start();
const reconcileOwnedRuns = async () => {
  for (const instance of instances) await instance.runs.reconcileInterruptedRuns(await instance.ledger.ownedRunIds());
};
const server = createRuntimeHostHttpServer(primary.host,{
  instances: {forBinding,forRun}, dispatchToken:runtimeDispatchToken,
  integrationProbe:{runtimeId,binding:primary.binding}, capabilityCatalog:primary.capabilityCatalog,
  executorVerification:primary.executorVerification, providers:primary.providers,models:primary.models,
  refresh: async()=>{await primary.refresh()},
});
server.listen(port, host, () => {
  process.stdout.write("Runtime Host "+runtimeId+" listening with "+instances.length+" instance(s)\n");
  void sendHeartbeat();
});
const heartbeatTimer = setInterval(() => { void sendHeartbeat(closing ? "draining" : "ready"); }, heartbeatIntervalMs);
let reconciliationInFlight = false;
async function restoreMissingInstances() {
  for(const entry of entries) {
    const key=bindingKey(entry.deployment);
    if(closing || live.has(key)) continue;
    try {
      const instance=await mount(entry);
      if (closing) {
        instance.drain();
        await instance.close();
        await instance.mcpIntegration.close?.();
        continue;
      }
      live.set(key,instance);
      instances.push(instance);
    } catch { /* Keep reporting offline until actual module preparation succeeds. */ }
  }
}
const reconciliationTimer = setInterval(() => {
  if (reconciliationInFlight) return;
  reconciliationInFlight = true;
  void reconcileOwnedRuns().then(restoreMissingInstances)
    .catch((error) => process.stderr.write(`Runtime interruption reconciliation failed: ${error instanceof Error ? error.message : String(error)}\n`))
    .finally(() => { reconciliationInFlight = false; });
}, heartbeatIntervalMs);

let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  instances.forEach(instance=>instance.drain());
  void sendHeartbeat("draining");
  // Keep controls/HIL/SSE reachable while draining. Never silently retire paused or recoverable Runs.
  const drainTimer = setInterval(() => {
    void Promise.all(instances.map(i=>i.canRetire())).then(async results => {
      const ready=!reconciliationInFlight && results.every(Boolean);
      await sendHeartbeat("draining");
      if (!ready) return;
      clearInterval(drainTimer); clearInterval(heartbeatTimer); clearInterval(reconciliationTimer);
      server.close(() => {
        void Promise.all(instances.map(async i=>{await i.close();await i.mcpIntegration.close?.()})).then(()=>primary.maintenance.close()).then(()=>primary.history.close()).then(() => runtimeState.close()).then(() => database.close())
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

async function sendHeartbeat(status: "ready" | "draining" = "ready"): Promise<void> {
  try {
    const seq=++sequence;
    const activeIds=await ledger.activeRunIds();
    const activeAssignments=new Set<string>(), counts=new Map<string,number>();
    for(const id of activeIds) {
      const receipt=await ledger.envelopeForRun(id);
      if(!receipt?.binding) continue;
      const key=bindingKey(receipt.binding);
      counts.set(key,(counts.get(key)??0)+1);
      if (activeAssignments.size<1024) activeAssignments.add(receipt.assignmentId);
    }
    const snapshots=await Promise.all(entries.map(async ({deployment})=>{
      const binding={...executionScope(deployment),runtimeId,protocolVersion:2 as const};
      const instance=live.get(bindingKey(binding));
      if(instance) try {
        await instance.routerSkills?.synchronize();
        return {binding,status:instance.host.isDraining?"draining":"ready",activeRunCount:counts.get(bindingKey(binding))??0,
          maxConcurrentRuns:instance.limit,capabilities:deployment.capabilities};
      } catch {}
      return {binding,status:"offline",activeRunCount:0,code:"instance_unavailable"};
    }));
    const response = await fetch(new URL(`/v1/internal/runtimes/${encodeURIComponent(runtimeId)}/heartbeat`, `${routerUrl.replace(/\/$/, "")}/`), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${runtimeDispatchToken}` },
      body: JSON.stringify({
        status,
        instances:snapshots,generation,sequence:seq,
        activeRunCount: activeIds.length, activeAssignmentIds:[...activeAssignments],
        runSettings: primary.activeRunSettings,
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
