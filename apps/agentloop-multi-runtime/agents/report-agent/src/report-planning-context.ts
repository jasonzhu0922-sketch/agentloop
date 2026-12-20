import type {
  PlanningExtensionContext,
  PrivateSkill,
  TaskSpec,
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

/**
 * Compact, planner-facing contract for this application.
 *
 * The full Skill body is intentionally loaded only by an admitted execution
 * leaf. The Planner still needs to know which decisions are specific to this
 * report product; otherwise it is forced to infer them from a generic
 * artifact/data workflow and spends its repair budget on avoidable shape
 * errors.
 */
export function reportPlanningExtensionContext(
  skills: readonly PrivateSkill[],
  seed?: ReportPlanSeed,
): PlanningExtensionContext {
  const workflows = skills.map(skill => ({
    skillId: skill.id,
    name: skill.name,
    description: skill.description,
    roles: skill.agentLoop?.roles ?? [],
    sourceKinds: skill.agentLoop?.sourceKinds ?? [],
    artifactKinds: skill.agentLoop?.artifactKinds ?? [],
  }));
  // A report Skill may read its bounded business source as part of the same
  // deterministic build action that produces the requested artifact. Only a
  // source-only Skill (artifactKinds=["none"]) is a separate prerequisite;
  // treating a mixed report Skill as a second source-provider role creates a
  // fact_then_produce plan that can bind two different file incarnations.
  const sourceProviderIds = workflows
    .filter(workflow => workflow.roles.includes("source_provider")
      && workflow.artifactKinds.length > 0
      && workflow.artifactKinds.every(kind => kind === "none"))
    .map(workflow => workflow.skillId);

  return {
    schema: "agentloop.planningExtensionContext/v1",
    extensionName: "report-agent",
    kind: "application_domain_contract",
    content: {
      schema: "report-agent.planningContext/v1",
      authority: "planner_guidance_only",
      application: "platform headless report Agent",
      purpose: "Choose and bind the matching report Skill while preserving the user's requested subject, scope, period, and output format.",
      availableWorkflowSkillIds: workflows.map(workflow => workflow.skillId),
      sourceProviderSkillIds: sourceProviderIds,
      ...(seed === undefined ? {} : { planSeed: seed }),
      workflows,
      sharedRules: [
        `The available Skills are listed above. Source-provider Skill IDs are ${sourceProviderIds.length === 0 ? "none" : sourceProviderIds.join(", ")}; those Skills provide bounded source facts while report Skills own their domain workflows. Use the canonical task intent and each Skill declaration for semantic selection; subject examples are recall hints, not a keyword-only router.`,
        "Select the matching Skill for the user's outcome. The selected Skill supplies its own acquisition and production workflow at execution time; do not ask the user for information that the authorized workflow can obtain.",
        "Choose the matching workflow once in the offered PlanDraft execution field (v2: kind=skills, bindings with the exact skillId and role). Runtime derives Skill loading, declared execution methods, authorized roots and source evidence. Describe the requested outcome without repeating loading or binding instructions. Business report facts come from the selected Skill even when ledger and period are already known; generic document generation cannot supply those facts.",
        "Keep a self-contained Skill workflow in its delivery leaf. Its internal source acquisition is evidence for that leaf, not an additional user deliverable. Actual source and result authorization remain with Runtime.",
        "Only user-specified formats constrain acceptance. Skill defaults guide production: finance reports normally use DOCX, statistical exports use JSON and enterprise-info-query reports use self-contained HTML. Supporting query JSON and the web download ZIP are not additional delivery targets. Explicit requests for structured JSON remain JSON deliveries.",
        "An account directory export uses one XLSX for the entire requested scope. For per-company finance reports, bind the files declared by the selected Skill for each company. Do not claim a single generator call produced all company documents unless the Skill receipt says so.",
        "Business acquisition, calculation, thresholds, and report content follow the selected Skill's execution instructions. The model must not invent business facts or treat a command's stdout as completion evidence.",
        "The source receipt's dataMode is authoritative. Only an explicit dataMode=mock permits saying the result is simulated data for demonstration; dataMode=live, unknown, or a missing field forbids adding a mock label, and HTTP transport alone does not establish live data.",
        "Ask for Human-in-the-Loop only for a material unresolved business choice that available source evidence and the selected Skill contract cannot settle. Do not ask HIL for deterministic selections, output naming, or a format already declared by the selected Skill.",
        "The full SKILL.md remains authoritative at execution time. This context supplies planning semantics and must not be treated as an authorization grant; Runtime capabilities, selectedSkillIds, and Plan admission remain authoritative.",
      ],
    },
  };
}

export interface ReportPlanSeed {
  readonly schema: "report-agent.planSeed/v1";
  readonly authority: "server_bound_facts";
  readonly runId: string;
  readonly intentId: string;
  readonly canonicalStateId: string;
  readonly canonicalRevision: number;
  readonly userInput: string;
  readonly effectiveGoal: string;
  readonly operation: string;
  readonly evidenceStrategy: string;
  readonly evidenceDemand: string;
  readonly constraints: readonly string[];
  readonly deliverables: readonly unknown[];
  readonly targets: readonly unknown[];
  readonly workflow: {
    readonly defaultShape: "single_leaf";
    readonly prerequisite: "skill_owned_execution_workflow";
    readonly requiredBoundary: readonly string[];
  };
  readonly selectionPolicy: readonly string[];
}

/**
 * Build the report equivalent of Data Agent's query-plan seed. It preserves
 * server-derived request facts and the minimum workflow boundary; it does not
 * pretend to resolve a domain Skill or grant a capability.
 */
export function buildReportPlanSeed(
  task: Pick<TaskSpec, "runId" | "canonicalState">,
): ReportPlanSeed {
  const intent = task.canonicalState.intent;
  const understanding = intent.understanding;
  return {
    schema: "report-agent.planSeed/v1",
    authority: "server_bound_facts",
    runId: task.runId,
    intentId: intent.id,
    canonicalStateId: task.canonicalState.stateId,
    canonicalRevision: task.canonicalState.revision,
    userInput: intent.userInput,
    effectiveGoal: intent.turnResolution?.effectiveGoal ?? intent.userInput,
    operation: intent.turnResolution?.taskIntent.operation ?? understanding.operation,
    evidenceStrategy: intent.turnResolution?.evidenceStrategy ?? "source_grounded",
    evidenceDemand: intent.turnResolution?.evidenceDemand ?? understanding.evidence.need,
    constraints: [...understanding.constraints],
    deliverables: understanding.deliverables ?? [],
    targets: Object.values(task.canonicalState.targets).map(target => ({
      targetId: target.targetId,
      purpose: target.purpose,
      surface: target.surface,
      kind: target.kind,
      ...(target.format === undefined ? {} : { format: target.format }),
      expectedCount: target.expectedCount,
      terminalRequired: target.terminalRequired,
    })),
    workflow: {
      defaultShape: "single_leaf",
      prerequisite: "skill_owned_execution_workflow",
      requiredBoundary: [
        "select and bind the matching report Skill",
        "let the selected Skill perform its internal acquisition workflow using current authorized capabilities",
        "load the Skill body before execution",
        "run only its declared executor action",
        "retain the structured source/delivery receipt",
        "verify each requested artifact before delivery",
      ],
    },
    selectionPolicy: [
      "Select by the canonical user subject and the Skill declaration; do not select from a stale candidate role.",
      "Required capabilities must be recomputed from the selected Skill and leaf; never copy a capability belonging to another candidate Skill.",
      "The seed is a planning input, not an authorization grant or a completion claim.",
    ],
  };
}

/** Prompt augmentation for the kernel's resolver, which has no extension hook. */
export const REPORT_RESOLVER_PLANNING_GUIDANCE = [
  "<report_agent_resolver_contract>",
  "The business reporting month is a time requirement, independent of the selected organizations and output format. A change to the scope or delivery of the same directory retains the reporting month unless the user changes it. Directory queries are distinct from financial reports.",
  "A business report name describes the outcome. For a request naming only the report, company and period, requiredCapabilityReferences is [].",
  "For a single company, supplier settlement management is one document family with expectedArtifactCount=3 (main and two separate attachments), or 1 for a main-only request. Prepayment overdue is one document per account. For both use kind=document and recommendedFormat=docx when unspecified. Verified zero records are reported inline without files.",
  "For human-resources analysis (employee counts, structure, profiles, ratios, organization comparison, or monthly changes), default to a single self-contained document with recommendedFormat=html. Requests limited to raw rows, organization matching, available periods, or the metric catalog may remain conversation-only.",
  "Report acquisition needs source evidence even when the organization and reporting period are known. The report itself is the deliverable unless other outputs are requested.",
  "</report_agent_resolver_contract>",
].join("\n");
