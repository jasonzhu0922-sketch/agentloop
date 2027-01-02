import type { RuntimeStateConfig, RuntimePersistence, AppDatabase, ModelAdapter, ModelFactory, ModelRetryReporter, RunService, McpServerRegistration, WebToolsOptions, SkillLoadDiagnostic, SkillServiceOptions, RuntimeExecutorVerification } from "@zhujun/agentloop";
import type { MemoryStore } from "@zhujun/agentloop-memory";
import type { ConnectorConnection } from "@zhujun/agentloop-connector-sdk";
import type { ConnectorConnectionRuntime, ConnectorModuleRegistration } from "../connectors/index.ts";
import type { LocalDirectoryScopeStore } from "../persistence/directory-scope-store.ts";
import type { LocalRuntimeDatabaseRegistry } from "../memory/local-runtime-database-registry.ts";

/** Already authenticated by the embedding host; never decoded from a request body. */
export interface LocalExecutionContext { readonly ownerUserId: string }

export interface LocalIdentityPort { installationId(): Promise<string> }

export interface LocalSecretStorePort {
  write(values: Readonly<Record<string, string>>): Promise<string>;
  read(reference: string): Promise<Readonly<Record<string, string>> | undefined>;
  remove(reference: string): Promise<void>;
  replace?(reference: string, values: Readonly<Record<string, string>>): Promise<void>;
}

/** Keys are provider-local; the local Runtime qualifies them with `local:`. */
export interface LocalModelProviderPort {
  modelKeys(): readonly string[];
  create(key: string, onRetry?: ModelRetryReporter): ModelAdapter;
}

export interface ResolvedLocalModelConfiguration {
  readonly configured: boolean;
  readonly reuseCloudModels: boolean;
  readonly registryConfig: unknown;
  readonly environment: Readonly<Record<string, string | undefined>>;
}
export interface LocalModelConfigurationPort { current(): ResolvedLocalModelConfiguration }

export interface LocalConnectorRuntimeResolution {
  readonly modules: readonly ConnectorModuleRegistration[];
  readonly connections: readonly ConnectorConnection[];
  readonly runtime: ConnectorConnectionRuntime;
}
export interface LocalConnectorConfigurationPort {
  resolve(runtimeId: string): Promise<LocalConnectorRuntimeResolution>;
}

export interface ResolvedLocalRuntimeConfiguration {
  readonly profiles?: readonly import("../configuration/agent-profile.ts").ResolvedAgentProfile[];
  readonly skillDiagnostics?: readonly SkillLoadDiagnostic[];
  readonly modelConfiguration?: ResolvedLocalModelConfiguration;
  readonly customSkillDirectories: readonly string[];
  readonly skillPackageDeclarations?: SkillServiceOptions["skillPackageDeclarations"];
  readonly mcpServers: readonly McpServerRegistration[];
  readonly mcpRevisions?: Readonly<Record<string,number>>;
  readonly integrationEnvironment: Readonly<Record<string, string | undefined>>;
  /** Account-scoped web search configuration. The API key is resolved only
   * inside the Runtime factory and is never part of the management projection. */
  readonly webSearch?: WebToolsOptions;
  /** Safe account configuration state, retained even when executable tools cannot load. */
  readonly webSearchAvailability?: {
    readonly enabled: boolean;
    readonly credentialConfigured: boolean;
    readonly unavailableReason?: string;
  };
  readonly memory?: { readonly enabled: boolean; readonly settlementModelKey?: string };
}

export interface LocalRuntimeDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly storageKey: string;
  readonly isDefault: boolean;
}

/** A configured MCP source that could not be loaded for this Runtime. The
 * source remains configured, while its tools are omitted until it recovers. */
export interface LocalRuntimeMcpDiagnostic {
  readonly key: string;
  readonly displayName?: string;
  readonly message: string;
}

