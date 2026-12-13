import type { AgentLoopToolEvidence, ModelToolCall } from "./contracts.ts";
import type { CurrentDecisionView } from "./current-decision-view.ts";
import type { RuntimeToolProgressPolicy } from "./tool-progress-policy.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";

export interface ArtifactRepairCheckpoint {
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
  private readonly milestones = new Set<string>();
  private readonly failed = new Set<string>();
  private readonly observed = new Set<string>();
  private readonly failedExecutions = new Set<string>();
  private turns = 0;
  private evidenceGapTurns = 0;
  private evidenceGapKey?: string;
  private selectionTurns = 0;
  private selectionKey?: string;
  private verificationOpportunityUsed = false;

  observe(input: {
    readonly policy?: RuntimeToolProgressPolicy;
    readonly view: CurrentDecisionView;
    readonly latestEvidence: readonly AgentLoopToolEvidence[];
    readonly toolEffect: (name: string) => "read" | "write" | undefined;
    readonly toolCall?: (id: string) => ModelToolCall | undefined;
  }): ArtifactRepairCheckpoint | undefined {
    const { policy, view, latestEvidence } = input;
    const ownsDelivery = policy?.artifactDeliveryRequired === true || (policy?.artifactTargets?.length ?? 0) > 0;
    if (!ownsDelivery || view.evidence === undefined || latestEvidence.length === 0) return undefined;
    if (view.evidence.workProduct.status === "accepted" && view.evidence.pendingComputation === undefined) {
      this.turns = 0; this.failed.clear(); this.observed.clear();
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
      this.evidenceGapTurns += 1;
      return { turnsWithoutDeliveryProgress: this.evidenceGapTurns, failedToolCallIds: [],
        observedToolCallIds: latestEvidence.map(item => item.toolCallId), missingEvidenceKinds: missing,
        warning: this.evidenceGapTurns >= 3, assessmentRequired: this.evidenceGapTurns >= 5 };
    }
    this.evidenceGapTurns = 0; this.evidenceGapKey = undefined;
    this.selectionTurns = 0; this.selectionKey = undefined;
    const required = new Set(view.evidence.requiredEvidenceKinds);
    const current = view.evidence.satisfiedEvidenceKinds.filter(kind => required.has(kind)).map(kind => `receipt:${kind}`);
    for (const item of latestEvidence) {
      const receipt = parseJsonRecord(item.result)?.repairProgress as {
        schema?: string; skill?: { skillId?: string; packageHash?: string; executorId?: string; actionId?: string };
        sourceRefs?: { path: string; sha256: string }[]; checks?: { id: string; passed: boolean }[];
      } | undefined;
      if (receipt?.schema !== "agentloop.skillRepairProgress/v1" || !receipt.sourceRefs?.length || !receipt.checks?.length
        || !receipt.skill?.skillId || !receipt.skill.packageHash
        || receipt.sourceRefs.some(source => !view.workProducts.objects.some(object => object.path === source.path && object.presence === "present" && object.sha256 === source.sha256))) continue;
      const scope = JSON.stringify(receipt.skill);
      // Check IDs and meanings are package-owned. Count each proven stage once
      // per installed action in this Step; changing paths/hashes or repeating the same report cannot
      // refresh the window indefinitely. This never closes an acceptance gap.
      for (const check of receipt.checks) if (check.passed) current.push(`repair_check:${scope}:${check.id}`);
    }
    for (const item of latestEvidence) {
      const call = input.toolCall?.(item.toolCallId);
      // This is an operation transition, not an assertion about stdout or
      // artifact correctness. Unrelated exit-0 commands and successful file
      // patches cannot discharge an earlier failed executable invocation.
      if (item.toolName !== "computer_run_command" || !call || item.failurePhase === "prepare" || operationNotStarted(item)
        || item.invocationStatus === "rejected") continue;
      const args = call.arguments as Record<string, unknown> | null;
      if (!args || typeof args.command !== "string" || !Array.isArray(args.args)) continue;
      const key = JSON.stringify([args.command, args.cwd ?? ".", args.args]);
      if (item.isError || item.operationStatus === "failed") this.failedExecutions.add(key);
      else {
        const result = parseJsonRecord(item.result);
        const receipt = result?.executionReceipt as Record<string, unknown> | undefined;
        if (this.failedExecutions.has(key) && result?.exitCode === 0 && receipt?.schema === "agentloop.commandExecutionReceipt/v1"
          && receipt.startState === "started" && receipt.completionState === "exited") current.push(`recovered_execution:${key}`);
      }
    }
    if (["deliverable_available", "accepted"].includes(view.evidence.workProduct.status)) current.push("delivery:produced");
    if (view.evidence.workProduct.status === "accepted") current.push("delivery:accepted");
    for (const target of view.workProducts.deliveryTargets) current.push(`target:${target.targetId}`);
    // Only Runtime-observed, current-version checks count. Model declarations
    // and successful mutations cannot assert that an issue was resolved.
    for (const object of view.workProducts.objects) {
      for (const check of object.checks) {
        if (check.binding === "current" && check.status === "passed") current.push(`check:${object.path}:${check.id}`);
      }
    }
    const progressed = current.some(key => !this.milestones.has(key));
    for (const key of current) this.milestones.add(key);
    if (progressed) { this.turns = 0; this.failed.clear(); this.observed.clear(); this.verificationOpportunityUsed = false; }
    for (const item of latestEvidence) {
      // Rejected arguments never executed the artifact operation. They belong
      // to the tool contract loop, not evidence of a defective work product.
      if (item.failurePhase !== "prepare" && item.invocationStatus !== "rejected" && !operationNotStarted(item)
        && input.toolEffect(item.toolName) === "write" && (item.isError || item.operationStatus === "failed")) this.failed.add(item.toolCallId);
    }
    if (this.failed.size === 0) return undefined;
    for (const item of latestEvidence) this.observed.add(item.toolCallId);
    this.turns += 1;
    // One pending execution/validation opportunity per progress episode. This
    // does not certify a repair or reset the counter: a subsequent unchanged
    // turn still enters review. Only physically observed current mutations
    // qualify, never new names or model assertions alone.
    const changed = latestEvidence.some(item => !item.isError && input.toolEffect(item.toolName) === "write"
      && view.workProducts.objects.some(object => object.presence === "present" && object.observedBy === item.toolCallId
        && object.currentVersionId !== undefined));
    const verificationPending = this.turns >= 10 && changed && !this.verificationOpportunityUsed;
    if (verificationPending) this.verificationOpportunityUsed = true;
    return { turnsWithoutDeliveryProgress: this.turns, failedToolCallIds: [...this.failed], observedToolCallIds: [...this.observed],
      warning: this.turns >= 6, assessmentRequired: this.turns >= 10 && !verificationPending,
      ...(verificationPending ? { verificationPending: true } : {}) };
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
    `A failed artifact operation has been followed by ${checkpoint.turnsWithoutDeliveryProgress} local repair turns without new delivery evidence, a current-version passing check, or recovery of a failed executable invocation.`,
    `Reuse committed Results, including failed calls ${checkpoint.failedToolCallIds.join(", ")}.`,
    "A changed file, new script name, successful patch or successful command exit does not establish that the artifact defect was repaired.",
    "Use a bounded repair and execute/validate the affected result. If this approach cannot advance the current delivery, submit a truthful incomplete candidate so Assessment and Recovery can choose a different plan or request missing input.",
    "The full authorized tool catalog remains available; this checkpoint changes no permissions or acceptance requirements.",
  ].join(" ");
}
