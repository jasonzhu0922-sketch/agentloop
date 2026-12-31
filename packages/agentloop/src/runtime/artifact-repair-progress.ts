import type { AgentLoopToolEvidence } from "./contracts.ts";
import type { CurrentDecisionView } from "./current-decision-view.ts";
import type { RuntimeToolProgressPolicy } from "./tool-progress-policy.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";

export interface ArtifactRepairCheckpoint {
  readonly targetId?: string;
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
  private evidenceGapTurns = 0;
  private evidenceGapKey?: string;
  private selectionTurns = 0;
  private selectionKey?: string;


  observe(input: {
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
      this.windows.clear();
      const missing = view.evidence.missingToolEvidenceKinds;
      const key = JSON.stringify({ missing: [...missing].sort(), satisfied: view.evidence.satisfiedEvidenceKinds,
        objects: view.workProducts.objects.map(object => [object.path, object.presence, object.sha256,
          object.checks.map(check => [check.id, check.status, check.binding])]),
        deliveryTargets: view.workProducts.deliveryTargets.map(target => [target.targetId, target.path, target.versionId, target.sha256]),
        pendingComputation: view.evidence.pendingComputation });
      if (missing.length === 0) {
        this.evidenceGapTurns = 0; this.evidenceGapKey = undefined;
        const selectionOnly = view.candidateReadiness.readyForAssessment && view.workProducts.deliveryTargets.length > 0
          && latestEvidence.every(item => !item.isError && input.toolEffect(item.toolName) === "read"
            && parseJsonRecord(item.result)?.schema === "agentloop.deliverySelection/v1");
        if (!selectionOnly) { this.selectionTurns = 0; this.selectionKey = undefined; return undefined; }
        if (key !== this.selectionKey) { this.selectionKey = key; this.selectionTurns = 0; return undefined; }
        this.selectionTurns += 1;
        return { turnsWithoutDeliveryProgress: this.selectionTurns, failedToolCallIds: [],
          observedToolCallIds: latestEvidence.map(item => item.toolCallId),
          warning: this.selectionTurns >= 3, assessmentRequired: false,
          completionCandidateRequired: this.selectionTurns >= 5 };
      }
      this.selectionTurns = 0; this.selectionKey = undefined;
      if (key !== this.evidenceGapKey) { this.evidenceGapKey = key; this.evidenceGapTurns = 0; }
      const repeats = latestEvidence.filter(item => ["agentloop.deliverySelection/v1", "agentloop.artifactAcceptance/v1"]
        .includes(String(parseJsonRecord(item.result)?.schema)));
      if (!repeats.length) return undefined;
      this.evidenceGapTurns += 1;
      return { turnsWithoutDeliveryProgress: this.evidenceGapTurns, failedToolCallIds: [],
        observedToolCallIds: repeats.map(item => item.toolCallId), missingEvidenceKinds: missing,
        warning: this.evidenceGapTurns >= 3, assessmentRequired: this.evidenceGapTurns >= 5 };
    }
    this.evidenceGapTurns = 0; this.evidenceGapKey = undefined;
    this.selectionTurns = 0; this.selectionKey = undefined;
    const targets = policy?.artifactTargets ?? [];
    const attempts = new Map<string, AgentLoopToolEvidence[]>();
    for (const item of latestEvidence) {
      if (item.operationStatus === "unknown" || item.failurePhase === "prepare" || item.invocationStatus === "rejected" || operationNotStarted(item)) continue;
      for (const id of new Set(input.productionTargets?.(item))) {
        const matches = targets.filter(target => target.id === id || target.deliveryTargetId === id);
        if (matches.length !== 1) continue;
        const key = matches[0]!.id;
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
      if (!window.failed.size) continue;
      for (const item of fresh) window.observed.add(item.toolCallId);
      window.turns++;
      const verificationPending = window.turns >= 10 && !window.verified && view.workProducts.objects.some(object =>
        object.presence === "present" && object.currentVersionId !== undefined &&
        fresh.some(item => !item.isError && item.toolCallId === object.observedBy));
      if (verificationPending) window.verified = true;
      const next = { targetId, turnsWithoutDeliveryProgress: window.turns, failedToolCallIds: [...window.failed],
        observedToolCallIds: [...window.observed], warning: window.turns >= 6,
        assessmentRequired: window.turns >= 10 && !verificationPending, ...(verificationPending ? { verificationPending } : {}) };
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
    "Submit a concise user-visible completion candidate grounded in the current Results for independent semantic Assessment. Physical checks and binding do not approve completion.",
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
    "Use a bounded repair and execute/validate the affected result. If this approach cannot advance the current delivery, submit a truthful incomplete candidate so Assessment and Recovery can choose a different plan or request missing input.",
    "The full authorized tool catalog remains available; this checkpoint changes no permissions or acceptance requirements.",
  ].join(" ");
}
