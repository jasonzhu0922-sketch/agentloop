import type { PlanProposal } from "./contracts.ts";
import type { MethodSelection } from "./method-selection.ts";
import type { RuntimeResultRef } from "../runtime/runtime-result.ts";
import type { HostExecutionContext } from "./execution-context.ts";

const currentWorkProposal = Symbol("runtime-current-work");

/** Private in-process provenance survives typed host decoration, never JSON/model arguments. */
export function isGoalExecutionProposal(proposal: PlanProposal): boolean {
  return (proposal as PlanProposal & { [currentWorkProposal]?: boolean })[currentWorkProposal] === true;
}

/** Local work keys are deterministic. Only Runtime allocates persistent identities. */
export function compileCurrentWork({ goal, targets, skillIds, capabilityIds, directories, sourceIds, uploads,
  refs, executionContexts }: MethodSelection & {
  readonly goal: string;
  readonly targets: readonly string[];
  readonly directories: readonly string[];
  readonly sourceIds: readonly string[];
  readonly uploads: readonly string[];
  readonly refs: readonly RuntimeResultRef[];
  readonly executionContexts?: readonly HostExecutionContext[];
}): PlanProposal {
  return {
    [currentWorkProposal]: true,
    goal,
    shape: "single_leaf", selectedSkillIds: skillIds,
    steps: [{ id: "current", objective: goal,
      role: "deliver", dependencies: [], skillIds, requiredCapabilities: capabilityIds, targetIds: targets,
      ...(refs.length ? { inputResultRefs: refs } : {}),
      ...(sourceIds.length || directories.length || uploads.length ? { sourceConstraint: {
        ...(uploads.length ? { requiredUploadedSourceIds: uploads } : {}),
        ...(sourceIds.length ? { requiredToolSourceIds: sourceIds } : {}),
        ...(directories.length ? { requiredVisibleDirectoryIds: directories } : {}),
      } } : {}),
      ...(executionContexts?.length ? { executionContexts: executionContexts } : {}),
      successCriteria: [{ id: "current_goal", source: "planner", verification: "model_judged", blocking: true,
        description: "Fulfill the current user requirements, including the requested deliverable and scope. Preserve unresolved conditions." }],
    }],
  } as PlanProposal;
}
