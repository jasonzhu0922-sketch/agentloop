/** Platform wire/SPI contracts. No business implementation or credentials. */
export interface AgentManifest {
  readonly schema: "agentloop.agentManifest/v1";
  readonly agentId: string;
  readonly displayName: string;
  readonly description: string;
  readonly capabilities: readonly string[];
}
export interface AgentRelease {
  readonly schema: "agentloop.agentRelease/v1" | "agentloop.agentRelease/v2";
  readonly skillBindings?: readonly import("./skills/contracts.ts").AgentSkillBinding[];
  readonly agentId: string;
  readonly releaseId: string;
  readonly module: { readonly specifier: string; readonly sha256: string };
  /** Build timestamp in Unix milliseconds, supplied by the package producer. */
  readonly packagedAt?: number;
  readonly kernel: string;
  readonly skills: string;
  readonly python: string;
  readonly executionConfig: string;
  /** Historical deployment metadata; platform model access uses the shared current catalog. */
  readonly modelKeys: readonly string[];
  /** Historical reference only; new tasks use the shared platform catalog, Runs pin their own revision. */
  readonly modelCatalogRevision?: number;
  /** Required only when this release has deployments in more than one storage domain. */
  readonly defaultStorageDomainId?: string;
}
export interface AgentSkillSummary {
  readonly versionId?: string;
  readonly packageHash?: string;
  readonly name: string;
  readonly displayName?: string;
  readonly description: string;
}
export interface AgentAuthorizationOptions {
  readonly agentId: string;
  readonly releaseId?: string;
  /** Missing means the Agent has not reported its loaded Skills; [] means no Skills. */
  readonly skills?: readonly AgentSkillSummary[];
  readonly configurationIssue?: string;
}
/** Agent-wide policy; user access is a separate allow/deny decision. */
export interface AgentSettings {
  readonly agentId: string;
  readonly storageDomainId?: string;
  /** Central MCP selection. Missing preserves deployment-file behavior until the central catalog is saved. */
  readonly mcpServerKeys?: readonly string[];
  readonly skillNames: readonly string[];
  /** Immediate narrowing only; deployed content is owned by AgentRelease. */
  readonly suspendedSkillIds?: readonly string[];
  readonly revision: number;
}
/** Managed identity for the existing built-in Host pool; not a fabricated v2 deployment. */
export interface BuiltinAgentRegistration {
  readonly schema: "agentloop.builtinAgent/v1";
  readonly agentId: "general-agent";
  readonly scope: AgentExecutionScope;
  readonly runtimeIds: readonly string[];
  readonly defaultAccess: true;
}
export interface UserAgentAccess {
  readonly tenantId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly enabled: boolean;
}
export interface AgentExecutionScope {
  readonly agentId: string;
  readonly releaseId: string;
  readonly storageDomainId: string;
}
export interface AgentExecutionBinding extends AgentExecutionScope {
  readonly runtimeId: string;
  readonly protocolVersion: 2;
}
export interface AgentDeployment extends AgentExecutionBinding {
  readonly endpoint: string;
  /** Secret reference only; value resolved outside persisted public configuration. */
  readonly serviceTokenEnv: string;
  readonly modelKeys: readonly string[];
  readonly capabilities: readonly string[];
}
export interface AgentSummary extends AgentManifest {
  readonly activeReleaseId: string;
}
export class PlatformError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, statusCode = 409) { super(code); this.code = code; this.statusCode = statusCode; }
}
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export function assertScope(value: unknown): asserts value is AgentExecutionScope {
  if (!value || typeof value !== "object") throw new PlatformError("execution_scope_required", 400);
  for (const key of ["agentId", "releaseId", "storageDomainId"]) {
    const text = (value as Record<string, unknown>)[key];
    if (typeof text !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,190}$/.test(text)) throw new PlatformError(`invalid_${key}`, 400);
  }
}
export const LEGACY_GENERAL_SCOPE: AgentExecutionScope = Object.freeze({ agentId: "general-agent", releaseId: "legacy-general-v1", storageDomainId: "legacy-general" });

export function executionScope(value: AgentExecutionScope): AgentExecutionScope {
  return { agentId: value.agentId, releaseId: value.releaseId, storageDomainId: value.storageDomainId };
}
