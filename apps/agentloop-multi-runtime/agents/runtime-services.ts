import type { RuntimePersistence } from "@zhujun/agentloop";
import type { AgentDeployment } from "../src/platform/contracts.ts";
import type { AgentModule } from "../src/platform/agent-module.ts";
import type { RuntimeDispatchEnvelope } from "../src/shared/contracts.ts";
import type { RouterModelCatalog } from "../src/runtime-host/service/router-model-catalog.ts";
import { loadHostIntegrationTools } from "../src/runtime-host/service/router-integrations.ts";

// Deployment composition only. Runtime settings, MCP metadata and external
// packages cannot select an arbitrary module to receive trusted dependencies.
const providers = new Map([
  ["design-agent", () => import("./design-agent/runtime/services.ts")],
]);

export interface RuntimeServicesContext {
  runtimeId: string;
  state: RuntimePersistence;
  models?: RouterModelCatalog;
  executionForRun(runId: string, actor: string): Promise<RuntimeDispatchEnvelope | undefined>;
}

export async function loadAgentServices(config: { deployment: AgentDeployment; module: AgentModule } | undefined,
  host: RuntimeServicesContext, options: Parameters<typeof loadHostIntegrationTools>[0]) {
  const provider = config && providers.get(config.deployment.agentId);
  if (config && provider) {
    if (config.deployment.runtimeId !== host.runtimeId || config.module.manifest.agentId !== config.deployment.agentId)
      throw Error("module_deployment_mismatch");
    return (await provider()).loadServices(config, host, options);
  }
  return { ...await loadHostIntegrationTools(options), module: config?.module };
}
