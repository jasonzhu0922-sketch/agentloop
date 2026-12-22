import { createHash } from "node:crypto";
import { stepPublicationIdentityDigest } from "./step-publication-identity.ts";
import { boundResultBindingDigest, boundResultsAvailable } from "./bound-result-preparation.ts";
import type { RuntimeResultRepository } from "./runtime-result-repository.ts";
import { AppError } from "../shared/errors.ts";
import { assertGoalEvaluationContract } from "../planning/evaluation-contract.ts";
import type { ExecutionPlan, PlanStep, SkillComplianceAssessment, StepEvidence } from "../planning/contracts.ts";
import type { PlanRepository } from "../planning/plan-repository.ts";
import { createRuntimeResult, parseRuntimeResultRef, runtimeResultBindingsForStep, type RuntimeResultRecord, type RuntimeResultRef } from "./runtime-result.ts";

/** The only boundary allowed to publish a formal Step result. */
export class StepResultCommitter {
  private readonly plans: PlanRepository;

  private readonly results?: RuntimeResultRepository;

  constructor(plans: PlanRepository, results?: RuntimeResultRepository) {
    this.results = results;
    this.plans = plans;
  }

  async commit(input: {
    readonly temporalContext?: import("./runtime-clock.ts").EffectiveTemporalContext;
    readonly runId: string;
    readonly plan: ExecutionPlan;
    readonly step: PlanStep;
    readonly evidence: StepEvidence;
    readonly commitState?: (result: RuntimeResultRecord) => Promise<void>;
  }): Promise<{ readonly plan: ExecutionPlan; readonly result: RuntimeResultRecord }> {
    const persistedPlan = await this.plans.get(input.plan.id);
    const step = persistedPlan.steps.find((candidate) => candidate.id === input.step.id);
    if (
      input.plan.runId !== input.runId
      || persistedPlan.runId !== input.runId
      || persistedPlan.version !== input.plan.version
      || step === undefined
      || step.status !== "running"
      || step.retiredAt !== undefined
    ) {
      throw new AppError("CONFLICT", `Step result producer does not match a running Plan step: ${input.step.id}`, 409);
    }
    const assessments = await this.plans.assessments(persistedPlan.id);
    const assessment = assessments.filter((item) => item.stepId === step.id).at(-1);
    if (assessment?.assessmentMethod === "model") throw new AppError("ASSESSMENT_ERROR", "A model opinion cannot authorize publication", 409);
    const publicationIdentityDigest = stepPublicationIdentityDigest(input.evidence);
    if (assessment?.publicationIdentityDigest && assessment.publicationIdentityDigest !== publicationIdentityDigest) {
      throw new AppError("ASSESSMENT_ERROR", "Assessed candidate or delivery identity changed before Step result publication", 409, {
        reason: "assessment_publication_identity_mismatch",
        assessmentPublicationIdentityDigest: assessment.publicationIdentityDigest,
        publicationIdentityDigest,
      });
    }
    if (input.evidence.reviewSnapshot !== undefined) {
      const snapshot = input.evidence.reviewSnapshot;
      if (snapshot.purpose !== "delivery_review" || snapshot.identity.runId !== input.runId
        || snapshot.identity.planId !== persistedPlan.id || snapshot.identity.planVersion !== persistedPlan.version
        || snapshot.identity.stepId !== step.id || !assessment?.approved
        || assessment.reviewBinding?.snapshot.id !== snapshot.id
        || assessment.reviewBinding.candidateDigest !== createHash("sha256").update(input.evidence.candidateOutput).digest("hex")) {
        throw new AppError("ASSESSMENT_ERROR", "Only the approved current delivery review can publish a Step result", 409);
      }
    }
    const contract = step.executionBinding.evaluationContract;
    if (contract !== undefined) {
      assertGoalEvaluationContract(contract, step.successCriteria, step.executionBinding.artifactTargets ?? []);
      if (assessment?.evaluationContractDigest !== contract.digest || assessment.criteria.some(criterion => criterion.blocking !== false && !criterion.satisfied)) {
        throw new AppError("ASSESSMENT_ERROR", "Publication requires satisfied requirements for the current evaluation contract", 409);
      }
    }
    const caveated = isCaveatedStepResult(assessment, input.evidence);
    if (assessment === undefined || (!assessment.approved && !caveated)) {
      throw new AppError(
        "ASSESSMENT_ERROR",
        `Step result publication requires an approved or explicitly caveated assessment for step ${step.id}`,
        409,
      );
    }
    const resultBindings = runtimeResultBindingsForStep(persistedPlan, step);
    if (resultBindings.length > 0) {
      const receipt = assessment.boundResultAssessment;
      const digest = boundResultBindingDigest(persistedPlan, step);
      const validScope = (scope: import("./bound-result-preparation.ts").BoundResultPreparation["scope"]) =>
        scope.runId === input.runId && scope.planId === persistedPlan.id && scope.planVersion === persistedPlan.version && scope.stepId === step.id;
      if (!assessment.approved || !this.results || !receipt || receipt.execution.origin !== "runtime_input"
        || receipt.evidence.origin !== "assessment_evidence" || !validScope(receipt.execution.scope) || !validScope(receipt.evidence.scope)
        || receipt.execution.bindingDigest !== digest || receipt.evidence.bindingDigest !== digest
        || receipt.candidateDigest !== createHash("sha256").update(input.evidence.candidateOutput).digest("hex")
        || !boundResultsAvailable(receipt.execution) || !boundResultsAvailable(receipt.evidence)) {
        throw new AppError("ASSESSMENT_ERROR", "Bound Result publication requires a current approved semantic assessment with trusted Runtime input and evidence preparation", 409);
      }
      for (const binding of resultBindings) {
        const entry = receipt.evidence.entries.find(entry => entry.result.resultId === binding.result.resultId);
        const execution = receipt.execution.entries.find(entry => entry.result.resultId === binding.result.resultId);
        const current = await this.results.readAuthorized({ ...receipt.evidence.scope, resultId: binding.result.resultId });
        if (!current || !entry || !execution || execution.integrity !== "verified" || !validPreparedWindows(entry, current)
          || !validPreparedWindows(execution, current) || current.payload.sha256 !== entry.version
          || execution.version !== entry.version) throw new AppError("ASSESSMENT_ERROR", "Bound Result authorization, integrity or version changed before publication", 409);
      }
    }
    const result = createRuntimeResult({
      ...(input.temporalContext === undefined ? {} : { temporalContext: input.temporalContext }),
      kind: "step",
      producer: {
        runId: input.runId,
        planId: persistedPlan.id,
        stepId: step.id,
      },
      value: input.evidence.candidateOutput,
      inputs: uniqueResultRefs([
        ...resultBindings.map(binding => binding.result),
        ...input.evidence.toolCalls.flatMap((toolCall) => toolCall.resultRef === undefined ? [] : [toolCall.resultRef]),
        // A Result observation does not publish another Result, but its
        // original identity remains an input of the answer it supports.
        ...input.evidence.toolCalls.flatMap((toolCall) => {
          if (toolCall.isError || toolCall.toolName !== "read_result") return [];
          const ref = parseRuntimeResultRef(parseRecord(toolCall.result)?.sourceResultRef);
          return ref === undefined ? [] : [ref];
        }),
      ]),
      publication: {
        status: "published",
        assessmentRef: assessment.id,
        decision: caveated ? "caveated" : "approved",
      },
    });
    const plan = await this.plans.completeStep(
      persistedPlan.id,
      persistedPlan.version,
      step.id,
      result.payload.content,
      { ...input.evidence, publishedResult: result },
      input.commitState === undefined ? undefined : () => input.commitState!(result),
    );
    if (plan.steps.find((candidate) => candidate.id === step.id)?.evidence?.publishedResult?.ref.resultId !== result.ref.resultId) {
      throw new AppError("CONFLICT", `Step result publication lost the running-step commit race: ${step.id}`, 409);
    }
    return { plan, result };
  }
}

