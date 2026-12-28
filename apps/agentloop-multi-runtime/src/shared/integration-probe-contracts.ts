import type { McpServerRegistration } from "@zhujun/agentloop";
import type { PlatformWebSearch } from "./integration-contracts.ts";
export type IntegrationProbePayload = { kind: "mcp"; server: McpServerRegistration } | { kind: "search"; search: PlatformWebSearch; query: string };
export interface IntegrationProbeResult {
  kind: "mcp" | "search";
  status: "success" | "warning" | "failure";
  stage: string;
  summary: string;
  elapsedMs: number;
  checkedAt: number;
  runtimeId: string;
  protocolVersion?: string;
  toolCount?: number;
  toolNames?: string[];
  resultCount?: number;
}
/** Never forward credentials from provider errors or reflected tool names into admin responses. */
export function probeSecrets(payload: IntegrationProbePayload): string[] {
  if (payload.kind === "search") return [payload.search.searchApiKey, payload.search.searchSecretKey, ...Object.values(payload.search.searchRequest?.headers ?? {})].filter((value): value is string => !!value);
  const auth = payload.server.auth;
  const headers = Object.values(payload.server.headers ?? {});
  if (auth?.kind === "query_parameter" || auth?.kind === "api_key_header") return [...headers, auth.value];
  if (auth?.kind === "custom_headers" || auth?.kind === "headers") return [...headers, ...Object.values(auth.headers).flatMap(value => [value, value.replace(/^Bearer\s+/i, "")])];
  return headers;
}
export function safeProbeText(value: string, secrets: readonly string[], max = 500): string {
  let text = value;
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (const encoded of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) text = text.split(encoded).join("[REDACTED]");
  }
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").slice(0, max);
}
