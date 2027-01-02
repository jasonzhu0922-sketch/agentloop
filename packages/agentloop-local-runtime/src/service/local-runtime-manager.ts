import type { LocalAgentProfile } from "../configuration/agent-profile.ts";
import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { AppDatabase, AppError, createWebTools, loadMcpToolsFromConfig, type ToolExecutionContext, type WebToolsOptions } from "@zhujun/agentloop";
import { importSkillFiles, readSkillZip, type SkillImportFile, LocalManagementError } from "../configuration/skill-import.ts";
import { ConnectorSettings, type ConnectorSettingInput } from "../configuration/connector-settings.ts";
import type { ConnectorModuleRegistration } from "../connectors/connector-module-loader.ts";
import type { LocalConnectorConfigurationPort, LocalIdentityPort, LocalModelProviderPort, LocalRuntimeControl, LocalRuntimeHostOptions } from "../contracts/host.ts";
import { LocalRuntimeSupervisorError } from "../contracts/host.ts";
import { LocalRuntimeConfigurationStore, type LocalRuntimeConfigurationInput, type LocalRuntimeMcpServerInput, type LocalRuntimeMemoryConfigurationInput, type LocalRuntimeSecretStore, type ResolvedLocalMemoryConfiguration, type LocalRuntimeDeviceStorageInput, type ResolvedLocalRuntimeDeviceStorage, type LocalWebSearchConfigurationInput, type ResolvedLocalWebSearchConfiguration } from "../configuration/local-runtime-configuration-store.ts";
import { LocalRunAdmissionService } from "./local-run-admission.ts";
import { LocalRuntimeFactory } from "./local-runtime-factory.ts";
import { RuntimeFacade, type LocalRuntime } from "./local-runtime.ts";
import { LocalRuntimeSupervisor, type LocalRuntimeSummary } from "./runtime-supervisor.ts";
import { LocalModelConfigurationStore, type LocalModelConfigurationInput, type LocalModelConfigurationSnapshot } from "../configuration/local-model-configuration-store.ts";
import { EncryptedLocalRuntimeSecretStore } from "../persistence/encrypted-local-runtime-secret-store.ts";
import { SkillRequirementsService, type SkillRequirementsDiagnosis } from "./skill-requirements.ts";
import { generateSkillMetadata, type SkillMetadataModelInvoker } from "./skill-metadata-generator.ts";
import type { LocalSkillMetadata } from "../configuration/local-runtime-configuration-store.ts";

export interface SkillDeviceSetup {
  readonly metadata: LocalSkillMetadata;
  readonly scope: "device";
  readonly selectedBy: readonly Pick<LocalRuntimeSummary, "id" | "displayName">[];
  readonly modelsConfigured: boolean;
  readonly requirements: SkillRequirementsDiagnosis;
}

