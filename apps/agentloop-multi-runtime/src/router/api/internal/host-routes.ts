import { parseActiveRunSettings } from "../../../shared/run-settings-contracts.ts";
import type { HostRouterHttpContext } from "../contracts.ts";
import { json, record, readJson, positiveInteger, nonNegativeInteger, runtimeStatus } from "../shared/http-support.ts";
import type { RuntimeDispatchEnvelope } from "../../../shared/contracts.ts";

export async function handleHostRoutes(context: HostRouterHttpContext): Promise<void> {
  const { request, response, url, router, options } = context;
  if(request.method==="POST" && url.pathname==="/v1/internal/builtin-deployment" && options.builtinDeployment){
    const body=record(await readJson(request),"deployment request");
    if(typeof body.runtimeId!=="string") throw new TypeError("runtimeId required");
    return json(response,200,options.builtinDeployment(body.runtimeId,request.headers.authorization));
  }
  if (request.method === "POST" && url.pathname === "/v1/internal/agent-skills") {
    if (!options.registerRuntimeSkills) return json(response, 503, { error: "agent_skill_catalog_unavailable" });
    return json(response, 200, await options.registerRuntimeSkills(await readJson(request), request.headers.authorization));
  }
  if (request.method === "POST" && url.pathname === "/v1/internal/integrations") {
    if (!options.integrationConfiguration) return json(response, 404, { error: "integrations_not_supported" });
    return json(response, 200, await options.integrationConfiguration(await readJson(request), request.headers.authorization));
  }
  if (request.method === "POST" && url.pathname === "/v1/internal/run-settings") {
    if (!options.runSettingsConfiguration) return json(response, 404, { error: "run_settings_not_supported" });
    return json(response, 200, await options.runSettingsConfiguration(await readJson(request), request.headers.authorization));
  }
  if (request.method === "POST" && url.pathname === "/v1/internal/model-configuration") {
    if (!options.modelConfiguration) return json(response, 503, { error: "model_catalog_not_configured" });
    return json(response, 200, await options.modelConfiguration(await readJson(request), request.headers.authorization));
  }
  if (request.method === "POST" && url.pathname === "/v1/internal/module-access") {
    if (!options.moduleAccess) return json(response, 503, { error: "module_access_unavailable" });
    return json(response, 200, await options.moduleAccess(await readJson(request), request.headers.authorization));
  }
  if (request.method === "POST" && url.pathname === "/v1/internal/agent-authorization") {
    if (!options.authorizeRuntimeDispatch) return json(response, 503, { error: "platform_authorization_unavailable" });
    await options.authorizeRuntimeDispatch(await readJson(request) as RuntimeDispatchEnvelope, request.headers.authorization);
    return json(response, 204, undefined);
  }
  const attachmentMatch = url.pathname.match(/^\/v1\/internal\/attachments\/([^/]+)$/);
  if (request.method === "GET" && attachmentMatch !== null) {
    if (options.attachments === undefined) return json(response, 501, { error: "attachments_not_configured" });
    const bindingHeader = request.headers["x-agentloop-dispatch"];
    await options.authorizeRuntimeAttachment?.(decodeURIComponent(attachmentMatch[1]), request.headers.authorization, typeof bindingHeader === "string" ? bindingHeader : undefined);
    if (options.authorizeRuntimeAttachment === undefined && (options.runtimeAttachmentToken === undefined || request.headers.authorization !== `Bearer ${options.runtimeAttachmentToken}`)) {
      return json(response, 401, { error: "attachment_read_unauthorized" });
    }
    const result = await options.attachments.readForRuntime(decodeURIComponent(attachmentMatch[1]));
    response.statusCode = 200;
    response.setHeader("content-type", result.attachment.mediaType);
    response.setHeader("content-length", result.content.length);
    response.end(result.content);
    return;
  }
  const heartbeatMatch = url.pathname.match(/^\/v1\/internal\/runtimes\/([^/]+)\/heartbeat$/);
  if (request.method === "POST" && heartbeatMatch !== null) {
    if (router.heartbeat === undefined) return json(response, 501, { error: "heartbeats_not_configured" });
    if (!options.authorizeRuntime && (options.runtimeDispatchToken === undefined || request.headers.authorization !== `Bearer ${options.runtimeDispatchToken}`)) {
      return json(response, 401, { error: "runtime_heartbeat_unauthorized" });
    }
    const body = record(await readJson(request), "request body");
    await options.authorizeRuntime?.(decodeURIComponent(heartbeatMatch[1]), request.headers.authorization, body.instances);
    await router.heartbeat({
      runtimeId: decodeURIComponent(heartbeatMatch[1]),
      ...(body.instances === undefined ? {} : {
        activeAssignmentIds: body.activeAssignmentIds as string[] | undefined,
        instances: body.instances as import("../../ports/control-plane-contracts.ts").InstanceHeartbeat[],
        generation:positiveInteger(body.generation,"generation"), sequence: positiveInteger(body.sequence,"sequence") }),
      status: runtimeStatus(body.status),
      activeRunCount: nonNegativeInteger(body.activeRunCount, "activeRunCount"),
      queuedRunCount: nonNegativeInteger(body.queuedRunCount, "queuedRunCount"),
      ...(body.maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns: positiveInteger(body.maxConcurrentRuns, "maxConcurrentRuns") }),
      ...(body.runSettings === undefined ? {} : { runSettings: parseActiveRunSettings(body.runSettings) }),
      observedAt: Date.now(),
    });
    return json(response, 204, undefined);
  }
  return json(response, 404, { error: "not_found" });

}
