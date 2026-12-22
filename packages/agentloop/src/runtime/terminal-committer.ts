import { roundEvidenceFingerprints, roundProgressKey } from "./round-evidence.ts";
import { assertGoalEvaluationContract, evaluateArtifactRequirement, isAdvisoryContractIssue } from "../planning/evaluation-contract.ts";
import { RunInputRepository } from "./run-input-repository.ts";
import { AppError } from "../shared/errors.ts";
import { assertPlanningExecution } from "../planning/progressive-plan.ts";
import type { PlanRepository } from "../planning/plan-repository.ts";
import { activeLeafSteps } from "../planning/plan-utils.ts";
import { RunOutcomeRepository } from "../storage/repositories/outcome-repository.ts";
import type { HumanLoopRepository } from "./human-loop.ts";
import { createRuntimeResult, type RuntimeResultRecord } from "./runtime-result.ts";
import { effectiveTemporalContext, type EffectiveTemporalContext } from "./runtime-clock.ts";
import type { PlanStep, SkillComplianceAssessment } from "../planning/contracts.ts";
import { commitCanonicalTerminal, markCanonicalReadyForTerminal } from "./canonical-run-state.ts";
import type { CanonicalRunStateRepository } from "./canonical-run-state-repository.ts";
import { runtimePersistence, type RuntimePersistence, type RuntimePersistenceInput } from "../storage/runtime-records.ts";
import { RunRoundRepository } from "./run-round-repository.ts";
import { PlanningRecoveryRepository } from "./planning-recovery-repository.ts";
import { PlanningBudgetRepository } from "./planning-budget-repository.ts";
import { decideRoundProgress, type RoundProgress } from "./round-progress.ts";
import type { CanonicalRunState } from "./canonical-run-state.ts";

export interface StoppedOutcome {
  readonly runId: string;
  readonly planId?: string;
  readonly status: "failed" | "cancelled";
  readonly reasonCode: string;
  /** User-facing partial report; never an accepted completion or receipt. */
  readonly output?: string;
  readonly diagnostics?: {
    readonly message?: string;
    readonly stepId?: string;
    readonly recovered?: true;
    readonly checkpointId?: string;
    readonly details?: Readonly<Record<string, unknown>>;
  };
  readonly precedingEvent?: import("./contracts.ts").RuntimeEvent;
}

interface StoppedOutcomeProjection {
  flush(runId: string): Promise<void>;
  stage(outcome: StoppedOutcome): Promise<() => void>;
}

export class TerminalCommitter {
  private readonly plans: PlanRepository;
  private readonly outcomes: RunOutcomeRepository;
  private readonly humanLoops?: HumanLoopRepository;
  private readonly canonicalStates: CanonicalRunStateRepository;
  private readonly connection: RuntimePersistence;
  private readonly maxRounds: number;
  private readonly afterTerminalCommit?: (runId: string) => Promise<void>;
  private readonly projectStopped?: StoppedOutcomeProjection;
  private readonly projectCompleted?: (outcome: { runId: string; planId: string; output: string; reasonCode: string }) => Promise<void>;
  private readonly verifyCurrentArtifacts?: (plan: Awaited<ReturnType<PlanRepository["get"]>>) => Promise<void>;

  constructor(
    plans: PlanRepository,
    outcomes: RunOutcomeRepository,
    humanLoops: HumanLoopRepository | undefined,
    canonicalStates: CanonicalRunStateRepository,
    connection: RuntimePersistenceInput,
    maxRounds = 8,
    afterTerminalCommit?: (runId: string) => Promise<void>,
    verifyCurrentArtifacts?: (plan: Awaited<ReturnType<PlanRepository["get"]>>) => Promise<void>,
    projectCompleted?: (outcome: { runId: string; planId: string; output: string; reasonCode: string }) => Promise<void>,
    projectStopped?: StoppedOutcomeProjection,
  ) {
    this.plans = plans;
    this.outcomes = outcomes;
    this.humanLoops = humanLoops;
    this.canonicalStates = canonicalStates;
    this.connection = runtimePersistence(connection);
    this.maxRounds = maxRounds;
    this.afterTerminalCommit = afterTerminalCommit;
    this.verifyCurrentArtifacts = verifyCurrentArtifacts;
    this.projectCompleted = projectCompleted;
    this.projectStopped = projectStopped;
  }

