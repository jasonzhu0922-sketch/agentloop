import { isDeepStrictEqual } from "node:util";
import { checkDecisionCancellation } from "../runtime/decision-request.ts";
import { AppError } from "../shared/errors.ts";
import type { PlanningDriver, PlanProposal, TaskSpec } from "./contracts.ts";
import type { RuntimeEventSink } from "../runtime/contracts.ts";
import { planningBasisDigest, planningCheckpointFromEvents, planCandidateProgressKey } from "./planning-checkpoint.ts";
import { readPlanDiagnostics, type PlanDiagnostic } from "./plan-diagnostics.ts";

/** Compiler-owned candidate, kept out of public error.details. */
export class InitialPlanCompilationError extends AppError {
  readonly draft: unknown;
  readonly executionContexts?: TaskSpec["executionContexts"];
  constructor(error: AppError, draft: unknown, task: TaskSpec) {
    super(error.code, error.message, error.status, { ...error.details, initialPlanningCompiler: "planDraft/v2" });
    this.draft = draft;
    this.executionContexts = task.executionContexts;
  }
}

export interface InitialPlanningFailure {
  readonly schema: "agentloop.initialPlanningFailure/v1";
  readonly basisDigest: string;
  readonly plannerIdentity?: PlanningDriver["identity"];
  readonly attempt: number;
  readonly code: AppError["code"];
  readonly feedback: string;
  readonly diagnostics: readonly PlanDiagnostic[];
  readonly draft?: unknown;
  readonly draftRevision?: number;
  readonly proposal?: PlanProposal;
  readonly executionContexts?: TaskSpec["executionContexts"];
}

const checkpointEvents = new Set(["planning.turn.started", "planning.draft.received", "planning.draft.rejected",
  "planning.graph.requested", "planning.repair.decided", "planning.initial.rejected"]);

/** The existing event ledger owns unadmitted attempts; no placeholder Plan. */
export class InitialPlanning {
  private failure?: InitialPlanningFailure;
  private readonly seen = new Set<string>();
  private readonly planner: PlanningDriver;
  private checkpoint?: TaskSpec["planningCheckpoint"];
  private readonly scope?: NonNullable<PlanningDriver["identity"]> & { readonly contract: string };
  private readonly checkAccess?: () => Promise<void>;
  constructor(planner: PlanningDriver, events: readonly { type: string; data: Readonly<Record<string, unknown>> }[],
    checkAccess?: () => Promise<void>) {
    this.checkAccess = checkAccess;
    this.planner = planner;
    const identity = planner.identity;
    if (!identity?.id.trim() || !identity.version.trim()) return;
    this.scope = Object.freeze({ id: identity.id, version: identity.version, kind: identity.kind, contract: "methods/v1+planDraft/v2+turnInputs/v3" });
    // Never skip over a different owner and accidentally resurrect an older
    // draft. Charged requests remain in the Run budget across this boundary.
    const boundary = events.findLastIndex(event => event.type === "plan.admitted" || event.type === "human_loop.answered"
      || checkpointEvents.has(event.type) && !isDeepStrictEqual(event.data.privateDecisionScope, this.scope));
    const active = events.slice(boundary + 1);
    this.checkpoint = planningCheckpointFromEvents(active);
    const saved = active.findLast(event => event.type === "planning.initial.rejected")?.data.privateInitialPlanningFailure as InitialPlanningFailure | undefined;
    if (saved?.schema === "agentloop.initialPlanningFailure/v1") this.failure = saved;
  }

  private scoped(emit?: RuntimeEventSink): RuntimeEventSink | undefined {
    return event => {
      if (event.type === "planning.draft.received" || event.type === "planning.draft.rejected")
        this.checkpoint = planningCheckpointFromEvents([event]);
      return emit?.(checkpointEvents.has(event.type)
        ? { ...event, data: { ...event.data, privateDecisionScope: this.scope } } : event);
    };
  }