export interface LocalModelSettings {
  readonly configuration: LocalModelConfigurationInput;
  readonly revision: string;
  readonly editable: boolean;
  readonly credentialCleanupPending: boolean;
}
function modelRevision(snapshot: LocalModelConfigurationSnapshot): string {
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

export interface LocalRuntimeManagerOptions {
  readonly agentAccess?: LocalRuntimeHostOptions["agentAccess"];
  readonly agents?: LocalRuntimeHostOptions["agents"];
  /** Dedicated writable application data, never an existing Agent installation. */
  readonly dataDirectory: string;
  readonly defaultRuntimeId: string;
  /** Explicit host model injection takes precedence and makes persisted settings read-only. */
  readonly models?: LocalModelProviderPort;
  /** Separate from MCP/Connector credentials. Required for editable model settings. */
  readonly modelSecrets?: LocalRuntimeSecretStore;
  readonly identity?: LocalIdentityPort;
  readonly secrets?: LocalRuntimeSecretStore;
  /** Required when another configuration owner shares the MCP vault. */
  readonly additionalSecretReferences?: () => Promise<readonly string[]>;
  /** Use the account catalog for every Runtime (Desktop). */
  readonly sharedMcpCatalog?: boolean;
  readonly connectors?: LocalConnectorConfigurationPort;
  /** Host-approved modules; an empty array enables editable local connection settings without loading modules. */
  readonly connectorModules?: readonly ConnectorModuleRegistration[];
  readonly connectorSecrets?: LocalRuntimeSecretStore;
  readonly webSearchSecrets?: LocalRuntimeSecretStore;
  readonly bundledSkillDirectories?: readonly string[];
  readonly customSkillDirectories?: readonly string[];
  readonly memory?: LocalRuntimeMemoryConfigurationInput;
  readonly workspaceRoot?: string;
  readonly uploadStorageRoot?: string;
  readonly maxConcurrentRuns?: number;
  /** Trusted host environment for command tools, never editable through configuration APIs. */
  readonly executorRequirements?: LocalRuntimeHostOptions["executorRequirements"];
  readonly computerCommandEnvironment?: Readonly<Record<string, string>>;
  readonly runEventLogSink?: LocalRuntimeHostOptions["runEventLogSink"];
  readonly computerCommandSandbox?: LocalRuntimeHostOptions["computerCommandSandbox"];
  readonly stateConfig?: LocalRuntimeHostOptions["stateConfig"];
  /** Trusted host opt-in; credentials are never exposed through configuration APIs. */
  readonly webSearch?: WebToolsOptions;
  readonly executionLimits?: LocalRuntimeHostOptions["executionLimits"];
  readonly planningMaxTurns?: number;
  readonly stepMaxTurns?: number;
  readonly createToolContribution?: LocalRuntimeHostOptions["createToolContribution"];
  readonly authorizeStorage?: (input: LocalRuntimeDeviceStorageInput) => Promise<void>;
}

/** No close/control/database handle: lifecycle belongs to the manager. */
export type ManagedLocalRuntime = Omit<LocalRuntime, "close" | "definition" | "models"> & {
  models(): Promise<readonly string[]>;
};

export interface LocalRuntimeManager {
  modelConfiguration(): Promise<LocalModelSettings>;
  configureModels(input: LocalModelConfigurationInput, expectedRevision: string): Promise<LocalModelSettings>;
  testModel(input: LocalModelConfigurationInput, expectedRevision: string, modelKey: string): Promise<{ ok: boolean; durationMs: number; message: string }>;
  deviceMemoryConfiguration(): Promise<ResolvedLocalMemoryConfiguration>;
  configureDeviceMemory(input: LocalRuntimeMemoryConfigurationInput): Promise<ResolvedLocalMemoryConfiguration>;
  deviceStorageConfiguration(): Promise<ResolvedLocalRuntimeDeviceStorage>;
  configureDeviceStorage(input: LocalRuntimeDeviceStorageInput): Promise<ResolvedLocalRuntimeDeviceStorage>;
  webSearchConfiguration(): Promise<ResolvedLocalWebSearchConfiguration>;
  testWebSearch(input: LocalWebSearchConfigurationInput): Promise<{ returned: number }>;
  configureWebSearch(input: LocalWebSearchConfigurationInput): Promise<ResolvedLocalWebSearchConfiguration>;
  runtimes(): Promise<readonly LocalRuntimeSummary[]>;
  createRuntime(displayName: string, configuration?: LocalRuntimeConfigurationInput): Promise<LocalRuntimeSummary>;
  renameRuntime(runtimeId: string, displayName: string): Promise<LocalRuntimeSummary>;
  configuration(runtimeId: string): ReturnType<LocalRuntimeSupervisor["configuration"]>;
  configureRuntime(runtimeId: string, input: LocalRuntimeConfigurationInput, expectedRevision?: string): ReturnType<LocalRuntimeSupervisor["updateConfiguration"]>;
  runtimeSettings(runtimeId: string): Promise<{ configuration: Awaited<ReturnType<LocalRuntimeSupervisor["configuration"]>>; revision: string }>;
  skillPackages(): ReturnType<LocalRuntimeConfigurationStore["listSkillPackages"]>;
  importSkills(input: { files: readonly SkillImportFile[] } | { zip: Buffer }): ReturnType<LocalRuntimeConfigurationStore["listSkillPackages"]>;
  removeSkill(id: string): Promise<void>;
  skillMetadata(id: string): ReturnType<LocalRuntimeConfigurationStore["skillMetadata"]>;
  skillSetup(id: string): Promise<SkillDeviceSetup>;
  updateSkillMetadata(id: string, declaration: unknown, expectedRevision?: number): ReturnType<LocalRuntimeConfigurationStore["updateSkillMetadata"]>;
  skillRequirements(id: string): Promise<SkillRequirementsDiagnosis>;
  skillInstallationPlan(id: string): ReturnType<SkillRequirementsService["installationPlan"]>;
  installSkillRequirements(id: string, fingerprint: string): Promise<Awaited<ReturnType<SkillRequirementsService["installation"]>>>;
  skillInstallation(id: string): ReturnType<SkillRequirementsService["installation"]>;
  deviceMcpServers(): ReturnType<LocalRuntimeConfigurationStore["deviceMcpServers"]>;
  configureDeviceMcpServer(server: LocalRuntimeMcpServerInput): ReturnType<LocalRuntimeConfigurationStore["saveDeviceMcpServer"]>;
  removeDeviceMcpServer(id: string): ReturnType<LocalRuntimeConfigurationStore["removeDeviceMcpServer"]>;
  testDeviceMcpServer(server: LocalRuntimeMcpServerInput): Promise<{ ok: boolean; toolCount: number }>;
  testMcpServer(runtimeId: string, server: LocalRuntimeMcpServerInput): Promise<{ ok: boolean; toolCount: number }>;
  connectorCatalog(): Promise<ReturnType<ConnectorSettings["catalog"]>>;
  connectors(owner: string): ReturnType<ConnectorSettings["list"]>;
  configureConnector(owner: string, input: ConnectorSettingInput): ReturnType<ConnectorSettings["save"]>;
  removeConnector(owner: string, id: string): ReturnType<ConnectorSettings["remove"]>;
  startRuntime(runtimeId: string): Promise<LocalRuntimeSummary>;
  stopRuntime(runtimeId: string): Promise<LocalRuntimeSummary>;
  drainRuntime(runtimeId: string): Promise<LocalRuntimeSummary>;
  restartRuntime(runtimeId: string): Promise<LocalRuntimeSummary>;
  removeRuntime(runtimeId: string): ReturnType<LocalRuntimeSupervisor["remove"]>;
  agentProfiles(owner:string): Promise<LocalAgentProfile[]>;
  saveAgent(owner:string,input:LocalAgentProfile):Promise<LocalAgentProfile>;
  agents(runtimeId:string):Promise<(import("@zhujun/agentloop-agent").AgentExecutionBinding & {displayName:string; iconKey?:string; connectorConnectionIds:readonly string[];
    capabilities?:ReturnType<NonNullable<LocalRuntimeControl["capabilities"]>>})[]>;
  runtime(runtimeId: string, agentId?:string): ManagedLocalRuntime;
  assertIdle(): Promise<void>;
  close(): Promise<void>;
}

/** Trusted composition entry. Management methods require host authorization;
 * conversation/Run calls additionally use the authenticated owner context. */
export async function createLocalRuntimeManager(options: LocalRuntimeManagerOptions): Promise<LocalRuntimeManager> {
  if (!isAbsolute(options.dataDirectory)) throw new TypeError("data_directory_must_be_absolute");
  if (!options.defaultRuntimeId.trim()) throw new TypeError("runtime_id_required");
  if (options.maxConcurrentRuns !== undefined && (!Number.isSafeInteger(options.maxConcurrentRuns) || options.maxConcurrentRuns < 1)) throw new TypeError("maxConcurrentRuns must be a positive integer");
  await mkdir(options.dataDirectory, { recursive: true });
  const database = new AppDatabase(join(options.dataDirectory, "supervisor.db"));
  const modelConfigurations = options.modelSecrets === undefined ? undefined : new LocalModelConfigurationStore(database, options.modelSecrets);
  if (options.connectors && options.connectorModules) { await database.close(); throw new TypeError("connector_configuration_authority_conflict"); }
  const library = join(options.dataDirectory, "skill-library");
  // Device-level Memory chooses from the same persisted local-model catalog
  // that Runtime startup resolves. Keep that catalog at this boundary so an
  // unavailable model is rejected before the Memory flag becomes durable.
  const webSearchSecrets = options.webSearchSecrets ?? new EncryptedLocalRuntimeSecretStore(join(options.dataDirectory, "private", "web-search-secrets"));
  const configurations = new LocalRuntimeConfigurationStore(database, options.secrets, options.customSkillDirectories ?? [], library, modelConfigurations, options.additionalSecretReferences, options.sharedMcpCatalog, webSearchSecrets);
  const requirements = new SkillRequirementsService(join(options.dataDirectory, "skill-environments"), configurations, options.computerCommandEnvironment);
  const storage = { value: { workspaceRoot: options.workspaceRoot ?? join(options.dataDirectory, "workspace"), uploadStorageRoot: options.uploadStorageRoot ?? join(options.dataDirectory, "uploads") } };
  const connectors = options.connectorModules === undefined ? undefined : new ConnectorSettings(database,
    options.connectorSecrets ?? new (await import("../persistence/encrypted-local-runtime-secret-store.ts")).EncryptedLocalRuntimeSecretStore(join(options.dataDirectory, "private", "connector-secrets")), options.connectorModules);
  const factory = new LocalRuntimeFactory({ agentAccess:options.agentAccess,agents:options.agents,databasePath: join(options.dataDirectory, "runtime.db"),
    stateConfig: options.stateConfig, runtimeDataRoot: join(options.dataDirectory, "runtimes"), skillPackageStoreRoot: join(options.dataDirectory, "skill-packages"),
    models: options.models, identity: options.identity, createToolContribution: options.createToolContribution,
    executorRequirements:options.executorRequirements,computerCommandEnvironment: options.computerCommandEnvironment, runEventLogSink: options.runEventLogSink,
    computerCommandSandbox: options.computerCommandSandbox,
    webToolsOptions: options.webSearch,
    executionLimits: options.executionLimits,
    planningMaxTurns: options.planningMaxTurns, stepMaxTurns: options.stepMaxTurns,
    environment: options.bundledSkillDirectories === undefined ? {} : { AGENTLOOP_BUNDLED_SKILL_DIRECTORIES: options.bundledSkillDirectories.join(",") },
  }, modelConfigurations, connectors ?? options.connectors);
  const supervisor = new LocalRuntimeSupervisor(database, async (definition, configuration) => {
    const command = await requirements.commandConfiguration();
    return factory.create(definition, {
      ...configuration, integrationEnvironment: { ...configuration.integrationEnvironment, WEB_SEARCH_DISABLED: configuration.webSearch === undefined ? "1" : "0" },
    }, storage.value.workspaceRoot, storage.value.uploadStorageRoot, undefined, command);
  }, async definition => {
    const runtimeRoot = factory.runtimeRootFor(definition);
    if (runtimeRoot !== undefined) await rm(runtimeRoot, { recursive: true, force: true });
    await rm(factory.runtimeUploadRootFor(definition, storage.value.uploadStorageRoot), { recursive: true, force: true });
  }, options.maxConcurrentRuns, configurations);
  try {
    await connectors?.ready();
    await modelConfigurations?.ready();
    await configurations.ready();
    await configurations.deviceWebSearchConfiguration(options.webSearch);
    storage.value = await configurations.deviceStorageConfiguration(storage.value);
    await options.authorizeStorage?.(storage.value);
    if (options.memory !== undefined) {
      await configurations.ready();
      await configurations.applyDeviceMemory(options.memory);
    }
    await supervisor.ready(options.defaultRuntimeId);
    const metadataModels: SkillMetadataModelInvoker = options.models !== undefined ? {
      orderedModelKeys: async () => options.models!.modelKeys().map(key => `local:${key}`),
      createModel: key => options.models!.create(key.slice("local:".length)),
    } : {
      orderedModelKeys: async () => modelConfigurations?.orderedModelKeys() ?? [],
      createModel: key => {
        if (!modelConfigurations) throw new Error("local_model_unavailable");
        return modelConfigurations.createModelAdapter(key);
      },
    };
    return new RuntimeManager(supervisor, configurations, modelConfigurations, options.models === undefined, library, connectors, storage, options.authorizeStorage, requirements, metadataModels);
  } catch (error) { await supervisor.close(); throw error; }
}

class RuntimeManager implements LocalRuntimeManager {
  readonly #models?: LocalModelConfigurationStore;
  readonly #modelsEditable: boolean;
  #modelUpdate: Promise<unknown> = Promise.resolve();
  #credentialCleanupPending = false;
  readonly #services = new WeakMap<LocalRuntimeControl, { admissions: LocalRunAdmissionService; facade: RuntimeFacade }>();
  #pending = 0;
  #closed = false;
  #closing?: Promise<void>;
  readonly #supervisor: LocalRuntimeSupervisor;
  readonly #configurations: LocalRuntimeConfigurationStore;
  constructor(supervisor: LocalRuntimeSupervisor, configurations: LocalRuntimeConfigurationStore, models?: LocalModelConfigurationStore, modelsEditable = false,
    private library = "", private connectorSettings?: ConnectorSettings, private storage?: { value: ResolvedLocalRuntimeDeviceStorage },
    private authorizeStorage?: LocalRuntimeManagerOptions["authorizeStorage"], private requirements?: SkillRequirementsService, private metadataModels?: SkillMetadataModelInvoker) {
    this.#supervisor = supervisor; this.#configurations = configurations;
    this.#models = models; this.#modelsEditable = modelsEditable && models !== undefined;
  }

  private async modelSettings(): Promise<LocalModelSettings> {
    const snapshot = await this.#models?.snapshot() ?? {};
    const configuration = snapshot.row === undefined ? { reuseCloudModels: false, providers: [] } : await this.#models!.read();
    return { configuration, revision: modelRevision(snapshot), editable: this.#modelsEditable, credentialCleanupPending: this.#credentialCleanupPending };
  }
  modelConfiguration() { return this.guard(async () => { await this.#modelUpdate; return this.modelSettings(); }); }
  configureModels(input: LocalModelConfigurationInput, expectedRevision: string) {
    return this.guard(() => {
      const update = this.#modelUpdate.then(async () => {
        if (!this.#modelsEditable || !this.#models) throw new AppError("CONFLICT", "model_configuration_read_only", 409);
        if (!input || input.reuseCloudModels !== false || Object.keys(input).some(key => !["reuseCloudModels", "providers"].includes(key))) throw new AppError("BAD_REQUEST", "model_configuration_invalid", 400);
        const snapshot = await this.#models.snapshot();
        if (modelRevision(snapshot) !== expectedRevision) throw new AppError("CONFLICT", "model_configuration_stale", 409);
        await this.refresh();
        // Do not change an endpoint/key between turns of an existing Run. This
        // gate covers reads/admissions too; no Runtime recreation is needed.
        return this.#supervisor.withDeviceReconfiguration(async () => {
          await this.#models!.write(input);
          // The new configuration is already durable and published. Cleanup is
          // not a reason to roll back to an old credential that may be gone.
          try { await this.#models!.commit(snapshot); }
          catch { this.#credentialCleanupPending = true; }
          return this.modelSettings();
        }).catch(error => {
          if (error instanceof LocalRuntimeSupervisorError) throw new AppError("CONFLICT", error.message, error.status);
          throw error;
        });
      });
      this.#modelUpdate = update.catch(() => undefined);
      return update;
    });
  }

  testModel(input: LocalModelConfigurationInput, expectedRevision: string, modelKey: string) {
    return this.guard(async () => {
      await this.#modelUpdate;
      if (!this.#modelsEditable || !this.#models) throw new AppError("CONFLICT", "model_configuration_read_only", 409);
      if (!input || input.reuseCloudModels !== false || Object.keys(input).some(key => !["reuseCloudModels", "providers"].includes(key))) throw new TypeError("local_model_configuration_invalid");
      if (modelRevision(await this.#models.snapshot()) !== expectedRevision) throw new AppError("CONFLICT", "model_configuration_stale", 409);
      return this.#supervisor.withDeviceReconfiguration(async () => {
        // Check again inside the same gate used by configuration writes.
        if (modelRevision(await this.#models!.snapshot()) !== expectedRevision) throw new AppError("CONFLICT", "model_configuration_stale", 409);
        const model = await this.#models!.createDraftModelAdapter(input, modelKey);
        const started = Date.now();
        try {
          const result = await model.complete({ runId: `configuration-probe-${crypto.randomUUID()}`, phase: "execution", systemPrompt: "This is a connection test. Reply with OK only.", messages: [{ role: "user", content: "Reply OK." }], tools: [] }, AbortSignal.timeout(15000));
          const ok = result.content.trim().length > 0 && result.finishReason !== "error";
          return { ok, durationMs: Date.now() - started, message: ok ? "基础调用通过；工具调用和实际任务能力仍需在任务中验证。" : "服务未返回有效文本，请检查模型和输出参数。" };
        } catch (error) {
          const status = error instanceof AppError && typeof error.details?.status === "number" ? error.details.status : undefined;
          // Kernel bounds the provider body and redacts the effective API key.
          const reason = error instanceof AppError && typeof error.details?.providerErrorBody === "string" ? error.details.providerErrorBody : undefined;
          const configurationError = error instanceof AppError && typeof error.details?.sdkConfigurationError === "string" ? error.details.sdkConfigurationError : undefined;
          return { ok: false, durationMs: Date.now() - started, message: configurationError ? `配置未通过 SDK 校验：${configurationError}` : status ? `调用失败（HTTP ${status}）${reason ? `：${reason}` : ""}` : "调用未完成，请检查服务地址、网络、模型 ID 和参数。" };
        }
      }).catch(error => {
        if (error instanceof LocalRuntimeSupervisorError) throw new AppError("CONFLICT", error.message, error.status);
        throw error;
      });
    });
  }

  deviceMemoryConfiguration() { return this.guard(() => this.#configurations.deviceMemoryConfiguration()); }
  configureDeviceMemory(input: LocalRuntimeMemoryConfigurationInput) {
    return this.guard(() => this.#supervisor.withDeviceReconfiguration(async () => {
      const previous = await this.#configurations.deviceMemoryConfiguration();
      await this.#configurations.applyDeviceMemory(input);
      try {
        await this.#supervisor.reloadRunningInstances();
      } catch (error) {
        await this.#configurations.restoreDeviceMemory(previous);
        await this.#supervisor.reloadRunningInstances().catch(() => undefined);
        throw error;
      }
      return await this.#configurations.deviceMemoryConfiguration();
    }));
  }
  deviceStorageConfiguration() { return this.guard(async () => {
    if (!this.storage) throw new AppError("CONFLICT", "device_storage_unavailable", 409);
    return this.storage.value;
  }); }
  configureDeviceStorage(input: LocalRuntimeDeviceStorageInput) {
    return this.guard(() => this.#supervisor.withDeviceReconfiguration(async () => {
      if (!this.storage) throw new AppError("CONFLICT", "device_storage_unavailable", 409);
      await this.authorizeStorage?.(input);
      const previous = this.storage.value, next = await this.#configurations.applyDeviceStorage(input);
      this.storage.value = next;
      try { await this.#supervisor.reloadRunningInstances(); }
      catch (error) {
        this.storage.value = previous; await this.#configurations.restoreDeviceStorage(previous);
        await this.#supervisor.reloadRunningInstances().catch(() => undefined); throw error;
      }
      return next;
    }));
  }
  webSearchConfiguration() { return this.guard(() => this.#configurations.deviceWebSearchConfiguration()); }
  testWebSearch(input: LocalWebSearchConfigurationInput) {
    return this.guard(async () => {
      if (!input.enabled) throw new LocalManagementError(400, "web_search_disabled");
      const { options } = await this.#configurations.prepareDeviceWebSearch(input);
      const tool = createWebTools(options).find(tool => tool.name === "websearch")!;
      try {
        const context = { grant: { runId: `search-probe-${randomUUID()}` } } as ToolExecutionContext;
        const { returned } = await tool.execute(context, tool.parse({ query: "OpenAI official website", numResults: 1 })) as { returned: number };
        return { returned };
      } catch (error) {
        // Provider messages and result contents can contain credentials.
        const detail = error instanceof Error ? error.message : "";
        const code = /^Search endpoint returned HTTP (401|403)\b/.test(detail) ? "web_search_auth_failed"
          : /^Search endpoint returned HTTP (402|429)\b/.test(detail) ? "web_search_quota_exceeded"
          : /^Search (response|result)/.test(detail) ? "web_search_response_invalid" : "web_search_test_failed";
        throw new LocalManagementError(400, code);
      }
    });
  }
  configureWebSearch(input: LocalWebSearchConfigurationInput) {
    return this.guard(() => this.#supervisor.withDeviceReconfiguration(async () => {
      const result = await this.#configurations.applyDeviceWebSearch(input);
      await this.#supervisor.reloadRunningInstances();
      return result;
    }));
  }

  private guard<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closed || this.#closing) return Promise.reject(new AppError("CONFLICT", "local_runtime_closed", 409));
    this.#pending++;
    try { return operation().finally(() => { this.#pending--; }); }
    catch (error) { this.#pending--; return Promise.reject(error); }
  }

  private service(control: LocalRuntimeControl) {
    let service = this.#services.get(control);
    if (service === undefined) {
      const admissions = new LocalRunAdmissionService(control, {
        admit: start => this.#supervisor.admitRun(control.id, () => start(control)),
        settled: id => this.#supervisor.runSettled(control.id, id),
      });
      const definition = Object.freeze({ id: control.id, displayName: control.displayName, storageKey: control.storageKey, isDefault: control.isDefault });
      service = { admissions, facade: new RuntimeFacade(control, definition, admissions) };
      this.#services.set(control, service);
    }
    return service;
  }

  private async refresh(): Promise<void> {
    for (const control of this.#supervisor.controls()) {
      await this.#supervisor.withRuntimeUse(control.id, async () => {for(const c of control.agents?.values() ?? [control]) await this.service(c).admissions.refresh();});
    }
  }
  runtimes() { return this.guard(async () => { await this.refresh(); return this.#supervisor.list(); }); }
  createRuntime(name: string, input?: LocalRuntimeConfigurationInput) { return this.guard(() => this.#supervisor.create(name, input)); }
  renameRuntime(id: string, name: string) { return this.guard(() => this.#supervisor.rename(id, name)); }
  configuration(id: string) { return this.guard(() => this.#supervisor.configuration(id)); }
  configureRuntime(id: string, input: LocalRuntimeConfigurationInput, expectedRevision?: string) { return this.guard(() => this.#supervisor.updateConfiguration(id, input, undefined, expectedRevision)); }
  runtimeSettings(id: string) { return this.guard(async () => { const configuration = await this.#supervisor.configuration(id);
    return { configuration, revision: createHash("sha256").update(JSON.stringify(configuration)).digest("hex") }; }); }
  skillPackages() { return this.guard(async () => (await this.#configurations.listSkillPackages()).map(pkg => {
    const diagnosis = this.requirements?.cached(pkg.packageId);
    return { ...pkg, ...(diagnosis && diagnosis.checkedAt >= pkg.updatedAt && diagnosis.metadataRevision === pkg.metadataRevision ? { requirementsDiagnosis: diagnosis } : {}) };
  })); }
  importSkills(input: { files: readonly SkillImportFile[] } | { zip: Buffer }) { return this.guard(() => this.#supervisor.withDeviceReconfiguration(async () => {
    const installed = await importSkillFiles(this.library, "zip" in input ? readSkillZip(input.zip) : input.files);
    const packages = [];
    for (const pkg of installed) {
      const metadata = await generateSkillMetadata(pkg.inspection, this.metadataModels);
      const registered = await this.#configurations.registerUploadedPackage({ ...pkg, inspection: { ...pkg.inspection, metadataSource: pkg.inspection.declarationSource },
        metadataDeclaration: metadata.declaration, metadataGeneration: metadata });
      const requirementsDiagnosis = await this.requirements!.diagnose(registered.packageId);
      packages.push({ ...registered, requirementsDiagnosis });
    }
    return packages;
  })); }
  removeSkill(id: string) { return this.guard(() => this.#supervisor.withDeviceReconfiguration(() => this.#configurations.removeUploadedPackage(id))); }
  skillMetadata(id: string) { return this.guard(() => this.#configurations.skillMetadata(id)); }
  skillSetup(id: string): Promise<SkillDeviceSetup> { return this.guard(async () => {
    const [metadata, runtimes, requirements, models] = await Promise.all([
      this.#configurations.skillMetadata(id), this.#supervisor.list(),
      this.requirements!.diagnose(id), this.metadataModels?.orderedModelKeys() ?? Promise.resolve([]),
    ]);
    const selected = await Promise.all(runtimes.map(async runtime => ({ runtime, configuration: await this.#supervisor.configuration(runtime.id) })));
    const profiles = (await Promise.all(runtimes.map(r=>this.#configurations.agentProfiles(r.id)))).flat();
    const selectedBy = selected.filter(item=>item.configuration.skills.some(skill=>skill.packageId===id))
      .map(({runtime})=>({id:runtime.id, displayName:profiles.find(p=>p.runtimeId===runtime.id && p.agentId==="general-agent")?.displayName ?? runtime.displayName}));
    for(const profile of profiles) if(profile.agentId!=="general-agent" && profile.skillPackageIds.includes(id))
      selectedBy.push({id:profile.agentId,displayName:profile.displayName});
    return { metadata, scope: "device", selectedBy, modelsConfigured: models.length > 0, requirements };
  }); }
  updateSkillMetadata(id: string, value: unknown, expectedRevision?: number) { return this.guard(() => this.#supervisor.withDeviceReconfiguration(() => this.#configurations.updateSkillMetadata(id, value, expectedRevision))); }
  skillRequirements(id: string) { return this.guard(() => this.requirements!.diagnose(id)); }
  skillInstallationPlan(id: string) { return this.guard(() => this.requirements!.installationPlan(id)); }
  installSkillRequirements(id: string, fingerprint: string) { return this.guard(async () => {
    await this.#configurations.inspectSkill(id);
    const installation = this.requirements!.beginInstall(id, fingerprint, install => this.#supervisor.withDeviceReconfiguration(async () => {
      await install();
      try { await this.#supervisor.reloadRunningInstances(); }
      catch { throw new Error("skill_requirements_runtime_reload_failed"); }
      await this.requirements!.prune();
    }));
    this.#pending++;
    void installation.completed.catch(() => {}).finally(() => { this.#pending--; });
    return installation.job;
  }); }
  skillInstallation(id: string) { return this.guard(() => this.requirements!.installation(id)); }
  deviceMcpServers() { return this.guard(() => this.#configurations.deviceMcpServers()); }
  configureDeviceMcpServer(server: LocalRuntimeMcpServerInput) { return this.guard(() => this.#supervisor.withDeviceReconfiguration(async () => {
    const result = await this.#configurations.saveDeviceMcpServer(server);
    await this.#supervisor.reloadRunningInstances();
    return result;
  })); }
  removeDeviceMcpServer(id: string) { return this.guard(() => this.#supervisor.withDeviceReconfiguration(async () => {
    await this.#configurations.removeDeviceMcpServer(id);
    await this.#supervisor.reloadRunningInstances();
  })); }
  testDeviceMcpServer(server: LocalRuntimeMcpServerInput) { return this.guard(async () => {
    const draft = await this.#configurations.previewDeviceMcpServer(server);
    const result = await loadMcpToolsFromConfig({ servers: [{ ...draft.registration, timeoutMs: Math.min(draft.registration.timeoutMs ?? 5000, 10000) }] }, { environment: draft.environment });
    return { ok: result.failedServers.length === 0, toolCount: result.tools.length };
  }); }
  testMcpServer(id: string, server: LocalRuntimeMcpServerInput) { return this.guard(async () => {
    await this.#supervisor.configuration(id);
    const draft = await this.#configurations.previewMcpServer(id, server);
    const result = await loadMcpToolsFromConfig({ servers: [{ ...draft.registration, timeoutMs: Math.min(draft.registration.timeoutMs ?? 5000, 10000) }] }, { environment: draft.environment });
    return { ok: result.failedServers.length === 0, toolCount: result.tools.length };
  }); }
  private connectionStore() { if (!this.connectorSettings) throw new LocalManagementError(409, "connector_settings_unavailable"); return this.connectorSettings; }
  connectorCatalog() { return this.guard(async () => this.connectionStore().catalog()); }
  connectors(owner: string) { return this.guard(async () => this.connectionStore().list(owner)); }
  configureConnector(owner: string, input: ConnectorSettingInput) { return this.guard(() => this.#supervisor.withDeviceReconfiguration(async () => {
    const result = await this.connectionStore().save(owner, input);
    await this.#supervisor.reloadRunningInstances();
    return result;
  })); }
  removeConnector(owner: string, connection: string) { return this.guard(() => this.#supervisor.withDeviceReconfiguration(async () => {
    const result = await this.connectionStore().remove(owner, connection);
    await this.#supervisor.reloadRunningInstances();
    return result;
  })); }
  private lifecycle(id: string, action: "start" | "stop" | "drain" | "restart") {
    return this.guard(async () => { await this.refresh(); return this.#supervisor[action](id); });
  }
  startRuntime(id: string) { return this.lifecycle(id, "start"); }
  stopRuntime(id: string) { return this.lifecycle(id, "stop"); }
  drainRuntime(id: string) { return this.lifecycle(id, "drain"); }
  restartRuntime(id: string) { return this.lifecycle(id, "restart"); }
  removeRuntime(id: string) { return this.guard(async () => { await this.refresh(); return this.#supervisor.remove(id); }); }

  agentProfiles(owner:string) {
    return this.guard(async () => {
      const result: LocalAgentProfile[] = [];
      for (const runtime of this.#supervisor.controls()) {
        const saved = await this.#configurations.agentProfiles(runtime.id);
        for (const control of runtime.agents?.values() ?? []) {
          if (!control.deployment?.configurable || !control.deployment.enabled()) continue;
          const manifest = control.deployment.module.manifest;
          const primary = manifest.agentId==="general-agent";
          const config = primary ? await this.#configurations.configuration(runtime.id) : undefined;
          result.push(saved.find(p=>p.agentId===manifest.agentId) ?? {
            runtimeId:runtime.id,agentId:manifest.agentId,
            displayName: primary && !runtime.isDefault ? runtime.displayName : manifest.displayName,
            iconKey:config?.iconKey ?? control.deployment.iconKey ?? "xuanwu",
            description:primary ? "" : manifest.description,knowledge:"",revision:0,
            skillPackageIds:config?.skills.map(s=>s.packageId) ?? [],
            mcpServerIds:[...config?.mcpServerIds ?? []],
            connectorConnectionIds:[...control.connectorConnectionIds],
          });
        }
        for (const profile of saved) if (!runtime.agents?.has(profile.agentId)) result.push(profile);
      }
      return result;
    });
  }

  saveAgent(owner:string, input:LocalAgentProfile) {
    return this.guard(async () => {
      await this.refresh();
      return this.#supervisor.withDeviceReconfiguration(async () => {
        const runtime = this.#supervisor.controls().find(c=>c.id===input.runtimeId);
        if (!runtime) throw new LocalManagementError(409,"runtime_not_running");
        const previous = (await this.agentProfiles(owner)).find(p=>p.runtimeId===input.runtimeId && p.agentId===input.agentId);
        if (input.agentId ? !previous : !runtime.isDefault || input.revision!==0)
          throw new LocalManagementError(403,"agent_profile_not_editable");
        if (!input.displayName.trim() || input.displayName.length>100 || input.description.length>1000 || input.knowledge.length>16000)
          throw new LocalManagementError(400,"agent_profile_invalid");
        const available = new Set((await this.connectorSettings?.list(owner) ?? []).map(c=>c.id));
        if(input.connectorConnectionIds.some(id=>!available.has(id))) throw new LocalManagementError(403,"connector_scope_not_granted");
        const profile = {...input,displayName:input.displayName.trim(),agentId:input.agentId || "personal-"+randomUUID()};
        // A healthy, unchanged profile already has a verified mount. Failed loads may be retried.
        const mounted = runtime.agents?.get(profile.agentId);
        const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id)) && b.every(id => a.includes(id));
        if (previous && previous.revision === profile.revision && mounted?.deployment?.enabled()
          && previous.displayName === profile.displayName && previous.description === profile.description
          && previous.iconKey === profile.iconKey && previous.knowledge === profile.knowledge
          && sameIds(previous.skillPackageIds, profile.skillPackageIds) && sameIds(previous.mcpServerIds, profile.mcpServerIds)
          && sameIds(previous.connectorConnectionIds, profile.connectorConnectionIds)) {
          const status = mounted.capabilities?.();
          if (status && !status.reason && !mounted.skillDiagnostics?.length && !Object.keys(status.unavailable ?? {}).length
            && status.mcp.every(server => server.state === "loaded")) return previous;
        }
        await this.#supervisor.saveAgentProfile(profile,previous);
        return {...profile,revision:profile.revision+1};
      });
    });
  }

  agents(id:string) {
    return this.guard(()=>this.#supervisor.withRuntimeUse(id,async control=>
      [...control.agents?.values() ?? []].filter(c=>c.deployment!.enabled()).map(c=>{
        const capabilities=c.capabilities?.();
        return {...c.binding!,capabilities,connectorConnectionIds:capabilities?.reason ? [] : c.connectorConnectionIds,
          iconKey:c.profile?.iconKey ?? c.deployment!.iconKey, displayName:c.profile?.displayName ?? (c.binding!.agentId==="general-agent" && !control.isDefault ? control.displayName : c.deployment!.module.manifest.displayName)};
      })));
  }
  runtime(id: string, agentId="general-agent"): ManagedLocalRuntime {
    const use = <T>(operation: (facade: RuntimeFacade) => Promise<T>) => this.guard(() =>
      this.#supervisor.withRuntimeUse(id, control => {
        const selected=control.agents?.get(agentId);
        if(!selected?.deployment?.enabled()) throw new AppError("FORBIDDEN","local_agent_unavailable",403);
        return operation(this.service(selected).facade);
      }));
    // Resolve the current control on every call, so a retained view survives
    // stop/start/restart without handing callers a stale database or RunService.
    return Object.freeze({
      models: () => use(async facade => facade.models()),
      startRun: (context, input) => use(facade => facade.startRun(context, input)),
      getRun: (context, runId) => use(facade => facade.getRun(context, runId)),
      submitInput: (context, runId, input) => use(facade => facade.submitInput(context, runId, input)),
      inputMessages: (context, runId, afterSeq) => use(facade => facade.inputMessages(context, runId, afterSeq)),
      cancelRun: (context, runId) => use(facade => facade.cancelRun(context, runId)),
      currentHumanLoop: (context, runId) => use(facade => facade.currentHumanLoop(context, runId)),
      respondHumanLoop: (context, runId, requestId, value, expectedRevision) => use(facade => facade.respondHumanLoop(context, runId, requestId, value, expectedRevision)),
      events: (context, runId, afterSeq) => use(facade => facade.events(context, runId, afterSeq)),
      roundHistory: (context, runId) => use(facade => facade.roundHistory(context, runId)),
      ensureConversation: (context, conversationId, input) => use(facade => facade.ensureConversation(context, conversationId, input)),
      conversations: context => use(facade => facade.conversations(context)),
      conversation: (context, conversationId) => use(facade => facade.conversation(context, conversationId)),
      deleteConversation: (context, conversationId) => use(facade => facade.deleteConversation(context, conversationId)),
      upload: (context, input) => use(facade => facade.upload(context, input)),
      source: (context, sourceId) => use(facade => facade.source(context, sourceId)),
      artifacts: (context, runId) => use(facade => facade.artifacts(context, runId)),
      readArtifact: (context, runId, artifactId) => use(facade => facade.readArtifact(context, runId, artifactId)),
      previewArtifact: (context, runId, artifactId) => use(facade => facade.previewArtifact(context, runId, artifactId)),
      grantDirectory: (path, name) => agentId==="general-agent" ? use(facade => facade.grantDirectory(path, name)) : Promise.reject(new Error("directory_scope_not_granted")),
      directories: () => agentId==="general-agent" ? use(facade => facade.directories()) : Promise.resolve([]),
      revokeDirectory: scopeId => agentId==="general-agent" ? use(facade => facade.revokeDirectory(scopeId)) : Promise.reject(new Error("directory_scope_not_granted")),
    } satisfies ManagedLocalRuntime);
  }

  async assertIdle(): Promise<void> {
    if (this.#pending > 0) throw new AppError("CONFLICT", "runtime_operations_prevent_close", 409);
    await this.refresh();
    if (this.#supervisor.hasActiveWork()) throw new AppError("CONFLICT", "runtime_active_runs_prevent_close", 409);
  }

  close(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#closing) return this.#closing;
    if (this.#pending > 0) return Promise.reject(new AppError("CONFLICT", "runtime_operations_prevent_close", 409));
    let teardownStarted = false;
    this.#closing = Promise.resolve().then(async () => {
      await this.refresh();
      if (this.#supervisor.hasActiveWork()) throw new AppError("CONFLICT", "runtime_active_runs_prevent_close", 409);
      for (const control of this.#supervisor.controls()) for(const c of control.agents?.values() ?? [control]) await this.service(c).admissions.flushSettlements();
      await this.#supervisor.withDeviceReconfiguration(() => { teardownStarted = true; return this.#supervisor.close(); });
      this.#closed = true;
    }).finally(() => {
      // A rejected preflight is recoverable. A partially failed teardown must
      // remain fail-closed; never reopen business access to half-closed controls.
      if (!teardownStarted || this.#closed) this.#closing = undefined;
    });
    return this.#closing;
  }
}
