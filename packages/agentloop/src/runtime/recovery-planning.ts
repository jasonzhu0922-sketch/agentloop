import { canonicalContextSource } from "./current-canonical-context.ts";
import { assembleStageContext } from "./stage-context-assembly.ts";
import { projectUserAuthorityForPrompt } from "./user-authority.ts";
import { assertPlanFields, parsePlanField, planDiagnostic, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { TEMPORAL_SCOPE_SPEC_SCHEMA } from "./runtime-clock.ts";
import { renderPromptBlocks } from "./prompt-sections.ts";
import { RecoveryContext, completeRecoveryContext } from "./recovery-context.ts";
import { resolveRecoveryCriteria, inheritRecoveryContracts } from "../planning/recovery-revision.ts";
import { committedDecisionRecords } from "./committed-decision-records.ts";
import { projectCanonicalDecisionBasis } from "./canonical-decision-basis.ts";
import { deriveDecisionWorkingSet, projectDecisionWorkingSetForPrompt } from "./decision-working-set.ts";
import { reconstructRecoveryTranscript } from "./recovery-transcript.ts";
import { deriveCurrentDecisionView, projectCurrentDecisionView } from "./current-decision-view.ts";
import { runtimeResultBindingsForStep } from "./runtime-result.ts";
import { WorkProductContext } from "./work-product-context.ts";
import { observationHash } from "./observation-identity.ts";
import { AppError, badRequest } from "../shared/errors.ts";
import { nullableJsonSchema } from "../shared/json-schema.ts";
import { requireRecord, requireString, requireStringArray } from "../shared/validation.ts";
import { MODEL_CRITERION_BASIS_SCHEMA, MODEL_FACT_BASIS_SCHEMA, parseModelCriterionBasis, parseModelFactBasis } from "../planning/criterion-basis.ts";
import type {
  EvidenceContract,
  ExecutionPlan,
  FailedBoundary,
  OutcomeLeafRole,
  PlanProposal,
  PlanRevisionAssessment,
  PlanRevisionAssessmentInput,
  PlanRevisionAssessor,
  PlanStepKind,
  PlanStepProposal,
  RefinementState,
  SelectedSkillRole,
  SuccessCriterion,
  PlanningCapability,
  PlanningToolSummary,
} from "../planning/contracts.ts";
import { canonicalDeliveryPlanScope, type CanonicalGoalGap, type CanonicalRunState } from "./canonical-run-state.ts";
import type { ModelAdapter, ModelToolCall, RuntimeEventSink } from "./contracts.ts";
import type { RuntimeActionRecord } from "./runtime-action-repository.ts";
import { buildUserAuthorityContext, USER_AUTHORITY_INSTRUCTION, type RuntimeUserAuthorityContext } from "./user-authority.ts";
import { parseRuntimeResultRef, RUNTIME_RESULT_ID_PATTERN, type RuntimeResultCard } from "./runtime-result.ts";



























export type RecoveryDecisionKind = "resume_step" | "revise_plan" | "ask_user" | "fail";

export interface RecoveryDecisionProposal {
  readonly actionId: string;
  readonly expectedActionRevision: number;
  readonly decision: RecoveryDecisionKind;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
  readonly planRevision?: PlanProposal;
  readonly question?: string;
}

export interface RecoveryPlannerInput {
  /** Controlled prompt comparison; does not change durable evidence. */
  readonly includeJsonReadState?: boolean;
  readonly runId: string;
  readonly userInput: string;
  readonly workspaceId?: string;
  readonly action: RuntimeActionRecord;
  readonly plan?: PlanRevisionAssessmentInput["currentPlan"];
  readonly failedBoundary?: FailedBoundary;
  readonly events: readonly Readonly<{ seq: number; type: string; data: Readonly<Record<string, unknown>> }>[];
  /** Server-authored ordered lifecycle for evidence relevant to the failed
   * boundary. Later state never proves an earlier call's prerequisites. */
  readonly evidenceTimeline?: readonly import("../planning/contracts.ts").PersistedEvidenceTimelineEntry[];
  readonly userResponses: readonly Readonly<{ actionId: string; response: string; createdAt: number }>[];
  readonly canonicalGap?: CanonicalGoalGap;
  readonly canonicalState: CanonicalRunState;
  readonly userAuthority?: RuntimeUserAuthorityContext;
  readonly availableTools?: readonly PlanningToolSummary[];
  readonly availableSkills?: readonly { readonly id: string; readonly name: string; readonly description: string }[];
  readonly availableCapabilities?: readonly PlanningCapability[];
  /** Complete prior candidates and diagnostics from the shared Runtime coordinator. */
  readonly revisionFeedback?: readonly RecoveryRevisionFeedback[];
  /** Readable producer records offered for explicit input selection, not acceptance evidence. */
  readonly availableResults?: readonly (Pick<RuntimeResultCard, "result" | "producer" | "kind" | "summary" | "summaryTruncated" | "characters">
    & { readonly publication: import("./runtime-result.ts").RuntimeResultRecord["publication"]; readonly payloadSha256: string })[];
  /** Unsafe Actions whose effect remains unknown at this Recovery boundary. */
  readonly unresolvedActionEffects?: readonly Readonly<{
    readonly actionId: string;
    readonly stepId?: string;
    readonly kind: string;
    readonly toolName?: string;
    readonly effectState: "unknown";
  }>[];
}

export interface RecoveryRevisionFeedback {
  readonly attempt: number;
  readonly stage: string;
  readonly code: string;
  readonly feedback: string;
  readonly evidenceRefs: readonly string[];
  readonly proposal?: unknown;
  readonly correction?: RecoveryRevisionCorrection;
  readonly definitionChanges?: unknown;
  readonly resultHandoff?: { readonly resultId: string; readonly sourceStepId?: string | null; readonly consumerStepId?: string; readonly reason?: string; readonly repairFields?: readonly string[] };
}

export interface RecoveryRevisionCorrection {
  readonly invalidField: string;
  readonly diagnostics?: readonly PlanDiagnostic[];
  readonly activePersistedStepIds: readonly string[];
  readonly retiredPersistedStepIds: readonly string[];
  readonly retainableStepIds: readonly string[];
  readonly requiredRetainedStepIds: readonly string[];
  readonly replaceableStepIds: readonly string[];
  readonly activeMilestoneParentIds: readonly string[];
  /** Exact current ownership, so a corrective proposal can preserve it. */
  readonly canonicalDeliveryTargets: readonly { readonly targetId: string; readonly ownerStepIds: readonly string[] }[];
  readonly legalShapes: readonly string[];
  readonly criterionSources?: readonly { readonly stepId: string; readonly refs: readonly { readonly stepId: string; readonly criterionId: string }[] }[];
}

export interface RecoveryPlanner {
  decide(input: RecoveryPlannerInput, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<RecoveryDecisionProposal>;
}

/** A Gap follows the replacement producers and their prerequisites, not every new leaf. */
export function recoveryContinuationStepIds(current: ExecutionPlan, revised: ExecutionPlan, gap: Pick<CanonicalGoalGap, "stepId" | "repairScopeStepIds">): readonly string[] {
  const priorScope = new Set(gap.repairScopeStepIds ?? (gap.stepId === undefined ? [] : [gap.stepId]));
  const candidates = revised.steps.filter(step => step.kind === "leaf" && step.retiredAt === undefined
    && (!current.steps.some(old => old.id === step.id) || priorScope.has(step.id)));
  const affectedTargets = new Set(current.steps.filter(step => priorScope.has(step.id)).flatMap(step => step.executionBinding.targetIds));
  // Acquisition-only boundaries have no delivery ownership. Their replacement
  // graph is the local continuation and must be assessed as a whole.
  if (affectedTargets.size === 0) return candidates.map(step => step.id);
  const seeds = candidates.filter(step => step.executionBinding.targetIds.some(id => affectedTargets.has(id)));
  if (seeds.length === 0) return [];
  const scope = new Set(seeds.map(step => step.id));
  const byId = new Map(candidates.map(step => [step.id, step]));
  const visit = (id: string) => {
    for (const dependency of byId.get(id)?.dependencies ?? []) {
      if (!byId.has(dependency) || scope.has(dependency)) continue;
      scope.add(dependency); visit(dependency);
    }
  };
  seeds.forEach(step => visit(step.id));
  return candidates.filter(step => scope.has(step.id)).map(step => step.id);
}

const SUBMIT_RECOVERY_DECISION_TOOL = {
  name: "submit_recovery_decision",
  description: "Submit the only valid recovery decision. Do not use prose for recovery control.",
  inputSchema: recoveryDecisionSchema(),
} as const;

const SUBMIT_RECOVERY_CONTROL_TOOL = {
  name: "submit_recovery_decision",
  description: "Submit a recovery control decision when no new Plan is proposed.",
  inputSchema: {
    type: "object", additionalProperties: false,
    required: ["actionId", "expectedActionRevision", "decision", "rationale", "evidenceRefs"],
    properties: {
      actionId: { type: "string" }, expectedActionRevision: { type: "integer", minimum: 1 },
      decision: { type: "string", enum: ["resume_step", "ask_user", "fail"] },
      rationale: { type: "string" }, evidenceRefs: { type: "array", items: { type: "string" } },
      question: { type: "string" },
    },
  },
} as const;

const SUBMIT_RECOVERY_REPLAN_TOOL = {
  name: "submit_recovery_replan",
  description: "Submit a complete new Plan for the current user goal. Runtime compiles retained history and Result scheduling dependencies.",
  inputSchema: {
    type: "object", additionalProperties: false,
    required: ["actionId", "expectedActionRevision", "rationale", "evidenceRefs", "plan"],
    properties: {
      actionId: { type: "string" }, expectedActionRevision: { type: "integer", minimum: 1 },
      rationale: { type: "string" }, evidenceRefs: { type: "array", items: { type: "string" } },
      plan: recoveryReplanPlanSchema(),
    },
  },
} as const;

const SUBMIT_RECOVERY_GRAPH_CORRECTION_TOOL = {
  name: "submit_recovery_graph_correction",
  description: "Correct duplicate Step identities by selecting original definitions and supplying their final scheduling graph. Omitted source indices are explicitly removed. Runtime copies every selected definition's business fields unchanged; normal admission and independent assessment still apply.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["steps"],
    properties: { steps: { type: "array", minItems: 1, maxItems: 100, items: {
      type: "object", additionalProperties: false, required: ["sourceIndex", "id", "dependencies", "parentId"],
      properties: {
        sourceIndex: { type: "integer", minimum: 0, description: "Zero-based index in contractCorrection.latestRejection.proposal.planRevision.steps. Select each original definition at most once." },
        id: { type: "string", minLength: 1, maxLength: 128, description: "Unique final new Step id; must not reuse any persisted Step id." },
        dependencies: { type: "array", items: { type: "string" }, description: "Complete final dependency ids, updated for any renames." },
        parentId: { type: ["string", "null"], description: "Final structural milestone parent; null for a root Step." },
      },
    } } },
  },
} as const;

const SUBMIT_RECOVERY_FIELD_CORRECTION_TOOL = {
  name: "submit_recovery_field_correction",
  description: "Edit only the rejected fields listed in contractCorrection.allowedEdits. Use remove=true to delete a diagnosed optional override; [] explicitly declares an empty list. Legacy value=null still removes parentId, criterionChanges, retainedCriterionRefs or contractChanges. Preserve every unchanged condition by reference using criterionSources and the complete difference set. All other proposal fields remain exact; admission and independent assessment still apply.",
  inputSchema: { type: "object", additionalProperties: false, required: ["expectedProposalAttempt", "edits"], properties: {
    expectedProposalAttempt: { type: "integer", minimum: 1, description: "Copy contractCorrection.latestRejection.attempt. A correction cannot apply to another rejected candidate." },
    edits: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", additionalProperties: false,
      required: ["path"], properties: { path: { type: "string" }, value: {}, remove: { type: "boolean" } } } },
  } },
} as const;

