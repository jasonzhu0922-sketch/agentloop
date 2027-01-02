import { applyAgentKnowledge } from "@zhujun/agentloop-agent";
import {createHash} from "node:crypto";
import {generalAgentModule,executorSummary,bindAgentExecutor,assembleAgentInstance,selectMcpServers,bindAgentSkills,verifyAgentDependencies,bindingKey,assertAgentContributions} from "@zhujun/agentloop-agent";
import type { ResolvedAgentProfile } from "../configuration/agent-profile.ts";
import type {LocalDeployment} from "../contracts/host.ts";
import {assertLocalBinding,localAgentOwner,localOwnedRuns} from "./local-run-admission.ts";
import { createDefaultPlanner } from "@zhujun/agentloop-planner-default";
import { createDefaultResolver } from "@zhujun/agentloop-resolver-default";
import { OPEN_WORK_POLICY, openRuntimeState, RuntimeRecordMaintenance, RuntimeResultRepository, FileRuntimeArchiveStore, type RuntimeStateConfig } from "@zhujun/agentloop";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AppDatabase, AppError, LlmProviderRegistry, RunService, SkillService, createRuntimeCapabilitySnapshotFromSources, createWebTools, loadMcpToolsFromConfig, type LoadedMcpIntegration, type RuntimeCapabilitySnapshot, type WebToolsOptions } from "@zhujun/agentloop";
import { createLocalMemoryPlugin, MemorySettlementWorker, type MemorySettlementModel } from "@zhujun/agentloop-memory";
import { bundledSkillDirectories } from "@zhujun/agentloop-skills";
import { ConnectorRegistry, ConnectorRuntimeService, environmentConnectorRuntime, loadConnectorModules } from "../connectors/index.ts";
import type { LocalRuntimeHostOptions, LocalModelConfigurationPort, LocalConnectorConfigurationPort, LocalModelProviderPort, ResolvedLocalRuntimeConfiguration, LocalRuntimeControl, LocalRuntimeDefinition, LocalRuntimeMcpDiagnostic } from "../contracts/host.ts";
import { LocalRuntimeSupervisorError } from "../contracts/host.ts";
import { LocalDirectoryScopeStore } from "../persistence/directory-scope-store.ts";
import { LocalModelStreamCaptureStore } from "../persistence/model-stream-capture-store.ts";
import { LocalMemorySettlementReader } from "../memory/local-memory-settlement-reader.ts";
import { LocalMemoryFeedback } from "../memory/local-memory-feedback.ts";
import { LocalMemoryOutcomes } from "../memory/local-memory-outcomes.ts";
import { LocalRuntimeDatabaseRegistry } from "../memory/local-runtime-database-registry.ts";
import { initializeLocalRunAdmissions } from "./local-run-admission.ts";

interface McpStartupIntegration {
  readonly loadedServers: readonly { readonly key: string; readonly toolCount: number }[];
  readonly failedServers: readonly { readonly key: string; readonly message: string }[];
}

/** Configuration knowledge is local metadata, never a Run execution grant. */
function configuredMcpCapabilitySnapshot(
  configuration: ResolvedLocalRuntimeConfiguration,
  integration: LoadedMcpIntegration,
  webTools: ReturnType<typeof createWebTools>,
): RuntimeCapabilitySnapshot {
  const loaded = new Set(integration.loadedServers.map((server) => server.key));
  const failed = new Set(integration.failedServers.map((server) => server.key));
  return createRuntimeCapabilitySnapshotFromSources({
    scope: "runtime_configured",
    capturedAt: Date.now(),
    sources: [...configuration.mcpServers.map((server): Parameters<typeof createRuntimeCapabilitySnapshotFromSources>[0]["sources"][number] => ({
      label: server.displayName ?? "Configured MCP service",
      transport: server.transport,
      state: loaded.has(server.key)
        ? "loaded_for_runtime"
        : failed.has(server.key) ? "load_failed" : "configured_for_runtime",
      operations: loaded.has(server.key) ? integration.tools
        .filter((tool) => tool.source?.id === server.key)
        .map((tool) => ({
          label: tool.source?.toolName ?? tool.name,
          description: tool.description,
          capabilities: tool.capabilities ?? [],
        })) : (server.operationCapabilities ?? []).map(operation => ({ label: operation.toolName,
          description: "Configured operation; no successful discovery or execution authorization is implied.", capabilities: operation.capabilities })),
      identityValues: [server.key, ...(server.aliases ?? [])],
    })), {
      label: "Web search", transport: "http",
      state: webTools.length > 0 ? "loaded_for_runtime" : configuration.webSearchAvailability?.enabled ? "load_failed" : "configured_for_runtime",
      ...(webTools.length > 0 ? {} : { unavailableReason: configuration.webSearchAvailability?.unavailableReason ?? "web_search_disabled" }),
      operations: webTools.map(tool => ({ label: tool.name, description: tool.description, capabilities: tool.capabilities ?? [] })),
    }],
  });
}

export const RESTORED_RUN_ACTIVITY_WINDOW_MS = 10 * 60 * 1_000;

export function shouldRetainRestoredRunActivity(
  run: { readonly status: string; readonly createdAt: number },
  now = Date.now(),
): boolean {
  return run.status === "running" && now - run.createdAt <= RESTORED_RUN_ACTIVITY_WINDOW_MS;
}

export function localRuntimeMcpStartupLogLines(integration: McpStartupIntegration): readonly { readonly stream: "stdout" | "stderr"; readonly text: string }[] {
  return [
    ...integration.loadedServers.map((server) => ({
      stream: "stdout" as const,
      text: `Local Runtime MCP server ${server.key} loaded ${server.toolCount} tool(s)`,
    })),
    ...integration.failedServers.map((server) => ({
      stream: "stderr" as const,
      text: `Local Runtime MCP server ${server.key} failed: ${server.message}`,
    })),
  ];
}

