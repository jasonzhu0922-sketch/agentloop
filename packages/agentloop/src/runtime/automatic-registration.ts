import type { AgentLoopToolEvidence, CapabilityGrant } from "./contracts.ts";
import type { CurrentDecisionContext, CurrentDecisionWorkProductFacts } from "./current-decision-view.ts";
import { deliverySurface } from "./canonical-run-state.ts";
import { successfulToolCommit } from "./tool-output-protocol.ts";
import type { WorkProductDeliveryBinding } from "./work-product-semantics.ts";

/** Pure projection of this leaf's producer receipts. Never search the workspace
 * or infer publication intent from paths, format compatibility or model prose. */
export function automaticRegistration(input: {
  context: CurrentDecisionContext;
  grant: CapabilityGrant;
  facts: CurrentDecisionWorkProductFacts;
  evidence: readonly AgentLoopToolEvidence[];
  fresh: readonly AgentLoopToolEvidence[];
}): readonly WorkProductDeliveryBinding[] | undefined {
  const { context, grant, facts, evidence, fresh } = input;
  const { step, canonicalState: state } = context;
  const { observations: history, semantics, admittedDeliveryTargets: instances } = facts;
  const stepStatus = step && state.steps[step.id]?.status;
  if (!step || step.id !== context.stepId || step.id !== grant.stepId
      || state.runId !== grant.runId || !state.plan || state.plan.id !== grant.planId
      || (stepStatus !== "running" && stepStatus !== "repairable") || state.planningState?.currentAdmission?.mode === "provisional"
      || state.intent.turnResolution?.pendingTemporalRequirements?.length
      || state.intent.turnResolution?.decisionObligations?.some(item => item.status === "pending")
      || !grant.workspaceRoot || history.workspaceId !== grant.workspaceRoot || history.runId !== grant.runId
      || !grant.allowedToolNames.has("register_artifacts") || grant.directToolNames?.has("register_artifacts") === false
      || !instances?.length
      || history.issues.length || semantics.rejected.length || semantics.deliverySelections?.some(item => !item.current)
) return;

  // Require the entire admitted collection. An instance can be a bundle,
  // but multiple alternatives must never be collapsed to the last receipt.
  const selected = semantics.deliveryTargets ?? [];
  const paths = new Set(selected.map(binding => binding.path));
  if (!selected.length || selected.length > 64 || paths.size !== selected.length) return;
  for (const id of step.executionBinding.targetIds) {
    const target = state.targets[id];
    if (!target) return;
    if (deliverySurface(target) !== "workspace_artifact") continue;
    const members = instances.filter(instance => (instance.deliveryTargetId ?? instance.targetId) === id);
    const bindings = selected.filter(binding => binding.deliveryTargetId === id);
    if (target.status === "accepted" && bindings.every(binding => binding.registrationToolCallId !== undefined)) continue;
    if (target.status !== "open" || !target.ownerStepIds.includes(step.id) || members.length !== target.expectedCount
        || members.some(instance => !bindings.some(binding => binding.targetId === instance.targetId))
        || target.artifactBindings?.length !== bindings.length) return;
  }
  if (semantics.roles.some(item => item.role === "candidate" ? !paths.has(item.path)
      : item.role !== "unknown" && paths.has(item.path))
      || semantics.issues.some(item => item.applicability === "current" && paths.has(item.path))) return;

  const pending = selected.filter(binding => binding.registrationToolCallId === undefined);
  // A new producer receipt can complete a collection from earlier turns.
  // Inspection and unrelated source edits cannot retry a rejected collection.
  if (!pending.some(binding => fresh.some(item => item.toolCallId === binding.observedByToolCallId))) return;
  for (const binding of pending) {
    const { path, targetId, deliveryTargetId, versionId, sha256, bytes, observedByToolCallId: callId } = binding;
    if (!step.executionBinding.targetIds.includes(deliveryTargetId)
        || !grant.artifactTargetIds?.includes(targetId)
        || !state.targets[deliveryTargetId]?.artifactBindings?.some(item => item.stepId === step.id
          && item.targetId === targetId && item.path === path && item.versionId === versionId
          && item.sha256 === sha256 && item.bytes === bytes && item.declarationId === binding.declarationId)) return;
    const object = history.objects.find(item => item.path === path);
    if (bytes <= 0 || !/^[a-f0-9]{64}$/.test(sha256) || object?.presence !== "present"
        || object.currentVersionId !== versionId
        || object.checks.some(check => check.binding === "current" && check.status === "failed")) return;
    const producer = evidence.find(item => item.toolCallId === callId);
    const output = producer?.toolReceipt?.output;
    if (output?.error || output?.content && output.content.completeness !== "complete"
        || output?.continuation && output.continuation.state !== "ready") return;
    if (!producer?.resultRef || producer.isError || !successfulToolCommit(producer.toolReceipt, callId,
        producer.invokedToolName ?? producer.toolName, producer.resultRef.resultId)) return;
    const operation = history.operations.find(item => item.source.toolCallId === callId);
    if (!operation || operation.status !== "succeeded" || operation.source.toolName !== producer.toolName
        || operation.source.toolName === "bind_delivery_target") return;
    const observed = history.observations.some(item => item.source.toolCallId === callId && item.path === path
      && (item.deliveryTargetId === targetId || item.deliveryTargetId === deliveryTargetId)
      && (item.deliveryBindingStatus === undefined || item.deliveryBindingStatus === "explicit")
      && item.sha256 === sha256 && item.bytes === bytes && object.versions.find(version => version.id === versionId)?.observationIds.includes(item.id));
    if (!observed) return;
    if (operation.formalOutputSets?.length) {
      const sets = operation.formalOutputSets.filter(set => set.includes(path));
      if (sets.length !== 1 || sets[0]!.some(member => !selected.some(other => other.path === member
          && other.deliveryTargetId === deliveryTargetId && other.observedByToolCallId === callId))) return;
    }
  }
  // Current alternatives were checked through semantics.roles above. Old
  // observations of superseded versions do not invalidate the selected version.
  return pending;
}
