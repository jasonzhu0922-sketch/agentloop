import type { RuntimeTool, ToolExecutionContext } from "@zhujun/agentloop";
import type { AgentModule, AgentModuleContext } from "../../../src/platform/agent-module.ts";
import type { ImageConnection } from "../../../src/shared/model-catalog-contracts.ts";
import type { RuntimeServicesContext } from "../../runtime-services.ts";
import type { AgentDeployment } from "../../../src/platform/contracts.ts";
import type { RouterModelCatalog } from "../../../src/runtime-host/service/router-model-catalog.ts";
import { loadHostIntegrationTools } from "../../../src/runtime-host/service/router-integrations.ts";
import { prepareImageMcp, type ImageHost } from "./image-mcp.ts";

export interface ImageGeneration {
  readonly source?: RuntimeTool<unknown>["source"];
  enabled(): boolean;
  request(runId: string, actorUserId: string, prompt: string, signal: AbortSignal, context?: ToolExecutionContext | string): Promise<{
    response: Response; model?: string;
    job?: { id: string; status: string; transport?: "mcp"; request_id?: string; warning?: string };
  }>;
}

export interface DesignModule extends AgentModule {
  prepare(context: AgentModuleContext & { imageGeneration?: ImageGeneration }): ReturnType<AgentModule["prepare"]>;
}

// The trusted deployment owns service credentials. The packaged design module
// receives only a scoped invocation and sanitized source metadata.
export function bindDesignService(module: DesignModule, imageGeneration?: ImageGeneration): AgentModule {
  return { ...module, prepare: context => module.prepare({ ...context, imageGeneration }) };
}

export async function loadServices({ deployment, module }: { deployment: AgentDeployment; module: DesignModule }, host: RuntimeServicesContext,
  options: Parameters<typeof loadHostIntegrationTools>[0]) {
  if (!deployment.capabilities.includes("image") || !module.manifest.capabilities.includes("image"))
    throw Error("design_capability_missing");
  const central = await options.client.load();
  const image = central && prepareImageMcp(host, options.client, central);
  const loaded = await loadHostIntegrationTools(options, {
    central,
    headers: (key, context) => image && key === image.key ? image.headers(context) : undefined,
  });
  const generation = image ? image.generation(loaded.mcp.tools) : host.models && catalogGeneration(host.models, host);
  return { ...loaded, tools: loaded.tools.filter(tool => !image?.matches(tool)), module: bindDesignService(module, generation) };
}

// Explicit model bindings for existing deployments. Never a fallback after an MCP call.
export function catalogGeneration(catalog: RouterModelCatalog, { state, runtimeId, executionForRun }: ImageHost): ImageGeneration {
  return {
    enabled: () => catalog.enabled("imageEnabled"),
    request: async (runId, actor, prompt, signal, context) => {
      // The immutable design-06 release passed just its action ID.
      const actionId = typeof context === "string" ? context : context?.execution?.actionId;
      const imageExecution = await executionForRun(runId, actor);
      if (!imageExecution) throw Error("design_provider_binding_missing");
      const authorize = async () => await catalog.configurationRequest({ imageExecution, ...(actionId && { imageJobs: true as const }) }, signal)
        .catch(() => { throw Error("design_provider_not_authorized"); }) as ImageConnection;
      const connection = await authorize();
      const { model, baseUrl, apiKey } = connection;
      const endpoint = new URL(baseUrl + "/responses");
      if (!apiKey || !model || endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
        throw Error("design_provider_config_invalid");
      const { imageJob } = await import("./image-jobs.ts");
      const result = await imageJob({ state, runtimeId, envelope: imageExecution,
        runId, actor, actionId, prompt, signal, connection, authorize });
      if (result) return result;
      if (connection.protocol && connection.protocol !== "responses") throw Error("design_provider_config_invalid");
      const response = await fetch(endpoint, {
        method: "POST", redirect: "error", signal,
        headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ model, input: "Use image_generation to create exactly one image. " + prompt,
          tools: [{ type: "image_generation" }], tool_choice: "auto", stream: true, store: false }),
      });
      return { response, model };
    },
  };
}