function recoveryFieldCorrection(input: RecoveryPlannerInput) {
  const latest = input.revisionFeedback?.at(-1);
  if (latest === undefined || !["parse", "structure", "admission", "result_handoff_admission", "assessment"].includes(latest.stage)) return undefined;
  const draft = latest.proposal;
  if (draft === null || typeof draft !== "object" || Array.isArray(draft)) return undefined;
  const decision = draft as Record<string, unknown>;
  if (decision.decision !== "revise_plan" || decision.planRevision === null || typeof decision.planRevision !== "object") return undefined;
  const revision = decision.planRevision as Record<string, unknown>;
  if (!Array.isArray(revision.steps)) return undefined;
  const field = latest.correction?.invalidField;
  const difference = latest.definitionChanges as { path?: string; allowedPaths?: string[]; replacementStepId?: string; original?: unknown; candidate?: unknown } | undefined;
  let paths = latest.correction?.diagnostics?.flatMap(item => item.allowedPaths);
  // Independent review may reject strategy while the compiled business
  // contract and input bindings remain valid. Offer narrow strategy edits;
  // a genuinely different graph can still use the complete decision tool.
  if (latest.stage === "assessment") paths = revision.steps.flatMap((_, index) =>
    ["objective", "dependencies", "skillIds", "requiredCapabilities", "additionalInputResultRefs"].map(key => `planRevision.steps[${index}].${key}`));
  if (paths?.length === 0) paths = undefined;
  paths ??= difference?.allowedPaths;
  if (paths === undefined && difference?.replacementStepId !== undefined) {
    const index = revision.steps.findIndex(step => (step as Record<string, unknown>).id === difference.replacementStepId);
    if (index >= 0) paths = ["successCriteria", "retainedCriterionRefs", "criterionChanges"].map(key => `planRevision.steps[${index}].${key}`);
  }
  if (paths === undefined && field !== undefined && field !== "planRevision") {
    const match = /^planRevision\.steps\[\]\.(id|dependencies|parentId|targetIds|successCriteria)$/u.exec(field);
    if (match) paths = revision.steps.map((_, index) => `planRevision.steps[${index}].${match[1]}`);
    else if (["planRevision.retainedStepIds", "planRevision.stepReplacements"].includes(field)) paths = [field];
  }
  if (!paths?.length) return undefined;
  paths = [...new Set(paths)].filter(path => /^planRevision\.steps\[\d+\]\.[A-Za-z]+$/u.test(path)
    || ["planRevision.retainedStepIds", "planRevision.stepReplacements", "planRevision.basePlanVersion"].includes(path));
  if (!paths.length) return undefined;
  const read = (path: string) => {
    const match = /^planRevision\.steps\[(\d+)\]\.([A-Za-z]+)$/u.exec(path);
    return match ? (revision.steps as Record<string, unknown>[])[Number(match[1])]?.[match[2]!] : revision[path.slice("planRevision.".length)];
  };
  return { draft: decision, revision: latest.attempt, paths, allowedEdits: paths.map(path => ({ path, rejectedValue: read(path) ?? null,
    operations: latest.correction?.diagnostics?.some(item => item.path === path && item.removable) ? ["replace", "remove"] : ["replace"],
    ...(difference?.path === path || path.endsWith(".successCriteria") ? { authoritativeOriginal: difference?.original, candidate: difference?.candidate } : {}) })) };
}

function applyRecoveryFieldCorrection(draft: Record<string, unknown>, expectedAttempt: number, paths: readonly string[], arguments_: unknown, removablePaths: readonly string[] = []) {
  const record = requireRecord(arguments_, "recovery field correction");
  if (record.expectedProposalAttempt !== expectedAttempt) throw badRequest("Recovery field correction refers to a stale proposal attempt");
  if (Object.keys(record).some(key => key !== "edits" && key !== "expectedProposalAttempt") || !Array.isArray(record.edits) || !record.edits.length || record.edits.length > 100) throw badRequest("Recovery field correction requires only versioned edits");
  const copy = structuredClone(draft);
  const revision = copy.planRevision as Record<string, unknown>;
  const seen = new Set<string>();
  for (const entry of record.edits) {
    const edit = requireRecord(entry, "field edit");
    const path = requireString(edit.path, "correction path", { max: 256 });
    if (Object.keys(edit).some(key => !["path", "value", "remove"].includes(key))
      || edit.remove !== undefined && typeof edit.remove !== "boolean"
      || (edit.remove === true ? Object.hasOwn(edit, "value") || !removablePaths.includes(path) : !Object.hasOwn(edit, "value"))
      || !paths.includes(path) || seen.has(path)) throw badRequest(`Recovery correction cannot change ${path}`);
    seen.add(path);
    const match = /^planRevision\.steps\[(\d+)\]\.([A-Za-z]+)$/u.exec(path);
    if (match) {
      const step = (revision.steps as Record<string, unknown>[])[Number(match[1])]!;
      if (edit.remove === true || ["parentId", "criterionChanges", "retainedCriterionRefs", "contractChanges"].includes(match[2]!) && edit.value === null) delete step[match[2]!];
      else step[match[2]!] = structuredClone(edit.value);
    }
    else revision[path.slice("planRevision.".length)] = structuredClone(edit.value);
  }
  return copy;
}

/** Compare the rejected structure and evidence, never justification wording. */
export function recoveryRejectionProgressKey(feedback: RecoveryRevisionFeedback): string {
  const proposal = feedback.proposal as Record<string, unknown> | undefined;
  const difference = feedback.definitionChanges as { path?: string; replacementStepId?: string; original?: { id?: string }; candidate?: unknown } | undefined;
  const field = difference?.path ?? feedback.correction?.invalidField;
  let candidate: unknown = proposal;
  if (proposal && field?.startsWith("planRevision.")) {
    const revision = proposal.planRevision as Record<string, unknown> | undefined;
    const exact = /^planRevision\.steps\[(\d+)\]\.(.+)$/u.exec(field);
    const match = /^planRevision\.steps\[\]\.(.+)$/u.exec(field);
    candidate = exact && Array.isArray(revision?.steps) ? (revision.steps[Number(exact[1])] as Record<string, unknown>)?.[exact[2]!]
      : match && Array.isArray(revision?.steps) ? revision.steps.map(step => (step as Record<string, unknown>)[match[1]!])
      : revision?.[field.slice("planRevision.".length)];
  }
  const substantive = (value: unknown): unknown => Array.isArray(value) ? value.map(substantive)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "rationale" && key !== "reason").map(([key, item]) => [key, substantive(item)])) : value;
  const evidence = (value: unknown) => Array.isArray(value) ? [...new Set(value)].sort() : value;
  return observationHash({ candidate: substantive(candidate), differences: substantive((feedback.definitionChanges as { differences?: unknown } | undefined)?.differences),
    evidence: evidence(proposal?.evidenceRefs ?? []), assessmentEvidence: evidence(feedback.evidenceRefs) });
}

/** This edit transport never guesses which colliding definition is redundant. */
function duplicateIdentityDraft(input: RecoveryPlannerInput): Record<string, unknown> | undefined {
  const latest = input.revisionFeedback?.at(-1);
  if (latest === undefined || !["parse", "admission", "structure", "result_handoff_admission"].includes(latest.stage)
    || !/Duplicate step IDs:|step IDs must not contain duplicates|Existing Step .*must be referenced/iu.test(latest.feedback)) return undefined;
  const draft = latest.proposal;
  if (typeof draft !== "object" || draft === null || Array.isArray(draft)) return undefined;
  const record = draft as Record<string, unknown>;
  const revision = record.planRevision;
  if (record.decision !== "revise_plan" || typeof revision !== "object" || revision === null || Array.isArray(revision)
    || !Array.isArray((revision as Record<string, unknown>).steps)) return undefined;
  return record;
}

function applyRecoveryGraphCorrection(draft: Record<string, unknown>, arguments_: unknown): Record<string, unknown> {
  const correction = requireRecord(arguments_, "recovery graph correction");
  if (Object.keys(correction).some(key => key !== "steps")) throw badRequest("Recovery graph correction only accepts steps");
  if (!Array.isArray(correction.steps) || correction.steps.length < 1 || correction.steps.length > 100) throw badRequest("Recovery graph correction requires between 1 and 100 selected Steps");
  const revision = requireRecord(draft.planRevision, "planRevision");
  const originals = revision.steps as unknown[];
  const selected = new Set<number>();
  const steps = correction.steps.map((value, index) => {
    const edit = requireRecord(value, `steps[${index}]`);
    if (Object.keys(edit).some(key => !["sourceIndex", "id", "dependencies", "parentId"].includes(key))) throw badRequest("Recovery graph correction cannot change Step business fields");
    const sourceIndex = edit.sourceIndex as number;
    if (!Number.isSafeInteger(sourceIndex) || sourceIndex < 0 || sourceIndex >= originals.length || selected.has(sourceIndex)) {
      throw badRequest(`steps[${index}].sourceIndex must select one unused original Step index`);
    }
    selected.add(sourceIndex);
    const original = requireRecord(originals[sourceIndex], `original steps[${sourceIndex}]`);
    const { parentId: _parentId, ...fields } = original;
    return { ...fields,
      id: requireString(edit.id, `steps[${index}].id`, { max: 128 }),
      dependencies: requireStringArray(edit.dependencies, `steps[${index}].dependencies`, 100),
      ...(edit.parentId === null ? {} : { parentId: requireString(edit.parentId, `steps[${index}].parentId`, { max: 128 }) }),
    };
  });
  return { ...draft, planRevision: { ...revision, steps } };
}

const SUBMIT_PLAN_REVISION_ASSESSMENT_TOOL = {
  name: "submit_plan_revision_assessment",
  description: "Submit the independent assessment of a proposed recovery Plan revision.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["approved", "feedback", "evidenceRefs"],
    properties: {
      approved: { type: "boolean" },
      feedback: { type: "string" },
      evidenceRefs: { type: "array", items: { type: "string" } },
    },
  },
} as const;

function recoverySystemPrompt(stable: string, dynamic = "") {
  const prompt = renderPromptBlocks([
    { key: "system.base", stability: "stable", content: stable },
    ...(dynamic ? [{ key: "system.correction", content: dynamic }] : []),
  ], "");
  return { systemPrompt: prompt.content, systemPromptSections: prompt.promptSections };
}

export class ModelRecoveryPlanner implements RecoveryPlanner {
  private readonly model: ModelAdapter;

  constructor(model: ModelAdapter) {
    this.model = model;
  }

