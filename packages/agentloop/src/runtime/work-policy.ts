import type { PlanningToolSummary, TaskSpec } from "../planning/contracts.ts";
import type { MethodSelection } from "../planning/method-selection.ts";
import { methodCapabilities, planningCapabilitiesFromSkills, skillToolRequirements, unsatisfiedToolCapabilities } from "../planning/step-execution-binding.ts";

export interface WorkPolicy {
  readonly allowFirstAnswer: boolean;
  readonly allowFirstMethods: boolean;
  readonly allowReplan: boolean;
}

export const OPEN_WORK_POLICY: WorkPolicy = Object.freeze({
  allowFirstAnswer: true, allowFirstMethods: true, allowReplan: true,
});

export function freezeWorkPolicy(policy: WorkPolicy): WorkPolicy {
  if (!policy || Object.keys(OPEN_WORK_POLICY).some(key => !Object.hasOwn(policy, key) || typeof policy[key as keyof WorkPolicy] !== "boolean")
    || Object.keys(policy).some(key => !Object.hasOwn(OPEN_WORK_POLICY, key))) {
    throw new TypeError("Invalid work policy");
  }
  return Object.freeze({ ...policy });
}

/** Selection candidates come only from live grants. A policy supplies no authority. */
export function firstMethodCatalog(tools: readonly PlanningToolSummary[], skills: TaskSpec["availableSkills"]): MethodSelection & { skillOperations: ReturnType<typeof planningCapabilitiesFromSkills> } {
  const allowed = new Set(tools.map(tool => tool.name));
  const candidates = skills.filter(skill => !unsatisfiedToolCapabilities(skillToolRequirements(skill), allowed, tools, []).length);
  const { methods, operations: skillOperations } = methodCapabilities(tools, candidates);
  return { capabilityIds: [...new Set(methods.map(capability => capability.id))],
    skillIds: candidates.map(skill => skill.id), skillOperations };
}
