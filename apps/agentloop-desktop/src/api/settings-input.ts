import type { LocalRuntimeConfigurationInput, LocalRuntimeMcpServerInput, LocalRuntimeMemoryConfigurationInput, LocalRuntimeDeviceStorageInput, LocalWebSearchConfigurationInput, SkillImportFile } from "@zhujun/agentloop-local-runtime";
import { HttpError } from "../security/loopback.ts";

export function record(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) throw new HttpError(400, "settings_input_invalid");
  return value as Record<string, unknown>;
}
function string(value: unknown, max = 200, optional = false) {
  if (optional && value === undefined) return;
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new HttpError(400, "settings_input_invalid");
}
function strings(value: unknown, max = 100) {
  if (!Array.isArray(value) || value.length > max) throw new HttpError(400, "settings_input_invalid");
  for (const v of value) string(v);
}
export function mcpInput(value: unknown): LocalRuntimeMcpServerInput {
  const s = record(value, ["id", "displayName", "key", "transport", "url", "protocolVersion", "timeoutMs", "auth", "toolAllowlist", "toolBlocklist", "trust", "aliases", "operationCapabilities"]);
  string(s.id, 200, true); string(s.displayName, 100); string(s.key); string(s.url, 4096); string(s.protocolVersion, 100, true);
  if (s.transport !== "http" || (s.timeoutMs !== undefined && (!Number.isSafeInteger(s.timeoutMs) || Number(s.timeoutMs) < 100 || Number(s.timeoutMs) > 600_000))) throw new HttpError(400, "mcp_configuration_invalid");
  let endpoint: URL; try { endpoint = new URL(s.url as string); } catch { throw new HttpError(400, "mcp_configuration_invalid"); }
  // URLs are public metadata: credentials belong only in the auth input.
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new HttpError(400, "mcp_url_must_not_contain_credentials_or_query");
  for (const k of ["toolAllowlist", "toolBlocklist", "aliases"]) if (s[k] !== undefined) strings(s[k]);
  if (s.trust !== undefined && !["trusted", "untrusted"].includes(s.trust as string)) throw new HttpError(400, "mcp_configuration_invalid");
  if (s.operationCapabilities !== undefined && (!Array.isArray(s.operationCapabilities) || s.operationCapabilities.length > 30)) throw new HttpError(400, "mcp_configuration_invalid");
  const a = record(s.auth, ["kind", "token", "value", "password", "headerName", "username", "parameterName", "headers", "headerNames"]);
  const authFields: Record<string, string[]> = { none: [], bearer: ["token"], api_key_header: ["headerName", "value"], basic: ["username", "password"], query_parameter: ["parameterName", "value"], custom_headers: ["headers", "headerNames"] };
  if (typeof a.kind !== "string" || !Object.hasOwn(authFields, a.kind)) throw new HttpError(400, "mcp_configuration_invalid");
  record(a, ["kind", ...authFields[a.kind]!]);
  for (const k of ["token", "value", "password"]) string(a[k], 16000, true);
  for (const k of ["headerName", "parameterName"]) if (a.kind === (k === "headerName" ? "api_key_header" : "query_parameter")) {
    string(a[k]); if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(a[k] as string)) throw new HttpError(400, "mcp_configuration_invalid");
  }
  if (a.kind === "basic") string(a.username);
  if (a.kind === "custom_headers") {
    if (a.headerNames !== undefined) strings(a.headerNames, 20);
    if (a.headers !== undefined) {
      const h = a.headers;
      if (!h || typeof h !== "object" || Array.isArray(h) || Object.keys(h).length > 20) throw new HttpError(400, "mcp_configuration_invalid");
      for (const [k, v] of Object.entries(h)) { if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(k)) throw new HttpError(400, "mcp_configuration_invalid"); string(v, 16000); }
    }
  }
  return s as unknown as LocalRuntimeMcpServerInput;
}
export function agentProfileInput(value:unknown): import("@zhujun/agentloop-local-runtime").LocalAgentProfile {
  const profile=record(value,["runtimeId","agentId","displayName","description","knowledge","iconKey","revision",
    "skillPackageIds","mcpServerIds","connectorConnectionIds"]);
  string(profile.runtimeId); string(profile.displayName,100); string(profile.iconKey);
  if(typeof profile.agentId!=="string" || profile.agentId.length>200 ||
    typeof profile.description!=="string" || profile.description.length>1000 ||
    typeof profile.knowledge!=="string" || profile.knowledge.length>16000 ||
    !Number.isSafeInteger(profile.revision) || Number(profile.revision)<0)
    throw new HttpError(400,"agent_profile_invalid");
  for(const list of [profile.skillPackageIds,profile.mcpServerIds,profile.connectorConnectionIds]){
    strings(list,200);
    if(new Set(list as string[]).size!==(list as string[]).length) throw new HttpError(400,"agent_profile_invalid");
  }
  return profile as unknown as import("@zhujun/agentloop-local-runtime").LocalAgentProfile;
}