  async propose(task: TaskSpec, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<PlanProposal> {
    checkDecisionCancellation(signal);
    emit = this.scoped(emit);
    const saved = this.failure;
    // Only an explicit, unchanged Host version can reuse a private Host draft.
    const same = saved?.basisDigest === planningBasisDigest(task) && this.planner.identity !== undefined
      && isDeepStrictEqual(saved.plannerIdentity, this.planner.identity);
    if (!same) this.failure = undefined;
    if (same) {
      this.seen.add(this.signature(saved));
      return this.correct(task, saved, signal, emit);
    }
    try {
      const result = await this.planner.plan(this.checkpoint ? { ...task, planningCheckpoint: this.checkpoint } : task, signal, emit, this.checkAccess);
      checkDecisionCancellation(signal);
      return result;
    } catch (error) {
      if (!(error instanceof InitialPlanCompilationError)
        && !(this.planner.identity?.kind === "deterministic" && error instanceof AppError
          && ["PLANNING_ERROR", "PLAN_NOT_ADMITTED", "BAD_REQUEST"].includes(error.code))) throw error;
      return this.correct(task, await this.record(task, error, undefined, emit), signal, emit);
    }
  }

  async reject(task: TaskSpec, proposal: PlanProposal, error: AppError, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<PlanProposal> {
    checkDecisionCancellation(signal);
    emit = this.scoped(emit);
    return this.correct(task, await this.record(task, error, proposal, emit), signal, emit);
  }

  private async record(task: TaskSpec, error: AppError, proposal: PlanProposal | undefined, emit?: RuntimeEventSink) {
    const failure: InitialPlanningFailure = { schema: "agentloop.initialPlanningFailure/v1", basisDigest: planningBasisDigest(task),
      plannerIdentity: this.planner.identity, attempt: this.failure?.basisDigest === planningBasisDigest(task) ? this.failure.attempt + 1 : 1,
      code: error.code, feedback: error.message, diagnostics: readPlanDiagnostics(error.details) ?? [],
      ...(error instanceof InitialPlanCompilationError ? { draft: structuredClone(error.draft), executionContexts: structuredClone(error.executionContexts) } : {}),
      ...(proposal && this.checkpoint?.basisDigest === planningBasisDigest(task) && !this.checkpoint.methodSelection
        && this.checkpoint.candidate !== undefined
        ? { draft: structuredClone(this.checkpoint.candidate), draftRevision: this.checkpoint.revision }
        : proposal === undefined ? {} : { proposal: structuredClone(proposal) }) };
    const signature = this.signature(failure);
    const repeated = this.seen.has(signature);
    this.seen.add(signature); this.failure = failure;
    await emit?.({ type: "planning.initial.rejected", data: { phase: "initial_plan", code: error.code, feedback: error.message,
      diagnostics: failure.diagnostics, attempt: failure.attempt, repeated, privateInitialPlanningFailure: failure } });
    const blockers = error.details?.blockingIssues;
    if (Array.isArray(blockers) && blockers.some(item => item?.code === "FINAL_CAPABILITY_UNAVAILABLE" && item.deferrable === false)) {
      throw new AppError(error.code, error.message, 422, { ...error.details, reason: "no_feasible_method",
        initialPlanningReason: "final_capability_unavailable", initialPlanningTechnicalFailure: true });
    }
    if (repeated) throw this.technical(failure, "no_progress");
    return failure;
  }

  private signature(failure: InitialPlanningFailure): string {
    return planCandidateProgressKey({ basis: failure.basisDigest, planner: failure.plannerIdentity, contexts: failure.executionContexts,
      code: failure.code, feedback: failure.feedback, diagnostics: failure.diagnostics, candidate: failure.draft ?? failure.proposal });
  }

  private technical(failure: InitialPlanningFailure, reason: string): AppError {
    return new AppError(failure.code, failure.feedback, 422, { initialPlanningTechnicalFailure: true,
      initialPlanningReason: reason, planDiagnostics: failure.diagnostics, plannerIdentity: failure.plannerIdentity });
  }

  /** One Host correction handoff. Model retries belong to the decision
   * request budget. A rejected correction never starts another inner loop. */
  private async correct(task: TaskSpec, failure: InitialPlanningFailure, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<PlanProposal> {
    if (this.planner.identity?.kind === "deterministic") throw this.technical(failure, "fixed_proposal_rejected");
    if (failure.attempt > 1) throw this.technical(failure, "correction_rejected");
    if (!this.planner.repair) throw this.technical(failure, "planner_has_no_correction_path");
    checkDecisionCancellation(signal);
    await emit?.({ type: "planning.initial.correction_started", data: { attempt: failure.attempt,
      phase: "initial_plan", plannerIdentity: this.planner.identity } });
    checkDecisionCancellation(signal);
    try {
      const result = await this.planner.repair({ ...task, executionContexts: task.executionContexts ?? failure.executionContexts },
        failure, signal, emit, this.checkAccess);
      checkDecisionCancellation(signal);
      return result;
    } catch (error) {
      if (!(error instanceof InitialPlanCompilationError)) throw error;
      throw this.technical(await this.record(task, error, undefined, emit), "correction_rejected");
    }
  }
}
