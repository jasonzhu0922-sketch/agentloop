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
  refs, executionContexts, dataAnalysis }: MethodSelection & {
  readonly goal: string;
  readonly targets: readonly string[];
  readonly directories: readonly string[];
  readonly sourceIds: readonly string[];
  readonly uploads: readonly string[];
  readonly refs: readonly RuntimeResultRef[];
  readonly executionContexts?: readonly HostExecutionContext[];
  readonly dataAnalysis: boolean;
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
        description: "Fulfill the current user requirements, including the requested deliverable and scope. Preserve unresolved conditions." },
        ...(dataAnalysis ? [{
          id: "analysis_consistency", source: "planner", verification: "model_judged", blocking: true,
          description: "Check factual agreement of the headline, key comparisons and concrete examples against both the detailed result and the exact source records. A wrong comparison direction, value or source label in any of those places fails this criterion even if another part states it correctly.",
        }, {
          id: "analysis_support", source: "planner", verification: "model_judged", blocking: true,
          description: "For every stated subtotal or denominator, reconcile the count with the actual subgroup and any enumerated items. Comparisons use compatible units and periods and disclose coverage differences. Interpretations stay within what the evidence can establish about causes or bias.",
        }] : [])],
    }],
  } as PlanProposal;
}
