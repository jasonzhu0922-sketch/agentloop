import type { UserRouterHttpContext } from "../contracts.ts";
import { json, record, readJson, identityFromHeaders, stringValue, optionalString, base64, positiveInteger, pageInteger, assignmentIdFromPath, streamEvents } from "../shared/http-support.ts";
import { assertUploadedSourceContent } from "@zhujun/agentloop";
import { identityFromRequest, taskFromRequest } from "../task-submission.ts";

export async function handleUserRoutes(context: UserRouterHttpContext): Promise<void> {
  const { request, response, url, principal, router, options } = context;
  if (request.method === "POST" && url.pathname === "/v1/auth/presence") {
    if (!options.identity?.reportPresence) return json(response, 503, { error: "client_presence_unavailable" });
    const body = record(await readJson(request), "request body");
    if (Object.keys(body).some(key => !["clientId", "online"].includes(key)) || typeof body.clientId !== "string"
      || !/^[A-Za-z0-9_-]{16,80}$/.test(body.clientId) || typeof body.online !== "boolean") return json(response, 400, { error: "invalid_client_presence" });
    await options.identity.reportPresence(request.headers.authorization, { clientId: body.clientId, online: body.online, clientType: "web" });
    return json(response, 204, undefined);
  }
  if (request.method === "GET" && url.pathname === "/v1/auth/me") {
    return json(response, 200, { user: { id: principal.userId, email: principal.email, ...(principal.displayName ? { displayName: principal.displayName } : {}), ...(principal.userNumber === undefined ? {} : { userNumber: principal.userNumber }) }, tenant: { id: principal.tenantId } });
  }
  if (request.method === "GET" && url.pathname === "/v1/agents") return json(response, 200, { agents: await router.agents?.(principal.tenantId, principal.userId) ?? [] });
  if (request.method === "GET" && url.pathname === "/v1/models") {
    return json(response, 200, { models: await router.models?.(principal.tenantId, principal.userId, url.searchParams.get("agentId") ?? "general-agent", url.searchParams.get("conversationId") ?? undefined) ?? [] });
  }
  if (request.method === "GET" && url.pathname === "/v1/runtimes") {
    return json(response, 200, { runtimes: await router.runtimes?.(principal.tenantId, principal.userId) ?? [] });
  }
  if (request.method === "POST" && url.pathname === "/v1/auth/logout") {
    await options.identity?.revoke(request.headers.authorization);
    return json(response, 204, undefined);
  }
  if (request.method === "POST" && url.pathname === "/v1/auth/change-password") {
    if (!options.identity?.changePassword) return json(response, 503, { error: "password_change_unavailable" });
    const body = record(await readJson(request), "request body");
    if (Object.keys(body).some(key => !["currentPassword", "newPassword"].includes(key))) return json(response, 400, { error: "invalid_password_fields" });
    await options.identity.changePassword(request.headers.authorization, body.currentPassword, body.newPassword);
    return json(response, 204, undefined);
  }
  if (request.method === "POST" && url.pathname === "/v1/auth/profile") {
    if (!options.identity?.updateProfile) return json(response, 503, { error: "profile_update_unavailable" });
    const body = record(await readJson(request), "request body");
    if (Object.keys(body).some(key => key !== "displayName")) return json(response, 400, { error: "invalid_profile_fields" });
    const updated = await options.identity.updateProfile(request.headers.authorization, body.displayName);
    return json(response, 200, { user: { id: updated.userId, email: updated.email, displayName: updated.displayName, ...(updated.userNumber === undefined ? {} : { userNumber: updated.userNumber }) }, tenant: { id: updated.tenantId } });
  }
  if (request.method === "GET" && url.pathname === "/v1/conversations") {
    if (router.conversations === undefined) return json(response, 501, { error: "conversations_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    return json(response, 200, await router.conversations(identity.tenantId, identity.ownerUserId, {
      limit: pageInteger(url.searchParams.get("limit"), "limit", 30, 1, 100),
      offset: pageInteger(url.searchParams.get("offset"), "offset", 0, 0, 10_000),
    }));
  }
  const conversationMatch = url.pathname.match(/^\/v1\/conversations\/([^/]+)$/);
  if (conversationMatch) await options.authorizeConversation?.(principal.tenantId, principal.userId, decodeURIComponent(conversationMatch[1]), url.searchParams.get("agentId") ?? undefined);
  if (request.method === "DELETE" && conversationMatch !== null) {
    if (router.deleteConversation === undefined) return json(response, 501, { error: "conversation_delete_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    await router.deleteConversation(identity.tenantId, identity.ownerUserId, decodeURIComponent(conversationMatch[1]));
    return json(response, 204, undefined);
  }
  if (request.method === "GET" && conversationMatch !== null) {
    if (router.conversation === undefined) return json(response, 501, { error: "conversation_detail_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const detail = await router.conversation(identity.tenantId, identity.ownerUserId, decodeURIComponent(conversationMatch[1]));
    return detail === undefined ? json(response, 404, { error: "conversation_not_found" }) : json(response, 200, detail);
  }
  if (request.method === "POST" && url.pathname === "/v1/attachments") {
    if (options.attachments === undefined) return json(response, 501, { error: "attachments_not_configured" });
    const body = await readJson(request);
    const identity = identityFromRequest(body, principal);
    const value = record(body, "request body");
    await options.authorizeConversation?.(principal.tenantId, principal.userId, stringValue(value.conversationId, "conversationId"), optionalString(value.agentId) ?? "general-agent", true);
    const originalName = stringValue(value.originalName, "originalName");
    const content = base64(value.contentBase64, "contentBase64");
    await assertUploadedSourceContent({ originalName, content });
    return json(response, 201, {
      attachment: await options.attachments.upload({
        ...identity,
        conversationId: stringValue(value.conversationId, "conversationId"),
        originalName,
        mediaType: optionalString(value.mediaType) ?? "application/octet-stream",
        content,
      }),
    });
  }
  // Check persisted ownership/current policy before any Host request, including recovery and SSE.
  const protectedAssignment = url.pathname.match(/^\/v1\/assignments\/([^/]+)(?:\/|$)/);
  if (protectedAssignment) {
    if (!router.authorizeAssignment) return json(response, 503, { error: "persistent_authorization_not_configured" });
    if (!await router.authorizeAssignment(decodeURIComponent(protectedAssignment[1]), principal.tenantId, principal.userId)) return json(response, 404, { error: "assignment_not_found" });
  }
  if (request.method === "POST" && url.pathname === "/v3/tasks") {
    const task = await taskFromRequest(await readJson(request), principal, options.attachments, "v3");
    return json(response, 202, { assignment: await router.submit(task) });
  }
  if (request.method === "POST" && url.pathname === "/v1/tasks") {
    const body = await readJson(request);
    const task = await taskFromRequest(body, principal, options.attachments, false);
    return json(response, 202, { assignment: await router.submit(task) });
  }
  if (request.method === "POST" && url.pathname === "/v2/tasks") {
    const body = await readJson(request);
    const task = await taskFromRequest(body, principal, options.attachments, true);
    return json(response, 202, { assignment: await router.submit(task) });
  }
  const recoveryAdvanceMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/recovery\/advance$/);
  if (request.method === "POST" && recoveryAdvanceMatch !== null) {
    if (router.advanceRecovery === undefined) return json(response, 501, { error: "recovery_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.advanceRecovery(decodeURIComponent(recoveryAdvanceMatch[1]));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) {
      return json(response, 404, { error: "assignment_not_found" });
    }
    return json(response, 200, { recovery: projection.recovery });
  }
  const recoveryResumeMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/recovery\/resume$/);
  if (request.method === "POST" && recoveryResumeMatch !== null) {
    if (router.resumeRecovery === undefined) return json(response, 501, { error: "recovery_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.resumeRecovery(decodeURIComponent(recoveryResumeMatch[1]));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) {
      return json(response, 404, { error: "assignment_not_found" });
    }
    return json(response, 200, { run: projection.run });
  }
  const checkpointStartMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/checkpoint\/start$/);
  if (request.method === "POST" && checkpointStartMatch !== null) {
    if (router.startFromCheckpoint === undefined) return json(response, 501, { error: "checkpoint_continuation_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.startFromCheckpoint(decodeURIComponent(checkpointStartMatch[1]));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) {
      return json(response, 404, { error: "assignment_not_found" });
    }
    return json(response, 202, { assignment: projection.assignment, run: projection.run });
  }
  const assignmentId = assignmentIdFromPath(url.pathname);
  if (request.method === "GET" && assignmentId !== undefined) {
    const id = assignmentId;
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.assignment(id);
    if (projection === undefined) return json(response, 404, { error: "assignment_not_found" });
    if (projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) {
      return json(response, 404, { error: "assignment_not_found" });
    }
    return json(response, 200, projection);
  }
  const artifactPreviewMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/artifacts\/([^/]+)\/preview$/);
  if (request.method === "GET" && artifactPreviewMatch !== null) {
    if (router.previewArtifact === undefined) return json(response, 501, { error: "artifacts_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.previewArtifact(decodeURIComponent(artifactPreviewMatch[1]), decodeURIComponent(artifactPreviewMatch[2]));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) return json(response, 404, { error: "assignment_not_found" });
    return json(response, 200, projection.preview);
  }
  const artifactContentMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/artifacts\/([^/]+)$/);
  if (request.method === "GET" && artifactContentMatch !== null) {
    if (router.readArtifact === undefined) return json(response, 501, { error: "artifacts_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.readArtifact(decodeURIComponent(artifactContentMatch[1]), decodeURIComponent(artifactContentMatch[2]));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) return json(response, 404, { error: "assignment_not_found" });
    response.statusCode = 200;
    response.setHeader("content-type", projection.artifact.mimeType);
    response.setHeader("content-length", projection.content.byteLength);
    response.setHeader("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(projection.artifact.name)}`);
    response.end(Buffer.from(projection.content));
    return;
  }
  const artifactListMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/artifacts$/);
  if (request.method === "GET" && artifactListMatch !== null) {
    if (router.artifacts === undefined) return json(response, 501, { error: "artifacts_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.artifacts(decodeURIComponent(artifactListMatch[1]));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) return json(response, 404, { error: "assignment_not_found" });
    return json(response, 200, { artifacts: projection.artifacts });
  }
  const messagesMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/messages$/);
  if (messagesMatch && (request.method === "GET" || request.method === "POST")) {
    const id = decodeURIComponent(messagesMatch[1]);
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.assignment(id);
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) return json(response, 404, { error: "assignment_not_found" });
    if (request.method === "GET") {
      if (router.inputMessages === undefined) return json(response, 501, { error: "runtime_input_not_available" });
      return json(response, 200, { messages: await router.inputMessages(id) });
    }
    if (router.submitInput === undefined) return json(response, 501, { error: "runtime_input_not_available" });
    const input = await readJson(request) as Record<string, unknown>;
    if (!input || typeof input.requestId !== "string" || typeof input.text !== "string" || Object.keys(input).some(key => !["requestId", "text"].includes(key))) return json(response, 400, { error: "invalid_input_message" });
    return json(response, 200, { message: await router.submitInput(id, { requestId: input.requestId, text: input.text }) });
  }
  const roundListMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/rounds$/);
  if (request.method === "GET" && roundListMatch !== null) {
    if (router.rounds === undefined) return json(response, 501, { error: "round_history_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.rounds(decodeURIComponent(roundListMatch[1]));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) return json(response, 404, { error: "assignment_not_found" });
    return json(response, 200, { rounds: projection.rounds });
  }
  const cancelMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/cancel$/);
  if (request.method === "POST" && cancelMatch !== null) {
    if (router.cancel === undefined) return json(response, 501, { error: "cancellation_not_configured" });
    const projection = await router.assignment(decodeURIComponent(cancelMatch[1]));
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) {
      return json(response, 404, { error: "assignment_not_found" });
    }
    return json(response, 200, await router.cancel(decodeURIComponent(cancelMatch[1])));
  }
  const humanLoopCurrentMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/human-loop\/current$/);
  if (request.method === "GET" && humanLoopCurrentMatch !== null) {
    if (router.currentHumanLoop === undefined) return json(response, 501, { error: "human_loop_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.currentHumanLoop(decodeURIComponent(humanLoopCurrentMatch[1]));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) return json(response, 404, { error: "assignment_not_found" });
    return json(response, 200, { request: projection.request });
  }
  const humanLoopRespondMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/human-loop\/([^/]+)\/respond$/);
  if (request.method === "POST" && humanLoopRespondMatch !== null) {
    if (router.respondHumanLoop === undefined) return json(response, 501, { error: "human_loop_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const body = record(await readJson(request), "request body");
    const id = decodeURIComponent(humanLoopRespondMatch[1]), requestId = decodeURIComponent(humanLoopRespondMatch[2]);
    const current = await router.assignment(id);
    if (!current || current.assignment.tenantId !== principal.tenantId || current.assignment.ownerUserId !== principal.userId) return json(response, 404, { error: "assignment_not_found" });
    const pending = (await router.currentHumanLoop?.(id))?.request;
    if (!pending || pending.id !== requestId || pending.revision !== body.expectedRevision) return json(response, 409, { error: "human_loop_request_changed" });
    const schema = pending.responseSchema as { type?: string; fields?: { id: string; valueType: string }[] };
    const answers = body.value && typeof body.value === "object" && !Array.isArray(body.value) ? body.value as Record<string, unknown> : {};
    const attachmentIds = schema.type === "form" ? (schema.fields ?? []).filter(field => field.valueType === "source_files").flatMap(field => {
      const refs = answers[field.id];
      if (!Array.isArray(refs) || refs.some(id => typeof id !== "string")) throw new TypeError("invalid source file references");
      return refs as string[];
    }) : [];
    let supplementalResources;
    if (attachmentIds.length) {
      const conversationId = current.assignment.conversationId;
      if (!options.attachments || !conversationId) return json(response, 501, { error: "planning_attachments_not_available" });
      supplementalResources = { subject: { tenantId: principal.tenantId, userId: principal.userId }, conversationId,
        refs: await options.attachments.resolveForTask({ tenantId: principal.tenantId, ownerUserId: principal.userId, conversationId, attachmentIds: [...new Set(attachmentIds)] }) };
    }
    const projection = await router.respondHumanLoop(id, requestId, { value: body.value,
      expectedRevision: positiveInteger(body.expectedRevision, "expectedRevision"), ...(supplementalResources ? { supplementalResources } : {}) });
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) return json(response, 404, { error: "assignment_not_found" });
    return json(response, 200, { response: projection.response });
  }
  const eventsMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/events$/);
  const latestEventMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/events\/latest$/);
  const eventsStreamMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/events\/stream$/);
  const commandOutputMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/commands\/([^/]+)\/(stdout|stderr)$/);
  if (request.method === "GET" && commandOutputMatch !== null) {
    if (router.commandOutput === undefined) return json(response, 501, { error: "command_output_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.commandOutput(decodeURIComponent(commandOutputMatch[1]), decodeURIComponent(commandOutputMatch[2]), commandOutputMatch[3] as "stdout" | "stderr");
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) return json(response, 404, { error: "assignment_not_found" });
    return json(response, 200, { output: projection.output });
  }
  const toolArgumentsMatch = url.pathname.match(/^\/v1\/assignments\/([^/]+)\/tool-arguments\/([^/]+)$/);
  if (request.method === "GET" && toolArgumentsMatch !== null) {
    if (router.toolArguments === undefined) return json(response, 501, { error: "tool_arguments_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.toolArguments(decodeURIComponent(toolArgumentsMatch[1]), decodeURIComponent(toolArgumentsMatch[2]));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) return json(response, 404, { error: "assignment_not_found" });
    return json(response, 200, { arguments: projection.arguments });
  }
  if (request.method === "GET" && eventsStreamMatch !== null) {
    if (router.events === undefined) return json(response, 501, { error: "events_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const assignmentId = decodeURIComponent(eventsStreamMatch[1]);
    const initial = await router.events(assignmentId, Number(url.searchParams.get("afterSeq") ?? 0));
    if (initial === undefined || initial.assignment.tenantId !== identity.tenantId || initial.assignment.ownerUserId !== identity.ownerUserId) {
      return json(response, 404, { error: "assignment_not_found" });
    }
    return streamEvents(request, response, async (id, afterSeq) => {
      const current = await options.identity!.authenticate(request.headers.authorization);
      if (!await router.authorizeAssignment!(id, current.tenantId, current.userId)) return undefined;
      return router.events!(id, afterSeq);
    }, assignmentId, initial.events,
      Number(url.searchParams.get("afterSeq") ?? 0), async (id) => (await router.assignment(id))?.run);
  }
  if (request.method === "GET" && latestEventMatch !== null) {
    if (router.latestEvent === undefined) return json(response, 501, { error: "latest_event_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.latestEvent(decodeURIComponent(latestEventMatch[1]));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) {
      return json(response, 404, { error: "assignment_not_found" });
    }
    return json(response, 200, { event: projection.event });
  }
  if (request.method === "GET" && eventsMatch !== null) {
    if (router.events === undefined) return json(response, 501, { error: "events_not_configured" });
    const identity = identityFromHeaders(request.headers["x-tenant-id"], request.headers["x-user-id"]);
    const projection = await router.events(decodeURIComponent(eventsMatch[1]), Number(url.searchParams.get("afterSeq") ?? 0));
    if (projection === undefined || projection.assignment.tenantId !== identity.tenantId || projection.assignment.ownerUserId !== identity.ownerUserId) {
      return json(response, 404, { error: "assignment_not_found" });
    }
    return json(response, 200, { events: projection.events });
  }
  return json(response, 404, { error: "not_found" });
}