/** A rejected assessment can publish only when every unresolved signal is explicitly non-blocking. */
export function isCaveatedStepResult(
  assessment: SkillComplianceAssessment | undefined,
  evidence: Pick<StepEvidence, "completionCaveat">,
): boolean {
  if (assessment === undefined) return false;
  if (assessment.evaluationContractDigest !== undefined && assessment.criteria.some(criterion => criterion.blocking !== false && !criterion.satisfied)) return false;
  const runtimeBoundary = evidence.completionCaveat?.reason === "repair_limit"
    || evidence.completionCaveat?.reason === "evidence_boundary";
  if (runtimeBoundary) return true;
  const skippedValidation = assessment.skills.some((skill) => skill.status === "skipped_unavailable");
  if (evidence.completionCaveat?.reason === "deferred_validation") return skippedValidation;
  const processCaveat = assessment.skills.some((skill) => skill.status === "process_caveat");
  if (evidence.completionCaveat?.reason === "process_caveat") return processCaveat;
  // A Runtime-bound user decision is already authoritative. An explicit
  // downstream mismatch is delivered as an honest warning and must not be
  // invalidated by unrelated Skill observation status.
  const decisionCaveat = assessment.decisionBindings?.some((binding) =>
    binding.status === "conflict" && !binding.blocking
  ) === true;
  if (decisionCaveat) return true;
  const blockingCriterion = assessment.criteria.some((criterion) =>
    criterion.status !== "satisfied"
    && criterion.satisfied !== true
    && criterion.blocking !== false
  );
  const blockingDecision = assessment.decisionBindings?.some((binding) =>
    binding.status !== "satisfied" && binding.blocking
  ) === true;
  const blockingSkill = assessment.skills.some((skill) =>
    skill.followed !== true
    // The Runtime evidence assessor deliberately records selected Skills as
    // not_assessed: it verifies observable effects, not domain-method QA.
    // That neutral observation cannot overturn an approved assessment or a
    // separately classified non-blocking caveat at terminal commit.
    && skill.status !== "not_assessed"
    && skill.status !== "skipped_unavailable"
    && skill.status !== "process_caveat"
  );
  if (blockingCriterion || blockingDecision || blockingSkill) return false;
  return skippedValidation
    || processCaveat
    || assessment.criteria.some((criterion) =>
      criterion.status !== "satisfied"
      && criterion.satisfied !== true
      && criterion.blocking === false
    );
}

function parseRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try {
      return parseRecord(JSON.parse(value) as unknown);
    } catch {
      return undefined;
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function uniqueResultRefs(refs: readonly RuntimeResultRef[]): RuntimeResultRef[] {
  const unique = new Map(refs.map((ref) => [ref.resultId, ref]));
  return [...unique.values()];
}

function validPreparedWindows(entry: import("./bound-result-preparation.ts").BoundResultPreparation["entries"][number], result: RuntimeResultRecord): boolean {
  if (entry.version !== result.payload.sha256 || entry.characters !== result.payload.characters || entry.integrity !== "verified") return false;
  let end = 0;
  for (const window of [...entry.windows].sort((a, b) => a.offset - b.offset)) {
    if (!Number.isInteger(window.offset) || window.offset < 0 || window.end !== window.offset + window.content.length
      || window.content !== result.payload.content.slice(window.offset, window.end)) return false;
    if (window.offset <= end) end = Math.max(end, window.end);
  }
  return !entry.complete || end === result.payload.characters;
}
