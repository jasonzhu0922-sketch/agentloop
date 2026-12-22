import type { PlannerModule } from "../src/module-api/planner.ts";

/** Verification fixtures still compile and admit a v2 draft through RunService. */
export function fixturePlanner(capabilityIds: readonly string[] = []): PlannerModule {
  return {
    descriptor: { id: "verification.fixed", version: "1", kind: "deterministic",
      purposes: ["work_graph"], contract: "methods/v1+planDraft/v2+turnInputs/v3" },
    prepare({ goal, targetIds }) {
      return { kind: "proposal", proposal: { schema: "agentloop.planDraft/v2", leaves: [{
        key: "deliver", objective: goal, targetIds: [...targetIds],
        execution: capabilityIds.length ? { kind: "capabilities", capabilityIds: [...capabilityIds] } : { kind: "conversation" },
      }] } };
    },
  };
}
