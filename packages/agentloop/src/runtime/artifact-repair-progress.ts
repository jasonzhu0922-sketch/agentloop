import { observationHash } from "./observation-identity.ts";
import type { AgentLoopToolEvidence, RuntimeEvent } from "./contracts.ts";
import type { CurrentDecisionView } from "./current-decision-view.ts";
import type { RuntimeToolProgressPolicy } from "./tool-progress-policy.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";

export interface ArtifactRepairCheckpoint {
  readonly targetId?: string;
  readonly basisDigest?: string;
  readonly milestones?: readonly string[];
  readonly verificationUsed?: boolean;
  readonly turnsWithoutDeliveryProgress: number;
  readonly failedToolCallIds: readonly string[];
  readonly observedToolCallIds: readonly string[];
  readonly missingEvidenceKinds?: readonly string[];
  readonly warning: boolean;
  readonly assessmentRequired: boolean;
  readonly completionCandidateRequired?: boolean;
  readonly verificationPending?: boolean;
}

/**
 * Bounded progress windows cover failed writes, accepted artifacts with
 * missing receipts, and repeated delivery selections.
 * File versions, call IDs, diagnostic wording and process-file counts are
 * deliberately absent from the progress milestones. They describe activity,
 * not repaired delivery. Semantic acceptance still belongs to Assessment.
 */
export class ArtifactRepairProgress {
  private readonly windows = new Map<string, { milestones: Set<string>; failed: Set<string>; observed: Set<string>; turns: number; verified: boolean }>();
  // Fold the existing checkpoint events. Only the formal target and
  // unmet obligations define a window, never a file name or a Step label.
  private readonly repeats = new Map<string, number>();

  constructor(events: readonly RuntimeEvent[] = []) {
    for (const {type, data} of events) {
      if (type !== "loop.artifact_repair_checkpoint" || typeof data.turnsWithoutDeliveryProgress !== "number") continue;
      if (typeof data.basisDigest === "string") this.repeats.set(data.basisDigest, data.turnsWithoutDeliveryProgress);
      if (typeof data.targetId !== "string" || !Array.isArray(data.milestones)
        || !Array.isArray(data.failedToolCallIds) || !Array.isArray(data.observedToolCallIds)) continue;
      this.windows.set(data.targetId, {milestones:new Set(data.milestones), failed:new Set(data.failedToolCallIds),
        observed:new Set(data.observedToolCallIds), turns:data.turnsWithoutDeliveryProgress, verified:data.verificationUsed === true});
    }
  }