  async decide(input: RecoveryPlannerInput, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<RecoveryDecisionProposal> {
    const priorProposal = input.revisionFeedback?.at(-1)?.proposal as Record<string, unknown> | undefined;
    const legacyRevisionCorrection = priorProposal?.decision === "revise_plan"
      && (priorProposal.planRevision as PlanProposal | undefined)?.replan !== true;
    const baseSystemPrompt = input.plan === undefined || legacyRevisionCorrection ? [
      "You are the recovery planner in a plan-first runtime.",
      "You cannot execute tools, declare completion, or alter recovery facts.",
      "decisionWorkingSet.actionHistory separates beforeExecution interpretations from afterExecution outcomes. Its remaining text is historical, not the current backlog. Use the canonical gap and currentDecisionView for current needs, then inspect actual evidence and effects. A successful operation does not prove the purpose, and an absent receipt or unknown effect never permits replay.",
      USER_AUTHORITY_INSTRUCTION,
      ...(input.plan === undefined ? [] : ["For assessment_failed_boundary, choose revise_plan, ask_user or fail. resume_step is reserved for interrupted execution and cannot restart an exhausted candidate loop."]),
      "Choose exactly one structured recovery decision. replayPolicy=unsafe never permits resume_step.",
      ...(input.plan === undefined ? ["No persisted Plan exists. Step resume and Plan revision are unavailable. Initial draft correction belongs to the original initial Planner/compiler/admission path, never a fabricated Plan or base version. In this decision protocol only a concrete missing user input or a terminal technical failure is expressible."] : [
      "For revise_plan submit basePlanVersion=currentPlan.version, retainedStepIds, stepReplacements and new steps with the changed execution strategy. Omit unchanged goal and selectedSkillIds; Runtime derives them. New necessary work and full replacement graphs remain supported.",
      "Existing Step definitions are immutable. When replacing the failed boundary, never reuse its Step id with a changed objective, dependencies, bindings, criteria or ownership: create a new repair leaf id (for example <failedStepId>.repair.<version>), omit the old failed Step so Runtime retires it, and rewire dependents to the new id. Unchanged Steps may keep their ids.",
      "Each new Step id must occur exactly once across steps, must differ from all persisted Step ids, and cannot also appear in retainedStepIds. Submit only actual remaining work; never add filler Steps to pad the array. If two Steps share an id, either remove a redundant definition or give distinct necessary work distinct new ids and update its references. Preserve every real obligation, Result input, source binding and canonical target ownership. Runtime will not infer which colliding definition you meant.",
      "parentId expresses only the structural milestone tree. For a root Step omit parentId entirely; do not submit null or an empty string. A parent must be an active or newly submitted milestone in the final graph; use stepReplacements for replacement provenance and dependencies for scheduling/data flow, never the failed or retired Step as parentId.",
      "For a local replacement, declare stepReplacements: [{stepId: oldId, replacementStepId: newId}], submit the new Step definition and reference its unchanged dependents in retainedStepIds. Runtime creates new identities for affected unfinished dependents and rewires their dependencies and parent links while preserving their contracts and Result/source bindings. Never rewrite completed Steps. Omit stepReplacements when explicitly authoring the entire replacement graph.",
      "A Plan revision retires a Step from future scheduling only. It never erases, authorizes, compensates for, or replays an Action already recorded for that Step. If a retired Action has an unknown external effect, preserve that fact and choose a continuation that neither relies on nor repeats that effect, or fail when no such continuation exists.",
      "If the failed boundary shows the current Plan's evidence contract is wrong for the evidence that actually exists, prefer revise_plan and repair the Plan boundary rather than resubmitting the same step.",
      "Preserve unchanged Steps only by listing their ids in retainedStepIds; Runtime loads their exact persisted definitions, criteria, provenance and bindings. Never copy or rewrite an existing Step into steps. All completed active Steps must be retained. To change an unfinished Step or its dependencies, omit its id from retainedStepIds and create a new Step id, except for affected dependents explicitly retained under stepReplacements as described above. Each new step declares dependencies, skillIds and requiredCapabilities. Use contractMode=inherit_replacement with stepReplacements for technical recovery: Runtime copies all unchanged business fields; do not submit them. Use contractMode=define for additional work or explicit business differences, with full targetIds/successCriteria, retainedCriterionRefs for unchanged criteria and contractChanges for changed fields. Current bindings are in currentPlan.steps[].executionBinding.targetIds. Schedule every outstanding canonical delivery target exactly once on its producing or adopting leaf. deliveryPlanScope.acceptedTargets already have assessed Run-owned realizations; preserve them without assigning them to a new Step or reproducing their artifacts, even when their original mixed-delivery Step is retired; use targetIds: [] for a prerequisite that owns no user-visible target. Do not infer ownership from criteria. Runtime regenerates delivery_target criteria for new Steps; omit those derived criteria from new definitions.",
      "Execution-method criteria must never be blocking. Reuse collected evidence; do not add an extra search or verification step unless it can resolve a material gap or contradiction, or is needed for an explicit user constraint.",
      "Replacement steps inherit unchanged Result inputs; additional strategy inputs use additionalInputResultRefs from availableResults without redefining inherited business contracts. Use inputResultRefs and contractChanges only to explicitly replace the inherited input set. For independent new work bind inputs explicitly. A tool call id, path, rationale or evidenceRefs citation does not grant read_result access. Runtime prepares selected input contents before execution; new leaves must use those inputs and read missing windows when needed; a committed observation is not proof of an approved result. Bind only inputs relevant to that leaf, and preserve required inputs when replacing a dependent leaf.",
      "Submit basis metadata (kind, targetIds, rationale) only. Omit basis.intentId and basis.requirement, including when copying currentPlan criteria or facts: Runtime binds both from canonicalState.intent. A rationale must justify the condition; binding provenance does not prove that a derived condition is necessary.",
      "A derived temporal interpretation can be corrected with planRevision.temporalScopeRevision:{expectedVersion,scope,reason,evidenceRefs}. scope is the resolver temporal specification, not a new clock. Keep the user quote and immutable Run clock; explain changed evidence coverage. Old Results retain their original ranges. A true user goal change must use the user input path instead. A changed interval reopens prior accepted targets for independent reassessment; retire/replace their old completed producer Steps explicitly and preserve their Results as historical inputs. Unchanged intervals preserve acceptance and require no new observation solely for rewording.",
      "Use retainedCriterionRefs:[{stepId,criterionId}] for unchanged criteria in new replacement leaves; successCriteria then contains only new/explicitly changed definitions and may be empty. Runtime copies basis, blocking, verification, source and target ownership exactly. A reused criterion id with a changed definition needs criterionChanges:[{stepId,criterionId,rationale,targetIds}], and remains subject to admission and independent assessment. Do not rewrite a necessary condition into an execution method during technical repair.",
      "Before authoring a revision, use recoveryGraphContract.criterionSources as the exact reference inventory. Prefer inherit_replacement for one technical replacement; omit unchanged business fields entirely. For a split or explicit definition, assign every still-applicable criterion to its correct owning leaf by reference. Correct the complete supplied difference set together; optional list fields are omitted or arrays, never null.",
      "Within every revised Step, each success criterion id must appear exactly once. Copy each existing criterion at most once; do not duplicate a criterion while adding or preserving a delivery condition. Runtime derives delivery_target:<targetId> criteria from targetIds, so never submit those criteria in successCriteria.",
      "currentPlan is read-only context. Its projected successCriteria help design new replacement Steps; they are not a lossless representation for resubmitting an existing Step. runtimeDerivedSuccessCriteria preserves observed Runtime obligations for review; never copy that field or its entries into planRevision. Retained Step definitions are loaded by Runtime; canonical targets and targetIds regenerate delivery obligations only for new Steps.",
      ]),
      "Read decisionWorkingSet.jsonReadState when present: values_omitted and partial windows remain reading gaps, absent_in_version is a negative pointer observation only for its authorized file/SHA. Keep useful continuations and unresolved criteria; a successful preparation/metadata action or proposed rationale cannot establish task readiness. Select the needed formal Results and immutable dependencies explicitly from availableResults; evidenceRefs alone grants no handoff.",
      "Use failedBoundary.unmetCriteria to identify the actual result gap and any contractIssue. Choose a continuation that can change that cause, considering previously attempted strategies, available capabilities and the remaining gap budget in runtimeContext. A locally stalled turn does not prove global exhaustion. Never repeat unchanged work or weaken an explicit user requirement to obtain approval.",
      "Goal incompleteness is not a reason to continue by itself. Use failedBoundary.repairPrerequisite and committed results, including failed operations, to separate answer correction, a necessary new observation and a blocked prerequisite. For any continuation, explain in rationale the gap, the proposed action, what new observation or changed condition makes it useful, and the stopping condition within the remaining budget. A low-cost probe may resolve uncertainty even if it fails; repeating a known failure through another operation sharing the same prerequisite does not create an alternative. Consider only authorized paths that preserve the user's source and result constraints. If no useful path exists, choose fail; use ask_user only when a concrete consumable input is needed.",
      "Evidence concerns distinguish observations from unverified hypotheses. Do not elevate a suggested explanation or action into a proven cause. Reuse references only for the properties they support; a contradiction can affect several results sharing a premise, and repeated results do not independently verify that premise. Bind the relevant evidence for inspection in the repair instead of assuming it proves the requested result.",
      "A historical diagnostic applies to its recorded inputs, not a later changed version. When current inputs changed after a failed check, the next useful action may be bounded validation of those exact inputs. Missing validation is uncertainty, not evidence that files are polluted or require wholesale regeneration. A preflight not_started receipt proves that particular operation had no effects; an unknown effect remains scoped to its concrete Action.",
      "Read persistedEvidenceTimeline in ascending seq order. A later write, validation or successful read changes only later state and cannot prove that an earlier failed action had the same prerequisite. When a prerequisite appears only after the failure, repair from the now-available state instead of inventing a path, alias or content defect.",
      "Do not ask the user to authorize a Plan revision, confirm whether a recorded Action had an effect, or accept a candidate as evidence that it meets a result criterion. Those are Runtime recovery and assessment obligations. Use ask_user only for a concrete, missing input that only the user can supply and that an execution continuation will consume; a missing capability to observe or verify the requested result is not such an input. When the available capabilities cannot change or verify a remaining result gap, choose fail and retain the stage artifact and its evidence.",
    ].join("\n") : [
      "You are the recovery planner in a plan-first runtime.",
      "Choose exactly one structured decision. For a changed or failed result boundary, use replan and submit a complete new work graph for the current user goal. The prior Plan is history showing attempted work and Result lineage; it is not a template.",
      "Use only current user authority, open gaps, accepted deliveries, offered readable Results, current capabilities, failed boundaries and unknown effects. Reuse a Result only when its source and status support the needed fact. Runtime will preserve completed work and bind same-Plan Result producers into scheduling dependencies; do not submit retainedStepIds, basePlanVersion or stepReplacements for replan.",
      "If revisionFeedback is present, use its Result, producer, consumer and repair-field facts to correct the graph. Treat the rejection as a compiler finding and reconsider the complete plan from current state.",
      "Define new Steps with new ids, their dependencies, selected skills and capabilities, remaining delivery targets and success criteria. Do not repeat recorded Actions or rely on unknown effects. A Result from a retired producer still requires explicit Runtime authorization and may be rejected.",
      "Use ask_user only for a concrete missing user input that execution will consume. Use fail when no safe, useful path exists. Independent Plan Assessment and Runtime admission decide whether a proposed plan may proceed.",
      USER_AUTHORITY_INSTRUCTION,
    ].join("\n");
    const identityDraft = input.plan === undefined || !legacyRevisionCorrection ? undefined : duplicateIdentityDraft(input);
    const fieldCorrection = input.plan !== undefined && legacyRevisionCorrection && identityDraft === undefined ? recoveryFieldCorrection(input) : undefined;
    const stateDecisionTool = input.plan === undefined ? { ...SUBMIT_RECOVERY_DECISION_TOOL, inputSchema: recoveryDecisionSchema(false) }
      : legacyRevisionCorrection ? SUBMIT_RECOVERY_DECISION_TOOL : SUBMIT_RECOVERY_CONTROL_TOOL;
    const submissionTool = identityDraft !== undefined ? SUBMIT_RECOVERY_GRAPH_CORRECTION_TOOL
      : fieldCorrection !== undefined ? SUBMIT_RECOVERY_FIELD_CORRECTION_TOOL : stateDecisionTool;
    const replanMode = input.plan !== undefined && !legacyRevisionCorrection && identityDraft === undefined && fieldCorrection === undefined;
    const strategyCorrection = fieldCorrection !== undefined && input.revisionFeedback?.at(-1)?.stage === "assessment";
    const context = recoveryRuntimeContext(input, fieldCorrection?.allowedEdits);
    const invocation = {
      runId: input.runId,
      phase: "planning",
      ...recoverySystemPrompt(baseSystemPrompt, (input.revisionFeedback?.length
        ? "\nCorrect the prior candidates using revisionFeedback, including the exact rejected proposal, validation stage, feedback and evidence refs. Preserve valid obligations. Do not repeat an unchanged rejected candidate."
        : "") + (identityDraft === undefined ? "" : "\nFor this duplicate-id correction, use submit_recovery_graph_correction instead of submit_recovery_decision. Select sourceIndex values from the latest rejected proposal and provide only the final id, dependencies and parentId for each retained new definition. Omit only redundant definitions; keep all distinct necessary work. Do not rewrite objectives, criteria, inputs or other business fields: Runtime copies those exact original fields. Preserve existing replacementStepId references when choosing final ids. null parentId means a root Step.")),
      messages: [{ role: "user", content: input.userInput }],
      tools: strategyCorrection ? [stateDecisionTool, submissionTool] : replanMode ? [submissionTool, SUBMIT_RECOVERY_REPLAN_TOOL] : [submissionTool],
      toolChoice: strategyCorrection || replanMode ? "auto" : { name: submissionTool.name },
    } as const;
    const response = await completeRecoveryContext({ model: this.model, context, invocation, signal, emit,
      purpose: "recovery_planning", actionId: input.action.id });
    let rejectedProposal: unknown = identityDraft ?? fieldCorrection?.draft ?? (response.finishReason !== "length" && response.toolCalls.length === 1 ? response.toolCalls[0]?.arguments : undefined);
    try {
      const responseCall = response.toolCalls[0];
      const completeStrategyRevision = strategyCorrection && responseCall?.name === stateDecisionTool.name;
      const replanSubmission = replanMode && responseCall?.name === SUBMIT_RECOVERY_REPLAN_TOOL.name;
      if (response.finishReason === "length" || response.toolCalls.length !== 1
        || responseCall?.name !== submissionTool.name && !completeStrategyRevision && !replanSubmission) {
        throw new AppError("PLANNING_ERROR", "Recovery Planner must submit exactly one structured recovery decision", 422);
      }
      const call = responseCall!;
      const arguments_ = replanSubmission
        ? { ...requireRecord(call.arguments, "recovery replan"), decision: "replan", planRevision: requireRecord(call.arguments, "recovery replan").plan }
        : identityDraft !== undefined ? applyRecoveryGraphCorrection(identityDraft, call.arguments)
          : fieldCorrection !== undefined && !completeStrategyRevision ? applyRecoveryFieldCorrection(fieldCorrection.draft, fieldCorrection.revision, fieldCorrection.paths, call.arguments, fieldCorrection.allowedEdits.filter(edit => edit.operations.includes("remove")).map(edit => edit.path)) : call.arguments;
      rejectedProposal = arguments_;
      const trustedDraft = !completeStrategyRevision && ["admission", "structure", "result_handoff_admission", "assessment"].includes(input.revisionFeedback?.at(-1)?.stage ?? "")
        ? identityDraft ?? fieldCorrection?.draft : undefined;
      return parseRecoveryDecisionInternal({ ...call, name: replanSubmission ? SUBMIT_RECOVERY_DECISION_TOOL.name : call.name, arguments: arguments_ }, input.canonicalState, input.plan, trustedDraft?.planRevision as PlanProposal | undefined);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      throw new AppError("PLANNING_ERROR", error.message, 422, {
        ...error.details, recoveryStage: error.details?.recoveryStage ?? "parse", rejectedProposal,
        ...(response.finishReason === "length" ? { recoveryResponseIssue: "truncated", incomplete: true }
          : response.toolCalls.length !== 1 || response.toolCalls[0]?.name !== submissionTool.name
            && !(strategyCorrection && response.toolCalls[0]?.name === stateDecisionTool.name) ? { recoveryResponseIssue: "structured_decision_missing" } : {}),
      });
    }
  }
}

export class ModelPlanRevisionAssessor implements PlanRevisionAssessor {
  private readonly model: ModelAdapter;

  constructor(model: ModelAdapter) {
    this.model = model;
  }