/** Transitional trusted-host API for the existing Supervisor, not a UI API. */
export interface LocalDeployment {
  readonly module: import("@zhujun/agentloop-agent").AgentModule;
  readonly releaseId:string;
  /** Verified host paths and fixed service sources, never accepted from Desktop requests. */
  /** Only trusted host registrations may opt into account configuration or adapt scoped MCP tools. */
  readonly configurable?: boolean;
  readonly iconKey?: string;
  readonly prepareMcp?: import("@zhujun/agentloop-agent").AgentMcpAdapter;
  readonly moduleRoot?:string;
  readonly python?:string;
  readonly nodeModules?:readonly string[];
  readonly serviceConnectionIds?:readonly string[];
  readonly context?:import("@zhujun/agentloop-agent").AgentModuleContext;
  readonly enabled:()=>boolean;
}
export interface LocalRuntimeControl extends LocalRuntimeDefinition {
  readonly binding?:import("@zhujun/agentloop-agent").AgentExecutionBinding;
  readonly agents?: ReadonlyMap<string,LocalRuntimeControl>;
  /** Stage an idle host's replacement. Publish only after the profile transaction commits. */
  readonly prepareAgent?: (profile: import("../configuration/agent-profile.ts").ResolvedAgentProfile) =>
    Promise<{ commit(): Promise<void>; discard(): Promise<void> }>;
  readonly deployment?:LocalDeployment;
  readonly profile?:import("../configuration/agent-profile.ts").ResolvedAgentProfile;
  readonly assertCurrentAccess?: () => void;
  readonly capabilities?: () => { executor?: ReturnType<typeof import("@zhujun/agentloop-agent").executorSummary>; mcp: {key:string; operations:string[]; state:string}[]; skills:string[];
    builtinSkills?: { name:string; description:string; origin:"agent"|"kernel" }[];
    reason?:string; unavailable?:Record<string,string> };
  readonly executorVerification?: RuntimeExecutorVerification;
  readonly skillDiagnostics?: readonly SkillLoadDiagnostic[];
  readonly mcpDiagnostics?: readonly LocalRuntimeMcpDiagnostic[];
  readonly database: AppDatabase;
  readonly runtimeState?: RuntimePersistence;
  readonly executionRuntimeId?: string;
  readonly runs: RunService;
  readonly scopes: LocalDirectoryScopeStore;
  readonly modelKeys: readonly string[];
  readonly assertModelAvailable?: (modelKey: string) => void;
  readonly connectorConnectionIds: readonly string[];
  readonly activeRunIds: Set<string>;
  readonly memory?: { readonly store: MemoryStore; readonly tenantId: string };
  readonly close?: () => Promise<void>;
}

type KernelOptions = ConstructorParameters<typeof RunService>[0];
export interface LocalRuntimeExecutionPolicy {
  readonly stepExecutionStrategy?: KernelOptions["stepExecutionStrategy"];
  readonly practiceProfileCatalog?: KernelOptions["practiceProfileCatalog"];
}

/** Optional host tools; schemas and capability metadata remain RuntimeTool-owned. */
export interface LocalRuntimeToolContribution {
  /** When present, refresh before discovery and read current tools and package roots from the contribution. */
  readonly prepare?: () => Promise<void>;
  readonly tools: readonly import("@zhujun/agentloop").RuntimeTool<unknown>[];
  /** Trusted installed Skill packages contributed by the same host resource. */
  readonly skillPackageRoots?: readonly string[];
  readonly capabilitySnapshots?: import("@zhujun/agentloop").RuntimeCapabilitySnapshotProvider;
  readonly close?: () => Promise<void>;
}

export interface LocalAgentAccess {
  /** Monotonic per account and binding. Advance also on revoke and restore. */
  readonly revision: number;
  readonly mcpBindings?: readonly import("@zhujun/agentloop-agent").AgentMcpBinding[];
  readonly connectorConnectionIds?: readonly string[];
  readonly skillNames?: readonly string[];
}

export interface LocalRuntimeHostOptions {
  readonly agentAccess?: (runtime: LocalRuntimeDefinition, binding: import("@zhujun/agentloop-agent").AgentExecutionBinding) => LocalAgentAccess;
  readonly agents?:(runtime:LocalRuntimeDefinition)=>readonly LocalDeployment[];
  readonly databasePath: string;
  /** Per-device Runtime state configuration. The callback must isolate each Runtime namespace/file. */
  readonly stateConfig?: (definition: LocalRuntimeDefinition) => RuntimeStateConfig;
  readonly runtimeDataRoot?: string;
  readonly skillPackageStoreRoot: string;
  readonly extensionBaseDirectory?: string;
  readonly providerConfigPath?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly integrationEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly executionLimits?: KernelOptions["executionLimits"];
  readonly planningMaxTurns?: number;
  readonly stepMaxTurns?: number;
  readonly executorRequirements?: import("@zhujun/agentloop-agent").AgentExecutorRequirements;
  readonly computerCommandEnvironment?: Readonly<Record<string, string>>;
  readonly computerCommandSandbox?: KernelOptions["computerCommandSandbox"];
  readonly runEventLogSink?: (runtime: LocalRuntimeDefinition, line: string) => void;
  readonly loadExecutionPolicy?: () => Promise<LocalRuntimeExecutionPolicy>;
  readonly identity?: LocalIdentityPort;
  readonly models?: LocalModelProviderPort;
  readonly cloudModelFactory?: ModelFactory;
  readonly databases?: LocalRuntimeDatabaseRegistry;
  readonly webToolsOptions?: WebToolsOptions;
  readonly createToolContribution?: (runtime: LocalRuntimeDefinition,
    results: Pick<import("@zhujun/agentloop").RuntimeResultRepository, "readAuthorized">) => Promise<LocalRuntimeToolContribution>;
}

export class LocalRuntimeSupervisorError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