  observe(input: {
    readonly checkpoint?: (checkpoint: ArtifactRepairCheckpoint) => void;
    readonly policy?: RuntimeToolProgressPolicy;
    readonly view: CurrentDecisionView;
    readonly latestEvidence: readonly AgentLoopToolEvidence[];
    readonly toolEffect: (name: string) => "read" | "write" | undefined;
    readonly productionTargets?: (item: AgentLoopToolEvidence) => readonly string[];
    readonly skillIdentity?: (item: AgentLoopToolEvidence) => import("../tools/tool-registry.ts").RuntimeTool["skillActionIdentity"];
  }): ArtifactRepairCheckpoint | undefined {
    const { policy, view, latestEvidence } = input;
    const ownsDelivery = policy?.artifactDeliveryRequired === true || (policy?.artifactTargets?.length ?? 0) > 0;
    if (!ownsDelivery || view.evidence === undefined || latestEvidence.length === 0) return undefined;
    if (view.evidence.workProduct.status === "accepted" && view.evidence.pendingComputation === undefined) {
      const missing = view.evidence.missingToolEvidenceKinds;
      const selection = missing.length === 0;
      if (selection && (!view.candidateReadiness.readyForAssessment || !view.workProducts.deliveryTargets.length)) return;
      const repeats = latestEvidence.filter(item => !item.isError && item.operationStatus === "succeeded"
        && (selection ? input.toolEffect(item.toolName) === "read" && parseJsonRecord(item.result)?.schema === "agentloop.deliverySelection/v1"
          : ["agentloop.deliverySelection/v1", "agentloop.artifactAcceptance/v1"].includes(String(parseJsonRecord(item.result)?.schema))));
      if (!repeats.length || selection && repeats.length !== latestEvidence.length) return;
      const targets = [...new Set([...view.workProducts.deliveryTargets.map(item => item.targetId),
        ...policy?.artifactTargets?.map(item => item.deliveryTargetId ?? item.id) ?? []])].sort();
      const basisDigest = observationHash({ targets: targets.length ? targets : [view.identity.stepId], missing: [...missing].sort() });
      const turns = (this.repeats.get(basisDigest) ?? (selection ? -1 : 0)) + 1;
      this.repeats.set(basisDigest, turns);
      const checkpoint = { basisDigest, turnsWithoutDeliveryProgress: turns, failedToolCallIds: [],
        observedToolCallIds: repeats.map(item => item.toolCallId), warning: turns >= 3,
        assessmentRequired: !selection && turns >= 5,
        ...(selection ? {completionCandidateRequired: turns >= 5} : {missingEvidenceKinds: missing}) };
      input.checkpoint?.(checkpoint);
      return turns ? checkpoint : undefined;
    }
    const targets = policy?.artifactTargets ?? [];
    const attempts = new Map<string, AgentLoopToolEvidence[]>();
    for (const item of latestEvidence) {
      if (item.operationStatus === "unknown" || item.failurePhase === "prepare" || item.invocationStatus === "rejected" || operationNotStarted(item)) continue;
      for (const id of new Set(input.productionTargets?.(item))) {
        const matches = targets.filter(target => target.id === id || target.deliveryTargetId === id);
        if (matches.length !== 1) continue;
        const key = matches[0]!.deliveryTargetId ?? matches[0]!.id;
        const batch = attempts.get(key) ?? [];
        if (!batch.includes(item)) batch.push(item);
        attempts.set(key, batch);
      }
    }
    let checkpoint: ArtifactRepairCheckpoint | undefined;
    for (const [targetId, batch] of attempts) {
      const window = this.windows.get(targetId) ?? { milestones: new Set<string>(), failed: new Set<string>(),
        observed: new Set<string>(), turns: 0, verified: false };
      this.windows.set(targetId, window);
      const before = window.milestones.size;
      const bindings = view.workProducts.deliveryTargets.filter(binding => binding.targetId === targetId);
      const objects = view.workProducts.objects.filter(object => object.presence === "present" && bindings.some(binding =>
        binding.path === object.path && binding.versionId === object.currentVersionId));
      if (view.evidence.workProduct.deliverableArtifacts?.some(file =>
        batch.some(item => item.toolCallId === file.toolCallId && !item.isError))) window.milestones.add("produced");
      for (const object of objects) {
        window.milestones.add("produced");
        for (const check of object.checks) if (check.binding === "current" && check.status === "passed")
          window.milestones.add("check:" + check.id);
      }
      for (const item of batch) {
        const identity = input.skillIdentity?.(item);
        if (!identity) continue;
        const progress = parseJsonRecord(item.result)?.repairProgress as {
          schema?: string; skill?: typeof identity; sourceRefs?: { path: string; sha256: string }[];
          checks?: { id: string; passed: boolean }[];
        } | undefined;
        if (progress?.schema !== "agentloop.skillRepairProgress/v1" || !progress.skill
          || progress.skill.skillId !== identity.skillId || progress.skill.packageHash !== identity.packageHash
          || progress.skill.executorId !== identity.executorId || progress.skill.actionId !== identity.actionId
          || !Array.isArray(progress.sourceRefs) || !progress.sourceRefs.length || !Array.isArray(progress.checks)
          || !progress.sourceRefs.every(ref => view.workProducts.objects.some(object => object.path === ref.path
            && object.presence === "present" && object.sha256 === ref.sha256))) continue;
        for (const check of progress.checks) if (check.passed === true)
          window.milestones.add(JSON.stringify([identity, check.id]));
      }
      if (before !== window.milestones.size) {
        window.turns = 0; window.failed.clear(); window.observed.clear(); window.verified = false;
      }
      const fresh = batch.filter(item => !window.observed.has(item.toolCallId));
      if (!fresh.length) continue;
      for (const item of fresh) if (item.isError || item.operationStatus === "failed") window.failed.add(item.toolCallId);
      if (!window.failed.size) {
        if (before !== window.milestones.size) input.checkpoint?.({targetId, milestones:[...window.milestones],
          turnsWithoutDeliveryProgress:0, failedToolCallIds:[], observedToolCallIds:[], warning:false, assessmentRequired:false});
        continue;
      }
      for (const item of fresh) window.observed.add(item.toolCallId);
      window.turns++;
      const verificationPending = window.turns >= 10 && !window.verified && view.workProducts.objects.some(object =>
        object.presence === "present" && object.currentVersionId !== undefined &&
        fresh.some(item => !item.isError && item.toolCallId === object.observedBy));
      if (verificationPending) window.verified = true;
      const next = { targetId, milestones:[...window.milestones], verificationUsed:window.verified, turnsWithoutDeliveryProgress: window.turns, failedToolCallIds: [...window.failed],
        observedToolCallIds: [...window.observed], warning: window.turns >= 6,
        assessmentRequired: window.turns >= 10 && !verificationPending, ...(verificationPending ? { verificationPending } : {}) };
      input.checkpoint?.(next);
      if (!checkpoint || Number(next.assessmentRequired) > Number(checkpoint.assessmentRequired)
        || next.assessmentRequired === checkpoint.assessmentRequired && window.turns > checkpoint.turnsWithoutDeliveryProgress) checkpoint = next;
    }
    return checkpoint;
  }
}