  async assess(input: PlanRevisionAssessmentInput, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<PlanRevisionAssessment> {
    const invocation = {
      runId: input.runId,
      phase: "assessment",
      ...recoverySystemPrompt([
        "You are the independent Plan Revision Assessor in a plan-first runtime.",
        USER_AUTHORITY_INSTRUCTION,
        "Approve only when the revised Plan covers the current canonical intent and the user's still-applicable requirements. Retiring a Step does not discard its recorded Actions: an unknown external effect remains a durable caveat and the revised Plan must neither claim it succeeded nor replay or depend on it without a new justified execution path.",
        "Read the original request, accepted user amendments and HIL answers in userAuthority in order. An explicit later amendment can replace or relax an earlier requirement; do not reject a plan for omitting a requirement the user has superseded. Preserve all requirements and source constraints that remain applicable, and never infer a waiver from silence. The canonical intent and accepted user answers are the authority for this assessment, not the old Plan's criteria.",
        "Check criterion basis against that current intent: a plan may replace execution methods and repair unjustified derived conditions, but cannot remove or weaken a still-applicable requested result, source constraint or explicit user requirement. A quote and rationale are provenance, not proof that a derived condition is necessary.",
        "Evaluate any proposed temporal correction against the user quote and authorized domain evidence. The common clock context still describes the previously active interval until adoption; proposedPlan.temporalScopeRevision and canonicalState describe the candidate. Require new coverage only when the interval actually changes and prior evidence cannot cover it. Old Results do not acquire new ranges. The revised Plan covers the goal jointly with deliveryPlanScope.acceptedTargets, whose exact assessed realizations and bindings are retained by Runtime even if their producing Step is retired. New Steps must own outstanding targets, never reproduce or reassign accepted ones. Do not infer new acceptance from an artifact, model prose, or an event alone.",
        "Assess the revised Plan against open canonical evidence concerns. Do not treat an assessor hypothesis as a proven cause or reuse affected results as proof of a disputed premise without resolving the concern. Repeated results based on the same premise are not independent proof of that premise.",
        "Inspect jsonReadState when supplied. Missing selectors do not prove absent source definitions; omitted values or incomplete property/character windows cannot become established prerequisites through a recovery rationale. Preserve outstanding criteria and require a continuation that can address the actual remaining gap. The frontier is historical/version-scoped and grants neither access nor effect replay.",
        "Assess feasibility as well as goal coverage: the continuation must identify an action that can correct the result, add a necessary observation or change a blocked prerequisite using authorized capabilities. Repeating the failed method or changing only wording/Step identities without a justified changed condition cannot repair the gap. Preserve useful evidence and bounded probes, and reject a revision whose only effect is to restart exhausted work.",
        "Judge the proposed continuation, not a finished artifact: a justified bounded probe may be the action that establishes an uncertain prerequisite. Ground every blocking objection in a still-applicable user requirement, admitted contract, actual evidence concern or unavailable capability, and explain the smallest necessary correction with evidenceRefs. Keep preferred methods and optional improvements advisory. Do not require prose to duplicate exact Runtime input bindings or demand a specific implementation when another authorized method addresses the same cause. Distinguish source-backed facts from proposed narrative structure or clearly labeled assumptions; unsupported factual claims remain blocking when they violate source constraints.",
        "Use evidenceTimeline in ascending seq order. Later writes and validations cannot establish prerequisites for earlier failed actions. Reject any diagnosis or revision rationale that reverses this ordering; require the plan to act from the latest actually persisted state.",
        "currentDecisionView binds diagnostics to recorded input versions. A historical failure is not evidence that the current changed files are polluted. When current inputs have not yet been checked, assess the proposed bounded validation as a continuation; do not demand its result in advance or approve wholesale regeneration based only on failed earlier versions.",
        "recoveryResultHandoffs is the only Runtime-authorized cross-branch Result input list. A raw rr_* in a proposed leaf is not readable unless it has an exact handoff entry for that leaf. Do not promote a Result summary, evidence ref, tool call id, or prose into a replacement input.",
        "Return exactly one submit_plan_revision_assessment tool call.",
      ].join("\n")),
      messages: [{ role: "user", content: input.userInput }],
      tools: [SUBMIT_PLAN_REVISION_ASSESSMENT_TOOL],
      toolChoice: { name: SUBMIT_PLAN_REVISION_ASSESSMENT_TOOL.name },
    } as const;
    const response = await completeRecoveryContext({ model: this.model, context: planRevisionRuntimeContext(input), invocation, signal, emit,
      purpose: "recovery_plan_revision_assessment", actionId: input.recoveryAction.id });
    if (response.finishReason === "length" || response.toolCalls.length !== 1 || response.toolCalls[0].name !== SUBMIT_PLAN_REVISION_ASSESSMENT_TOOL.name) {
      throw new AppError("ASSESSMENT_ERROR", "Plan Revision Assessor must submit exactly one structured assessment", 422, { recoveryStage: "assessment" });
    }
    try {
      const value = requireRecord(response.toolCalls[0].arguments, "submit_plan_revision_assessment arguments");
      if (typeof value.approved !== "boolean") throw badRequest("approved must be boolean");
      return {
        approved: value.approved,
        feedback: typeof value.feedback === "string" ? value.feedback.trim().slice(0, 8_000) : "",
        evidenceRefs: requireStringArray(value.evidenceRefs, "evidenceRefs", 100),
      };
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "BAD_REQUEST") throw error;
      throw new AppError("ASSESSMENT_ERROR", error.message, 422, { recoveryStage: "assessment" });
    }
  }
}

export function parseRecoveryDecision(call: ModelToolCall, canonicalState: CanonicalRunState, currentPlan?: RecoveryPlannerInput["plan"]): RecoveryDecisionProposal {
  return parseRecoveryDecisionInternal(call, canonicalState, currentPlan);
}

function parseRecoveryDecisionInternal(call: ModelToolCall, canonicalState: CanonicalRunState, currentPlan?: RecoveryPlannerInput["plan"], trusted?: PlanProposal): RecoveryDecisionProposal {
  try {
    const value = requireRecord(call.arguments, "submit_recovery_decision arguments");
    const decision = requireString(value.decision, "decision", { max: 32 }) as RecoveryDecisionKind | "replan";
    if (!["resume_step", "revise_plan", "replan", "ask_user", "fail"].includes(decision)) {
      throw badRequest("decision is invalid");
    }
    if (!Number.isSafeInteger(value.expectedActionRevision) || (value.expectedActionRevision as number) < 1) {
      throw badRequest("expectedActionRevision must be a positive integer");
    }
    if (currentPlan === undefined && (decision === "revise_plan" || decision === "resume_step" || value.planRevision !== undefined)) {
      throw badRequest("No admitted Plan exists; use the initial planning compiler and admission path", { recoveryBoundary: "initial_plan" });
    }
    const parsedPlanRevision = value.planRevision === undefined ? undefined : parsePlanProposal(value.planRevision, canonicalState, currentPlan, trusted, decision === "replan");
    const planRevision = parsedPlanRevision === undefined || decision !== "replan" ? parsedPlanRevision
      : { ...parsedPlanRevision, replan: true, shape: parsedPlanRevision.shape ?? "recovery_patch", selectedSkillRoles: parsedPlanRevision.selectedSkillRoles ?? [] };
    const question = value.question === undefined ? undefined : requireString(value.question, "question", { max: 8_000 });
    if ((decision === "revise_plan" || decision === "replan") && planRevision === undefined) throw badRequest("planRevision is required for a Plan change");
    if (decision !== "revise_plan" && decision !== "replan" && planRevision !== undefined) throw badRequest("planRevision is only valid for a Plan change");
    if (decision === "ask_user" && question === undefined) throw badRequest("question is required for ask_user");
    if (decision !== "ask_user" && question !== undefined) throw badRequest("question is only valid for ask_user");
    return {
      actionId: requireString(value.actionId, "actionId", { max: 128 }),
      expectedActionRevision: value.expectedActionRevision as number,
      decision: decision === "replan" ? "revise_plan" : decision,
      rationale: requireString(value.rationale, "rationale", { max: 8_000 }),
      evidenceRefs: requireStringArray(value.evidenceRefs, "evidenceRefs", 100),
      ...(planRevision === undefined ? {} : { planRevision }),
      ...(question === undefined ? {} : { question }),
    };
  } catch (error) {
    if (error instanceof AppError) throw new AppError("PLANNING_ERROR", error.message, 422, error.details);
    throw error;
  }
}

function canonicalRecoveryContext(input: { readonly runId: string; readonly canonicalState?: CanonicalRunState; readonly userInput: string;
  readonly userAuthority?: RuntimeUserAuthorityContext; readonly failedBoundary?: unknown; readonly canonicalGap?: unknown;
  readonly unresolvedActionEffects?: unknown; readonly proposal?: unknown }, id: string,
  phase: "planning" | "assessment", data: Readonly<Record<string, unknown>>) {
  const state = input.canonicalState;
  const authority = projectUserAuthorityForPrompt(input.userAuthority ?? buildUserAuthorityContext({ userInput: input.userInput, intent: state?.intent }), USER_AUTHORITY_INSTRUCTION);
  const authorityKey = Object.hasOwn(data, "currentGoal") ? "currentGoal" : "userAuthority";
  const gapKey = Object.hasOwn(data, "canonicalGap") ? "canonicalGap" : "openGoalGap";
  const supporting = { ...data };
  for (const key of [authorityKey, gapKey, "failedBoundary", "unresolvedActionEffects", "proposedPlan"]) delete supporting[key];
  // Recovery owns the current goal, legal controls and recorded progress.
  // Persisted Plan definitions are facts about the attempted strategy, not
  // mandatory contracts for a newly reconstructed work graph.
  const contractInputs = ([
    ["recoveryAction", "local_contract"], ["currentPlan", "facts"], ["canonicalState", "facts"],
    ["deliveryScope", "constraints"], ["deliveryPlanScope", "constraints"],
    ["recoveryGraphContract", "local_contract"], ["contractCorrection", "local_contract"],
    ["currentDecisionView", "facts"], ["availableResults", "input"], ["recoveryResultHandoffs", "input"],
    ["retiredStepIds", "candidate"],
  ] as const).flatMap(([key, role]) => {
    const value = supporting[key];
    delete supporting[key];
    return value === undefined ? [] : [{ key, role, sourceId: `recovery:${key}`, value }];
  });
  const requirements = assembleStageContext({ scope: { runId: input.runId, intentId: state?.intent.id,
    canonicalRevision: state?.revision, contextId: id, phase }, required: [
    { key: authorityKey, sourceId: "recovery:user-authority", role: "goal", value: authority },
    { key: "failedBoundary", sourceId: "recovery:formal-failure", role: "unresolved", value: input.failedBoundary,
      optional: true, provided: { value: data.failedBoundary } },
    { key: gapKey, sourceId: "recovery:formal-gap", role: "unresolved", value: input.canonicalGap,
      optional: true, provided: { value: Object.hasOwn(data, "canonicalGap") ? data.canonicalGap : data.openGoalGap } },
    { key: "unresolvedActionEffects", sourceId: "recovery:unknown-effects", role: "unresolved", value: input.unresolvedActionEffects,
      optional: true, provided: { value: data.unresolvedActionEffects } },
    { key: "proposedPlan", sourceId: "recovery:current-proposal", role: "candidate", value: input.proposal,
      optional: true, provided: { value: data.proposedPlan } },
    ...contractInputs,
  ], supporting });
  const selected = requirements.view;
  return new RecoveryContext(id, phase, selected, state === undefined || data.canonicalState === undefined ? [] : [
    canonicalContextSource({ stateId: state.stateId, runId: state.runId, intentId: state.intent.id, revision: state.revision },
      "canonical_decision_basis"),
  ], requirements);
}

function recoveryRuntimeContext(input: RecoveryPlannerInput, allowedEdits?: readonly unknown[]): RecoveryContext {
  const priorProposal = input.revisionFeedback?.at(-1)?.proposal as Record<string, unknown> | undefined;
  const legacyRevisionCorrection = priorProposal?.decision === "revise_plan"
    && (priorProposal.planRevision as PlanProposal | undefined)?.replan !== true;
  if (input.plan !== undefined && !legacyRevisionCorrection) {
    const currentPlan = input.plan;
    const currentIds = new Set(currentPlan.steps.filter(step => step.retiredAt === undefined).map(step => step.id));
    const lineage = (input.availableResults ?? []).map(result => ({
      result: result.result,
      producer: result.producer,
      kind: result.kind,
      publication: result.publication,
      payloadSha256: result.payloadSha256,
      summary: result.summary,
      summaryTruncated: result.summaryTruncated,
      characters: result.characters,
      producerCurrent: result.producer.stepId !== undefined && currentIds.has(result.producer.stepId),
    }));
    return canonicalRecoveryContext(input, `${input.runId}:replan:${input.action.id}:${input.action.revision}`, "planning", {
      recoveryAction: { id: input.action.id, kind: input.action.kind, state: input.action.state,
        revision: input.action.revision, replayPolicy: input.action.replayPolicy, attempt: input.action.attempt,
        maxAttempts: input.action.maxAttempts },
      currentGoal: input.userAuthority,
      openGoalGap: input.canonicalGap,
      failedBoundary: input.failedBoundary,
      deliveryScope: canonicalDeliveryPlanScope(input.canonicalState),
      currentPlan: { version: currentPlan.version, goal: currentPlan.goal,
        selectedSkillIds: currentPlan.selectedSkillIds,
        steps: currentPlan.steps.map(step => ({ id: step.id, status: step.status, retiredAt: step.retiredAt,
          objective: step.objective, dependencies: step.dependencies,
          successCriteria: step.successCriteria,
          ...(step.sourceConstraint === undefined ? {} : { sourceConstraint: step.sourceConstraint }),
          ...(step.evidenceContract === undefined ? {} : { evidenceContract: step.evidenceContract }),
          executionBinding: { targetIds: step.executionBinding.targetIds,
            inputResultRefs: step.executionBinding.inputResultRefs },
          publishedResultId: step.evidence?.publishedResult?.ref.resultId })),
        note: "Persisted progress, attempted strategy, recorded local criteria and Result lineage. Reconstruct the remaining plan from current user authority and canonical delivery requirements; the old leaf decomposition, criteria and bindings are not mandatory for the new graph. Completed, retired and unknown-effect records retain their formal meaning." },
      availableResults: lineage,
      revisionFeedback: (input.revisionFeedback ?? []).map(item => ({ attempt: item.attempt, stage: item.stage, code: item.code,
        feedback: item.feedback, evidenceRefs: item.evidenceRefs, correction: item.correction,
        ...(item.resultHandoff === undefined ? {} : { resultHandoff: item.resultHandoff }) })),
      availableCapabilities: input.availableCapabilities,
      availableTools: input.availableTools,
      availableSkills: input.availableSkills,
      unresolvedActionEffects: input.unresolvedActionEffects,
      userResponses: input.userResponses,
      instruction: "This is the bounded replan decision view. Large Result bodies and event history remain available only through existing authorized readers.",
    });
  }
  const structuralCorrection = recoveryStructureCorrectionContext(input, allowedEdits);
  if (structuralCorrection !== undefined) return structuralCorrection;
  const stepId = input.failedBoundary?.stepId ?? input.action.stepId;
  const transcript = stepId === undefined ? undefined : reconstructRecoveryTranscript({ userInput: input.userInput, stepId, events: input.events });
  const step = input.plan?.steps.find(candidate => candidate.id === stepId);
  const resultBindings = input.plan && step ? runtimeResultBindingsForStep(input.plan, step) : [];
  const products = input.workspaceId === undefined || step === undefined ? undefined : new WorkProductContext(input.runId, {
    workspaceId: input.workspaceId, goalId: `${input.plan!.id}:v${input.plan!.version}:${step.id}`, goal: step.objective,
    deliveryTargets: (step.executionBinding.artifactTargets ?? []).map(target => ({
      targetId: target.id, deliveryTargetId: target.deliveryTargetId ?? target.id,
      purpose: target.purpose ?? target.id, kind: target.kind, ...(target.format === undefined ? {} : { format: target.format }),
    })),
    storeSnapshot: async () => { throw new Error("Recovery projection does not write a snapshot"); },
  });
  for (const event of transcript?.workProductEvents ?? []) products?.capture(event);
  const workingSet = transcript === undefined ? undefined : deriveDecisionWorkingSet({ runId: input.runId, messages: transcript.messages,
    records: committedDecisionRecords(transcript.workProductEvents ?? []),
    // Same exact evidence reducer as execution. This recovery view does not
    // alter the persisted transcript or authorize retrying any action.
    materializeObservations: true, evidenceBudgetCharacters: 32_000, evidenceEntryCharacters: 16_000,
    ...(input.plan === undefined || step === undefined ? {} : { currentView: deriveCurrentDecisionView({ runId: input.runId, resultBindings,
      context: { canonicalState: input.canonicalState, stepId: step.id }, ...(products === undefined ? {} : { workProducts: products.derive() }) }) }) });
  const refs = new Set([
    ...(input.failedBoundary?.reusableEvidenceRefs ?? []),
    ...(input.failedBoundary?.unmetCriteria ?? []).flatMap((criterion) => criterion.evidenceRefs),
    ...(input.failedBoundary?.evidenceConcerns ?? []).flatMap((concern) => [...concern.evidenceRefs, ...concern.affectedEvidenceRefs]),
  ]);
  const callIds = new Set<string>();
  for (const event of input.events) {
    const ref = event.data.resultRef;
    const resultId = typeof ref === "object" && ref !== null && "resultId" in ref ? ref.resultId : undefined;
    if ((typeof resultId === "string" && refs.has(resultId)) || (typeof event.data.toolCallId === "string" && refs.has(event.data.toolCallId))) {
      if (typeof event.data.toolCallId === "string") callIds.add(event.data.toolCallId);
    }
  }
  const referencedEvidenceEvents = input.events.filter((event) =>
    (event.type === "tool.result_committed" || event.type === "tool.failed" || event.type === "assistant.tool_call.committed")
    && typeof event.data.toolCallId === "string" && callIds.has(event.data.toolCallId))
    .map((event) => {
      const serialized = JSON.stringify(event.data);
      return { seq: event.seq, type: event.type, dataPreview: serialized.slice(0, 4000), truncated: serialized.length > 4000 };
    });
  return canonicalRecoveryContext(input, `${input.runId}:recovery:${input.action.id}:${input.action.revision}`, "planning", {
      recoveryAction: {
        id: input.action.id,
        kind: input.action.kind,
        state: input.action.state,
        revision: input.action.revision,
        replayPolicy: input.action.replayPolicy,
        attempt: input.action.attempt,
        maxAttempts: input.action.maxAttempts,
        metadata: input.action.metadata,
      },
      currentPlan: recoveryPlanProjection(input.plan),
      recoveryGraphContract: recoveryRevisionCorrection(input.plan, input.failedBoundary, ""),
      failedBoundary: input.failedBoundary,
      canonicalGap: input.canonicalGap,
      canonicalState: input.canonicalState === undefined ? undefined : projectCanonicalDecisionBasis(input.canonicalState),
      decisionWorkingSet: workingSet === undefined ? undefined : { ...projectDecisionWorkingSetForPrompt(workingSet.view),
        ...(input.includeJsonReadState === false ? { jsonReadState: undefined } : {}), history: workingSet.history },
      currentDecisionView: products === undefined || step === undefined ? undefined : projectCurrentDecisionView(deriveCurrentDecisionView({ runId: input.runId, resultBindings,
        context: { canonicalState: input.canonicalState, stepId: step.id }, workProducts: products.derive() })),
      productApplicabilityGap: products === undefined && workingSet?.items.some(item => item.version !== undefined)
        ? "Current product versions were not supplied by this host; versioned context is historical until revalidated at the resumed leaf." : undefined,
      recoveryTranscriptFacts: transcript === undefined ? undefined : {
        stepId: transcript.facts.stepId, checkpointEventSeq: transcript.facts.checkpointEventSeq,
        unfinishedToolCalls: transcript.facts.unfinishedToolCalls, decisionLedger: transcript.facts.decisionLedger,
        outputBudgetState: transcript.facts.outputBudgetState,
        historicalCandidateCount: transcript.facts.candidateOutputs.length,
        historicalRejectionCount: transcript.facts.candidateRejections.length,
      },
      deliveryPlanScope: canonicalDeliveryPlanScope(input.canonicalState),
      userAuthority: input.userAuthority ?? buildUserAuthorityContext({ userInput: input.userInput, intent: input.canonicalState.intent }),
      availableTools: input.availableTools,
      availableSkills: input.availableSkills,
      availableCapabilities: input.availableCapabilities,
      availableResults: input.availableResults,
      revisionFeedback: input.revisionFeedback,
      ...(allowedEdits === undefined ? {} : { contractCorrection: {
        latestRejection: input.revisionFeedback?.at(-1), allowedEdits,
        instruction: "The existing candidate passed structural admission. Correct only its strategy fields with submit_recovery_field_correction to retain its exact criteria, inputs and source bindings. For a materially different graph use submit_recovery_decision and explicitly preserve the still-valid contract. Both paths are admitted and assessed again.",
      } }),
      unresolvedActionEffects: input.unresolvedActionEffects,
      userResponses: input.userResponses,
      referencedEvidenceEvents,
      evidenceTimeline: input.evidenceTimeline,
      events: input.events.filter(event => {
        const actionId = event.data.actionId;
        return actionId === input.action.id || input.unresolvedActionEffects?.some(action => action.actionId === actionId)
          || typeof event.data.toolCallId === "string" && callIds.has(event.data.toolCallId);
      }),
      historyNavigation: { runId: input.runId, stepId: input.failedBoundary?.stepId ?? input.action.stepId,
        availableResults: input.availableResults?.map(result => result.result),
        instruction: "The current canonical state, explicit failure boundary and unresolved effect ledger own recovery. Omitted unrelated events remain persisted. Resume the admitted leaf to read_result(view=step_history or producer_exchange) when exact detail is needed; do not retry an effect to obtain its output." },
  });
}

/** A rejected graph needs a focused correction, not another evidence investigation.
 * Keep the exact proposal and authoritative contracts; historical tool payloads
 * cannot resolve an id/parent/dependency error. Admission and independent
 * revision assessment still validate the corrected candidate before execution.
 * Evidence/assessment failures use the full recovery context above. */
function recoveryStructureCorrectionContext(input: RecoveryPlannerInput, allowedEdits?: readonly unknown[]): RecoveryContext | undefined {
  const latest = input.revisionFeedback?.at(-1);
  if (latest?.proposal === undefined || !["parse", "admission", "structure", "result_handoff_admission"].includes(latest.stage)
    || allowedEdits === undefined && !["planRevision.steps[].id", "planRevision.steps[].parentId", "planRevision.steps[].dependencies",
      "planRevision.retainedStepIds", "planRevision.stepReplacements", "planRevision.steps[].successCriteria"].includes(latest.correction?.invalidField ?? "")) return undefined;
  return canonicalRecoveryContext(input, `${input.runId}:recovery:${input.action.id}:${input.action.revision}`, "planning", {
      contractCorrection: {
        instruction: "Correct the rejected Plan graph below. This is a structural correction, not a new investigation. Preserve the recovery decision, real work, user obligations, evidenceRefs, inputResultRefs, source bindings and canonical target ownership. Resolve every reported collision/reference error and update dependencies, parentId and stepReplacements consistently. Remove a redundant definition only when its work is already represented; otherwise assign distinct new ids. Do not add filler Steps, rerun completed work, weaken criteria or infer unknown effects. Use the offered correction tool and allowedEdits paths to change only the rejected fields. The merged candidate undergoes admission and independent assessment.",
        latestRejection: latest, revisionFeedback: input.revisionFeedback ?? [], allowedEdits,
      },
      recoveryAction: { id: input.action.id, kind: input.action.kind, state: input.action.state,
        revision: input.action.revision, replayPolicy: input.action.replayPolicy,
        attempt: input.action.attempt, maxAttempts: input.action.maxAttempts, metadata: input.action.metadata },
      currentPlan: recoveryPlanProjection(input.plan),
      recoveryGraphContract: latest.correction,
      failedBoundary: input.failedBoundary,
      canonicalGap: input.canonicalGap,
      canonicalState: projectCanonicalDecisionBasis(input.canonicalState),
      deliveryPlanScope: canonicalDeliveryPlanScope(input.canonicalState),
      userAuthority: input.userAuthority ?? buildUserAuthorityContext({ userInput: input.userInput, intent: input.canonicalState.intent }),
      availableTools: input.availableTools,
      availableSkills: input.availableSkills,
      availableCapabilities: input.availableCapabilities,
      availableResults: input.availableResults,
      revisionFeedback: input.revisionFeedback,
      unresolvedActionEffects: input.unresolvedActionEffects,
      userResponses: input.userResponses,
  });
}

/** Machine-readable correction hints; Admission remains the final authority. */
export function recoveryRevisionCorrection(
  plan: RecoveryPlannerInput["plan"],
  failedBoundary: FailedBoundary | undefined,
  message: string,
  canonicalState?: CanonicalRunState,
  diagnostics?: readonly PlanDiagnostic[],
): RecoveryRevisionCorrection | undefined {
  if (plan === undefined) return undefined;
  const active = plan.steps.filter(step => step.retiredAt === undefined);
  const retired = plan.steps.filter(step => step.retiredAt !== undefined);
  const failedId = failedBoundary?.stepId;
  const invalidField = diagnostics?.[0]?.path ?? (/^Duplicate step IDs:/iu.test(message)
    ? "planRevision.steps[].id"
    : /Criterion .*changes an admitted|Retained criterion|criterionChanges|retainedCriterionRefs|Execution method criterion/iu.test(message)
    ? "planRevision.steps[].successCriteria"
    : /changes (?:targetIds|sourceConstraint|inputResultRefs|evidenceContract); declare contractChanges/iu.test(message)
      ? "planRevision"
    : /Criterion basis must reference owned canonical targets/iu.test(message)
    ? "planRevision.steps[].successCriteria[].basis.targetIds"
    : /Plan targetIds must cover canonical delivery targets exactly once/iu.test(message)
      ? "planRevision.steps[].targetIds"
    : /unknown parent|parent .*must be a milestone|cyclic parent|own parent/iu.test(message)
    ? "planRevision.steps[].parentId"
    : /stepReplacements|Step replacement|Cannot replace|Replacement .*must name/iu.test(message)
      ? "planRevision.stepReplacements"
      : /Existing Step|step IDs/iu.test(message)
          ? "planRevision.steps[].id"
        : /retainedStepIds|retain unknown|Completed Step/iu.test(message)
          ? "planRevision.retainedStepIds"
          : /duplicate/iu.test(message)
            ? "planRevision.steps[].id"
        : /source_step_unrelated|dependency|cycle/iu.test(message)
          ? "planRevision.steps[].dependencies"
          : "planRevision");
  const owners = new Map<string, string[]>();
  for (const step of active) for (const targetId of step.executionBinding.targetIds) {
    owners.set(targetId, [...(owners.get(targetId) ?? []), step.id]);
  }
  const targetIds = canonicalState === undefined ? [...owners.keys()] : Object.keys(canonicalState.targets);
  return {
    invalidField,
    ...(diagnostics?.length ? { diagnostics } : {}),
    activePersistedStepIds: active.map(step => step.id),
    retiredPersistedStepIds: retired.map(step => step.id),
    retainableStepIds: active.map(step => step.id),
    requiredRetainedStepIds: active.filter(step => step.status === "completed").map(step => step.id),
    replaceableStepIds: active.filter(step => step.status !== "completed").map(step => step.id),
    activeMilestoneParentIds: active.filter(step => step.kind === "milestone").map(step => step.id),
    canonicalDeliveryTargets: targetIds.map(targetId => ({ targetId, ownerStepIds: owners.get(targetId) ?? [] })),
    criterionSources: active.filter(step => step.status !== "completed").map(step => ({ stepId: step.id,
        refs: (step.successCriteria ?? []).filter(criterion => !criterion.id.startsWith("delivery_target:"))
          .map(criterion => ({ stepId: step.id, criterionId: criterion.id })) })),
    legalShapes: [
      `Local replacement: steps contains one new id; stepReplacements=[{stepId:${failedId ?? "<active-incomplete-id>"},replacementStepId:<new-id>}]; retain unchanged active Steps by id.`,
      "Explicit replacement graph: steps contains only new ids with final dependencies/structural milestone parents; retainedStepIds contains unchanged active persisted ids; do not submit stepReplacements.",
      "A root repair leaf omits parentId. parentId may name only a milestone present in the final active/revised graph.",
      "Criterion basis.targetIds may reference owned targets or targets of reachable dependent consumers, matching Admission. A prerequisite supports downstream targets without owning their delivery. Preserve exact inherited bases and conditions; delivery ownership still occurs exactly once.",
    ],
  };
}

/** Keep observable obligations while separating fields a model may resubmit. */
function recoveryPlanProjection(plan: RecoveryPlannerInput["plan"]): unknown {
  if (plan === undefined) return undefined;
  const basisMetadata = (basis: NonNullable<SuccessCriterion["basis"]>) => ({
    kind: basis.kind, targetIds: basis.targetIds, rationale: basis.rationale,
  });
  return {
    ...plan,
    steps: plan.steps.map((step) => {
      const derived = step.successCriteria.filter((criterion) => criterion.id.startsWith("delivery_target:")
        && step.executionBinding.targetIds.includes(criterion.id.slice("delivery_target:".length)));
      return {
        ...step,
        successCriteria: step.successCriteria.filter((criterion) => !derived.includes(criterion)).map(({ basis, ...criterion }) => ({
          ...criterion, ...(basis === undefined ? {} : { basis: basisMetadata(basis) }),
        })),
        requiredFacts: step.requiredFacts.map(({ basis, ...fact }) => ({
          ...fact, ...(basis === undefined ? {} : { basis: basisMetadata(basis) }),
        })),
        runtimeDerivedSuccessCriteria: derived,
      };
    }),
  };
}

function planRevisionRuntimeContext(input: PlanRevisionAssessmentInput): RecoveryContext {
  return canonicalRecoveryContext(input, `${input.runId}:plan-revision:${input.currentPlan.id}:${input.currentPlan.version + 1}`, "assessment", {
      currentPlan: input.currentPlan,
      canonicalState: input.canonicalState === undefined ? undefined : projectCanonicalDecisionBasis(input.canonicalState),
      ...(input.canonicalState === undefined ? {} : { deliveryPlanScope: canonicalDeliveryPlanScope(input.canonicalState) }),
      userAuthority: input.userAuthority ?? buildUserAuthorityContext({ userInput: input.userInput, intent: input.canonicalState?.intent }),
      proposedPlan: input.proposal,
      retiredStepIds: input.retiredStepIds,
      recoveryAction: input.recoveryAction,
      recoveryResultHandoffs: input.recoveryResultHandoffs,
      jsonReadState: input.jsonReadState,
      evidenceTimeline: input.evidenceTimeline,
      currentDecisionView: input.currentDecisionView,
  });
}

function parsePlanProposal(value: unknown, canonicalState: CanonicalRunState, currentPlan?: RecoveryPlannerInput["plan"], trusted?: PlanProposal, replan = false): PlanProposal {
  let record = requireRecord(value, "planRevision");
  const retainedStepIds = record.retainedStepIds === undefined ? [] : requireStringArray(record.retainedStepIds, "planRevision.retainedStepIds", 100);
  if (new Set(retainedStepIds).size !== retainedStepIds.length) throw badRequest("planRevision.retainedStepIds must be unique");
  if (!Array.isArray(record.steps) || record.steps.length + retainedStepIds.length === 0 || record.steps.length + retainedStepIds.length > 100) {
    throw badRequest("planRevision must contain between 1 and 100 new or retained Steps");
  }
  assertPlanFields((record.steps as unknown[]).flatMap((value, index) => {
    const path = `planRevision.steps[${index}]`;
    if (!value || typeof value !== "object" || Array.isArray(value)) return [{ path, value, expected: "an object", valid: false }];
    const step = value as Record<string, unknown>;
    const inherited = step.contractMode === "inherit_replacement";
    return [
      { path: `${path}.id`, value: step.id, expected: "a nonempty Step id", valid: typeof step.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(step.id) },
      { path: `${path}.parentId`, value: step.parentId, expected: "an active milestone id, or omit this field for a root Step (correction value null removes it)",
        valid: step.parentId === undefined || typeof step.parentId === "string" && step.parentId.trim().length > 0 },
      ...["dependencies", "skillIds", "requiredCapabilities"].map(key => ({ path: `${path}.${key}`, value: step[key], expected: "an array of unique identifiers", valid: step[key] === undefined || Array.isArray(step[key]) && step[key].every(id => typeof id === "string") && new Set(step[key]).size === step[key].length })),
      ...(!inherited && step.successCriteria !== undefined ? [{ path: `${path}.successCriteria`, value: step.successCriteria,
        expected: "an array of 1 to 50 criteria, or [] with valid retainedCriterionRefs",
        valid: Array.isArray(step.successCriteria) && step.successCriteria.length <= 50 && (step.successCriteria.length > 0 || Array.isArray(step.retainedCriterionRefs) && step.retainedCriterionRefs.length > 0),
        allowedPaths: ["successCriteria", "retainedCriterionRefs", "criterionChanges"].map(key => `${path}.${key}`) }] : []),
    ];
  }));
  const idPaths = new Map<string, string[]>();
  for (const [index, value] of record.steps.entries()) {
    const step = requireRecord(value, `planRevision.steps[${index}]`);
    const id = requireString(step.id, `planRevision.steps[${index}].id`, { max: 128 });
    idPaths.set(id, [...(idPaths.get(id) ?? []), `planRevision.steps[${index}].id`]);
  }
  const collisions = [...idPaths].filter(([, paths]) => paths.length > 1);
  if (collisions.length > 0) throw badRequest(`Duplicate step IDs: ${collisions.map(([id, paths]) => `${JSON.stringify(id)} at ${paths.join(", ")}`).join("; ")}. Each new Step needs a unique id. Remove redundant definitions or assign distinct new ids to distinct necessary work and update dependencies, parentId and stepReplacements; preserve real work, Result inputs, source bindings and target ownership.`);
  // Parse reference shapes before expansion; malformed model fields remain diagnostics.
  const stepReplacements = record.stepReplacements === undefined ? undefined : parseStepReplacements(record.stepReplacements);
  if (replan && (record.retainedStepIds !== undefined || stepReplacements !== undefined || record.basePlanVersion !== undefined)) {
    throw badRequest("Replan submits a complete new work graph; Runtime derives retained history and Plan version");
  }
  const basePlanVersion = record.basePlanVersion === undefined ? undefined : parsePlanField("planRevision.basePlanVersion", record.basePlanVersion, "current positive plan version", () => parsePlanVersion(record.basePlanVersion));
  // Bind model basis metadata once before comparing it with persisted authority.
  // A model omission of Runtime-owned provenance is not a semantic difference;
  // an explicitly supplied forged provenance field is still rejected here.
  const preparedFacts = new Map<string, NonNullable<PlanStepProposal["requiredFacts"]>>();
  const preparedSteps = (record.steps as Record<string, unknown>[]).map((step, index) => {
    if (step.requiredFacts === undefined) return step;
    const preserved = trusted?.steps.find(original => original.requiredFacts !== undefined
      && observationHash(original.requiredFacts) === observationHash(step.requiredFacts));
    const facts = preserved?.requiredFacts ?? parsePlanField(`planRevision.steps[${index}].requiredFacts`, step.requiredFacts, "valid factual result obligations", () => parseRecoveryRequiredFacts(step.requiredFacts, canonicalState));
    preparedFacts.set(String(step.id), facts!);
    return { ...step, requiredFacts: facts };
  });
  record = currentPlan === undefined ? { ...record, steps: preparedSteps }
    : inheritRecoveryContracts({ ...record, stepReplacements, basePlanVersion, steps: preparedSteps }, currentPlan);
  const steps = (record.steps as Record<string, unknown>[]).map((step, index) => parsePlanField(`planRevision.steps[${index}]`, step, "a legal Step definition", () => parseStep(step, index, canonicalState, currentPlan, trusted, preparedFacts.get(String(step.id)))));
  for (const id of retainedStepIds) {
    if (!currentPlan?.steps.some(step => step.id === id && step.retiredAt === undefined)) throw badRequest(`Cannot retain unknown or retired Step ${id}`);
  }
  for (const step of steps) {
    if (retainedStepIds.includes(step.id) || currentPlan?.steps.some(old => old.id === step.id)) {
      throw badRequest(`Existing Step ${step.id} must be referenced in retainedStepIds, not rewritten in steps; use a new id for a replacement`);
    }
  }
  for (const step of currentPlan?.steps ?? []) {
    if (!replan && step.status === "completed" && step.retiredAt === undefined && !retainedStepIds.includes(step.id) && record.temporalScopeRevision === undefined) {
      throw badRequest(`Completed Step ${step.id} must be preserved in retainedStepIds`);
    }
  }
  const proposal: PlanProposal = {
    ...(record.temporalScopeRevision === undefined ? {} : { temporalScopeRevision: parseTemporalRevision(record.temporalScopeRevision) }),
    ...(record.basePlanVersion === undefined ? currentPlan === undefined ? {} : { basePlanVersion: currentPlan.version } : { basePlanVersion: parsePlanVersion(record.basePlanVersion) }),
    goal: requireString(record.goal, "planRevision.goal", { max: 20_000 }),
    shape: record.shape === undefined ? "recovery_patch" : parsePlanShape(record.shape),
    ...(replan ? { replan: true } : {}),
    selectedSkillIds: requireStringArray(record.selectedSkillIds, "planRevision.selectedSkillIds", 100),
    ...(record.selectedSkillRoles === undefined ? {} : { selectedSkillRoles: parseSelectedSkillRoles(record.selectedSkillRoles) }),
    retainedStepIds,
    ...(record.stepReplacements === undefined ? {} : { stepReplacements: parseStepReplacements(record.stepReplacements) }),
    steps,
  };
  return currentPlan === undefined ? proposal : resolveRecoveryCriteria(proposal, currentPlan);
}

function parseTemporalRevision(value: unknown): NonNullable<PlanProposal["temporalScopeRevision"]> {
  const row = requireRecord(value, "temporalScopeRevision");
  return { expectedVersion: parsePlanVersion(row.expectedVersion), scope: requireRecord(row.scope, "temporal scope specification"),
    reason: requireString(row.reason, "temporal correction reason", { max: 4000 }), evidenceRefs: requireStringArray(row.evidenceRefs, "temporal correction evidenceRefs", 100) };
}

function parsePlanVersion(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw badRequest("basePlanVersion must be a positive integer");
  return Number(value);
}

function parseStepReplacements(value: unknown): NonNullable<PlanProposal["stepReplacements"]> {
  if (!Array.isArray(value) || value.length > 100) throw badRequest("stepReplacements must be an array of at most 100 replacements");
  return value.map(item => {
    const row = requireRecord(item, "step replacement");
    return { stepId: requireString(row.stepId, "replacement stepId", { max: 128 }),
      replacementStepId: requireString(row.replacementStepId, "replacementStepId", { max: 128 }) };
  });
}

function parseStep(value: unknown, index: number, canonicalState: CanonicalRunState, currentPlan?: RecoveryPlannerInput["plan"], trusted?: PlanProposal, preparedFacts?: PlanStepProposal["requiredFacts"]): PlanStepProposal {
  const record = requireRecord(value, `planRevision.steps[${index}]`);
  const field = <T>(key: string, expected: string, parse: () => T): T => parsePlanField(`planRevision.steps[${index}].${key}`, record[key], expected, parse,
    key === "successCriteria" ? ["successCriteria", "retainedCriterionRefs", "criterionChanges"].map(name => `planRevision.steps[${index}].${name}`) : undefined);
  assertPlanFields([{ path: `planRevision.steps[${index}].targetIds`, value: record.targetIds, expected: "an array; use [] for a prerequisite", valid: Array.isArray(record.targetIds) }]);
  const targetIds = requireStringArray(record.targetIds, `planRevision.steps[${index}].targetIds`, 100);
  if (!Array.isArray(record.successCriteria) || record.successCriteria.length === 0 && (!Array.isArray(record.retainedCriterionRefs) || record.retainedCriterionRefs.length === 0) || record.successCriteria.length > 50) {
    throw badRequest(`planRevision.steps[${index}].successCriteria must contain between 1 and 50 entries`, { planDiagnostics: [
      { ...planDiagnostic(`planRevision.steps[${index}].successCriteria`, record.successCriteria, "1 to 50 criteria or valid retainedCriterionRefs", ["successCriteria", "retainedCriterionRefs", "criterionChanges"].map(key => `planRevision.steps[${index}].${key}`)) }
    ] });
  }
  const successCriteria = field("successCriteria", "valid result criteria", () => (record.successCriteria as unknown[]).map((criterion, criterionIndex): SuccessCriterion => {
    const row = requireRecord(criterion, `planRevision.steps[${index}].successCriteria[${criterionIndex}]`);
    const preserved = trusted?.steps.flatMap(step => step.successCriteria).find(original => observationHash(original) === observationHash(row));
    if (preserved !== undefined) return structuredClone(preserved);
    return {
      id: requireString(row.id, "criterion id", { max: 128 }),
      description: requireString(row.description, "criterion description", { max: 2_000 }),
      source: row.source === "task" ? "task" : "planner",
      ...(row.targetId === undefined ? {} : { targetId: requireString(row.targetId, "criterion targetId", { max: 128 }) }),
      ...(row.basis === undefined ? {} : { basis: parseModelCriterionBasis(row.basis, "criterion basis", canonicalState) }),
      ...(row.blocking === undefined ? {} : { blocking: parseBoolean(row.blocking, "criterion blocking") }),
      ...(row.verification === undefined ? {} : { verification: parseCriterionVerification(row.verification) }),
      ...(row.checks === undefined ? {} : { checks: requireStringArray(row.checks, "criterion checks", 32) }),
    };
  }));
  const criterionIds = successCriteria.map((criterion) => criterion.id);
  if (new Set(criterionIds).size !== criterionIds.length) {
    throw badRequest(`planRevision.steps[${index}].successCriteria must not contain duplicate ids`, { planDiagnostics: [planDiagnostic(`planRevision.steps[${index}].successCriteria`, record.successCriteria, "criteria with unique ids")] });
  }
  for (const criterion of successCriteria) {
    if (criterion.basis?.kind === "execution_method" && criterion.blocking === true) {
      throw badRequest(`Execution method criterion ${criterion.id} cannot become a blocking user obligation`, { planDiagnostics: [planDiagnostic(`planRevision.steps[${index}].successCriteria`, record.successCriteria, "execution methods cannot be blocking result obligations")] });
    }
    if (criterion.id.startsWith("delivery_target:") && targetIds.includes(criterion.id.slice("delivery_target:".length))) {
      throw badRequest(`planRevision.steps[${index}].successCriteria must omit Runtime-derived ${criterion.id}`, { planDiagnostics: [planDiagnostic(`planRevision.steps[${index}].successCriteria`, record.successCriteria, "omit Runtime-derived delivery criteria")] });
    }
  }
  return {
    id: requireString(record.id, `planRevision.steps[${index}].id`, { max: 128, pattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/ }),
    ...(record.retainedCriterionRefs === undefined ? {} : { retainedCriterionRefs: field("retainedCriterionRefs", "valid retained criterion references", () => parseCriterionRefs(record.retainedCriterionRefs)) }),
    ...(record.criterionChanges === undefined ? {} : { criterionChanges: field("criterionChanges", "explicit criterion differences", () => parseCriterionChanges(record.criterionChanges)) }),
    ...(record.contractChanges === undefined ? {} : { contractChanges: field("contractChanges", "explicit business contract differences", () => parseContractChanges(record.contractChanges)) }),
    ...(record.executionContexts === undefined ? {} : { executionContexts: (() => {
      const original = currentPlan?.steps.find(step => observationHash(step.executionBinding.executionContexts) === observationHash(record.executionContexts));
      if (!original) throw badRequest("Recovery cannot author host executionContexts");
      return structuredClone(original.executionBinding.executionContexts);
    })() }),
    ...(record.inputResultRefs === undefined ? {} : { inputResultRefs: field("inputResultRefs", "valid Runtime Result references", () => parseInputResultRefs(record.inputResultRefs)) }),
    ...(record.additionalInputResultRefs === undefined ? {} : { additionalInputResultRefs: field("additionalInputResultRefs", "valid additional Runtime Result references", () => parseInputResultRefs(record.additionalInputResultRefs)) }),
    ...(record.kind === undefined ? {} : { kind: parseStepKind(record.kind, index) }),
    ...(record.parentId === undefined ? {} : { parentId: requireString(record.parentId, `planRevision.steps[${index}].parentId`, { max: 128, pattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/ }) }),
    objective: requireString(record.objective, `planRevision.steps[${index}].objective`, { max: 20_000 }),
    dependencies: requireStringArray(record.dependencies, `planRevision.steps[${index}].dependencies`, 100),
    ...(record.role === undefined ? {} : { role: parseOutcomeLeafRole(record.role, index) }),
    ...(record.refinementState === undefined ? {} : { refinementState: parseRefinementState(record.refinementState, index) }),
    skillIds: requireStringArray(record.skillIds, `planRevision.steps[${index}].skillIds`, 100),
    requiredCapabilities: requireStringArray(record.requiredCapabilities, `planRevision.steps[${index}].requiredCapabilities`, 100),
    targetIds,
    ...(record.sourceConstraint === undefined || record.sourceConstraint === null ? {} : { sourceConstraint: field("sourceConstraint", "authorized concrete source constraints", () => parseRecoverySourceConstraint(record.sourceConstraint)) }),
    ...(record.requiredFacts === undefined ? {} : { requiredFacts: (() => {
      const preserved = [...(trusted?.steps ?? []), ...(currentPlan?.steps ?? [])].find(step => step.requiredFacts !== undefined
        && observationHash(step.requiredFacts) === observationHash(record.requiredFacts));
      if (preserved !== undefined) return structuredClone(preserved.requiredFacts);
      if (preparedFacts !== undefined && observationHash(preparedFacts) === observationHash(record.requiredFacts)) return preparedFacts;
      return parseRecoveryRequiredFacts(record.requiredFacts, canonicalState);
    })() }),
    ...(record.evidenceContract === undefined ? {} : { evidenceContract: (() => {
      const original = currentPlan?.steps.find(step => observationHash(step.evidenceContract) === observationHash(record.evidenceContract));
      return original === undefined ? parseEvidenceContract(record.evidenceContract, index) : structuredClone(original.evidenceContract);
    })() }),
    successCriteria,
  };
}

function parseCriterionRefs(value: unknown): NonNullable<PlanStepProposal["retainedCriterionRefs"]> {
  if (!Array.isArray(value) || value.length > 50) throw badRequest("retainedCriterionRefs must be an array of at most 50 references");
  return value.map(item => {
    const ref = requireRecord(item, "criterion reference");
    return { stepId: requireString(ref.stepId, "criterion stepId", { max: 128 }), criterionId: requireString(ref.criterionId, "criterionId", { max: 128 }) };
  });
}
function parseCriterionChanges(value: unknown): NonNullable<PlanStepProposal["criterionChanges"]> {
  if (!Array.isArray(value) || value.length > 50) throw badRequest("criterionChanges must be an array of at most 50 changes");
  return value.map(item => {
    const row = requireRecord(item, "criterion change");
    return { ...parseCriterionRefs([row])[0]!, rationale: requireString(row.rationale, "criterion change rationale", { max: 4000 }),
      targetIds: requireStringArray(row.targetIds, "criterion change targetIds", 100) };
  });
}

function parseContractChanges(value: unknown): NonNullable<PlanStepProposal["contractChanges"]> {
  if (!Array.isArray(value) || value.length > 5) throw badRequest("contractChanges must contain at most 5 changes");
  return value.map(item => {
    const row = requireRecord(item, "contract change");
    if (Object.keys(row).some(key => key !== "field" && key !== "rationale") || !["targetIds", "sourceConstraint", "inputResultRefs", "requiredFacts", "evidenceContract"].includes(String(row.field))) throw badRequest("Unknown contractChanges field");
    return { field: row.field as NonNullable<PlanStepProposal["contractChanges"]>[number]["field"], rationale: requireString(row.rationale, "contract change rationale", { max: 4000 }) };
  });
}

function parseInputResultRefs(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) throw badRequest("inputResultRefs must be an array of at most 100 Result refs");
  return value.map(ref => {
    const parsed = parseRuntimeResultRef(ref);
    if (parsed === undefined) throw badRequest("inputResultRefs contains an invalid Runtime Result ref");
    return parsed;
  });
}

