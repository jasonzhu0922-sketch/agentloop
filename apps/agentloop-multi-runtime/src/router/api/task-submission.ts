import { assertCloudTask } from "../service/cloud-task-policy.ts";
import type { FileAttachmentBroker } from "../attachments/attachment-broker.ts";
import type { DataPolicy, ExecutionTarget, SubmitConversationTask } from "../../shared/contracts.ts";
import type { Principal } from "../identity/service.ts";

export interface RouterAttachmentBroker {
  upload(input: Parameters<FileAttachmentBroker["upload"]>[0]): ReturnType<FileAttachmentBroker["upload"]>;
  resolveForTask(input: Parameters<FileAttachmentBroker["resolveForTask"]>[0]): ReturnType<FileAttachmentBroker["resolveForTask"]> | Promise<ReturnType<FileAttachmentBroker["resolveForTask"]>>;
  readForRuntime(id: string): ReturnType<FileAttachmentBroker["readForRuntime"]>;
}

/** Authenticated task construction. Browser input becomes a Router-neutral dispatch contract here. */
export async function taskFromRequest(
  body: unknown, principal: Principal, attachments: RouterAttachmentBroker | undefined, requireV2: boolean | "v3" = false,
): Promise<SubmitConversationTask> {
  const value = record(body, "request body");
  if (requireV2 === "v3" && (value.schema !== "agentloop.task/v3" || typeof value.agentId !== "string" || !value.agentId)) throw new TypeError("agentloop.task/v3 requires agentId");
  if (requireV2 !== "v3" && value.agentId !== undefined && value.agentId !== "general-agent") throw new TypeError("business agents require agentloop.task/v3");
  if (requireV2 === true && value.schema !== "agentloop.task/v2") throw new TypeError("schema must be agentloop.task/v2");
  if (requireV2 && (value.executionTarget === undefined || value.dataPolicy === undefined)) throw new TypeError("agentloop.task/v2 requires executionTarget and dataPolicy");
  for (const field of ["tenantId", "ownerUserId", "userId", "releaseId", "storageDomainId", "binding", "subject", "authorization"]) if (Object.hasOwn(value, field)) throw new TypeError(`${field} is derived from the authenticated session`);
  if (Object.hasOwn(value, "visibleDirectories")) throw new TypeError("visibleDirectories are disabled for the cloud multi-runtime application");
  if (Object.hasOwn(value, "conversationIntent")) throw new TypeError("conversationIntent is Runtime-owned and cannot be supplied by callers");
  if (Object.hasOwn(value, "resourceRefs")) throw new TypeError("resourceRefs are Router-owned; submit attachmentIds instead");
  assertCloudTask(value);
  const executionTarget = parseExecutionTarget(value.executionTarget ?? { kind: "cloud_pool" });
  const dataPolicy = parseDataPolicy(value.dataPolicy ?? { mode: "cloud" });
  if (typeof value.requestedModelKey !== "string" || value.requestedModelKey.trim().length === 0) throw conflict("model_required: choose a model before sending");
  if (executionTarget.kind === "cloud_pool" && value.requestedModelKey.trim().startsWith("local:")) throw conflict("local_model_requires_local_runtime: cloud execution cannot use a device-local model");
  if (executionTarget.kind === "cloud_pool" && dataPolicy.mode !== "cloud") throw conflict("cloud_data_policy_required: cloud execution requires dataPolicy.mode=cloud");
  const identity = identityFromPrincipal(principal);
  const attachmentIds = value.attachmentIds === undefined ? [] : stringArray(value.attachmentIds, "attachmentIds");
  if (attachmentIds.length > 0 && attachments === undefined) throw new TypeError("attachments are not configured");
  const conversationId = stringValue(value.conversationId, "conversationId");
  const resourceRefs = await (attachments?.resolveForTask({ ...identity, conversationId, attachmentIds }) ?? []);
  return {
    ...identity, agentId: requireV2 === "v3" ? stringValue(value.agentId, "agentId") : "general-agent", conversationId, clientMessageId: stringValue(value.clientMessageId, "clientMessageId"), input: stringValue(value.input, "input"), executionTarget, dataPolicy,
    ...(value.requestedRuntimeId === undefined ? {} : { requestedRuntimeId: stringValue(value.requestedRuntimeId, "requestedRuntimeId") }),
    ...(value.requestedProfile === undefined ? {} : { requestedProfile: value.requestedProfile as SubmitConversationTask["requestedProfile"] }),
    ...(value.requiredCapabilities === undefined ? {} : { requiredCapabilities: stringArray(value.requiredCapabilities, "requiredCapabilities") }),
    ...(value.requestedModelKey === undefined ? {} : { requestedModelKey: stringValue(value.requestedModelKey, "requestedModelKey") }),
    // Cloud tasks need the normal Agent toolset, including workspace writes
    // and commands. Host/module policies still authorize each execution;
    // browser-supplied flags do not define the server's tool policy.
    allowDangerousTools: true, resourceRefs,
  };
}

export function identityFromRequest(body: unknown, principal: Principal): { readonly tenantId: string; readonly ownerUserId: string } {
  const value = record(body, "request body");
  for (const field of ["tenantId", "ownerUserId", "userId"]) if (Object.hasOwn(value, field)) throw new TypeError(`${field} is derived from the authenticated session`);
  return identityFromPrincipal(principal);
}

function identityFromPrincipal(principal: Principal) { return { tenantId: principal.tenantId, ownerUserId: principal.userId }; }
function parseExecutionTarget(value: unknown): ExecutionTarget { const target = record(value, "executionTarget"); if (target.kind === "cloud_pool") { if (target.profile !== undefined && target.profile !== "general" && target.profile !== "artifact") throw new TypeError("executionTarget.profile is invalid"); if (target.region !== undefined) stringValue(target.region, "executionTarget.region"); return { kind: "cloud_pool", ...(target.profile === undefined ? {} : { profile: target.profile }), ...(target.region === undefined ? {} : { region: target.region as string }) }; } throw new TypeError("executionTarget.kind must be cloud_pool"); }
function parseDataPolicy(value: unknown): DataPolicy { const policy = record(value, "dataPolicy"); if (policy.mode === "cloud") return { mode: policy.mode }; throw new TypeError("dataPolicy.mode must be cloud"); }
function record(value: unknown, label: string): Record<string, unknown> { if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`); return value as Record<string, unknown>; }
function stringValue(value: unknown, field: string): string { if (typeof value !== "string" || value.length === 0 || value.length > 200_000) throw new TypeError(`${field} must be a non-empty string`); return value; }
function stringArray(value: unknown, field: string): readonly string[] { if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) throw new TypeError(`${field} must be a string array`); return value as string[]; }
function conflict(message: string): Error { return Object.assign(new Error(message), { statusCode: 409 }); }
