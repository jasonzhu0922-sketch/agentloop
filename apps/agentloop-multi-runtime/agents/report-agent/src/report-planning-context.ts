import type {
  PlanningExtensionContext,
  PrivateSkill,
} from "@zhujun/agentloop";

/** Refresh selected Skill packages without widening the Planner's candidate scope. */
export function preservePlanningCandidateScope(
  currentSkills: readonly PrivateSkill[],
  selectedSkills: readonly PrivateSkill[],
): PrivateSkill[] {
  const currentById = new Map(currentSkills.map(skill => [skill.id, skill]));
  return selectedSkills.map(skill => {
    const current = currentById.get(skill.id);
    if (current === undefined) throw new Error(`report_planning_skill_scope_changed:${skill.id}`);
    return current;
  });
}

export function reportPlanningExtensionContext(
  skills: readonly PrivateSkill[],
): PlanningExtensionContext {
  const sourceProviderIds = skills.filter(({ agentLoop }) =>
    agentLoop?.roles?.includes("source_provider") && agentLoop.artifactKinds?.length
    && agentLoop.artifactKinds.every(kind => kind === "none")).map(skill => skill.id);
  return {
    schema: "agentloop.planningExtensionContext/v1",
    extensionName: "report-agent",
    kind: "application_domain_contract",
    content: {
      schema: "report-agent.planningContext/v1",
      authority: "planner_guidance_only",
      sourceProviderSkillIds: sourceProviderIds,
      sharedRules: [
        "A report Skill owns its acquisition and production workflow at execution time. Separate source-only Skills supply facts when needed.",
      ],
    },
  };
}

export const REPORT_RESOLVER_PLANNING_GUIDANCE =
  "The accounting period applies to the business records. Account directories and reports are distinct outcomes.";
