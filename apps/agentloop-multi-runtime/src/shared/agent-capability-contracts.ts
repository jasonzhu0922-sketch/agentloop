/** Safe management metadata only; never an execution grant, schema or credential. */
export interface AgentCapabilityEntry {
  name: string;
  description: string;
  origin: "kernel" | "agent" | "host" | "integration";
  skillName?: string;
  unavailable?: string;
  mcp?: { key:string; toolName:string };
  availability?: "configured" | "skill" | "uploaded_source" | "visible_directory";
}
export interface AgentCapabilityCatalog {
  skills: AgentCapabilityEntry[];
  tools: AgentCapabilityEntry[];
  observedAt: number;
  executor?: ReturnType<typeof import("@zhujun/agentloop-agent").executorSummary>;
}
export interface AgentCapabilityPort {
  detail(agentId: string): Promise<unknown>;
}
