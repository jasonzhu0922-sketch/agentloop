import { runtimePersistence, type RuntimePersistence, type RuntimePersistenceInput } from "../storage/runtime-records.ts";
import { AppError, notFound } from "../shared/errors.ts";
import { committedFileProjection } from "./committed-files.ts";
import type { CanonicalRunState } from "./canonical-run-state.ts";
import { assertRunPlanningState } from "../planning/progressive-plan.ts";

interface CanonicalRunStateRow {
  run_id: string;
  state_id: string;
  intent_id: string;
  revision: number;
  state_json: string;
  created_at: number;
  updated_at: number;
}

export class CanonicalRunStateRepository {
  private readonly connection: RuntimePersistence;

  constructor(connection: RuntimePersistenceInput) {
    this.connection = runtimePersistence(connection);
  }

  async create(state: CanonicalRunState): Promise<CanonicalRunState> {
    assertPlanningProtocol(state);
    await this.connection.transaction(async () => {
      await this.connection.records.insert("canonical_run_states", {
        run_id: state.runId, state_id: state.stateId, intent_id: state.intent.id,
        revision: state.revision, state_json: JSON.stringify(state), created_at: state.createdAt, updated_at: state.updatedAt,
      });
      await this.insertRevision(state, "intent_initialized");
    });
    return state;
  }

  async get(runId: string): Promise<CanonicalRunState> {
    const row = (await this.connection.records.find("canonical_run_states", { run_id: runId }))[0];
    if (row === undefined) throw notFound("Canonical Run State");
    return parseState(row);
  }

  async getOptional(runId: string): Promise<CanonicalRunState | undefined> {
    try {
      return await this.get(runId);
    } catch (error) {
      if (error instanceof AppError && error.code === "NOT_FOUND") return undefined;
      throw error;
    }
  }

  async commit(input: {
    readonly expectedRevision: number;
    readonly state: CanonicalRunState;
    readonly reason: string;
  }): Promise<CanonicalRunState> {
    if (input.state.revision !== input.expectedRevision + 1) {
      throw new TypeError("Canonical Run State writer must advance exactly one revision");
    }
    assertPlanningProtocol(input.state);
    await this.connection.transaction(async () => {
      const previous = await this.get(input.state.runId);
      const oldPlanning = previous.planningState, nextPlanning = input.state.planningState;
      if (oldPlanning && nextPlanning) {
        if (nextPlanning.revision < oldPlanning.revision || nextPlanning.revision > oldPlanning.revision + 1) throw new AppError("CONFLICT", "Invalid planning state revision transition", 409);
        if (nextPlanning.revision === oldPlanning.revision && JSON.stringify(nextPlanning) !== JSON.stringify(oldPlanning)) throw new AppError("CONFLICT", "Planning state changed without its own revision", 409);
        if (oldPlanning.obligations.some(old => !nextPlanning.obligations.some(item => item.id === old.id && item.targetId === old.targetId && item.intentId === old.intentId && item.intentRevision === old.intentRevision
          && (old.status === "open" || item.status === old.status)))) throw new AppError("CONFLICT", "Planning obligation identity or closed status cannot be removed or rewritten", 409);
      }
      if (JSON.stringify(previous.planningState?.limits) !== JSON.stringify(input.state.planningState?.limits)) throw new AppError("CONFLICT", "Run planning budgets are immutable", 409);
      if (previous.evaluationContractVersion !== input.state.evaluationContractVersion) {
        throw new AppError("CONFLICT", "An active Run cannot change its evaluation contract version", 409);
      }
      if (previous.assessmentMode !== input.state.assessmentMode) {
        throw new AppError("CONFLICT", "An active Run cannot change its completion assessment mode", 409);
      }
      if (JSON.stringify(previous.executionProtocol) !== JSON.stringify(input.state.executionProtocol)) {
        throw new AppError("CONFLICT", "An active Run cannot change its planning, candidate, or domain context protocol", 409);
      }
      const changes = await this.connection.records.update("canonical_run_states", {
        run_id: input.state.runId, state_id: input.state.stateId, intent_id: input.state.intent.id, revision: input.expectedRevision,
      }, () => ({ revision: input.state.revision, state_json: JSON.stringify(input.state), updated_at: input.state.updatedAt }));
      if (changes !== 1) {
        throw new AppError("CONFLICT", "Canonical Run State revision is stale", 409, {
          runId: input.state.runId,
          expectedRevision: input.expectedRevision,
        });
      }
      // Update the existing registration descriptor in the terminal transaction.
      // Its normal outbox identity then supersedes the initial process row.
      if (input.state.terminal?.status === "completed") {
        const project = committedFileProjection(input.state);
        for (const row of await this.connection.records.find("registered_artifacts", { run_id: input.state.runId })) {
          const descriptor = JSON.parse(row.descriptor_json);
          if (descriptor.sourceTool !== "register_artifacts" || descriptor.id !== row.artifact_id) continue;
          const published = project(descriptor);
          if (published.role !== "final" || published === descriptor) continue;
          const updated = await this.connection.records.update("registered_artifacts",
            { run_id: row.run_id, artifact_id: row.artifact_id, owner_user_id: row.owner_user_id },
            () => ({ descriptor_json: JSON.stringify(published) }));
          if (updated !== 1) throw new AppError("CONFLICT", "Registered delivery changed during publication", 409);
        }
      }
      await this.insertRevision(input.state, input.reason);
    });
    return input.state;
  }

