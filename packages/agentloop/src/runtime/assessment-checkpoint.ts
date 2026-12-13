import { randomUUID } from "node:crypto";
import { AppError } from "../shared/errors.ts";
import type { AssessmentRepairState } from "../planning/assessment-repair.ts";
import type { StepAssessmentInput } from "../planning/contracts.ts";
import type { CandidateCompletionContext } from "./contracts.ts";
import { runtimePersistence, type RuntimePersistenceInput } from "../storage/runtime-records.ts";
import { appendRunEvent } from "../storage/repositories/run-event-sequencer.ts";

export const ASSESSMENT_INCOMPLETE = "assessment_incomplete";

export interface AssessmentCheckpoint {
  readonly schema: "agentloop.assessmentCheckpoint/v1";
  readonly planId: string;
  readonly planVersion: number;
  readonly stepId: string;
  readonly intentRevision: number;
  readonly candidate: CandidateCompletionContext;
  readonly repair?: AssessmentRepairState;
  readonly feedback: string;
  readonly assessmentContext?: Pick<StepAssessmentInput, "runtimeCapabilitySnapshot" | "runtimeSkillCatalog" | "runtimeCapabilityInventory"
    | "confirmedResponseMemory" | "currentTurnMemoryCommit">;
  readonly skillHashes: readonly { id: string; contentHash: string }[];
}

export interface IncompleteAssessment {
  readonly status: "incomplete";
  readonly label: "评估未完成";
  readonly checkpointId: string;
  readonly stepId: string;
  readonly candidateOutput: string;
  readonly feedback: string;
  readonly retryable: true;
  readonly retrying: boolean;
}

/** Uses the existing durable recovery envelope; no Run status/schema migration.
 * The candidate remains private checkpoint data, never a published Result. */
export class AssessmentCheckpoints {
  private readonly state;
  constructor(state: RuntimePersistenceInput) { this.state = runtimePersistence(state); }

  async pending(runId: string): Promise<{ id: string; checkpoint: AssessmentCheckpoint; retrying: boolean } | undefined> {
    const recovery = (await this.state.records.find("run_recovery_states", { run_id: runId }))[0];
    if (!recovery) return;
    const action = (await this.state.records.find("runtime_actions", { id: recovery.action_id, run_id: runId, state: "recovery_required" }))[0];
    if (!action) return;
    const metadata = JSON.parse(action.metadata_json);
    if (metadata.reason !== ASSESSMENT_INCOMPLETE || metadata.checkpoint?.schema !== "agentloop.assessmentCheckpoint/v1") return;
    return { id: action.id, checkpoint: metadata.checkpoint, retrying: !!recovery.resume_token && Number(recovery.resume_lease_until) > Date.now() };
  }

  async save(runId: string, checkpoint: AssessmentCheckpoint): Promise<string> {
    return this.state.transaction(async () => {
      const current = await this.pending(runId);
      const id = current?.id ?? randomUUID(), now = Date.now();
      if (current) {
        await this.state.records.update("runtime_actions", { id, state: "recovery_required" }, row => ({
          metadata_json: JSON.stringify({ reason: ASSESSMENT_INCOMPLETE, checkpoint }), revision: row.revision + 1, updated_at: now,
        }));
      } else {
        const recovery = (await this.state.records.find("run_recovery_states", { run_id: runId }))[0];
        if (recovery) throw new AppError("CONFLICT", "Cannot replace another pending recovery with an assessment checkpoint", 409);
        await this.state.records.insert("runtime_actions", { id, run_id: runId, plan_id: checkpoint.planId, step_id: checkpoint.stepId,
          kind: "recovery_review", state: "recovery_required", attempt: 0, max_attempts: 0, replay_policy: "safe", fence: 0, revision: 1,
          metadata_json: JSON.stringify({ reason: ASSESSMENT_INCOMPLETE, checkpoint }), effect_state: "not_started", created_at: now, updated_at: now });
        await this.state.records.insert("run_recovery_states", { run_id: runId, action_id: id, state: "waiting_recovery", updated_at: now });
      }
      await appendRunEvent(this.state, runId, { type: "assessment.incomplete", createdAt: now, data: {
        planId: checkpoint.planId, stepId: checkpoint.stepId, checkpointId: id, label: "评估未完成",
        candidateOutput: checkpoint.candidate.output, feedback: checkpoint.feedback, retryable: true,
      } });
      return id;
    });
  }

  async claim(runId: string, id: string): Promise<string> {
    const token = randomUUID(), now = Date.now();
    await this.state.transaction(async () => {
      if ((await this.pending(runId))?.id !== id || !(await this.state.records.find("runs", { id: runId, status: "running" })).length)
        throw new AppError("CONFLICT", "Assessment checkpoint is no longer pending", 409);
      const row = (await this.state.records.find("run_recovery_states", { run_id: runId, action_id: id }))[0]!;
      if (row.resume_token && Number(row.resume_lease_until) > now) throw new AppError("CONFLICT", "Assessment retry is already running", 409);
      const changed = await this.state.records.update("run_recovery_states", { run_id: runId, action_id: id, resume_token: row.resume_token }, () => ({
        resume_token: token, resume_lease_until: now + 60_000, resume_fence: (row.resume_fence ?? 0) + 1,
      }));
      if (changed !== 1) throw new AppError("CONFLICT", "Assessment retry was claimed by another worker", 409);
    });
    return token;
  }

  async renew(runId: string, id: string, token: string): Promise<void> {
    await this.state.transaction(async () => {
      const now = Date.now();
      const row = (await this.state.records.find("run_recovery_states", { run_id: runId, action_id: id, resume_token: token }))[0];
      if (!row || Number(row.resume_lease_until) <= now) throw new AppError("CONFLICT", "Assessment retry lease was lost", 409);
      const changed = await this.state.records.update("run_recovery_states", { run_id: runId, action_id: id, resume_token: token }, () => ({ resume_lease_until: now + 60_000 }));
      if (changed !== 1) throw new AppError("CONFLICT", "Assessment retry lease was lost", 409);
    });
  }

  async release(runId: string, id: string, token: string): Promise<void> {
    await this.state.records.update("run_recovery_states", { run_id: runId, action_id: id, resume_token: token }, () => ({ resume_token: null, resume_lease_until: null }));
  }

  async complete(runId: string, id: string, token: string): Promise<void> {
    await this.state.transaction(async () => {
      await this.renew(runId, id, token);
      if (!(await this.state.records.find("runs", { id: runId, status: "running" })).length)
        throw new AppError("CONFLICT", "Run stopped during assessment retry", 409);
      await this.state.records.update("runtime_actions", { id, state: "recovery_required" }, row => ({
        state: "succeeded", revision: row.revision + 1, updated_at: Date.now(), closed_at: Date.now(),
      }));
      await this.state.records.remove("run_recovery_states", { run_id: runId, action_id: id, resume_token: token });
    });
  }
}