export function redactMcpDiagnostic(message: string, secretValues: readonly string[], urls: readonly string[] = []): string {
  const variants = new Set<string>();
  for (const value of secretValues) {
    if (value.length === 0) continue;
    variants.add(value);
    variants.add(encodeURIComponent(value));
    variants.add(new URLSearchParams({ value }).toString().slice("value=".length));
  }
  for (const url of urls) if (url.length > 0) variants.add(url);
  return [...variants]
    .sort((left, right) => right.length - left.length)
    .reduce((result, value) => result.replaceAll(value, "[redacted]"), message)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .slice(0, 500);
}

function localSettlementModel(
  modelKey: string,
  resolveProvider: () => LocalModelProviderPort | undefined,
  maxOutputTokens = 6_000,
): MemorySettlementModel {
  if (!modelKey.startsWith("local:") || modelKey.length <= "local:".length) {
    throw new LocalRuntimeSupervisorError(400, "memory_settlement_model_must_be_local");
  }
  return {
    modelKey,
    get completeTimeoutMs() {
      return resolveProvider()?.create(modelKey.slice("local:".length)).completeTimeoutMs;
    },
    complete: async ({ runId, systemPrompt, input, signal }) => {
      const provider = resolveProvider();
      if (provider === undefined) throw new LocalRuntimeSupervisorError(409, "memory_settlement_model_unavailable");
      const model = provider.create(modelKey.slice("local:".length));
      const response = await model.complete({
        runId,
        phase: "compaction",
        systemPrompt,
        messages: [{ role: "user", content: JSON.stringify(input) }],
        tools: [],
        maxOutputTokens,
      }, signal);
      return { content: response.content, usage: response.usage };
    },
  };
}

/** Host configuration only; execution repositories use one backend-neutral contract. */
export function localRuntimeStateConfig(definition: LocalRuntimeDefinition, filename: string,
  environment: Readonly<Record<string, string | undefined>>): RuntimeStateConfig {
  const backend = environment.AGENTLOOP_RUNTIME_STATE_BACKEND ?? "sqlite";
  if (backend === "sqlite") return { backend, filename };
  if (backend !== "redis") throw new TypeError("AGENTLOOP_RUNTIME_STATE_BACKEND must be sqlite or redis");
  const url = environment.AGENTLOOP_RUNTIME_REDIS_URL;
  const namespace = environment.AGENTLOOP_RUNTIME_REDIS_NAMESPACE;
  if (!url || !namespace) throw new TypeError("Local Redis requires AGENTLOOP_RUNTIME_REDIS_URL and AGENTLOOP_RUNTIME_REDIS_NAMESPACE");
  return { backend, url, namespace: `${namespace}:local:${definition.storageKey}` };
}

/** Creates the isolated kernel, storage and skill catalog for one device Runtime. */
export class LocalRuntimeFactory {
  private readonly input: LocalRuntimeHostOptions;
  private readonly modelConfigurations?: LocalModelConfigurationPort;
  private readonly connectorConfigurations?: LocalConnectorConfigurationPort;
  private readonly databases: LocalRuntimeDatabaseRegistry;

  constructor(input: LocalRuntimeHostOptions, modelConfigurations?: LocalModelConfigurationPort, connectorConfigurations?: LocalConnectorConfigurationPort) {
    this.input = input;
    this.modelConfigurations = modelConfigurations;
    this.connectorConfigurations = connectorConfigurations;
    this.databases = input.databases ?? new LocalRuntimeDatabaseRegistry();
  }

