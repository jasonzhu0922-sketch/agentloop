import type { PlannerModule, PlanDraftV2Input } from "@zhujun/agentloop/module-api/planner";

/** Explicit fixed-work installation. Match discovery runs in the host before preparation. */
export function createTemplatePlanner(): PlannerModule {
  return {
    descriptor: { id: "agentloop.template-planner", version: "1", contract: "methods/v1+planDraft/v2+turnInputs/v3",
      purposes: ["work_graph"], kind: "deterministic" },
    prepare(view) {
      const contexts = view.facts.planningExtensionContexts;
      const candidates = Array.isArray(contexts) ? contexts.filter(context =>
        context?.extensionName === "agentloop-plan-template" && context.kind === "template_draft") : [];
      if (candidates.length !== 1) throw new TypeError("Fixed work requires one eligible template draft");
      return { kind: "proposal", proposal: candidates[0].content.draft as PlanDraftV2Input };
    },
  };
}