export function configurationInput(value: unknown): LocalRuntimeConfigurationInput {
  const c = record(value, ["iconKey", "skillPackageIds", "mcpServerIds"]);
  if (c.iconKey !== undefined) string(c.iconKey, 40);
  if (!Array.isArray(c.skillPackageIds) || c.skillPackageIds.length > 200) throw new HttpError(400, "settings_input_invalid");
  for (const id of c.skillPackageIds) string(id);
  if (!Array.isArray(c.mcpServerIds) || c.mcpServerIds.length > 30) throw new HttpError(400, "settings_input_invalid");
  for (const id of c.mcpServerIds) string(id);
  return { ...(c.iconKey === undefined ? {} : { iconKey: c.iconKey as string }), skillPackageIds: c.skillPackageIds as string[], mcpServerIds: c.mcpServerIds as string[] };
}
export function memoryInput(value: unknown): LocalRuntimeMemoryConfigurationInput {
  const memory = record(value, ["enabled", "settlementModelKey"]);
  if (typeof memory.enabled !== "boolean") throw new HttpError(400, "memory_configuration_invalid");
  if (memory.settlementModelKey !== undefined) string(memory.settlementModelKey);
  if (!memory.enabled && memory.settlementModelKey !== undefined) throw new HttpError(400, "memory_model_requires_memory_enabled");
  return memory as LocalRuntimeMemoryConfigurationInput;
}
export function storageInput(value: unknown): LocalRuntimeDeviceStorageInput {
  const storage = record(value, ["workspaceRoot", "uploadStorageRoot"]);
  string(storage.workspaceRoot, 4096); string(storage.uploadStorageRoot, 4096);
  return { workspaceRoot: storage.workspaceRoot as string, uploadStorageRoot: storage.uploadStorageRoot as string };
}
export function webSearchInput(value: unknown): LocalWebSearchConfigurationInput {
  const search = record(value, ["enabled", "searchProvider", "searchEngine", "searchEndpoint", "searchApiKey", "searchSecretKey", "searchAuth", "searchRequest", "searchResponse"]);
  if (typeof search.enabled !== "boolean") throw new HttpError(400, "web_search_configuration_invalid");
  return search as LocalWebSearchConfigurationInput;
}
function base64(value: unknown, max: number): Buffer {
  if (typeof value !== "string" || value.length > Math.ceil(max / 3) * 4 || value.length % 4 !== 0) throw new HttpError(400, "skill_content_invalid");
  const content = Buffer.from(value, "base64");
  if (content.length > max || content.toString("base64") !== value) throw new HttpError(400, "skill_content_invalid");
  return content;
}
export function skillImportInput(body: Record<string, unknown>): { files: SkillImportFile[] } | { zip: Buffer } {
  record(body, ["files", "zipBase64"]);
  if (body.zipBase64 !== undefined) { if (body.files !== undefined) throw new HttpError(400, "settings_input_invalid"); return { zip: base64(body.zipBase64, 16 * 1024 * 1024) }; }
  if (!Array.isArray(body.files) || !body.files.length || body.files.length > 1000) throw new HttpError(400, "settings_input_invalid");
  let total = 0;
  const files = body.files.map(file => { const f = record(file, ["path", "contentBase64"]); string(f.path, 1000); const content = base64(f.contentBase64, 8 * 1024 * 1024); total += content.length; return { path: f.path as string, content }; });
  if (total > 32 * 1024 * 1024) throw new HttpError(413, "body_too_large");
  return { files };
}