  async create(
    definition: LocalRuntimeDefinition,
    configuration: ResolvedLocalRuntimeConfiguration,
    sharedStorageRoot: string,
    uploadStorageRoot: string,
    webToolsOptions: WebToolsOptions | undefined = this.input.webToolsOptions,
    commandConfiguration?: { readonly environment: Readonly<Record<string, string>>; readonly readOnlyRoots: readonly string[] },
  ): Promise<LocalRuntimeControl> {
    const environment = this.input.environment ?? process.env;
    const integrationEnvironment = {
      ...(this.input.integrationEnvironment ?? {}),
      ...configuration.integrationEnvironment,
    };
    const assessmentMode = configuredAssessmentMode(integrationEnvironment.AGENTLOOP_STEP_ASSESSMENT_MODE);
    const activeWebSearch = integrationEnvironment.WEB_SEARCH_DISABLED === "1" ? undefined : configuration.webSearch ?? webToolsOptions;
    const webTools = activeWebSearch === undefined ? [] : createWebTools(activeWebSearch);
    const runtimeRoot = this.runtimeRootFor(definition) ?? dirname(this.input.databasePath);
    const databasePath = definition.isDefault ? this.input.databasePath : join(runtimeRoot, "agentloop.db");
    const sourceStorageRoot = this.runtimeUploadRootFor(definition, uploadStorageRoot);
    await mkdir(dirname(databasePath), { recursive: true });
    await mkdir(sharedStorageRoot, { recursive: true });
    await mkdir(this.input.skillPackageStoreRoot, { recursive: true });
    const database = new AppDatabase(databasePath);
    const stateConfig = this.input.stateConfig?.(definition) ?? localRuntimeStateConfig(definition, databasePath, environment);
    let runtimeState;
    try { runtimeState = await openRuntimeState(stateConfig, stateConfig.backend === "sqlite" ? { sqlite: database } : undefined); }
    catch (error) { await database.close(); throw error; }
    const artifactArchiveStore = new FileRuntimeArchiveStore(join(runtimeRoot, "runtime-state-archive"));
    const maintenance = new RuntimeRecordMaintenance({ state: runtimeState, namespace: stateConfig.backend === "redis" ? stateConfig.namespace : databasePath,
      archive: artifactArchiveStore });
    maintenance.start();
    const executionRuntimeId = `local:${definition.id}`;
    this.databases.register(definition.id, runtimeState);
    // Memory is an explicitly opted-in Local Agent feature. When disabled we
    // do not even create the SQLite file, plugin, settlement worker, or timer.
    const memoryEnabled = configuration.memory?.enabled === true;
    let memoryDatabase: AppDatabase | undefined;
    let memory: Awaited<ReturnType<typeof createLocalMemoryPlugin>> | undefined;
    let memoryTenantId: string | undefined;
    let settlementWorker: MemorySettlementWorker | undefined;
    let memoryFeedback: LocalMemoryFeedback | undefined;
    let memoryOutcomes: LocalMemoryOutcomes | undefined;
    let hostContribution: import("../contracts/host.ts").LocalRuntimeToolContribution | undefined;
    let settlementTimer: NodeJS.Timeout | undefined;
    const instances = new Map<string, LocalRuntimeControl & { catalog: SkillService; close(): Promise<void> }>();
    const primary = () => instances.get("general-agent")!;
    const closeAgents = async () => {
      for (const instance of [...instances.values()].reverse()) await instance.close();
      instances.clear();
    };
    let planningRecoveryTimer: NodeJS.Timeout | undefined;
    try {
      if (memoryEnabled) {
        const settlementKey = configuration.memory?.settlementModelKey;
        if (!settlementKey) throw new LocalRuntimeSupervisorError(400, "memory_settlement_model_required");
        if (!settlementKey.startsWith("local:") || settlementKey.length <= "local:".length) {
          throw new LocalRuntimeSupervisorError(400, "memory_settlement_model_must_be_local");
        }
        // Memory is device-local and shared by all Local Runtime instances. Run
        // evidence remains in each Runtime database; only the Memory SQLite file
        // is shared, so Runtime lifecycle cannot fork user preferences.
        const installationId = await this.input.identity?.installationId();
        if (!installationId) throw new LocalRuntimeSupervisorError(409, "local_runtime_identity_required");
        memoryDatabase = new AppDatabase(join(dirname(this.input.databasePath), "memory.db"));
        // A device is the local tenant boundary. Cloud tenant/user identity never
        // enters the Memory store or crosses the model proxy.
        memoryTenantId = `local-device:${installationId}`;
        memory = await createLocalMemoryPlugin({
          database: memoryDatabase,
          recallModel: localSettlementModel(settlementKey, () => currentModels().provider, 1_500),
          resolveRunScope: async (runId) => {
            const row = (await runtimeState.records.find("runs", { id: runId }))[0];
            if (row === undefined) return undefined;
            return {
              tenantId: memoryTenantId!,
              ownerUserId: row.owner_user_id,
              runId,
              ...(row.conversation_id === null ? {} : { conversationId: row.conversation_id }),
              ...(row.parent_run_id === null ? {} : { parentRunId: row.parent_run_id }),
            };
          },
        });
      }
      await database.exec(`
        CREATE TABLE IF NOT EXISTS local_runtime_dispatches (
          dispatch_key TEXT PRIMARY KEY, assignment_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
          remote_run_id TEXT NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS local_runtime_dispatches_run_idx ON local_runtime_dispatches(remote_run_id);
      `);
      await initializeLocalRunAdmissions(database);
      const scopes = new LocalDirectoryScopeStore(database);
      await scopes.ready();
      const streamCaptures = new LocalModelStreamCaptureStore(join(runtimeRoot, "diagnostics", "model-streams"));
      let localModelConfiguration = this.modelConfigurations?.current() ?? configuration.modelConfiguration;
      const modelEnvironment = { ...integrationEnvironment, ...(localModelConfiguration?.environment ?? {}) };
      // Empty catalogs are editable configuration states. Model admission below
      // rejects unavailable selections while Runtime management remains usable.
      const legacyProvider = this.input.models !== undefined || localModelConfiguration?.configured === true || this.input.providerConfigPath === undefined ? undefined
        : await LlmProviderRegistry.fromConfigFile(this.input.providerConfigPath, modelEnvironment, { streamRawCaptureWriter: streamCaptures.capture });
      let provider: LocalModelProviderPort | undefined = this.input.models ?? (localModelConfiguration?.configured === true
        ? localModelConfiguration.registryConfig === undefined ? undefined : LlmProviderRegistry.fromConfigObject(localModelConfiguration.registryConfig, modelEnvironment, { streamRawCaptureWriter: streamCaptures.capture })
        : legacyProvider);
      const currentModels = () => {
        const latest = this.modelConfigurations?.current() ?? configuration.modelConfiguration;
        if (this.input.models === undefined && latest !== localModelConfiguration) {
          const updated = latest?.configured !== true ? legacyProvider : latest.registryConfig === undefined ? undefined : LlmProviderRegistry.fromConfigObject(
            latest.registryConfig, { ...integrationEnvironment, ...latest.environment }, { streamRawCaptureWriter: streamCaptures.capture },
          );
          provider = updated;
          localModelConfiguration = latest;
        }
        return { provider, configuration: localModelConfiguration };
      };
      const assertModelAvailable = (key: string) => {
        const latest = currentModels();
        if (key.startsWith("local:") && latest.provider?.modelKeys().includes(key.slice("local:".length))) return;
        if (key.startsWith("cloud:") && key.length > "cloud:".length) {
          if (latest.configuration?.reuseCloudModels !== true) throw new AppError("MODEL_ERROR", "cloud_model_reuse_disabled", 409);
          if (this.input.cloudModelFactory === undefined) throw new AppError("MODEL_ERROR", "cloud_model_unavailable", 409);
          return;
        }
        throw new AppError("MODEL_ERROR", "local_model_unavailable", 409);
      };
      if (memory !== undefined && memoryTenantId !== undefined) {
        memoryOutcomes = new LocalMemoryOutcomes({ store: memory.store, tenantId: memoryTenantId, sources: () => this.databases.entries() });
        memoryFeedback = new LocalMemoryFeedback({ store: memory.store, tenantId: memoryTenantId, sources: () => this.databases.entries() });
        const settlementModel = configuration.memory?.settlementModelKey === undefined
          ? undefined
          : localSettlementModel(
            configuration.memory.settlementModelKey,
            () => currentModels().provider,
          );
        settlementWorker = new MemorySettlementWorker({
          store: memory.store,
          reader: new LocalMemorySettlementReader(() => this.databases.list(), memoryTenantId),
          consolidate: true,
          requireSettlementModel: true,
          experienceBatchSize: 10,
          ...(settlementModel === undefined ? {} : { settlementModel }),
        });
      }
      if (this.input.createToolContribution) {
        const results = new RuntimeResultRepository(runtimeState);
        hostContribution = await this.input.createToolContribution(definition, {
          readAuthorized: scope => results.readAuthorized(scope),
        });
      }
      const live = hostContribution?.prepare ? hostContribution : undefined;
      const packaged = environment.AGENTLOOP_BUNDLED_SKILL_DIRECTORIES?.split(",").map((path) => path.trim()).filter(Boolean);
      const kernelRoots=await Promise.all((packaged?.length ? packaged : bundledSkillDirectories()).map(root=>realpath(root).catch(()=>resolve(root))));
      const policy = await this.input.loadExecutionPolicy?.();
      const connectorConfiguration = this.connectorConfigurations === undefined
        ? undefined
        : await this.connectorConfigurations.resolve(definition.id);
      const connectorRegistry = new ConnectorRegistry();
      for (const connectorModule of await loadConnectorModules({
        baseDirectory: this.input.extensionBaseDirectory,
        registrations: connectorConfiguration?.modules ?? [],
      })) {
        connectorRegistry.register(connectorModule);
      }
      const connectorRuntimeService = new ConnectorRuntimeService(
        connectorRegistry,
        connectorConfiguration?.runtime ?? environmentConnectorRuntime([], {}),
      );
      const secretValues = Object.values(configuration.integrationEnvironment).filter((value): value is string => !!value);
      const activeConnections = connectorConfiguration?.connections.filter(c=>c.status==="active").map(c=>c.id) ?? [];
      const activeRunIds=new Set<string>();
      const deployments: LocalDeployment[] = [
        {module:generalAgentModule, releaseId:"builtin-v1", enabled:()=>true, configurable:true},
        ...this.input.agents?.(definition) ?? [],
      ];
      const personalDeployment = (p: ResolvedAgentProfile): LocalDeployment => ({
        module:{ ...generalAgentModule, manifest:{...generalAgentModule.manifest,agentId:p.agentId,displayName:p.displayName,description:p.description} },
        releaseId:"personal-v1",enabled:()=>true,configurable:true,
      });
      const assemble = async (deployment: LocalDeployment, profile: ResolvedAgentProfile | undefined, disposers: (()=>Promise<void>)[]) => {
        const {module}=deployment, agentId=module.manifest.agentId, extra=module!==generalAgentModule;
        const binding={agentId,releaseId:deployment.releaseId,runtimeId:executionRuntimeId,storageDomainId:definition.storageKey,protocolVersion:2 as const};
        bindingKey(binding);
        const selectedSkills = profile?.skills ?? configuration;
        let personalDependencies: (()=>Map<string,string>) | undefined;
        const skills = extra ? primary().catalog : new SkillService(database, {
          selectVisibleSkills: ({skills}) => {
            const missing=personalDependencies?.();
            return skills.filter(skill=>!missing?.has(skill.name));
          },
          packageStoreRoot: this.input.skillPackageStoreRoot,
          skillDirectories: kernelRoots,
          skillPackageRoots: [...selectedSkills.customSkillDirectories, ...(live ? [] : hostContribution?.skillPackageRoots ?? [])],
          ...(live ? { liveSkillPackageRoots: async () => {
            await live.prepare!();
            return live.skillPackageRoots ?? [];
          } } : {}),
          skillPackageDeclarations: selectedSkills.skillPackageDeclarations,
        });
        if (!extra && !this.input.agentAccess) await skills.refreshSkillDirectory();
        if (!extra) for (const diagnostic of [...(selectedSkills.skillDiagnostics ?? []), ...skills.loadDiagnostics()]) {
          // Operational log: avoid reflecting package-controlled messages or
          // paths into the terminal; full diagnostics stay in the account API.
          this.input.runEventLogSink?.(definition, `Local Runtime Skill excluded (${diagnostic.stage}: ${diagnostic.code})`);
        }
        const services=deployment.serviceConnectionIds??[];
        const {executor:boundExecutor,verification}=await bindAgentExecutor({
          preparedSkills:deployment.context?.preparedSkills,
          id:executionRuntimeId,workspaceRoot:sharedStorageRoot,moduleRoot:deployment.moduleRoot,
          environment:commandConfiguration?.environment ?? this.input.computerCommandEnvironment,
          readOnlyRoots:commandConfiguration?.readOnlyRoots,sandbox:this.input.computerCommandSandbox,
          python:deployment.python,moduleRequirements:module.requirements,
          commands:this.input.executorRequirements?.commands,pythonModules:this.input.executorRequirements?.pythonModules,
          nodeModules:[...(this.input.executorRequirements?.nodeModules??[]),...(deployment.nodeModules??[])],
        });
        const prepared=deployment.context?.preparedSkills;
        // Existing personal selections belong solely to the account's original deployment.
        const personal = !extra && !this.input.agentAccess;
        const readAccess = () => this.input.agentAccess ? this.input.agentAccess(definition,binding) : {
          revision:profile?.revision ?? 0,
          mcpBindings:(profile ? profile.mcpKeys : personal ? configuration.mcpServers.map(s=>s.key) : [])
            .map(key=>({key,toolAllowlist:"*" as const})),
          connectorConnectionIds:profile?.connectorConnectionIds ?? (personal ? activeConnections : []), skillNames:undefined,
        };
        const access=structuredClone(readAccess());
        if (!Number.isSafeInteger(access.revision) || access.revision<0) throw Error("invalid_local_agent_revision");
        const accessKey=JSON.stringify(access);
        let stale=false;
        disposers.push(async () => { stale = true; });
        const assertCurrentAccess=()=>{
          if (stale || !deployment.enabled() || accessKey!==JSON.stringify(readAccess())) {
            stale=true;
            throw new AppError("FORBIDDEN","local_agent_access_changed",403);
          }
        };
        const connectorConnectionIds=activeConnections.filter(id=>access.connectorConnectionIds?.includes(id));
        const mcpServers=selectMcpServers(configuration.mcpServers,access.mcpBindings ?? []);
        const servers = mcpServers.map(server=>({
            key:server.key, timeoutMs:server.timeoutMs, operationCapabilities:server.operationCapabilities,
            secure:new URL(server.url).protocol==="https:" && !server.headers,
            stamp:createHash("sha256").update(JSON.stringify([bindingKey(binding),access.revision,
              configuration.mcpRevisions?.[server.key],server.key,server.url,server.toolAllowlist,server.toolBlocklist])).digest("hex"),
        }));
        const adapter = deployment.prepareMcp?.({
          module, state:runtimeState, runtimeId:executionRuntimeId, servers,
          async authorize(runId,actor,key,stamp) {
            assertCurrentAccess();
            if(!servers.some(s=>s.key===key && s.stamp===stamp)) throw new AppError("FORBIDDEN","local_agent_access_changed",403);
            return assertLocalBinding(runtimeState,binding,runId,actor);
          },
        });
        const loaded=await loadMcpToolsFromConfig({servers:mcpServers},{
          discoveryTimeoutMs: 10_000,
          environment:integrationEnvironment, resolveExecutionHeaders:async(server,context)=>{
            assertCurrentAccess();
            return adapter?.headers(server.key,context) ?? {};
          },
        });
        disposers.push(async()=>{await loaded.close?.()});
        const managed = adapter?.bind(loaded.tools);
        const mcpIntegration = managed ? {...loaded,tools:managed.tools} : loaded;
        const preparedContribution = await (managed?.module ?? module).prepare(deployment.context??{});
        const contribution = profile && (profile.description || profile.knowledge || agentId.startsWith("personal-"))
          ? applyAgentKnowledge(preparedContribution,profile) : preparedContribution;
        if(contribution.close) disposers.push(()=>contribution.close!());
        assertAgentContributions(contribution,agentId);
        if (services.length && (!contribution.runToolProvider || services.some(id=>!id || connectorConfiguration?.connections.some(connection=>connection.id===id))))
          throw new Error("local_service_connection_conflict");
        let skillSelection=contribution.skillSelection;
        if (extra && profile) {
          const standard = agentId.startsWith("personal-") ? skills.discovered()
            .filter(s=>kernelRoots.includes(dirname(s.sourceDirectory))).map(s=>({name:s.name,origin:"kernel" as const}))
            : skillSelection ?? [];
          skillSelection = [...standard,...profile.skillNames.map(name=>({name,origin:"host" as const}))];
        }
        // An explicit personal selection must resolve to one installed origin.
        if (!extra && !prepared && access.skillNames?.length) {
          await skills.refreshSkillDirectory();
          const catalog=skills.discovered();
          skillSelection = access.skillNames.map(name=>{
            const item=catalog.find(s=>s.name===name);
            if (!item) throw Error("local_skill_missing_or_ambiguous:"+name);
            return {name,origin:kernelRoots.includes(dirname(item.sourceDirectory))?"kernel" as const:"host" as const};
          });
        }
        const bound=personal ? [] : await bindAgentSkills({prepared,contribution:{...contribution,skillSelection},kernelDirectories:kernelRoots,
          host:{skillDirectories:kernelRoots,skillPackageRoots:profile?.skills.customSkillDirectories ?? configuration.customSkillDirectories,
            skillPackageDeclarations:profile?.skills.skillPackageDeclarations ?? configuration.skillPackageDeclarations}});
        let unavailable=new Map<string,string>();
        const instanceSkills=personal ? skills : new SkillService(database,{
          packageStoreRoot:this.input.skillPackageStoreRoot,packageBindings:bound,
          skillPackageDeclarations:bound.flatMap(b=>b.declaration ? [{...b,declaration:b.declaration}] : []),
          selectVisibleSkills:({skills})=>{
            assertCurrentAccess();
            return skills.filter(skill=>!unavailable.has(skill.name) && (!access.skillNames || access.skillNames.includes(skill.name)));
          },
        });
        if(!personal) await instanceSkills.syncSkillDirectories();
        const skillInvocationBindings=bound.flatMap(s=>s.invocationMode ? [{skillId:"discovered:"+s.name,packageHash:s.packageHash,mode:s.invocationMode}] : []);
        const {runs}=assembleAgentInstance(module,contribution,{ decisions: { resolver: createDefaultResolver(), planner: createDefaultPlanner(), workPolicy: OPEN_WORK_POLICY },
        executionLimits: this.input.executionLimits,
        runtimeExecutor: boundExecutor,
        artifactArchiveStore,
        ...(assessmentMode === undefined ? {} : { assessmentMode }),
        executionRuntimeId,
        skillLoadDiagnostics: personal ? selectedSkills.skillDiagnostics : profile?.skills.skillDiagnostics,
        requireExplicitModel: true,
        database: runtimeState, skills:instanceSkills, ...(extra || memory === undefined ? {} : { memory }), modelFactory: (onRetry, modelKey) => {
          const { provider, configuration: modelConfiguration } = currentModels();
          if (modelKey === undefined || modelKey.length === 0) throw new AppError("MODEL_ERROR", "model_required", 400);
          if (typeof modelKey === "string" && modelKey.startsWith("cloud:")) {
            if (modelConfiguration?.reuseCloudModels !== true) throw new AppError("MODEL_ERROR", "cloud_model_reuse_disabled", 409);
            if (modelKey.length === "cloud:".length) throw new AppError("MODEL_ERROR", "model_key_invalid", 400);
            if (this.input.cloudModelFactory === undefined) throw new AppError("MODEL_ERROR", "cloud_model_unavailable", 409);
            return this.input.cloudModelFactory(onRetry, modelKey.slice("cloud:".length));
          }
          if (typeof modelKey === "string" && modelKey.startsWith("local:")) {
            if (provider === undefined) throw new AppError("MODEL_ERROR", "local_model_unavailable", 409);
            return provider.create(modelKey.slice("local:".length), onRetry);
          }
          throw new AppError("MODEL_ERROR", "model_source_required: choose a model from the Local Runtime catalog", 400);
        },
        ...(this.input.planningMaxTurns === undefined ? {} : { maxPlanningTurns: this.input.planningMaxTurns }),
        ...(this.input.stepMaxTurns === undefined ? {} : { maxSteps: this.input.stepMaxTurns }),
        workspaceRoot: sharedStorageRoot, sourceStorageRoot,
        ownerScopedWorkspace: true,
        stepExecutionStrategy: policy?.stepExecutionStrategy,
        practiceProfileCatalog: policy?.practiceProfileCatalog,
        runToolProvider: {resolve:async input=>{
          assertCurrentAccess();
          if(input.connectionIds.some(id=>!connectorConnectionIds.includes(id))) throw new AppError("FORBIDDEN","connector_scope_not_granted",403);
          // History uses an agent-specific actor. Only translate to an account after
          // checking that the selected connections belong to that exact actor.
          if (extra && input.connectionIds.length) {
            const owners = input.connectionIds.map(id=>connectorConfiguration?.connections.find(c=>c.id===id)?.ownerId);
            const principal = owners[0];
            if (!principal || owners.some(owner=>owner!==principal) || localAgentOwner(principal,binding)!==input.actorUserId)
              throw new AppError("FORBIDDEN","connector_scope_not_granted",403);
            return connectorRuntimeService.resolve({...input,actorUserId:principal});
          }
          return connectorRuntimeService.resolve(input);
        }},
        skillInvocationBindings,
        decisionHost: {
          capabilityRevision:profile || this.input.agentAccess || mcpServers.length ? createHash("sha256").update(JSON.stringify([
            bindingKey(binding), access, profile?.revision, mcpServers.map(server=>[server.key,configuration.mcpRevisions?.[server.key],server.url,server.toolAllowlist,server.toolBlocklist])
          ])).digest("hex") : undefined,
          authorize: async (runId,reviewed) => {
          assertCurrentAccess();
          if(!reviewed.length) return;
          const row=(await runtimeState.records.find("runs",{id:runId}))[0];
          if(!row) throw new AppError("FORBIDDEN","local_run_missing",403);
          const current=await instanceSkills.resolveForConversation(row.owner_user_id);
          if(reviewed.some(r=>!current.some(s=>s.id===r.id && s.contentHash===r.contentHash && s.package?.packageHash===r.packageHash)))
            throw new AppError("FORBIDDEN","local_skill_changed",403);
        }},
        toolExecutionPlugins:[{id:"local.agent.access",version:"1",evaluate:async call=>{
          try { assertCurrentAccess(); } catch { return {decision:"deny",code:"AGENT_REVOKED",reason:"Agent access revoked"}; }
          const roots=call.context.grant.skillExecutionRoots;
          if (roots.length) {
            const current=await instanceSkills.resolveForConversation(call.context.grant.actorUserId);
            const active=current.filter(s=>roots.some(r=>r.skillId===s.id && r.path===s.package?.root && (!r.packageHash || r.packageHash===s.package?.packageHash)));
            if (active.length!==roots.length) return {decision:"deny",code:"AGENT_SKILL_REVOKED",reason:"Skill scope changed"};
            await instanceSkills.assertIntegrity(active);
          }
          return contribution.authorizeTool && call.tool.name!=="computer_run_command" ? contribution.authorizeTool(call) : {decision:"allow"};
        }}],
        runtimeCapabilitySnapshotProvider: async () => [configuredMcpCapabilitySnapshot({...configuration,mcpServers}, mcpIntegration, webTools), ...(personal ? await hostContribution?.capabilitySnapshots?.() ?? [] : [])],
        tools: [
          ...webTools,
          ...mcpIntegration.tools,
          ...(live || !personal ? [] : hostContribution?.tools ?? []),
        ],
        ...(personal && live ? { liveTools: () => live.tools } : {}),
        ...(this.input.runEventLogSink === undefined ? {} : { runEventLogSink: (line) => this.input.runEventLogSink!(definition, line) }),
      }, {ownsConnection:services.length ? id=>services.includes(id):undefined});
        disposers.push(()=>runs.closeRunEvents());
        const catalog=runs.configuredToolCatalog();
        if (personal) personalDependencies=()=>verifyAgentDependencies(module,skills.discoveredDeclarations(),mcpIntegration.tools,catalog);
        unavailable=personalDependencies && personal ? personalDependencies() : verifyAgentDependencies(module,bound,mcpIntegration.tools,catalog);
        if (prepared && unavailable.size) throw Error([...unavailable.values()][0]);
        assertCurrentAccess();
        await contribution.startup?.();
        const mcpDiagnostics: LocalRuntimeMcpDiagnostic[] = loaded.failedServers.map(server => {
          const configured = mcpServers.find(candidate => candidate.key === server.key);
          return { key: server.key, displayName: configured?.displayName,
            message: redactMcpDiagnostic(server.message, secretValues, [configured?.url ?? ""]) };
        });
        for (const line of localRuntimeMcpStartupLogLines({ loadedServers: loaded.loadedServers, failedServers: mcpDiagnostics })) {
          (line.stream === "stdout" ? process.stdout : process.stderr).write(line.text + "\n");
        }
        return { ...definition,database,runtimeState,executionRuntimeId,executorVerification:verification,scopes,runs,binding,deployment,profile,activeRunIds,
          connectorConnectionIds,assertCurrentAccess, catalog: instanceSkills, mcpDiagnostics,
          get skillDiagnostics() { return [...(profile?.skills.skillDiagnostics ?? (personal ? configuration.skillDiagnostics : undefined) ?? []), ...instanceSkills.loadDiagnostics()]; },
          capabilities:()=>{
            try {assertCurrentAccess()} catch {return {mcp:[],skills:[],reason:"access_changed"}}
            const discovered = instanceSkills.discovered().filter(s => !access.skillNames || access.skillNames.includes(s.name));
            const builtinSkills = discovered.flatMap(({name, description, sourceDirectory}) => {
              const origin = personal
                ? (kernelRoots.includes(dirname(sourceDirectory)) ? "kernel" : "host")
                : bound.find(skill => skill.name === name)?.origin;
              return origin === "agent" || origin === "kernel" ? [{name, description, origin}] : [];
            });
            return {executor:executorSummary(verification),mcp:(access.mcpBindings??[]).map(({key})=>({key,
              operations:mcpIntegration.tools.filter(t=>t.source?.id===key).map(t=>t.source!.toolName!),
              state:mcpIntegration.loadedServers.some(s=>s.key===key)?"loaded":mcpIntegration.failedServers.some(s=>s.key===key)?"failed":"unavailable"})),
              builtinSkills, unavailable:Object.fromEntries([...unavailable].filter(([name])=>!access.skillNames || access.skillNames.includes(name))),
              skills:discovered.map(s=>s.name).filter(name=>!unavailable.has(name))};
          },
          get modelKeys(){return currentModels().provider?.modelKeys().map(key=>"local:"+key)??[]},assertModelAvailable };
      };
      const mount = async (deployment: LocalDeployment, profile?: ResolvedAgentProfile) => {
        if (!deployment.enabled()) throw Error("local_agent_unavailable");
        const disposers: (() => Promise<void>)[] = [];
        const close = async () => {
          for (const release of disposers.splice(0).reverse()) {
            try { await release(); }
            catch { this.input.runEventLogSink?.(definition, "Local Agent cleanup failed: " + deployment.module.manifest.agentId); }
          }
        };
        try {
          const agent = await assemble(deployment, deployment.configurable ? profile : undefined, disposers);
          return Object.assign(agent, { close });
        } catch (error) { await close(); throw error; }
      };
      const initial = new Map(configuration.profiles?.map(p => [p.agentId,p]));
      const startup = [...deployments,...[...initial.values()].filter(p => p.agentId.startsWith("personal-")).map(personalDeployment)];
      if (new Set(startup.map(d => d.module.manifest.agentId)).size !== startup.length) throw Error("duplicate_local_agent");
      for (const deployment of startup) {
        if (!deployment.enabled()) continue;
        const id = deployment.module.manifest.agentId;
        try { instances.set(id, await mount(deployment, initial.get(id))); }
        catch (error) {
          if (deployment.module === generalAgentModule) throw error;
          this.input.runEventLogSink?.(definition, "Local Agent unavailable: " + id);
        }
      }
      const prepareAgent: NonNullable<LocalRuntimeControl["prepareAgent"]> = async profile => {
        const id = profile.agentId;
        const deployment = deployments.find(d => d.module.manifest.agentId === id)
          ?? (id.startsWith("personal-") ? personalDeployment(profile) : undefined);
        if (!deployment?.configurable) throw Error("agent_profile_not_editable");
        const next = await mount(deployment, profile);
        return {
          discard: next.close,
          commit: async () => {
            const previous = instances.get(id);
            instances.set(id, next);
            await previous?.close();
          },
        };
      };
      const runs = primary().runs;
      if (settlementWorker !== undefined) {
        let settling = false;
        settlementTimer = setInterval(() => {
          if (settling) return;
          settling = true;
          void (async () => {
            await memoryOutcomes?.poll();
            await memoryFeedback?.poll();
            await settlementWorker!.runOnce();
          })().catch(() => {
            // Cursor/outbox stay durable for retry. Never log private evidence.
            this.input.runEventLogSink?.(definition, "Local Memory feedback/settlement retry pending");
          }).finally(() => { settling = false; });
        }, 5_000);
        settlementTimer.unref();
      }

      const owned = new Map<LocalRuntimeControl,string[]>();
      for (const instance of instances.values()) owned.set(instance,await localOwnedRuns(instance,true));
      const restored = new Set([...owned.values()].flat());
      for (const admission of await runtimeState.records.find("local_run_admissions")) {
        if (!admission.run_id || !restored.has(admission.run_id)) continue;
        const run = (await runtimeState.records.find("runs", { id: admission.run_id, owner_user_id: admission.owner_user_id }))[0];
        const recovery = (await runtimeState.records.find("run_recovery_states", { run_id: admission.run_id }))[0];
        if (run?.status === "running" && (!recovery || !["waiting_recovery", "waiting_user"].includes(recovery.state)
          || recovery.planning_token !== null || recovery.resume_token !== null)) activeRunIds.add(run.id);
      }
      const dispatched = await runtimeState.records.find("local_runtime_dispatches");
      const restoredAt = Date.now();
      for (const row of dispatched) {
        if (!restored.has(row.remote_run_id)) continue;
        try { if (shouldRetainRestoredRunActivity(await runs.get(row.owner_user_id, row.remote_run_id), restoredAt)) activeRunIds.add(row.remote_run_id); }
        catch { /* Orphaned ledger rows are not active admissions. */ }
      }
      for(const [instance,ids] of owned) if (instance.deployment?.enabled()) await instance.runs.reconcileInterruptedRuns(ids);
      planningRecoveryTimer = setInterval(() => {
        void Promise.all([...instances.values()].map(async instance=>{
          if(!instance.deployment?.enabled()) return;
          const ids=await localOwnedRuns(instance);
          await instance.runs.reconcilePlanningRecoveries(ids);await instance.runs.reconcileRunInputs(ids);
        })).catch((error) => {
          if (process.env.AGENTLOOP_DEBUG_ERRORS === "1") console.error(error);
        });
      }, 10_000);
      planningRecoveryTimer.unref();
      return { ...definition, database, runtimeState, executionRuntimeId, scopes, agents:instances, prepareAgent,
        get executorVerification() { return primary().executorVerification; },
        get runs() { return primary().runs; },
        get skillDiagnostics() { return [...instances.values()].flatMap(agent => agent.skillDiagnostics ?? []); },
        get mcpDiagnostics() { return [...instances.values()].flatMap(agent => agent.mcpDiagnostics ?? []); },
        ...(memory === undefined || memoryTenantId === undefined ? {} : { memory: { store: memory.store, tenantId: memoryTenantId } }),
        close: async () => {
          if (settlementTimer !== undefined) clearInterval(settlementTimer);
          if (planningRecoveryTimer !== undefined) clearInterval(planningRecoveryTimer);
          await hostContribution?.close?.();
          await closeAgents();
          await maintenance.close();
          try { await memory?.close?.(); }
          finally {
            try { await memoryDatabase?.close(); }
            finally { this.databases.unregister(definition.id, runtimeState); if (stateConfig.backend === "redis") await runtimeState.close(); }
          }
        },
        get connectorConnectionIds() { return primary().connectorConnectionIds; },
        get modelKeys() { return currentModels().provider?.modelKeys().map((key) => `local:${key}`) ?? []; }, assertModelAvailable, activeRunIds };
    } catch (error) {
      if (settlementTimer !== undefined) clearInterval(settlementTimer);
      if (planningRecoveryTimer !== undefined) clearInterval(planningRecoveryTimer);
      await closeAgents();
      await hostContribution?.close?.().catch(() => undefined);
      await maintenance.close().catch(() => undefined);
      await memory?.close?.().catch(() => undefined);
      try { await memoryDatabase?.close(); }
      finally {
        this.databases.unregister(definition.id, runtimeState);
        if (stateConfig.backend === "redis") await runtimeState.close();
        await database.close();
      }
      throw error;
    }
  }

  runtimeRootFor(definition: LocalRuntimeDefinition): string | undefined {
    if (definition.isDefault) return undefined;
    const dataRoot = resolve(this.input.runtimeDataRoot ?? join(dirname(this.input.databasePath), "runtimes"));
    const runtimeRoot = resolve(dataRoot, definition.storageKey);
    this.assertChild(dataRoot, runtimeRoot, "runtime_storage_key_outside_data_root");
    return runtimeRoot;
  }

  runtimeUploadRootFor(definition: LocalRuntimeDefinition, uploadStorageRoot: string): string {
    const root = resolve(uploadStorageRoot);
    const target = resolve(root, definition.storageKey);
    this.assertChild(root, target, "runtime_upload_storage_key_outside_root");
    return target;
  }

  private assertChild(root: string, target: string, message: string): void {
    const suffix = relative(root, target);
    if (suffix === "" || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
      throw new LocalRuntimeSupervisorError(500, message);
    }
  }
}

function configuredAssessmentMode(value: string | undefined): "auto_approve" | "advisory" | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "auto_approve" || value === "advisory") return value;
  throw new TypeError("AGENTLOOP_STEP_ASSESSMENT_MODE must be auto_approve or advisory");
}
