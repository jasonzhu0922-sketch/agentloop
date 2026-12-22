import type { ResolverModule } from "../../src/module-api/resolver.ts";

/** No package, provider or service dependencies. Host integration tests use the published strategy. */
import type { PlannerModule } from "../../src/module-api/planner.ts";
import { OPEN_WORK_POLICY } from "../../src/runtime/work-policy.ts";

export const testPlanner = {
  descriptor: { id: "test.planner", version: "1", kind: "model", contract: "methods/v1+planDraft/v2+turnInputs/v3",
    purposes: ["methods", "work_graph"] },
  prepare(view) {
    return { kind: "model", prompt: { instructions: "Test planner for " + view.purpose } };
  },
} satisfies PlannerModule;

export const testDecisions = {
  planner: testPlanner,
  workPolicy: OPEN_WORK_POLICY,
  resolver: {
    descriptor: { id: "test.in-memory", version: "1", kind: "model", contract: "resolver/v4",
      purposes: ["first_decision", "conversation", "run_input", "input_conflict"] },
    prepare(view) {
      return { kind: "model", prompt: { instructions: "Test resolver for " + view.purpose } };
    },
  } satisfies ResolverModule,
};
