import type { AgentExecutionBinding, AgentSkillSummary } from "../../platform/contracts.ts";

/** Creation-time Skill inventory projection, sent with the Host's service identity, before ready heartbeats. */
export class RouterSkillCatalog {
  private registered = false;
  private readonly input: { routerUrl: string; binding: AgentExecutionBinding; skills: readonly AgentSkillSummary[]; token: string };
  constructor(input: RouterSkillCatalog["input"]) { this.input = input; }
  async synchronize(): Promise<void> {
    if (this.registered) return;
    const { routerUrl, binding, skills, token } = this.input;
    const response = await fetch(new URL("/v1/internal/agent-skills", routerUrl), { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ runtimeId: binding.runtimeId, binding, skills }), signal: AbortSignal.timeout(5000) });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string };
      throw new Error(`Agent Skill inventory rejected: ${body.error ?? response.status}`);
    }
    this.registered = true;
  }
}