function parseRecoverySourceConstraint(value: unknown): NonNullable<PlanStepProposal["sourceConstraint"]> {
  const row = requireRecord(value, "sourceConstraint");
  if (Object.keys(row).some(key => !["requiredToolSourceIds", "requiredUploadedSourceIds", "requiredVisibleDirectoryIds"].includes(key))) throw badRequest("sourceConstraint contains unsupported fields");
  return {
    ...(row.requiredToolSourceIds === undefined ? {} : { requiredToolSourceIds: requireStringArray(row.requiredToolSourceIds, "requiredToolSourceIds", 100) }),
    ...(row.requiredUploadedSourceIds === undefined ? {} : { requiredUploadedSourceIds: requireStringArray(row.requiredUploadedSourceIds, "requiredUploadedSourceIds", 100) }),
    ...(row.requiredVisibleDirectoryIds === undefined ? {} : { requiredVisibleDirectoryIds: requireStringArray(row.requiredVisibleDirectoryIds, "requiredVisibleDirectoryIds", 100) }),
  };
}

function parseBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw badRequest(`${name} must be a boolean`);
  return value;
}

function parseCriterionVerification(value: unknown): NonNullable<SuccessCriterion["verification"]> {
  if (value === "deterministic" || value === "model_judged" || value === "decision_context") return value;
  throw badRequest("criterion verification is invalid");
}

