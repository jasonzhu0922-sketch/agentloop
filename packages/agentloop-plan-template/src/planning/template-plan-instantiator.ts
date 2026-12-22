import type { PlanDraftV2Input, PlanningExtensionInput, SelectedSkillRole } from "@zhujun/agentloop";
import type { PlanTemplate, PlanStepSkeleton, TaskFingerprint } from "../types.ts";

export function instantiatePlanTemplate(input: {
  readonly template: PlanTemplate;
  readonly task: PlanningExtensionInput;
  readonly fingerprint: TaskFingerprint;
}): PlanDraftV2Input {
  const selectedSkillRoles = selectSkillRoles(input.task.selectedSkillRoles, input.template);
  const userInput = input.task.canonicalState.intent.userInput;
  const dependedOnStepIds = new Set(input.template.planSkeleton.flatMap((step) => step.dependsOn));
  const terminalStepIds = input.template.planSkeleton
    .filter((step) => !dependedOnStepIds.has(step.id))
    .map((step) => step.id);
  const canonicalTargetIds = (input.task.canonicalState.intent.understanding.deliverables ?? [])
    .map((target) => target.targetId);
  const leaves: PlanDraftV2Input["leaves"] = input.template.planSkeleton.map(step => {
    const ids = skillIdsForStep(step, selectedSkillRoles);
    const bindings = selectedSkillRoles.filter(binding => ids.includes(binding.skillId))
      .map(({ skillId, role, reason }) => ({ skillId, role, reason }));
    const capabilityIds = [...step.requiredCapabilities];
    return {
      key: step.id, role: step.role, objective: instantiateObjective(step, userInput),
      dependsOn: [...step.dependsOn],
      targetIds: terminalStepIds.length === 1 && terminalStepIds[0] === step.id ? canonicalTargetIds : [],
      execution: bindings.length ? { kind: "skills", bindings, additionalCapabilityIds: capabilityIds }
        : capabilityIds.length ? { kind: "capabilities", capabilityIds } : { kind: "conversation" },
      receipts: step.requiredEvidenceKinds.filter(kind => kind !== "basic_navigation" && kind !== "artifact_openable"
        && kind !== "format_matches_request" && kind !== "delivery_receipt"),
    };
  });
  return { schema: "agentloop.planDraft/v2", shape: inferShape(input.template), leaves };
}

function selectSkillRoles(
  available: readonly SelectedSkillRole[],
  template: PlanTemplate,
): readonly SelectedSkillRole[] {
  const requiredRoleHints = new Set(template.planSkeleton.flatMap((step) => step.skillRoleHints));
  return available.filter((selection) => requiredRoleHints.has(selection.role));
}

function skillIdsForStep(
  step: PlanStepSkeleton,
  selectedSkillRoles: readonly SelectedSkillRole[],
): readonly string[] {
  if (step.skillRoleHints.length === 0) return [];
  const hints = new Set(step.skillRoleHints);
  return unique(selectedSkillRoles
    .filter((selection) => hints.has(selection.role))
    .map((selection) => selection.skillId));
}

function instantiateObjective(step: PlanStepSkeleton, userInput: string): string {
  const objective = step.objective?.trim();
  if (objective !== undefined && objective.length > 0 && hasCurrentInputPlaceholder(objective)) {
    return objective
      .replaceAll("{{input}}", userInput)
      .replaceAll("{input}", userInput)
      .replaceAll("$input", userInput)
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);
  }
  return `${preferredObjectivePrefix(userInput)}${userInput}`.slice(0, 500);
}

function hasCurrentInputPlaceholder(value: string): boolean {
  return value.includes("{{input}}") || value.includes("{input}") || value.includes("$input");
}

function preferredObjectivePrefix(userInput: string): string {
  return /[\u3400-\u9fff]/u.test(userInput) ? "完成当前任务：" : "Complete current task: ";
}

function inferShape(template: PlanTemplate): PlanDraftV2Input["shape"] {
  if (template.planSkeleton.length === 1) return "single_leaf";
  if (template.planSkeleton.some((step) => step.role === "fact_acquisition")) return "fact_then_produce";
  return "pipeline";
}

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}
