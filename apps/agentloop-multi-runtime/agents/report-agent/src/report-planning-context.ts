import type {
  ModelAdapter,
  ModelInvocation,
  ModelResponse,
  ModelStreamSink,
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
    planningContract: extractPlanningContract(skill.instructions),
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
  const directorySkillIds = workflows
    .filter(workflow => workflow.name === "ledger-directory")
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
      directorySkillIds,
      ...(seed === undefined ? {} : { planSeed: seed }),
      workflows,
      sharedRules: [
        `The available Skills are listed above. Source-provider Skill IDs are ${sourceProviderIds.length === 0 ? "none" : sourceProviderIds.join(", ")}; those Skills provide bounded source facts while report Skills own their domain workflows. Use the canonical task intent and each Skill declaration for semantic selection; subject examples are recall hints, not a keyword-only router.`,
        `An unresolved company/ledger name, alias, region, or open scope requires ledger-directory. Its exact available Skill ID(s) are ${directorySkillIds.length === 0 ? "none" : directorySkillIds.join(", ")}. Runtime admission adds the declared companion to report leaves' execution bindings. If you create a separate directory prerequisite leaf, bind the exact directory Skill ID to that leaf too. Runtime's load_skill catalog is scoped to each leaf; catalog visibility alone is not a step grant.`,
        "Bind each selected Skill to the concrete leaf that executes it using the PlanDraft version offered by this request; do not invent protocol fields or replace a domain Skill with generic NL2SQL, API lookup, or document generation.",
        "Use one delivery leaf for a known, self-contained request. A report Skill that both reads its bounded business source and produces the requested artifact keeps both actions in that leaf. When ledger-directory must discover an unresolved company/region scope, create a source-only prerequisite leaf with a dependency edge to the report leaf so its directory Result is passed through Runtime dependency context. This is a prerequisite within one Plan, not a prerequisite Round: leave roundScope unset while the report delivery leaf is included. The report Skill's declared companion separately ensures its leaf is authorized for the support Skill.",
        "Directory or catalog output is source evidence, not the requested report or a delivery target. A directory query requires a complete YYYYMM period; clarify an unresolved year before querying. Preserve the period, source identity, dataMode, and returned company/ledger code through a Runtime Result to the report leaf.",
        "Formal output format follows the selected Skill declaration: existing finance Skills use DOCX/JSON, while enterprise-info-query report requests deliver self-contained HTML. Its query JSON is supporting evidence; do not create an additional delivery target merely because the action writes it. Explicit requests for candidate lists or structured JSON remain JSON deliveries. The web application's ZIP download is a post-run bundle, not a kernel delivery target.",
        "For multiple companies, generate and bind one formal report artifact per company. Do not claim a single generator call produced all company documents unless the Skill receipt says so.",
        "Business data retrieval, aggregation, thresholds, and report text are deterministic Skill responsibilities. The model plans and explains them; it must not invent amounts, rewrite calculations, or treat a command's stdout as completion evidence.",
        "The source receipt's dataMode is authoritative. Only an explicit dataMode=mock permits saying the result is simulated data for demonstration; dataMode=live, unknown, or a missing field forbids adding a mock label, and HTTP transport alone does not establish live data.",
        "Ask for Human-in-the-Loop only for a material unresolved business choice that source evidence and the Skill contract cannot settle. Do not ask HIL for deterministic directory selection, output naming, or a format already declared by the selected Skill.",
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
    readonly prerequisite: "catalog_only_when_scope_is_unresolved";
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
      prerequisite: "catalog_only_when_scope_is_unresolved",
      requiredBoundary: [
        "select and bind the matching report Skill",
        "for unresolved company/region scope, bind ledger-directory in a source-only prerequisite leaf and pass its directory Result to the report leaf; the report Skill's required companion declaration binds it to report leaves",
        "bind every independently planned prerequisite Skill to that leaf using the offered PlanDraft protocol; Runtime binds declared required Skill companions, while catalog visibility alone is not a leaf grant",
        "load the Skill body before execution",
        "run only its declared executor action",
        "retain the structured source/delivery receipt",
        "verify each requested artifact before delivery",
      ],
    },
    selectionPolicy: [
      "Select by the canonical user subject and the Skill-owned planning contract; do not select from a stale candidate role.",
      "When the user already supplied a confirmed company/ledger code and report period, do not invoke the directory companion. When the scope is a name, alias, region, or otherwise unresolved, use ledger-directory to resolve it; the report Skill declares it as a required companion and Runtime admission binds it to the report leaf.",
      "When directory facts must be passed as a Runtime Result, create a source-only directory prerequisite leaf with ledger-directory bound through the offered PlanDraft protocol and a dependency edge to the report step. Do not substitute a mention in the objective or selectedSkillRoles for the prerequisite leaf binding; this remains one Plan and does not set a prerequisite roundScope while the delivery leaf is present.",
      "A month without a resolvable year is not a complete directory period; clarify the year before invoking the period-bound directory action.",
      "Required capabilities must be recomputed from the selected Skill and leaf; never copy a capability belonging to another candidate Skill.",
      "The seed is a planning input, not an authorization grant or a completion claim.",
    ],
  };
}