  /** Persists a fully assessed Round without closing the Run. */
  async commitRound(
    runId: string,
    planId: string,
    output: string,
    progress: Extract<ReturnType<typeof decideRoundProgress>, { kind: "next_round" }>,
    nextCanonicalState: CanonicalRunState,
    nextPlanningContext: unknown,
    reasonCode = "round_assessed_and_completed",
  ): Promise<number> {
    const rounds = new RunRoundRepository(this.connection);
    const roundNumber = await this.connection.transaction(async () => {
      await new RunInputRepository(this.connection).assertDrained(runId);
      const { plan, state, steps, progress: current } = await this.readRoundPublication(runId, planId);
      if (current.kind !== "next_round") throw new AppError("ASSESSMENT_ERROR", "Round is not ready for a next Round", 409);
      const fingerprints = roundEvidenceFingerprints(plan);
      const progressKey = roundProgressKey(current, fingerprints);
      if (progressKey !== roundProgressKey(progress, fingerprints) || nextCanonicalState.runId !== runId
        || nextCanonicalState.revision !== state.revision + 1 || nextCanonicalState.terminal !== undefined || nextCanonicalState.plan !== undefined) {
        throw new AppError("CONFLICT", "Next Round Canonical State is invalid or stale", 409);
      }
      const roundNumber = await rounds.roundForPlan(runId, planId);
      await rounds.assertNextAllowed({ runId, roundNumber, maxRounds: state.planningState?.limits.maxRounds ?? this.maxRounds, progressKey });
      await this.commitRoundResult(plan, state, steps, current, output, reasonCode);
      await this.canonicalStates.commit({ expectedRevision: state.revision, state: nextCanonicalState, reason: "round_completed_next_pending" });
      await rounds.createNext(runId, roundNumber, Date.now());
      await new PlanningBudgetRepository(this.connection).grantNextRound(runId, Date.now());
      await new PlanningRecoveryRepository(this.connection).prepareNextRound(runId, nextPlanningContext, Date.now());
      return roundNumber;
    });
    return roundNumber + 1;
  }

  async commitCompleted(runId: string, planId: string, output: string): Promise<string> {
    const reasonCode = await this.connection.transaction(async () => {
      await new RunInputRepository(this.connection).assertDrained(runId);
      const { plan, state, steps, progress } = await this.readRoundPublication(runId, planId);
      if (progress.kind !== "complete_goal") throw new AppError("ASSESSMENT_ERROR", "Round is not ready for terminal completion", 409);
      if (state.planningState && (state.planningState.currentAdmission?.mode !== "final" || plan.admission?.mode !== "final")) {
        throw new AppError("ASSESSMENT_ERROR", "Terminal completion requires final Plan re-admission", 409);
      }
      const reasonCode = completionReasonCode(steps);
      const rounds = new RunRoundRepository(this.connection);
      const result = runResult(plan, output, [...await rounds.priorResultRefs(runId, planId), ...steps.map(step => step.result.ref)], effectiveTemporalContext(state));
      await this.commitRoundResult(plan, state, steps, progress, output, reasonCode);
      await this.commitCanonicalCompletion(state, reasonCode);
      await this.outcomes.commitCompleted({ runId, planId, result, reasonCode });
      await rounds.finish(runId, "completed", Date.now());
      await this.projectCompleted?.({ runId, planId, output, reasonCode });
      return reasonCode;
    });
    await this.notifyTerminalCommit(runId);
    return reasonCode;
  }

  async commitStopped(input: StoppedOutcome, beforeStop?: () => Promise<void>): Promise<void> {
    await this.projectStopped?.flush(input.runId);
    const publish = await this.connection.transaction(async () => {
      // Consume a stopping input before stop() marks the remaining queue unprocessed.
      await beforeStop?.();
      await new RunInputRepository(this.connection).stop(input.runId, input.reasonCode);
      const state = await this.canonicalStates.getOptional(input.runId);
      if (state !== undefined && state.terminal === undefined) {
        const terminal = commitCanonicalTerminal(state, { status: input.status, reasonCode: input.reasonCode });
        await this.canonicalStates.commit({
          expectedRevision: state.revision,
          state: terminal,
          reason: `terminal_${input.status}`,
        });
      }
      await this.outcomes.commitStopped(input);
      await new RunRoundRepository(this.connection).finish(input.runId, input.status, Date.now());
      await new PlanningRecoveryRepository(this.connection).finish(input.runId, "cancelled", Date.now());
      return await this.projectStopped?.stage(input);
    });
    publish?.();
    await this.notifyTerminalCommit(input.runId);
  }

