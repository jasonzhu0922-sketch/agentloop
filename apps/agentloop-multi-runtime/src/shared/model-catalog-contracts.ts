/** Additive platform model distribution protocol; never a browser-supplied provider endpoint at task submission. */
export interface ModelConfiguration {
  defaultProvider?: string;
  defaultModelKey: string;
  providers: Record<string, Record<string, unknown>>;
  models: Record<string, Record<string, unknown>>;
}
export interface ModelCatalogRevision {
  schema: "agentloop.modelCatalog/v1";
  revision: number;
  configuration: ModelConfiguration;
  credentialRefs: Record<string, string>;
  createdAt: number;
}
export interface ImageConnection { baseUrl: string; model: string; apiKey: string; protocol?: "responses" | "seektoken-jobs" }
export function imageApiBase({ baseUrl, protocol }: Pick<ImageConnection, "baseUrl" | "protocol">) {
  const base = baseUrl.replace(/\/+$/, "");
  return protocol === "seektoken-jobs" && !base.endsWith("/v1") ? base + "/v1" : base;
}
export interface HostModelConfiguration {
  imageEnabled?: boolean;
  schema: "agentloop.hostModelConfiguration/v1";
  revision: number;
  configuration: ModelConfiguration;
  /** Scoped provider secrets. Never serialize into Run history or public catalog. */
  credentials: Record<string, string>;
}
