import { AppError } from "../shared/errors.ts";
import type { RuntimeEvent } from "./contracts.ts";
import type { SkillExecutionRootGrant } from "./contracts.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";

/** Host opt-in bound to exact package bytes; an update requires a new binding. */
export interface SkillInvocationBinding {
  readonly skillId: string;
  readonly packageHash: string;
  readonly mode: "named-actions" | "mixed";
}

export function bindSkillInvocationRoots(skills: readonly PrivateSkill[], bindings: readonly SkillInvocationBinding[] = [], pinned: readonly SkillInvocationBinding[] = []): SkillExecutionRootGrant[] {
  return skills.flatMap(skill => {
    if (skill.sourceKind !== "package" || skill.package === undefined) return [];
    const configured = bindings.find(binding => binding.skillId === skill.id);
    const previous = pinned.find(binding => binding.skillId === skill.id);
    if ([configured, previous].some(binding => binding && binding.packageHash !== skill.package!.packageHash)) {
      throw new AppError("SKILL_PACKAGE_MUTATED", "Skill invocation policy package identity changed; rebind before execution", 409);
    }
    const binding = previous ?? configured;
    return [{ id: `skill-root:${skill.id}`, skillId: skill.id, name: skill.name, cwd: `@skills/${skill.name}`,
      path: skill.package.root, packageHash: skill.package.packageHash,
      ...(binding ? { invocationMode: binding.mode } : {}) }];
  });
}

/** A mixed leaf retains direct commands for other roots. Hosts may also admit workspace commands explicitly. */
export function directStepToolNames(names: readonly string[], roots: readonly SkillExecutionRootGrant[], hasVisibleRoots: boolean,
  allowWorkspaceCommands = false): string[] {
  const actionsOnly = roots.length > 0 && roots.every(root => root.invocationMode === "named-actions");
  return actionsOnly && !hasVisibleRoots && !allowWorkspaceCommands ? names.filter(name => name !== "computer_run_command") : [...names];
}

/** Current leaf's durable policy survives a host restart without widening an existing Run. */
export function pinnedSkillInvocationBindings(events: readonly RuntimeEvent[], planId: string, stepId: string): SkillInvocationBinding[] {
  const started = events.findLast(event => (event.type === "plan.step.started" || event.type === "step.assessment_started")
    && event.data.planId === planId && event.data.stepId === stepId && Array.isArray(event.data.skillExecutionRoots));
  if (!started) return [];
  return (started.data.skillExecutionRoots as Record<string, unknown>[]).flatMap(root => {
    if (root.invocationMode === undefined) return [];
    if ((root.invocationMode !== "named-actions" && root.invocationMode !== "mixed") || typeof root.skillId !== "string"
      || typeof root.packageHash !== "string" || !/^[a-f0-9]{64}$/u.test(root.packageHash)) {
      throw new AppError("CONFLICT", "Persisted Skill invocation policy is invalid", 409);
    }
    return [{ skillId: root.skillId, packageHash: root.packageHash, mode: root.invocationMode }];
  });
}