  private async notifyTerminalCommit(runId: string): Promise<void> {
    try { await this.afterTerminalCommit?.(runId); }
    catch {
      // The committed Outcome is the durable outbox. A failed observer cannot
      // invalidate completion; the local reconciler retries from that record.
    }
  }

  private async commitCanonicalCompletion(state: Awaited<ReturnType<CanonicalRunStateRepository["get"]>>, reasonCode: string): Promise<void> {
    const ready = markCanonicalReadyForTerminal(state);
    const persistedReady = await this.canonicalStates.commit({
      expectedRevision: state.revision,
      state: ready,
      reason: "terminal_ready",
    });
    const completed = commitCanonicalTerminal(persistedReady, { status: "completed", reasonCode });
    await this.canonicalStates.commit({
      expectedRevision: persistedReady.revision,
      state: completed,
      reason: "terminal_completed",
    });
  }

  private async readRoundPublication(runId: string, planId: string) {
    await this.assertNoOpenHumanLoop(runId);
    const state = await this.canonicalStates.get(runId);
    const plan = await this.plans.get(planId);
    assertPlanningExecution(state, plan);
    const progress = decideRoundProgress(plan, state);
    if (progress.kind === "continue_round") {
      throw new AppError("CONFLICT", "Incomplete current work cannot enter terminal delivery", 409,
        { incompleteStepIds: progress.incompleteStepIds });
    }
    await this.verifyCurrentArtifacts?.(plan);
    const assessments = new Map((await this.plans.assessments(planId)).map(item => [item.id, item]));
    const steps = activeLeafSteps(plan).map(step => {
      const result = step.evidence?.publishedResult;
      const ref = result?.publication.assessmentRef;
      const assessment = ref === undefined ? undefined : assessments.get(ref);
      const canonical = state.steps[step.id];
      if (!result || result.kind !== "step" || result.publication.status !== "published"
        || result.producer.runId !== runId || result.producer.planId !== planId || result.producer.stepId !== step.id
        || !assessment || assessment.planId !== planId || assessment.stepId !== step.id
        || canonical?.assessmentId !== assessment.id || !canonical.evidenceRefs.includes(result.ref.resultId)
        || assessment.assessmentMethod === "model"
        || (result.publication.decision !== "caveated" && (result.publication.decision !== "approved" || !assessment.approved))) {
        throw new AppError("ASSESSMENT_ERROR", "Round requires the current published Step Result and its bound assessment", 409, { stepId: step.id });
      }
      return { step, result, assessment };
    });
    for (const { step, assessment } of steps) {
      const review = step.evidence?.reviewSnapshot;
      if (review !== undefined) {
        if (review.purpose !== "delivery_review" || assessment.reviewBinding?.snapshot.id !== review.id
          || review.intent?.id !== state.intent.id || review.intent.revision !== state.intent.revision
          || review.identity.runId !== plan.runId || review.identity.stepId !== step.id
          || review.identity.planId !== plan.id || review.identity.planVersion === undefined
          // PlanRepository retains completed Steps unchanged across revisions.
          // Their original approval remains valid while intent and artifacts match.
          || review.identity.planVersion < 1 || review.identity.planVersion > plan.version
          || review.targets.some(target => {
            const canonical = state.targets[target.deliveryTargetId];
            const bindings = canonical?.artifactBindings ?? (canonical?.artifactBinding ? [canonical.artifactBinding] : []);
            return !bindings.some(binding => binding.path === target.path && binding.versionId === target.versionId && binding.sha256 === target.sha256);
          })) throw new AppError("ASSESSMENT_ERROR", "Delivery review no longer matches the current goal or target versions", 409);
      }
      const contract = step.executionBinding.evaluationContract;
      if (contract === undefined) continue;
      assertGoalEvaluationContract(contract, step.successCriteria, step.executionBinding.artifactTargets ?? [], state, step.id);
      if (assessment.evaluationContractDigest !== contract.digest
        || assessment.criteria.some(criterion => criterion.blocking !== false && !criterion.satisfied)) {
        throw new AppError("ASSESSMENT_ERROR", "Terminal commit requires the current satisfied evaluation contract", 409);
      }
      for (const criterion of step.successCriteria.filter(criterion => criterion.blocking !== false)) {
        const judged = assessment.criteria.find(item => item.criterionId === criterion.id);
        if (judged?.blocking === false && isAdvisoryContractIssue(criterion, judged)) continue;
        // Semantic result properties may carry partial physical observations;
        // the published request-matching assessment owns their final judgment.
        if (step.evidence === undefined || (criterion.verification !== "model_judged" || criterion.checksRequired === true)
          && evaluateArtifactRequirement(contract, criterion.id, step.evidence, state)?.satisfied === false) {
          throw new AppError("ASSESSMENT_ERROR", "Terminal artifact evidence no longer satisfies the evaluation contract", 409);
        }
      }
    }
    return { plan, state, progress, steps };
  }

