import type { RuntimePersistence } from "@zhujun/agentloop";
import type { AgentDeployment } from "../platform/contracts.ts";
import type { AgentModule } from "@zhujun/agentloop-agent";
import type { RuntimeDispatchEnvelope } from "../shared/contracts.ts";
import type { RouterModelCatalog } from "./service/router-model-catalog.ts";
import { loadHostIntegrationTools } from "./service/router-integrations.ts";

import { workspaceAgents } from "./workspace-agents.ts";

export interface RuntimeServicesContext {
  runtimeId: string;
  state: RuntimePersistence;
  models?: RouterModelCatalog;
  executionForRun(runId: string, actor: string): Promise<RuntimeDispatchEnvelope | undefined>;
}

export async function loadAgentServices(config: { deployment: AgentDeployment; module: AgentModule } | undefined,
  host: RuntimeServicesContext, options: Parameters<typeof loadHostIntegrationTools>[0]) {
  const provider = config && workspaceAgents.get(config.deployment.agentId)?.services;
  if (config && provider) {
    if (config.deployment.runtimeId !== host.runtimeId || config.module.manifest.agentId !== config.deployment.agentId)
      throw Error("module_deployment_mismatch");
    return (await provider()).loadServices(config, host, options);
  }
  return { ...await loadHostIntegrationTools(options), module: config?.module };
}
