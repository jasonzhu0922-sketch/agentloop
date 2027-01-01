import { canonicalJson } from "../../platform/contracts.ts";
import type { AgentCapabilityCatalog } from "../../shared/agent-capability-contracts.ts";
import { probeHostIntegration } from "../service/integration-probe.ts";
import { readBoundedJson } from "../../shared/http-json.ts";
import { createServer, type Server } from "node:http";
import { assertRuntimeDispatchEnvelope, type RuntimeHostService } from "../service/runtime-host-service.ts";
import type { ModelAdapter, ModelRetryReporter, RuntimeExecutorVerification } from "@zhujun/agentloop";
import type { RuntimeHumanLoopSubmission, RuntimeModelSummary } from "../../shared/contracts.ts";
import { readModelRequest, responseAbortSignal, writeModelRecord } from "../../shared/model-proxy.ts";

type ModelCatalogSource = readonly RuntimeModelSummary[] | (() => readonly RuntimeModelSummary[] | Promise<readonly RuntimeModelSummary[]>);
interface ModelProviderPort { create(modelKey: string, onRetry?: ModelRetryReporter): ModelAdapter }
type ProviderSource = ModelProviderPort | (() => ModelProviderPort | Promise<ModelProviderPort>);

/** Private Router-to-Host transport. It is not exposed as a browser API. */
export function createRuntimeHostHttpServer(defaultHost: RuntimeHostService, options: {
  readonly instances?: {
    forBinding(value:unknown): {models:ModelCatalogSource;host:RuntimeHostService; capabilityCatalog:()=>Promise<AgentCapabilityCatalog>; refresh:()=>Promise<unknown>};
    forRun(id:string):Promise<{providers:ProviderSource;host:RuntimeHostService;refresh:()=>Promise<unknown>}>;
  }; readonly executorVerification?: RuntimeExecutorVerification; readonly dispatchToken?: string; readonly models?: ModelCatalogSource; readonly providers?: ProviderSource; readonly refresh?: () => void | Promise<void>; readonly capabilityCatalog?: () => AgentCapabilityCatalog | Promise<AgentCapabilityCatalog>; readonly integrationProbe?: { runtimeId: string; binding?: unknown } } = {}): Server {
  return createServer(async (request, response) => {
    try {
      let host = defaultHost;
      if (request.method === "GET" && request.url === "/healthz") return json(response, 200, { status: "ok",
        ...(options.executorVerification ? { executor: { executorId: options.executorVerification.executorId,
          backend: options.executorVerification.backend, checkedAt: options.executorVerification.checkedAt,
          checkedCommands: options.executorVerification.checkedCommands } } : {}) });
      if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) return json(response, 401, { error: "runtime_dispatch_unauthorized" });
      if (request.method === "POST" && request.url === "/v1/agent-capabilities") {
        if (!options.capabilityCatalog || !options.dispatchToken || !options.integrationProbe) return json(response, 404, { error: "agent_capabilities_not_supported" });
        const body = readRecord(await readBoundedJson(request, 4096));
        if (Object.keys(body).some(key => key !== "binding") || !options.instances && canonicalJson(body.binding) !== canonicalJson(options.integrationProbe.binding)) return json(response, 403, { error: "agent_capabilities_binding_denied" });
        response.setHeader("cache-control", "no-store");
        return json(response, 200, await (options.instances?.forBinding(body.binding).capabilityCatalog ?? options.capabilityCatalog)());
      }
      if (request.method === "POST" && request.url === "/v1/integration-probes") {
        if (!options.integrationProbe || !options.dispatchToken) return json(response, 404, { error: "integration_probe_not_supported" });
        const body = readRecord(await readBoundedJson(request, 256 * 1024));
        if (Object.keys(body).some(key => !["binding", "probe"].includes(key)) || !options.instances && canonicalJson(body.binding) !== canonicalJson(options.integrationProbe.binding)) return json(response, 403, { error: "integration_probe_binding_denied" });
        response.setHeader("cache-control", "no-store");
        if(body.binding!==undefined) options.instances?.forBinding(body.binding);
        return json(response, 200, await probeHostIntegration(options.integrationProbe.runtimeId, body.probe));
      }
      const protectedRun = request.url?.match(/^\/v1\/runtime-runs\/([^/?]+)/);
      if (protectedRun && options.instances) {
        const instance = await options.instances.forRun(decodeURIComponent(protectedRun[1]));
        host = instance.host;
        await instance.refresh();
      }
      if (protectedRun) await host.assertControlBinding?.(decodeURIComponent(protectedRun[1]), typeof request.headers["x-agentloop-binding"] === "string" ? request.headers["x-agentloop-binding"] : undefined);
      if (!options.instances) await options.refresh?.();
      const header = request.headers["x-agentloop-binding"];
      if (request.method === "GET" && request.url === "/v1/models") {
        let models=options.models;
        if (options.instances) {
          if (typeof header!=="string") return json(response,403,{error:"model_binding_required"});
          const {binding}=JSON.parse(Buffer.from(header,"base64url").toString());
          models=options.instances.forBinding(binding).models;
        }
        return json(response,200,{models:await resolveModels(models)});
      }
      if (request.method === "POST" && request.url === "/v1/model-completions") {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        const body = await readModelRequest(request);
        const invocation = body.invocation;
        let source=options.providers;
        if (options.instances) {
          if (typeof header!=="string") return json(response,403,{error:"run_binding_required"});
          const instance=await options.instances.forRun(invocation.runId);
          await instance.refresh();
          await instance.host.assertControlBinding(invocation.runId,header,body.modelKey);
          source=instance.providers;
        }
        const providers = await resolveProviders(source);
        if (providers === undefined) return json(response, 503, { error: "model_invocation_unavailable" });
        response.statusCode = 200;
        response.setHeader("content-type", "application/x-ndjson");
        response.setHeader("cache-control", "no-store");
        const signal = responseAbortSignal(response);
        try {
          const model = providers.create(body.modelKey, async (info) => { await writeModelRecord(response, { type: "retry", info }); });
          const result = model.streamComplete === undefined
            ? await model.complete(invocation, signal)
            : await model.streamComplete(invocation, async (event) => { await writeModelRecord(response, { type: "delta", event }); }, signal);
          await writeModelRecord(response, { type: "result", response: result });
          response.end();
        } catch (error) {
          if (!response.destroyed) {
            await writeModelRecord(response, { type: "error", error: error instanceof Error ? error.message : String(error) });
            response.end();
          }
        }
        return;
      }
      const runMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)$/);
      if (request.method === "GET" && runMatch !== undefined && runMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        return json(response, 200, await host.getRun(decodeURIComponent(runMatch[1])));
      }
      const messagesMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/messages$/);
      if (messagesMatch && (request.method === "GET" || request.method === "POST")) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        const id = decodeURIComponent(messagesMatch[1]);
        if (request.method === "GET") return json(response, 200, { messages: await host.inputMessages(id) });
        const input = readRecord(await readJson(request));
        if (typeof input.requestId !== "string" || typeof input.text !== "string" || Object.keys(input).some(key => !["requestId", "text"].includes(key))) throw new TypeError("invalid input message");
        return json(response, 200, { message: await host.submitInput(id, { requestId: input.requestId, text: input.text }) });
      }
      const roundsMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/rounds$/);
      if (request.method === "GET" && roundsMatch !== undefined && roundsMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        return json(response, 200, { rounds: await host.rounds(decodeURIComponent(roundsMatch[1])) });
      }
      const humanLoopCurrentMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/human-loop\/current$/);
      if (request.method === "GET" && humanLoopCurrentMatch !== undefined && humanLoopCurrentMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        return json(response, 200, { request: await host.currentHumanLoop(decodeURIComponent(humanLoopCurrentMatch[1])) });
      }
      const checkpointStartMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/checkpoint\/start$/);
      if (request.method === "POST" && checkpointStartMatch !== undefined && checkpointStartMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        return json(response, 202, { run: await host.startFromCheckpoint(decodeURIComponent(checkpointStartMatch[1])) });
      }
      const humanLoopRespondMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/human-loop\/([^/]+)\/respond$/);
      if (request.method === "POST" && humanLoopRespondMatch !== undefined && humanLoopRespondMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        const body = readRecord(await readJson(request));
        if (typeof body.expectedRevision !== "number") throw new TypeError("expectedRevision must be a number");
        return json(response, 200, { response: await host.respondHumanLoop(decodeURIComponent(humanLoopRespondMatch[1]), decodeURIComponent(humanLoopRespondMatch[2]), { value: body.value, expectedRevision: body.expectedRevision, supplementalResources: body.supplementalResources as RuntimeHumanLoopSubmission["supplementalResources"] }) });
      }
      const artifactPreviewMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/artifacts\/([^/]+)\/preview$/);
      if (request.method === "GET" && artifactPreviewMatch !== undefined && artifactPreviewMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        return json(response, 200, await host.previewArtifact(decodeURIComponent(artifactPreviewMatch[1]), decodeURIComponent(artifactPreviewMatch[2])));
      }
      const artifactContentMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/artifacts\/([^/]+)$/);
      if (request.method === "GET" && artifactContentMatch !== undefined && artifactContentMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        const result = await host.readArtifact(decodeURIComponent(artifactContentMatch[1]), decodeURIComponent(artifactContentMatch[2]));
        response.statusCode = 200;
        response.setHeader("content-type", result.artifact.mimeType);
        response.setHeader("content-length", result.content.byteLength);
        response.setHeader("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(result.artifact.name)}`);
        response.end(Buffer.from(result.content));
        return;
      }
      const artifactListMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/artifacts$/);
      if (request.method === "GET" && artifactListMatch !== undefined && artifactListMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        return json(response, 200, { artifacts: await host.artifacts(decodeURIComponent(artifactListMatch[1])) });
      }
      const cancelMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/cancel$/);
      if (request.method === "POST" && cancelMatch !== undefined && cancelMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        return json(response, 200, await host.cancelRun(decodeURIComponent(cancelMatch[1])));
      }
      const eventsMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/events(?:\?afterSeq=(\d+))?$/);
      if (request.method === "GET" && eventsMatch !== undefined && eventsMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        return json(response, 200, { events: await host.events(decodeURIComponent(eventsMatch[1]), Number(eventsMatch[2] ?? 0)) });
      }
      const latestEventMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/events\/latest$/);
      if (request.method === "GET" && latestEventMatch !== undefined && latestEventMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        return json(response, 200, { event: await host.latestEvent(decodeURIComponent(latestEventMatch[1])) });
      }
      const commandOutputMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/commands\/([^/]+)\/(stdout|stderr)$/);
      if (request.method === "GET" && commandOutputMatch !== undefined && commandOutputMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        return json(response, 200, { output: await host.commandOutput(decodeURIComponent(commandOutputMatch[1]), decodeURIComponent(commandOutputMatch[2]), commandOutputMatch[3] as "stdout" | "stderr") });
      }
      const toolArgumentsMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/tool-arguments\/([^/]+)$/);
      if (request.method === "GET" && toolArgumentsMatch !== undefined && toolArgumentsMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        return json(response, 200, { arguments: await host.toolArguments(decodeURIComponent(toolArgumentsMatch[1]), decodeURIComponent(toolArgumentsMatch[2])) });
      }
      const recoveryAdvanceMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/recovery\/advance$/);
      if (request.method === "POST" && recoveryAdvanceMatch !== undefined && recoveryAdvanceMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        return json(response, 200, { recovery: await host.advanceRecovery(decodeURIComponent(recoveryAdvanceMatch[1])) });
      }
      const recoveryResumeMatch = request.url?.match(/^\/v1\/runtime-runs\/([^/]+)\/recovery\/resume$/);
      if (request.method === "POST" && recoveryResumeMatch !== undefined && recoveryResumeMatch !== null) {
        if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
          return json(response, 401, { error: "runtime_dispatch_unauthorized" });
        }
        return json(response, 200, { run: await host.resumeRecovery(decodeURIComponent(recoveryResumeMatch[1])) });
      }
      if (request.method !== "POST" || request.url !== "/v1/runtime-dispatches") return json(response, 404, { error: "not_found" });
      if (options.dispatchToken !== undefined && request.headers.authorization !== `Bearer ${options.dispatchToken}`) {
        return json(response, 401, { error: "runtime_dispatch_unauthorized" });
      }
      const envelope = await readJson(request);
      assertRuntimeDispatchEnvelope(envelope);
      if (options.instances) {
        const instance = options.instances.forBinding(envelope.binding);
        await instance.refresh();
        host = instance.host;
      }
      const result = await host.dispatch(envelope);
      return json(response, 202, result);
    } catch (error) {
      const status = error !== null && typeof error === "object" && "status" in error && typeof error.status === "number" && [400, 403, 404, 409, 422].includes(error.status) ? error.status : 400;
      return json(response, (error as { statusCode?: number }).statusCode ?? status, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

async function resolveModels(value: ModelCatalogSource | undefined): Promise<readonly RuntimeModelSummary[]> {
  if (value === undefined) return [];
  return typeof value === "function" ? await value() : value;
}

async function resolveProviders(value: ProviderSource | undefined): Promise<ModelProviderPort | undefined> {
  if (value === undefined) return undefined;
  return typeof value === "function" ? await value() : value;
}

async function readJson(request: import("node:http").IncomingMessage): Promise<unknown> {
  return readBoundedJson(request, 16 * 1024 * 1024);
}
function readRecord(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("request body must be an object"); return value as Record<string, unknown>; }

function json(response: import("node:http").ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
