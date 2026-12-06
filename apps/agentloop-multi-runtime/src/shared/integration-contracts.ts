import type { McpServerRegistration } from "@zhujun/agentloop";
export interface PlatformMcpServer {
  key: string;
  displayName: string;
  url: string;
  transport?: "http";
  timeoutMs?: number;
  /** Preferred initialize version; absent uses the client default and normal negotiation. */
  protocolVersion?: string;
  aliases?: readonly string[];
  capabilities?: McpServerRegistration["capabilities"];
  enabled: boolean;
  authKind: "none" | "bearer" | "api_key_header" | "query_parameter";
  authName?: string;
  secret?: string;
  trust: "trusted" | "untrusted";
}
export interface PlatformWebSearch {
  enabled: boolean;
  searchProvider: "bocha" | "baidu" | "bing";
  searchEndpoint?: string;
  searchApiKey?: string;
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
}
