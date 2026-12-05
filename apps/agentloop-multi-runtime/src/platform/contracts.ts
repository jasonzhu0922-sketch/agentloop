/** Platform wire/SPI contracts. No business implementation or credentials. */
export interface AgentManifest {
  readonly schema: "agentloop.agentManifest/v1";
  readonly agentId: string;
  readonly displayName: string;
  readonly description: string;
  readonly capabilities: readonly string[];
}
export interface AgentRelease {
  readonly schema: "agentloop.agentRelease/v1";
  readonly agentId: string;
  readonly releaseId: string;
  readonly module: { readonly specifier: string; readonly sha256: string };
  readonly kernel: string;
  readonly skills: string;
  readonly python: string;
  readonly executionConfig: string;
  readonly modelKeys: readonly string[];
  /** Optional central catalog reference. Existing releases retain deployment-file compatibility. */
  readonly modelCatalogRevision?: number;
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
export interface AgentGrant {
  readonly tenantId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly storageDomainId: string;
  readonly enabled: boolean;
  readonly skillNames?: readonly string[];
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