  private async insertRevision(state: CanonicalRunState, reason: string): Promise<void> {
    await this.connection.records.insert("canonical_run_state_revisions", {
      run_id: state.runId, revision: state.revision, state_json: JSON.stringify(state), reason, created_at: state.updatedAt,
    });
  }
}

function parseState(row: CanonicalRunStateRow): CanonicalRunState {
  const parsed = JSON.parse(row.state_json) as Partial<CanonicalRunState>;
  if (
    parsed.schema !== "agentloop.canonicalRunState/v1"
    || (parsed.evaluationContractVersion !== undefined && parsed.evaluationContractVersion !== "agentloop.goalEvaluationContract/v1")
    || (parsed.assessmentMode !== undefined && parsed.assessmentMode !== "auto_approve" && parsed.assessmentMode !== "advisory" && String(parsed.assessmentMode) !== "model")
    || (parsed.executionProtocol !== undefined && (!parsed.executionProtocol
      || (parsed.executionProtocol.orchestration !== undefined && parsed.executionProtocol.orchestration !== "goal-execution-v1")
      || (parsed.executionProtocol.workTransitions !== undefined && (parsed.executionProtocol.workTransitions !== "v1"
        || parsed.executionProtocol.orchestration !== "goal-execution-v1"))
      || !["v1", "v2"].includes(parsed.executionProtocol.planningDraft)
      || typeof parsed.executionProtocol.stepCandidateControl !== "boolean"
      || (parsed.executionProtocol.candidateDeliveries !== undefined && parsed.executionProtocol.candidateDeliveries !== "artifact-ref-v1")
      || (parsed.executionProtocol.assessment !== undefined && parsed.executionProtocol.assessment !== "result-context-v1" && parsed.executionProtocol.assessment !== "execution-led-v1")
      || (parsed.executionProtocol.localDecisions !== undefined && parsed.executionProtocol.localDecisions !== "deferred-v1")
      || (parsed.executionProtocol.domainContext !== undefined && (!parsed.executionProtocol.domainContext
        || parsed.executionProtocol.domainContext.mode !== "focused-v1"
        || typeof parsed.executionProtocol.domainContext.extensionId !== "string"
        || !/^[a-zA-Z0-9_.:@/-]{1,200}$/u.test(parsed.executionProtocol.domainContext.extensionId)))
      || (parsed.executionProtocol.planAdmission !== undefined && parsed.executionProtocol.planAdmission !== "progressive-v1")))
    || parsed.runId !== row.run_id
    || parsed.stateId !== row.state_id
    || parsed.intent?.id !== row.intent_id
    || parsed.revision !== row.revision
  ) {
    throw new Error(`Canonical Run State ${row.run_id} failed identity validation`);
  }
  assertPlanningProtocol(parsed as CanonicalRunState);
  return parsed as CanonicalRunState;
}

function assertPlanningProtocol(state: CanonicalRunState): void {
  if ((state.executionProtocol?.planAdmission === "progressive-v1") !== (state.planningState !== undefined)) {
    throw new AppError("CONFLICT", "Run planning protocol and state must be persisted together", 409);
  }
  if (state.executionProtocol?.orchestration === "goal-execution-v1" && !state.planningState) {
    throw new AppError("CONFLICT", "Goal execution requires durable planning authority", 409);
  }
  if (state.planningState) assertRunPlanningState(state.planningState);
}