function recoveryDecisionSchema(hasPlan = true): Record<string, unknown> {
  const commonProperties = {
    actionId: { type: "string" },
    expectedActionRevision: { type: "integer", minimum: 1 },
    rationale: { type: "string" },
    evidenceRefs: { type: "array", items: { type: "string" } },
  };
  const commonRequired = ["actionId", "expectedActionRevision", "decision", "rationale", "evidenceRefs"];
  const variant = (decision: RecoveryDecisionKind | "replan", extraProperties: Record<string, unknown> = {}, extraRequired: readonly string[] = []) => ({
    type: "object",
    additionalProperties: false,
    required: [...commonRequired, ...extraRequired],
    properties: {
      ...commonProperties,
      decision: { type: "string", enum: [decision] },
      ...extraProperties,
    },
  });
  const planRevision = planProposalSchema();
  const question = { type: "string" };
  return {
    type: "object",
    additionalProperties: false,
    properties: {
      ...commonProperties,
      decision: { type: "string", enum: hasPlan ? ["resume_step", "revise_plan", "replan", "ask_user", "fail"] : ["ask_user", "fail"] },
      ...(hasPlan ? { planRevision } : {}),
      question,
    },
    oneOf: [
      ...(hasPlan ? [variant("resume_step"), variant("revise_plan", { planRevision }, ["planRevision"]), variant("replan", { planRevision }, ["planRevision"])] : []),
      variant("ask_user", { question }, ["question"]),
      variant("fail"),
    ],
  };
}

