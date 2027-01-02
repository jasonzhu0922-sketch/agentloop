import type { AgentKnowledge } from "@zhujun/agentloop-agent";
import type { ResolvedLocalRuntimeConfiguration } from "../contracts/host.ts";

export interface LocalAgentProfile extends AgentKnowledge {
  runtimeId: string;
  iconKey: string;
  skillPackageIds: string[];
  mcpServerIds: string[];
  connectorConnectionIds: string[];
  revision: number;
}
export type ResolvedAgentProfile = Pick<LocalAgentProfile, "agentId"|"displayName"|"description"|"knowledge"|"iconKey"|"revision"|"connectorConnectionIds"> & {
  mcpKeys: string[];
  skills: Pick<ResolvedLocalRuntimeConfiguration,"customSkillDirectories"|"skillPackageDeclarations"|"skillDiagnostics">;
  skillNames: string[];
};