  private async commitRoundResult(
    plan: Awaited<ReturnType<PlanRepository["get"]>>,
    state: CanonicalRunState,
    steps: readonly PublishedStep[],
    progress: Exclude<RoundProgress, { kind: "continue_round" }>,
    output: string,
    reasonCode: string,
  ): Promise<void> {
    const roundNumber = await new RunRoundRepository(this.connection).roundForPlan(plan.runId, plan.id);
    await new RunRoundRepository(this.connection).commitResult({
      schema: "agentloop.roundResult/v1", runId: plan.runId, roundNumber,
      planId: plan.id, planVersion: plan.version, canonicalRevision: state.revision,
      ...(plan.roundScope === undefined ? {} : { roundScope: plan.roundScope }),
      ...(plan.admission ? { admission: plan.admission, planningState: state.planningState } : {}),
      output, reasonCode,
      steps: steps.map(({ step, result, assessment }) => ({ stepId: step.id, result: result.ref, assessmentId: assessment.id })),
      evidenceFingerprints: roundEvidenceFingerprints(plan), decision: { ...progress, canonicalRevision: state.revision },
    }, Date.now());
  }

  private async assertNoOpenHumanLoop(runId: string): Promise<void> {
    if (await this.humanLoops?.hasOpen(runId)) {
      throw new AppError("CONFLICT", "HUMAN_LOOP_UNRESOLVED", 409);
    }
  }
}

interface PublishedStep {
  readonly step: PlanStep;
  readonly result: RuntimeResultRecord;
  readonly assessment: SkillComplianceAssessment;
}

function completionReasonCode(steps: readonly PublishedStep[]): string {
  const caveats = steps.filter(({ result }) => result.publication.decision === "caveated");
  if (caveats.some(({ step }) => step.evidence?.completionCaveat?.reason === "repair_limit")) return "completed_with_repair_limit_caveat";
  if (caveats.some(({ step }) => step.evidence?.completionCaveat?.reason === "evidence_boundary")) return "completed_with_evidence_boundary";
  if (caveats.some(({ assessment }) => assessment.skills.some(skill => skill.status === "process_caveat"))) return "completed_with_process_caveat";
  if (caveats.some(({ assessment }) => assessment.skills.some(skill => skill.status === "skipped_unavailable"))) return "completed_with_deferred_validation";
  if (caveats.some(({ assessment }) => assessment.decisionBindings?.some(binding => binding.status === "conflict" && !binding.blocking))) return "completed_with_decision_binding_conflict";
  return caveats.length > 0 ? "completed_with_unverified_quality" : "plan_assessed_and_completed";
}

function runResult(plan: Awaited<ReturnType<PlanRepository["get"]>>, output: string, inputs: readonly import("./runtime-result.ts").RuntimeResultRef[], temporalContext?: EffectiveTemporalContext): RuntimeResultRecord {
  return createRuntimeResult({
    ...(temporalContext === undefined ? {} : { temporalContext }),
    kind: "run",
    producer: { runId: plan.runId, planId: plan.id },
    value: output,
    inputs,
    publication: { status: "published" },
  });
}
