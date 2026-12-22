import type { PlanningToolSummary, TaskSpec } from "../planning/contracts.ts";
import type { MethodSelection } from "../planning/method-selection.ts";
import { isBaseOperation, isMethodCapability } from "../planning/capability-catalog.ts";
import { planningCapabilitiesFromTools, skillToolRequirements, unsatisfiedToolCapabilities } from "../planning/step-execution-binding.ts";

export interface WorkPolicy {
  readonly allowFirstAnswer: boolean;
  readonly allowFirstMethods: boolean;
  readonly retainBoundMethods: boolean;
  readonly allowReplan: boolean;
}

export const OPEN_WORK_POLICY: WorkPolicy = Object.freeze({
  allowFirstAnswer: true, allowFirstMethods: true, retainBoundMethods: false, allowReplan: true,
});

/** A host-owned planner must see the resolved task and retain its required bindings. */
export const HOST_WORK_POLICY: WorkPolicy = Object.freeze({
  allowFirstAnswer: false, allowFirstMethods: false, retainBoundMethods: true, allowReplan: true,
});

export function freezeWorkPolicy(policy: WorkPolicy): WorkPolicy {
  if (!policy || Object.keys(OPEN_WORK_POLICY).some(key => !Object.hasOwn(policy, key) || typeof policy[key as keyof WorkPolicy] !== "boolean")
    || Object.keys(policy).some(key => !Object.hasOwn(OPEN_WORK_POLICY, key))) {
    throw new TypeError("Invalid work policy");
  }
  return Object.freeze({ ...policy });
}

/** Selection candidates come only from live grants. A policy supplies no authority. */
export function firstMethodCatalog(tools: readonly PlanningToolSummary[], skills: TaskSpec["availableSkills"]): MethodSelection {
  const methods = tools.filter(tool => !isBaseOperation(tool));
  const allowed = new Set(tools.map(tool => tool.name));
  return {
    capabilityIds: planningCapabilitiesFromTools(methods, []).filter(c => isMethodCapability(c.id)).map(c => c.id),
    skillIds: skills.filter(skill => !unsatisfiedToolCapabilities(skillToolRequirements(skill),
      allowed, tools, []).length).map(skill => skill.id),
  };
}
