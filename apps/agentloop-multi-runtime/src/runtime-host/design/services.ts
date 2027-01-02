import { bindDesignService, prepareMcp, type DesignModule, type ImageGeneration } from "../../../../../agents/design-agent/runtime/image-mcp.ts";
import type { ImageConnection } from "../../shared/model-catalog-contracts.ts";
import type { RuntimeServicesContext } from "../runtime-services.ts";
import type { AgentDeployment } from "../../platform/contracts.ts";
import type { RouterModelCatalog } from "../service/router-model-catalog.ts";
import { loadHostIntegrationTools } from "../service/router-integrations.ts";
import { imageOwner, imageJob } from "./image-jobs.ts";
type ImageHost = Omit<RuntimeServicesContext,"models">;

export { bindDesignService, type DesignModule };

export async function loadServices({ deployment, module }: { deployment: AgentDeployment; module: DesignModule }, host: RuntimeServicesContext,
  options: Parameters<typeof loadHostIntegrationTools>[0]) {
  if (!deployment.capabilities.includes("image") || !module.manifest.capabilities.includes("image"))
    throw Error("design_capability_missing");
  const central = await options.client.load();
  const image = central && prepareMcp({
    module, state:host.state, runtimeId:host.runtimeId,
    servers:(central.mcpServers ?? []).map(server=>({
      key:server.key, stamp:central.stamps["mcp:"+server.key]!,
      timeoutMs:server.timeoutMs, operationCapabilities:server.operationCapabilities,
      secure:new URL(server.url).protocol==="https:" && !server.headers && !central.mcpRequestHeaders?.[server.key],
    })),
    async authorize(runId,actor,serverKey,stamp) {
      const dispatch=await host.executionForRun(runId,actor);
      if (!dispatch?.binding || dispatch.binding.runtimeId!==host.runtimeId) throw Error("design_provider_binding_missing");
      const current=await options.client.load(true,{dispatch,serverKey,stamp});
      if(current?.stamps["mcp:"+serverKey]!==stamp) throw Error("design_provider_not_authorized");
      return imageOwner(dispatch);
    },
  });
  const loaded = await loadHostIntegrationTools(options, {
    central, headers:(key,context)=>image?.headers(key,context),
  });
  if(image) return {...loaded,...image.bind(loaded.tools)};
  const generation = host.models && catalogGeneration(host.models,host);
  return {...loaded,module:bindDesignService(module,generation)};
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
