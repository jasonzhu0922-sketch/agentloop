import { AppError } from "../shared/errors.ts";
import type { Planner, PlanProposal, TaskSpec } from "./contracts.ts";
import type { RuntimeEventSink } from "../runtime/contracts.ts";
import { planningBasisDigest, planCandidateProgressKey } from "./planning-checkpoint.ts";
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
  readonly plannerIdentity?: Planner["identity"];
  readonly attempt: number;
  readonly code: AppError["code"];
  readonly feedback: string;
  readonly diagnostics: readonly PlanDiagnostic[];
  readonly draft?: unknown;
  readonly proposal?: PlanProposal;
  readonly executionContexts?: TaskSpec["executionContexts"];
}

/** The existing event ledger owns unadmitted attempts; no placeholder Plan. */
export class InitialPlanning {
  private failure?: InitialPlanningFailure;
  private readonly seen = new Set<string>();
  private readonly planner: Planner;
  constructor(planner: Planner, events: readonly { type: string; data: Readonly<Record<string, unknown>> }[]) {
    this.planner = planner;
    for (const event of [...events].reverse()) {
      if (event.type === "plan.admitted") break;
      if (event.type !== "planning.initial.rejected") continue;
      const saved = event.data.privateInitialPlanningFailure as InitialPlanningFailure | undefined;
      if (saved?.schema === "agentloop.initialPlanningFailure/v1") { this.failure = saved; break; }
    }
  }

  async propose(task: TaskSpec, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<PlanProposal> {
    const saved = this.failure;
    // Only an explicit, unchanged Host version can reuse a private Host draft.
    const same = saved?.basisDigest === planningBasisDigest(task) && this.planner.identity !== undefined
      && planCandidateProgressKey(saved.plannerIdentity) === planCandidateProgressKey(this.planner.identity);
    if (same) this.seen.add(this.signature(saved));
    else this.failure = undefined;
    return this.request(task, same ? saved : undefined, signal, emit);
  }

  async reject(task: TaskSpec, proposal: PlanProposal, error: AppError, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<PlanProposal> {
    return this.request(task, await this.record(task, error, proposal, emit), signal, emit);
  }

  private async record(task: TaskSpec, error: AppError, proposal: PlanProposal | undefined, emit?: RuntimeEventSink) {
    const failure: InitialPlanningFailure = { schema: "agentloop.initialPlanningFailure/v1", basisDigest: planningBasisDigest(task),
      plannerIdentity: this.planner.identity, attempt: this.failure?.basisDigest === planningBasisDigest(task) ? this.failure.attempt + 1 : 1,
      code: error.code, feedback: error.message, diagnostics: readPlanDiagnostics(error.details) ?? [],
      ...(error instanceof InitialPlanCompilationError ? { draft: structuredClone(error.draft), executionContexts: structuredClone(error.executionContexts) } : {}),
      ...(proposal === undefined ? {} : { proposal: structuredClone(proposal) }) };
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
    if (repeated || failure.attempt >= 3) throw this.technical(failure, repeated ? "no_progress" : "correction_budget");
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

  private async request(task: TaskSpec, initial: InitialPlanningFailure | undefined, signal?: AbortSignal, emit?: RuntimeEventSink): Promise<PlanProposal> {
    let failure = initial;
    for (;;) {
      if (failure && failure.attempt >= 3) throw this.technical(failure, "correction_budget");
      if (failure && !this.planner.repair) throw this.technical(failure, "planner_has_no_correction_path");
      if (failure) await emit?.({ type: "planning.initial.correction_started", data: { attempt: failure.attempt,
        phase: "initial_plan", plannerIdentity: this.planner.identity } });
      try {
        return failure ? await this.planner.repair!({ ...task, executionContexts: task.executionContexts ?? failure.executionContexts }, failure, signal, emit) : await this.planner.plan(task, signal, emit);
      } catch (error) {
        // Transport, authorization, cancellation and genuine HIL retain their
        // existing lifecycle. Only compiler/corrector shape failures belong here.
        if (!(error instanceof AppError) || !["PLANNING_ERROR", "PLAN_NOT_ADMITTED", "BAD_REQUEST"].includes(error.code)
          || !(error instanceof InitialPlanCompilationError) && failure === undefined && this.planner.identity?.kind !== "deterministic") throw error;
        failure = await this.record(task, error, undefined, emit);
      }
    }
  }
}
