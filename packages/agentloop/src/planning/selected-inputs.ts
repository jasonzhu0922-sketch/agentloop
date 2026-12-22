import { createHash } from "node:crypto";
import type { TaskSpec, TurnInput, ConversationSourceBinding, SelectedFileInput, RuntimeStepExecutionBinding, PlanStep, PlanProposal, RoundResultCard } from "./contracts.ts";
import { selectedTurnResults } from "../runtime/runtime-result.ts";

type Selection = { readonly inputs: readonly TurnInput[] } | undefined;

export function selectedUploadIds(turn: Selection) {
  return turn?.inputs.flatMap(item => item.kind === "upload" ? [item.id] : []);
}

export function selectedOperations(turn: Selection) {
  return turn?.inputs.flatMap(item => item.kind === "upload"
    ? item.scopes?.map(scope => ({ sourceId: item.id, ...scope })) ?? [] : []) ?? [];
}

export function directoryBinding(turn: Selection): ConversationSourceBinding {
  const visibleDirectoryIds = turn?.inputs.flatMap(item => item.kind === "visible_directory" ? [item.id] : []) ?? [];
  return { mode: visibleDirectoryIds.length ? "primary_data" : "none", visibleDirectoryIds };
}

// Stable across sibling insertion, removal and reordering. A different version is a different input.
function fileId(file: SelectedFileInput) {
  const identity = [file.kind, file.kind === "prior_artifact" ? file.runId : null, file.path,
    file.sha256 ?? (file.kind === "prior_artifact" ? file.directoryVersion : null)];
  return "original_" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export function selectedFiles(turn: Selection) {
  return turn?.inputs.flatMap(file => file.kind === "prior_artifact" || file.kind === "workspace_file"
    ? [{ id: fileId(file), file }] : []) ?? [];
}

export function hasSelectedFile(turn: Selection) {
  return !!selectedFiles(turn).length;
}

export function stepInputs(turn: Selection, binding: RuntimeStepExecutionBinding) {
  return turn?.inputs.filter(item => {
    switch (item.kind) {
      case "result": return binding.inputResultRefs?.some(ref => ref.resultId === item.result.resultId);
      case "upload": return binding.requiredUploadedSourceIds?.includes(item.id);
      case "visible_directory": return binding.requiredVisibleDirectoryIds?.includes(item.id);
      default: return binding.fileInputIds?.includes(fileId(item));
    }
  }) ?? [];
}

/** Selected inputs already have a semantic owner. With exactly one consumer,
 * Runtime projects those decisions once; discoverable observations are excluded. */
export function bindSingleConsumerInputs(proposal: PlanProposal, turn: Selection, prior?: RoundResultCard): PlanProposal {
  const leaves = proposal.steps.filter(step => (step.kind ?? "leaf") === "leaf");
  if (leaves.length !== 1) return proposal;
  const leaf = leaves[0]!;
  const selected = selectedTurnResults(turn);
  const inherited = prior?.resultRefs.length === 1 && prior.decision.openTargetIds.some(id => leaf.targetIds?.includes(id))
    ? prior.resultRefs : [];
  const refs = [...new Map([...selected, ...inherited].map(ref => [ref.resultId, ref])).values()];
  const uploads = selectedUploadIds(turn) ?? [];
  const directories = directoryBinding(turn).visibleDirectoryIds;
  const assigned = { ...leaf,
    ...(!leaf.inputResultRefs?.length && refs.length && { inputResultRefs: refs }),
    ...((uploads.length || directories.length) && { sourceConstraint: { ...leaf.sourceConstraint,
      ...(!leaf.sourceConstraint?.requiredUploadedSourceIds?.length && uploads.length && { requiredUploadedSourceIds: uploads }),
      ...(!leaf.sourceConstraint?.requiredVisibleDirectoryIds?.length && directories.length && { requiredVisibleDirectoryIds: directories }),
    } }),
  };
  return { ...proposal, steps: proposal.steps.map(step => step === leaf ? assigned : step) };
}

/** The same set is visible to the host, method selector, compiler and admission. */
export function planningSelection(task: TaskSpec): TaskSpec {
  const turn = task.canonicalState.intent.turnResolution;
  if (!turn) return task;
  const uploads = new Set(selectedUploadIds(turn));
  const directories = new Set(directoryBinding(turn).visibleDirectoryIds);
  return { ...task, sources: task.sources?.filter(source => uploads.has(source.id)),
    visibleDirectories: task.visibleDirectories?.filter(dir => directories.has(dir.id)) };
}

/** Quotes support a decision. Reordering or requoting an unchanged use is not a revision. */
export function inputUseKeys(inputs: readonly TurnInput[]) {
  return inputs.map(item => {
    const targets = item.kind !== "result" ? [...item.editTargets ?? []].sort() : [];
    switch (item.kind) {
      case "result": return JSON.stringify([item.kind, item.result.resultId, item.payloadSha256]);
      case "upload": return JSON.stringify([item.kind, item.id, item.sha256, targets,
        item.scopes?.map(op => op.kind).sort() ?? []]);
      case "visible_directory": return JSON.stringify([item.kind, item.id, targets]);
      default: return JSON.stringify([fileId(item), targets]);
    }
  }).sort();
}

export function affectedInputConsumers(steps: readonly PlanStep[], before: Selection, after: Selection,
  affected = new Set<string>()) {
  for (const step of steps) {
    if (step.retiredAt !== undefined) continue;
    const uses = (turn: Selection) => inputUseKeys(stepInputs(turn, step.executionBinding));
    if (JSON.stringify(uses(before)) !== JSON.stringify(uses(after))) affected.add(step.id);
  }
  for (let size = -1; size !== affected.size;) {
    size = affected.size;
    for (const step of steps) if (step.retiredAt === undefined && step.dependencies.some(id => affected.has(id)))
      affected.add(step.id);
  }
  return affected;
}

export function planningInputFacts(task: TaskSpec) {
  const turn = task.canonicalState.intent.turnResolution;
  const files = selectedFiles(turn).map(({ id, file }) => {
    const card = file.kind === "prior_artifact" && !file.directoryVersion
      ? task.conversationWorkingSet?.reusableArtifacts.find(row => row.reusable && row.path === file.path &&
          row.runId === file.runId && row.sha256 === file.sha256) : undefined;
    return { id, ...file, ...(card && { bytes: card.bytes, role: card.deliveryRole, type: card.mimeType }),
      access: "Runtime verifies the selected version and prepares it for the consuming leaf." };
  });
  const selected = new Set(selectedTurnResults(turn).map(item => item.resultId));
  const results = [...(task.conversationWorkingSet?.resultCards ?? []).filter(item => selected.has(item.result.resultId)),
    ...task.availableResults ?? []];
  const cards = new Map(results.map(card => [JSON.stringify([card.result.resultId, card.payloadSha256]), card]));
  return {
    ...(files.length && { selectedFiles: files }),
    sourceUses: turn?.inputs.filter(item => (item.kind === "upload" || item.kind === "visible_directory")
      && (item.editTargets || item.kind === "upload" && item.scopes?.length)),
    ...(cards.size && { observations: [...cards.values()].map(({ result, producer, kind, goal, summary, summaryTruncated, temporalContext, payloadSha256 }) => ({
      producer, kind, goal,
      resultId: result.resultId, selected: selected.has(result.resultId), version: payloadSha256,
      summary, summaryTruncated, temporalContext })) }),
  };
}