function planProposalSchema(): Record<string, unknown> {
  const requiredFact = {
    type: "object",
    additionalProperties: false,
    required: ["id", "description", "evidenceKinds", "basis"],
    properties: {
      id: { type: "string" }, description: { type: "string" },
      evidenceKinds: { type: "array", minItems: 1, items: { type: "string" } }, basis: MODEL_FACT_BASIS_SCHEMA,
    },
  };
  const evidenceContract = {
    type: "object", additionalProperties: false, required: ["requiredKinds", "caveatPolicy"],
    properties: {
      requiredKinds: { type: "array", minItems: 1, items: { type: "string" } },
      caveatPolicy: { type: "string", enum: ["none", "mark_unverified_facts", "strict_fail_on_missing_source"] },
    },
  };
  const sourceConstraint = nullableJsonSchema({
    type: "object", additionalProperties: false,
    properties: {
      requiredToolSourceIds: { type: "array", items: { type: "string" } },
      requiredUploadedSourceIds: { type: "array", items: { type: "string" } },
      requiredVisibleDirectoryIds: { type: "array", items: { type: "string" } },
    },
  });
  const criterion = {
    type: "object", additionalProperties: false,
    required: ["id", "description", "source"],
    properties: {
      id: { type: "string" }, description: { type: "string" },
      source: { type: "string", enum: ["task", "planner"] }, targetId: { type: "string" },
      basis: MODEL_CRITERION_BASIS_SCHEMA, blocking: { type: "boolean" },
      verification: { type: "string", enum: ["deterministic", "model_judged", "decision_context"] },
      checks: { type: "array", maxItems: 32, items: { type: "string" } },
    },
  };
  const step = {
    type: "object", additionalProperties: false,
    required: ["id", "objective", "dependencies", "skillIds", "requiredCapabilities"],
    properties: {
      contractChanges: { type: "array", maxItems: 5, items: { type: "object", additionalProperties: false, required: ["field", "rationale"], properties: {
        field: { enum: ["targetIds", "sourceConstraint", "inputResultRefs", "requiredFacts", "evidenceContract"] }, rationale: { type: "string" },
      } } },
      retainedCriterionRefs: { type: "array", maxItems: 50, items: { type: "object", additionalProperties: false, required: ["stepId", "criterionId"], properties: { stepId: { type: "string" }, criterionId: { type: "string" } } } },
      criterionChanges: { type: "array", maxItems: 50, items: { type: "object", additionalProperties: false, required: ["stepId", "criterionId", "rationale", "targetIds"], properties: { stepId: { type: "string" }, criterionId: { type: "string" }, rationale: { type: "string" }, targetIds: { type: "array", minItems: 1, items: { type: "string" } } } } },
      id: { type: "string" }, kind: { type: "string", enum: ["leaf", "milestone"] }, parentId: { type: "string" },
      inputResultRefs: { type: "array", maxItems: 100, description: "Existing Runtime Result inputs selected from availableResults; Runtime validates and binds them to this Step.", items: {
        type: "object", additionalProperties: false, required: ["schema", "resultId"], properties: {
          schema: { const: "agentloop.resultRef/v1" }, resultId: { type: "string", pattern: RUNTIME_RESULT_ID_PATTERN },
        },
      } },
      additionalInputResultRefs: { type: "array", maxItems: 100, description: "Explicit additional strategy inputs for a versioned replacement. Runtime merges these with inherited inputs and validates leaf-specific handoff authorization. This does not change business requirements.", items: {
        type: "object", additionalProperties: false, required: ["schema", "resultId"], properties: {
          schema: { const: "agentloop.resultRef/v1" }, resultId: { type: "string", pattern: RUNTIME_RESULT_ID_PATTERN },
        },
      } },
      objective: { type: "string" }, dependencies: { type: "array", items: { type: "string" } },
      role: { type: "string", enum: ["fact_acquisition", "produce", "deliver", "repair"] },
      refinementState: { type: "string", enum: ["not_refinable", "pending_facts", "ready_to_refine", "refining", "refined"] },
      skillIds: { type: "array", items: { type: "string" } },
      requiredCapabilities: { type: "array", items: { type: "string" } },
      targetIds: { type: "array", description: "Runtime-owned canonical target bindings. Use [] for a prerequisite that owns no user-visible target.", items: { type: "string" } },
      sourceConstraint, requiredFacts: { type: "array", items: requiredFact }, evidenceContract,
      successCriteria: { type: "array", minItems: 0, items: criterion },
    },
  };
  const strategyFields = ["id", "objective", "dependencies", "skillIds", "requiredCapabilities", "kind", "parentId", "role", "refinementState", "additionalInputResultRefs"];
  const inheritedStep = {
    type: "object", additionalProperties: false,
    required: ["contractMode", "id", "objective", "dependencies", "skillIds", "requiredCapabilities"],
    properties: { contractMode: { const: "inherit_replacement" }, ...Object.fromEntries(strategyFields.map(field => [field, step.properties[field as keyof typeof step.properties]])) },
  };
  const definedStep = { ...step, required: [...step.required, "contractMode", "targetIds", "successCriteria"],
    properties: { ...step.properties, contractMode: { const: "define" } } };
  return {
    type: "object",
    additionalProperties: false,
    required: ["goal", "selectedSkillIds", "steps"],
    properties: {
      temporalScopeRevision: { type: "object", additionalProperties: false, required: ["expectedVersion", "scope", "reason", "evidenceRefs"], properties: {
        expectedVersion: { type: "integer", minimum: 1 }, scope: TEMPORAL_SCOPE_SPEC_SCHEMA, reason: { type: "string" }, evidenceRefs: { type: "array", items: { type: "string" } },
      } },
      basePlanVersion: { type: "integer", minimum: 1 },
      goal: { type: "string" },
      shape: { enum: ["single_leaf", "fact_then_produce", "multi_deliverable", "pipeline", "recovery_patch"] },
      selectedSkillIds: { type: "array", items: { type: "string" } },
      stepReplacements: { type: "array", maxItems: 100, items: {
        type: "object", additionalProperties: false, required: ["stepId", "replacementStepId"],
        properties: { stepId: { type: "string" }, replacementStepId: { type: "string" } },
      } },
      selectedSkillRoles: { type: "array", items: {
        type: "object", additionalProperties: false, required: ["skillId", "role", "reason"],
        properties: { skillId: { type: "string" }, role: { type: "string", enum: ["primary_builder", "source_provider", "support", "qa"] }, reason: { type: "string" } },
      } },
      retainedStepIds: { type: "array", uniqueItems: true, description: "Legacy revision field. Omit for replan; Runtime derives protected completed Steps.", items: { type: "string" } },
      steps: { type: "array", description: "For replan, provide the complete new work graph. Use new Step ids; Runtime compiles protected history and Result dependencies.", items: { oneOf: [inheritedStep, definedStep, step] } },
    },
  };
}

