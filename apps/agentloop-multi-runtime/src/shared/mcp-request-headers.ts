import type { McpRequestHeader } from "./integration-contracts.ts";

const reserved = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie", "host", "connection", "content-length", "content-type", "accept", "transfer-encoding", "upgrade", "te", "trailer"]);
export const MCP_USER_ATTRIBUTES = ["userNumber", "userId", "email"] as const;
export function parseMcpRequestHeaders(value: unknown): readonly McpRequestHeader[] {
  if (!Array.isArray(value) || value.length > 32) throw new Error("invalid_mcp_request_headers");
  const names = new Set<string>();
  return value.map(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid_mcp_request_headers");
    const row = raw as Record<string, unknown>, name = row.name;
    if (typeof name !== "string" || name.length > 100 || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name) || reserved.has(name.toLowerCase()) || name.toLowerCase().startsWith("mcp-") || names.has(name.toLowerCase())) throw new Error("invalid_mcp_request_headers");
    names.add(name.toLowerCase());
    if (row.source === "static" && Object.keys(row).every(key => ["name", "source", "value"].includes(key)) && validHeaderValue(row.value)) return { name, source: "static", value: row.value as string };
    if (row.source === "userAttribute" && Object.keys(row).every(key => ["name", "source", "attribute"].includes(key)) && MCP_USER_ATTRIBUTES.includes(row.attribute as typeof MCP_USER_ATTRIBUTES[number])) return { name, source: "userAttribute", attribute: row.attribute as typeof MCP_USER_ATTRIBUTES[number] };
    throw new Error("invalid_mcp_request_headers");
  });
}
export function validHeaderValue(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && value === value.trim() && /^[\x20-\x7e]+$/.test(value);
}