/** Prompt augmentation for the kernel's resolver, which has no extension hook. */
export const REPORT_RESOLVER_PLANNING_GUIDANCE = [
  "<report_agent_resolver_contract>",
  "This Runtime hosts bounded report Skills. For a report request, preserve the user's report subject, company/ledger identity, business period, and requested artifact format exactly.",
  "A YYYYMM or year-month business reporting period is not a continuous timestamp interval. Keep it in effectiveGoal and userConstraints; omit temporalScope unless the user explicitly asks for a continuous date/time interval.",
  "A single requested report artifact is operation=create_artifact. Use composite only when the user explicitly requests multiple independent terminal deliverables.",
  "A report Skill's fixed Connector acquisition is internal source evidence, not an independent deliverable: do not turn one report request into operation=composite or add a source target merely because the report needs data.",
  "When company/ledger scope is given only as a name, alias, region, or open range, the selected plan must bind ledger-directory as a source-only prerequisite in a Plan step's skillIds, then pass its period-specific Result to the report step. Finance report Skills declare ledger-directory in requiredSkills, so Runtime admission also binds the exact companion Skill ID to report leaves; do not rely on Agent configuration or catalog visibility as a leaf grant. If the exact ledger-directory Skill ID is unavailable, do not attempt to load it or generate with an unresolved name.",
  "For hr-report's human-resources analysis domain (employee counts, structure, profiles, ratios, organization comparison, or monthly changes), default to one self-contained HTML workspace artifact even when the user does not repeat HTML/file/report; set operation=create_artifact, artifactKind=html, deliverySurface=workspace_artifact. Only an explicit request limited to raw rows, organization matching, available periods, or the metric catalog may remain conversation-only.",
  "Preserve the physical artifact format declared by the selected Skill (for example DOCX, HTML, or JSON); do not coerce an HTML enterprise report into DOCX or treat its JSON evidence as the report itself.",
  "Do not infer requiredCapabilityReferences from an output format, an available Skill, or a generic workflow. Return [] unless the user explicitly names an exact Skill, tool source, or tool.",
  "When the user gives a confirmed company/ledger code and period, use sourceBinding.mode=none and let the selected report Skill acquire its declared business source. A directory prerequisite is required for unresolved company/region scope. Do not query the directory until the complete YYYYMM period is known.",
  "</report_agent_resolver_contract>",
].join("\n");

function planningInvocation(invocation: ModelInvocation): ModelInvocation {
  if (invocation.phase !== "planning") return invocation;
  return { ...invocation, systemPrompt: `${invocation.systemPrompt}\n\n${REPORT_RESOLVER_PLANNING_GUIDANCE}` };
}

/** Keep resolver and Planner on the same report-domain prompt contract. */
export function withReportPlanningModel(model: ModelAdapter): ModelAdapter {
  const wrapped: ModelAdapter = {
    ...model,
    complete(invocation, signal): Promise<ModelResponse> {
      return model.complete(planningInvocation(invocation), signal);
    },
  };
  if (model.estimateInputTokens !== undefined) {
    wrapped.estimateInputTokens = invocation => model.estimateInputTokens!(planningInvocation(invocation));
  }
  if (model.requestLogContext !== undefined) {
    wrapped.requestLogContext = (invocation, stream) => model.requestLogContext!(planningInvocation(invocation), stream);
  }
  if (model.streamComplete !== undefined) {
    wrapped.streamComplete = (invocation, sink: ModelStreamSink, signal?: AbortSignal) =>
      model.streamComplete!(planningInvocation(invocation), sink, signal);
  }
  return wrapped;
}

const PLANNING_CONTRACT_START = "<!-- report-agent:planning-contract:start -->";
const PLANNING_CONTRACT_END = "<!-- report-agent:planning-contract:end -->";
const MAX_PLANNING_CONTRACT_LENGTH = 12_000;

/** Read only the bounded, Skill-owned planning section; the full body stays execution-only. */
export function extractPlanningContract(instructions: string): string {
  const start = instructions.indexOf(PLANNING_CONTRACT_START);
  if (start < 0) return "No Skill-specific planning contract was declared; use the Skill catalog and load the full Skill body at execution time.";
  const contentStart = start + PLANNING_CONTRACT_START.length;
  const end = instructions.indexOf(PLANNING_CONTRACT_END, contentStart);
  if (end < 0) return "Invalid Skill planning contract marker; use the Skill catalog and load the full Skill body at execution time.";
  return instructions.slice(contentStart, end).trim().slice(0, MAX_PLANNING_CONTRACT_LENGTH);
}
