import type { LocalDeployment, LocalRuntimeManagerOptions, LocalRuntimeMcpServerInput } from "@zhujun/agentloop-local-runtime";
import { fileURLToPath } from "node:url";

type PublicPreset = Pick<LocalRuntimeMcpServerInput,
  "key" | "displayName" | "url" | "protocolVersion" | "timeoutMs" | "toolAllowlist" | "operationCapabilities"
> & { authKind: "bearer" | "none" };

export interface DesktopMcpPreset {
  agentId: string;
  agentName: string;
  server: Omit<PublicPreset, "authKind"> & { transport: "http"; trust: "untrusted"; auth: { kind: PublicPreset["authKind"] } };
}

interface Registration {
  agentId: string;
  desktop: { releaseId: string; iconKey: string; adapter?: string; mcpPresets?: PublicPreset[] };
}

export async function desktopAgentOptions(mode: "development" | "packaged") {
  const mcpPresets: DesktopMcpPreset[] = [];
  const development = mode === "development";
  const root = new URL(development ? "../../../agents/" : "../agents/", import.meta.url);
  const { registrations }: { registrations: Registration[] } =
    await import(new URL(development ? "../scripts/builtin-agents.ts" : "../agents/registry.mjs", import.meta.url).href);
  const deployments: LocalDeployment[] = [];
  for (const { agentId, desktop } of registrations) {
    const { releaseId, iconKey, adapter } = desktop;
    const base = new URL(agentId + "/", root);
    const { default: module } = await import(new URL("module.mjs", base).href);
    if (module.manifest.agentId !== agentId) throw Error("agent_inventory_mismatch");
    const prepareMcp = adapter ? (await import(new URL(adapter, root).href)).prepareMcp : undefined;
    if (adapter && typeof prepareMcp !== "function") throw Error("agent_adapter_missing");
    for (const preset of desktop.mcpPresets ?? []) {
      const { key, displayName, url, protocolVersion, timeoutMs, authKind, toolAllowlist, operationCapabilities } = preset;
      mcpPresets.push({ agentId, agentName: module.manifest.displayName, server: {
        key, displayName, url, protocolVersion, timeoutMs, toolAllowlist, operationCapabilities,
        transport: "http", trust: "untrusted", auth: { kind: authKind },
      } });
    }
    deployments.push({ module, moduleRoot: fileURLToPath(base), releaseId, iconKey, configurable: true, prepareMcp, enabled: () => true });
  }
  const agents: NonNullable<LocalRuntimeManagerOptions["agents"]> = definition => definition.isDefault ? deployments : [];
  return { agents, mcpPresets };
}