function recoveryReplanPlanSchema(): Record<string, unknown> {
  const revision = planProposalSchema();
  const properties = revision.properties as Record<string, any>;
  const itemVariants = properties.steps.items.oneOf as Record<string, unknown>[];
  const legacyStep = itemVariants[2] as { properties: Record<string, unknown>; required: string[] };
  const { contractChanges: _changes, criterionChanges: _criterionChanges,
    additionalInputResultRefs: _additions, ...stepProperties } = legacyStep.properties;
  const completeStep = { ...legacyStep, required: [...legacyStep.required, "targetIds", "successCriteria"],
    properties: { ...stepProperties,
      retainedCriterionRefs: { ...(stepProperties.retainedCriterionRefs as Record<string, unknown>),
        description: "Optional exact reuse of a recorded criterion. A new plan may define its own criteria from the current goal; no old-Step difference declaration is required." },
    } };
  return {
    type: "object", additionalProperties: false, required: ["goal", "selectedSkillIds", "steps"],
    properties: {
      goal: properties.goal,
      selectedSkillIds: properties.selectedSkillIds,
      selectedSkillRoles: properties.selectedSkillRoles,
      roundScope: properties.roundScope,
      steps: { type: "array", maxItems: 100, description: "The complete proposed work graph. Define every new Step and its dependencies." , items: completeStep },
    },
  };
}

function parsePlanShape(value: unknown): PlanProposal["shape"] {
  const shape = requireString(value, "planRevision.shape", { max: 32 });
  if (shape === "single_leaf" || shape === "fact_then_produce" || shape === "multi_deliverable" || shape === "pipeline" || shape === "recovery_patch") {
    return shape;
  }
  throw badRequest("planRevision.shape is invalid");
}

function parseSelectedSkillRoles(value: unknown): SelectedSkillRole[] {
  if (!Array.isArray(value)) throw badRequest("planRevision.selectedSkillRoles must be an array");
  return value.map((item, index): SelectedSkillRole => {
    const record = requireRecord(item, `planRevision.selectedSkillRoles[${index}]`);
    return {
      skillId: requireString(record.skillId, `planRevision.selectedSkillRoles[${index}].skillId`, { max: 128 }),
      role: parseSkillRole(record.role, index),
      reason: requireString(record.reason, `planRevision.selectedSkillRoles[${index}].reason`, { max: 1_000 }),
    };
  });
}

function parseSkillRole(value: unknown, index: number): SelectedSkillRole["role"] {
  const role = requireString(value, `planRevision.selectedSkillRoles[${index}].role`, { max: 32 });
  if (role === "primary_builder" || role === "source_provider" || role === "support" || role === "qa") return role;
  throw badRequest(`planRevision.selectedSkillRoles[${index}].role is invalid`);
}

function parseStepKind(value: unknown, index: number): PlanStepKind {
  const kind = requireString(value, `planRevision.steps[${index}].kind`, { max: 32 });
  if (kind === "leaf" || kind === "milestone") return kind;
  throw badRequest(`planRevision.steps[${index}].kind is invalid`);
}

function parseOutcomeLeafRole(value: unknown, index: number): OutcomeLeafRole {
  const role = requireString(value, `planRevision.steps[${index}].role`, { max: 32 });
  if (role === "fact_acquisition" || role === "produce" || role === "deliver" || role === "repair") return role;
  throw badRequest(`planRevision.steps[${index}].role is invalid`);
}

function parseRefinementState(value: unknown, index: number): RefinementState {
  const state = requireString(value, `planRevision.steps[${index}].refinementState`, { max: 32 });
  if (state === "not_refinable" || state === "pending_facts" || state === "ready_to_refine" || state === "refining" || state === "refined") return state;
  throw badRequest(`planRevision.steps[${index}].refinementState is invalid`);
}

function parseEvidenceContract(value: unknown, index: number): EvidenceContract {
  const record = requireRecord(value, `planRevision.steps[${index}].evidenceContract`);
  const requiredKinds = requireStringArray(record.requiredKinds, `planRevision.steps[${index}].evidenceContract.requiredKinds`, 20);
  if (requiredKinds.length === 0) throw badRequest(`planRevision.steps[${index}].evidenceContract.requiredKinds must contain at least 1 entry`);
  const normalizedKinds = requiredKinds
    .filter((kind) => kind.trim() !== "basic_navigation")
    .map((kind, kindIndex) => parseEvidenceKind(kind, index, kindIndex));
  if (normalizedKinds.length === 0) {
    throw badRequest(`planRevision.steps[${index}].evidenceContract.requiredKinds must contain at least 1 Runtime evidence kind`);
  }
  const caveatPolicy = requireString(record.caveatPolicy, `planRevision.steps[${index}].evidenceContract.caveatPolicy`, { max: 64 });
  if (caveatPolicy === "none" || caveatPolicy === "mark_unverified_facts" || caveatPolicy === "strict_fail_on_missing_source") {
    return { requiredKinds: normalizedKinds, caveatPolicy };
  }
  throw badRequest(`planRevision.steps[${index}].evidenceContract.caveatPolicy is invalid`);
}

function parseEvidenceKind(value: string, stepIndex: number, kindIndex: number): EvidenceContract["requiredKinds"][number] {
  const kind = value.trim();
  if (
    kind === "source_summary"
    || kind === "source_urls"
    || kind === "schema_summary"
    || kind === "record_counts"
    || kind === "structured_extraction_artifact"
    || kind === "artifact_path"
    || kind === "artifact_non_empty"
    || kind === "artifact_acceptance"
    || kind === "artifact_openable"
    || kind === "format_matches_request"
    || kind === "delivery_receipt"
    || kind === "explicit_caveats"
  ) {
    return kind;
  }
  throw badRequest(`planRevision.steps[${stepIndex}].evidenceContract.requiredKinds[${kindIndex}] is invalid`);
}

function parseRecoveryRequiredFacts(value: unknown, canonicalState: CanonicalRunState): NonNullable<PlanStepProposal["requiredFacts"]> {
  if (!Array.isArray(value) || value.length > 20) throw badRequest("requiredFacts must be an array of at most 20 facts");
  return value.map((item) => {
    const row = requireRecord(item, "required fact");
    return { id: requireString(row.id, "fact id", { max: 128 }),
      description: requireString(row.description, "fact description", { max: 2_000 }),
      evidenceKinds: requireStringArray(row.evidenceKinds, "fact evidenceKinds", 20),
      basis: parseModelFactBasis(row.basis, "fact basis", canonicalState) };
  });
}
