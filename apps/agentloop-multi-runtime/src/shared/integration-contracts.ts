import type { McpServerRegistration, WebSearchConfiguration, WebSearchAuth } from "@zhujun/agentloop";
export type McpUserAttribute = "userNumber" | "userId" | "email";
export type McpRequestHeader = { name: string } & (
  { source: "static"; value: string } | { source: "userAttribute"; attribute: McpUserAttribute }
);
export interface PlatformMcpServer {
  key: string;
  displayName: string;
  url: string;
  transport?: "http";
  timeoutMs?: number;
  /** Preferred initialize version; absent uses the client default and normal negotiation. */
  protocolVersion?: string;
  aliases?: readonly string[];
  operationCapabilities?: McpServerRegistration["operationCapabilities"];
  enabled: boolean;
  authKind: "none" | "bearer" | "api_key_header" | "query_parameter";
  authName?: string;
  secret?: string;
  trust: "trusted" | "untrusted";
  requestHeaders?: readonly McpRequestHeader[];
}
export interface PlatformWebSearch extends WebSearchConfiguration {
  enabled: boolean;
  searchAuth: WebSearchAuth;
}
export interface IntegrationConfiguration {
  mcpServers?: PlatformMcpServer[];
  webSearch?: PlatformWebSearch;
}
export interface HostIntegrationConfiguration {
  schema: "agentloop.hostIntegrations/v1";
  revision: number;
  mcpServers?: McpServerRegistration[];
  webSearch?: PlatformWebSearch;
  stamps: Record<string, string>;
  /** Declarative bindings only; values are resolved from an authorized dispatch at execution. */
  mcpRequestHeaders?: Record<string, readonly McpRequestHeader[]>;
  executionHeaders?: Record<string, string>;
}