function operationNotStarted(item: AgentLoopToolEvidence): boolean {
  const receipt = parseJsonRecord(item.result)?.executionReceipt as Record<string, unknown> | undefined;
  return receipt?.startState === "not_started";
}

export function artifactRepairCheckpointAdvice(checkpoint: ArtifactRepairCheckpoint): string {
  if (checkpoint.verificationPending) return "A new current work-product version was committed after earlier failures. Those failures do not validate this version. Execute or validate the affected current version now using authorized tools; do not replace the Plan or infer contamination from historical failures. This bounded opportunity does not certify repair or reset the progress window.";
  if (checkpoint.failedToolCallIds.length === 0 && !checkpoint.missingEvidenceKinds?.length) return [
    "The current accepted file set is already bound to its delivery targets. Repeating the same selection adds no delivery evidence.",
    "Physical checks and binding do not establish the requested content.",
  ].join(" ");
  if (checkpoint.missingEvidenceKinds?.length) return [
    `The artifact is generated and physical checks passed; missing evidence remains: ${checkpoint.missingEvidenceKinds.join(", ")}.`,
    "Do not repeat image/artifact checks to fill a different evidence obligation. Consume an authorized bound Result or acquire the specifically missing evidence. Report a contract conflict to Assessment if no authorized action can provide it.",
    "Historical failures remain audit facts. Physical checks do not establish semantic completion or formal delivery.",
  ].join(" ");
  return [
    `A failed artifact operation for ${checkpoint.targetId} has been followed by ${checkpoint.turnsWithoutDeliveryProgress} local repair turns without new delivery evidence, a current-version passing check, or a verified production stage.`,
    `Reuse committed Results, including failed calls ${checkpoint.failedToolCallIds.join(", ")}.`,
    "A changed file, new script name, successful patch or successful command exit does not establish that the artifact defect was repaired.",
    "Check the affected version or change the method within the current grant.",
    "The full authorized tool catalog remains available; this checkpoint changes no permissions or acceptance requirements.",
  ].join(" ");
}
