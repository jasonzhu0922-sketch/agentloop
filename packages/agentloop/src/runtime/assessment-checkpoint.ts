import type { StepAssessmentInput } from "../planning/contracts.ts";
import type { CandidateCompletionContext } from "./contracts.ts";
import { runtimePersistence, type RuntimePersistenceInput } from "../storage/runtime-records.ts";

export const ASSESSMENT_INCOMPLETE = "assessment_incomplete";

export interface AssessmentCheckpoint {
  readonly schema: "agentloop.assessmentCheckpoint/v1";
  readonly planId: string;
  readonly planVersion: number;
  readonly stepId: string;
  readonly intentRevision: number;
  readonly candidate: CandidateCompletionContext;
  readonly repair?: { readonly draft: unknown; readonly validationError: string; readonly validationDetails?: Readonly<Record<string, unknown>> };
  readonly feedback: string;
  readonly assessmentContext?: Pick<StepAssessmentInput, "runtimeCapabilitySnapshot" | "runtimeSkillCatalog" | "runtimeCapabilityInventory"
    | "confirmedResponseMemory" | "currentTurnMemoryCommit">;
  readonly skillHashes: readonly { id: string; contentHash: string }[];
}

export interface IncompleteAssessment {
  readonly status: "incomplete";
  readonly label: "旧评估协议已退役，仅供查看";
  readonly checkpointId: string;
  readonly stepId: string;
  readonly candidateOutput: string;
  readonly feedback: string;
  readonly retryable: boolean;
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
}
