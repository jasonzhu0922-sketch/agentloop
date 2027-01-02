import { inventory } from "./resolver-delivery-schema.ts";
import { currentUserClauses, inheritedConstraintClauses } from "./resolver-constraints.ts";
import type { TurnInput } from "../planning/contracts.ts";
import type { TurnUploadCatalog } from "./turn-uploads.ts";
import type { ResolverInputChoice } from "./resolver-control.ts";
import { resolveUploadCoverage } from "./source-evidence.ts";
import type { ConversationWorkingSet } from "../planning/contracts.ts";
import { planDiagnostic, planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import { conversationGoalRunIds, hasCompleteResultCatalog } from "./conversation-goals.ts";

/** Aliases exist only for the current authorized projection. No default by chronology. */
export function historyChoices(workset: ConversationWorkingSet | undefined) {
  const goals = new Map(conversationGoalRunIds(workset).map((id, i) => ["goal_candidate_" + (i + 1), id]));
  const results = new Map((workset?.resultCards ?? []).map((card, i) => ["result_candidate_" + (i + 1), card]));
  const files = new Map<string, import("../planning/contracts.ts").ConversationReusableArtifact | import("../planning/contracts.ts").ConversationArtifactDirectory>();
  for (const [i, file] of (workset?.reusableArtifacts ?? []).entries()) {
    if (file.reusable) files.set("artifact_candidate_" + (i + 1), file);
  }
  for (const [i, group] of (workset?.artifactDirectories ?? []).entries()) files.set("directory_candidate_" + (i + 1), group);
  const workspace = new Map((workset?.workspaceSourceCandidates ?? []).flatMap(item =>
    item.fileCandidateId ? [[item.fileCandidateId, item] as const] : []));
  return { goals, results, files, workspace };
}

/** Only a failed, undecided goal can supply original instructions. A gap
 * after it could hide a correction. Never promote a draft, reply or grant. */
export function resumableRequest(workset: ConversationWorkingSet | undefined, runId: string, candidateId: string) {
  const run = workset?.priorRuns?.find(item => item.runId === runId);
  if (!workset || !run?.unresolvedRequest || run.status !== "failed" || !run.input.trim()
    || workset.resolvedIntents?.some(item => item.runId === runId || item.resolution.targetRunId === runId)
    || workset.planCursors.some(item => item.runId === runId)
    || workset.outcomeRelations?.some(item => item.targetRunId === runId)) return;
  const position = run.position;
  if (position === undefined) return;
  const later = new Set(workset.priorRuns?.flatMap(item =>
    item.position && item.position > position && item.position <= workset.runCount ? [item.position] : []));
  if (later.size !== workset.runCount - position) return;
  return { input: run.input, clauses: currentUserClauses([run.input], "r-" + candidateId + "-") };
}

export function bindHistory(workset: ConversationWorkingSet | undefined, relation: unknown,
  goalId: unknown, input: unknown, catalog: TurnUploadCatalog, directories: readonly string[],
  texts: readonly string[], editTargetsForGoal: (targetRunId: string | undefined, requestTexts: readonly string[]) => {
    targets: readonly string[]; fileTargets: readonly { targetId: string; fileIndex: number }[];
  },
  submissionRunIds: Readonly<Record<string, readonly string[]>> = {}) {
  const { goals, results, files, workspace } = historyChoices(workset);
  const diagnostics: ReturnType<typeof planDiagnostic>[] = [];
  const issue = (expected: string, code = "HISTORY_SELECTION") => {
    if (!diagnostics.some(d => d.pointer === "/inputs"))
      diagnostics.push({ ...planDiagnostic("inputs", input, expected), code });
  };
  const ready = catalog.filter(file => file.status === "ready");
  const available = ready.length + results.size + files.size + workspace.size + directories.length;
  const originalAvailable = available > results.size;
  const current = ready.some(file => file.attachedToThisRun);
  const selections = Array.isArray(input) ? input : [];
  if ((!Array.isArray(input) && (available || input !== undefined)) || selections.length > available)
    issue("Select the required inputs by issued ID, or [] when only the goal applies.");
  const seen = new Set<string>(), producers = new Set<string>();
  const inputs: TurnInput[] = [];
  const workspaceIds: (ResolverInputChoice & { editTargets?: readonly string[] })[] = [], originals: ResolverInputChoice[] = [];
  const originalSlots = new Map<string, number>();
  const localIssues: PlanDiagnostic[] = [];
  const coverageChecks: { index: number; slot: number; id: string; scopes: NonNullable<ResolverInputChoice["scopes"]> }[] = [];
  let groundedPrior = false;
  for (const [index, item] of (selections as ResolverInputChoice[]).entries()) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || seen.has(item.id)
        || Object.keys(item).some(key => !["id", "quote", "scopes", "outputIndexes"].includes(key))) {
      issue("Use one distinct issued ID per input."); continue;
    }
    const { id, quote, scopes, outputIndexes } = item;
    seen.add(id);
    const card = results.get(id), file = files.get(id), upload = ready.find(f => f.id === id);
    const folder = directories.includes(id);
    if ([card, file, upload, folder, workspace.has(id)].filter(Boolean).length !== 1) {
      issue("Select a unique authorized input ID from inputCandidates."); continue;
    }
    if (quote !== undefined) {
      const priorProduct = card || file || workspace.has(id);
      if (!(priorProduct && ready.length || upload && !upload.attachedToThisRun && current)) {
        localIssues.push({ ...planDiagnosticAt(["inputs", index, "quote"], quote,
          "Remove the unnecessary reference. The selected ID identifies this material."), code: "UNKNOWN_OUTPUT_FIELD", removable: true });
      } else if (typeof quote !== "string" || !quote.trim() || quote.length > 500 || !texts.some(t => t.includes(quote)))
        localIssues.push({ ...planDiagnosticAt(["inputs", index, "quote"], quote,
          "Quote the current user reference, or remove it when this selection needs no quotation."),
          code: "UNGROUNDED_INPUT_REFERENCE", removable: true });
      else {
        if (card || file || workspace.has(id) || upload && !upload.attachedToThisRun) groundedPrior = true;
      }
    }
    if (scopes !== undefined && (!upload || !Array.isArray(scopes) || scopes.some(scope =>
        !scope || Object.keys(scope).some(key => key !== "kind" && key !== "quote"))))
      issue("Supply only requested whole-content operations on selected uploads.");
    if (outputIndexes !== undefined && (card || !Array.isArray(outputIndexes) || !outputIndexes.length
      || new Set(outputIndexes).size !== outputIndexes.length || outputIndexes.some(i => !Number.isInteger(i) || i < 0 || i >= inventory.maxItems)))
      issue("Select distinct fileRequests positions on originals only; Result text is not a file original.");
    const use = { ...(quote && { quote }) };
    if (card) {
      inputs.push({ kind: "result", result: card.result, ...(card.payloadSha256 && { payloadSha256: card.payloadSha256 }), ...(quote && { quote }) });
      producers.add(card.producer.runId);
      continue;
    }
    originals.push(item);
    if (!workspace.has(id)) originalSlots.set(id, inputs.length);
    if (file) {
      producers.add(file.runId);
      inputs.push({ kind: "prior_artifact", runId: file.runId, path: file.path,
        ...(file.sha256 && { sha256: file.sha256 }), ...use,
        ...("directoryVersion" in file && file.directoryVersion && { directoryVersion: file.directoryVersion }) });
    } else if (workspace.has(id)) workspaceIds.push(item);
    else {
      if (upload) {
        if (Array.isArray(scopes)) coverageChecks.push({ index, slot: inputs.length, id, scopes });
        inputs.push({ kind: "upload", id, ...(upload.sha256 && { sha256: upload.sha256 }), ...use });
      } else inputs.push({ kind: "visible_directory", id, ...use });
    }
  }
  if (inputs.filter(i => i.kind === "visible_directory").length > 12) issue("Select at most twelve authorized directories.");
  const usesProduct = !!(producers.size || workspaceIds.length);
  const uploads = inputs.flatMap(i => i.kind === "upload" ? [i.id] : []);
  if ((current && (usesProduct || uploads.some(id => !ready.some(u => u.id === id && u.attachedToThisRun))) ||
       usesProduct && uploads.length) && !groundedPrior)
    issue("Quote the current user reference on the prior product when combining it with uploads, or on the earlier material overriding current attachments. Select only the requested inputs.", "INPUT_COMBINATION");
  const prior = relation !== "new_goal";
  const targetRunId = !prior ? undefined : typeof goalId === "string" ? goals.get(goalId)
    : goals.size === 1 ? [...goals.values()][0] : producers.size === 1 ? [...producers][0] : undefined;
  if (goalId !== undefined && (!prior || goals.size < 2 || !targetRunId) || prior && !targetRunId && goals.size > 1) {
    const remove = !prior || goals.size < 2;
    diagnostics.push({ ...planDiagnostic("targetGoalCandidateId", goalId,
      remove ? "Remove the unnecessary goal selector." : "Choose the prior goal whose requirements still apply."),
      code: remove ? "UNAVAILABLE_GOAL_SELECTOR" : "HISTORY_SELECTION" });
  }
  const goalCandidate = [...goals].find(([, id]) => id === targetRunId)?.[0];
  const resume = relation === "continue_prior" && targetRunId && goalCandidate
    ? resumableRequest(workset, targetRunId, goalCandidate) : undefined;
  const requestTexts = resume ? [...texts, resume.input] : texts;
  // A historical operation can only apply to the upload originally submitted
  // with that request. Combining or overriding current inputs still needs current evidence.
  for (const { index, slot, id, scopes } of coverageChecks) {
    const errors: PlanDiagnostic[] = [];
    const evidence = targetRunId && submissionRunIds[id]?.includes(targetRunId) ? requestTexts : texts;
    const valid = resolveUploadCoverage(scopes, [id], evidence, errors);
    const source = inputs[slot];
    if (valid && source.kind === "upload") inputs[slot] = { ...source, scopes: valid.map(({ kind, quote }) => ({ kind, quote })) };
    else for (const error of errors) {
      const member = Number(error.pointer.split("/").at(-1));
      localIssues.push({ ...planDiagnosticAt(["inputs", index, "scopes", member], scopes[member], error.expected),
        code: error.code, removable: true });
    }
  }
  const mapping = editTargetsForGoal(targetRunId, requestTexts), edits = mapping.targets;
  if (originals.length > 1) {
    for (const item of originals) if (item.outputIndexes?.some(index => !mapping.fileTargets.some(row => row.fileIndex === index)))
      localIssues.push({ ...planDiagnosticAt(["inputs", selections.indexOf(item), "outputIndexes"], item.outputIndexes,
        "Choose fileRequests positions for the current edits only: " + mapping.fileTargets.map(row => row.fileIndex).join(", ")),
        code: "HISTORY_SELECTION" });
    if (mapping.fileTargets.some(row => !originals.some(item => item.outputIndexes?.includes(row.fileIndex))))
      issue("Assign each edit to its original input(s) using zero-based outputIndexes into taskIntent.fileRequests. For a combined output select the same position on every original; omit on contextual inputs.");
    for (const item of originals) {
      const editTargets = mapping.fileTargets.filter(row => item.outputIndexes?.includes(row.fileIndex)).map(row => row.targetId);
      if (!editTargets.length) continue;
      const slot = originalSlots.get(item.id);
      if (slot !== undefined) {
        const source = inputs[slot]!;
        if (source.kind !== "result") inputs[slot] = { ...source, editTargets };
      } else {
        const source = workspaceIds.find(row => row.id === item.id);
        if (source) source.editTargets = editTargets;
      }
    }
  }
  if (edits.length && !originals.length && originalAvailable) issue("Select the original for the file operation. A reply provides text only.", "FILE_SOURCE_REQUIRED");
  if (originals.length === 1) {
    // The sole selected original determines the mapping. Consume only the
    // formal file targets, ignoring redundant model-proposed IDs or paths.
    if (workspaceIds.length) {
      const { editTargets: _mapping, ...source } = workspaceIds[0]!;
      workspaceIds[0] = { ...source, ...(edits.length && { editTargets: edits }) };
    } else {
      const index = inputs.findIndex(item => item.kind !== "result");
      const boundInput = inputs[index];
      if (boundInput && boundInput.kind !== "result") {
        const { editTargets: _mapping, ...source } = boundInput;
        inputs[index] = { ...source, ...(edits.length && { editTargets: edits }) };
      }
    }
  }
  // An inherited input can be confused with the output produced from it.
  // When none of its operations is grounded, let the owner correct just
  // this role, without reopening siblings or fetching more history.
  if (!diagnostics.some(d => d.pointer === "/inputs")) {
    const priorTurn = targetRunId && workset?.resolvedIntents?.find(x => x.runId === targetRunId)?.resolution;
    const products = targetRunId && ([...results.values()].some(c => c.producer.runId === targetRunId)
      || [...files.values()].some(f => f.runId === targetRunId));
    if (priorTurn && products && !current && !edits.length) {
      for (const [i, item] of (selections as ResolverInputChoice[]).entries()) {
        if (!item.scopes?.length || !priorTurn.inputs.some(source => source.kind === "upload" && source.id === item.id)) continue;
        const prefix = "/inputs/" + i + "/";
        const disputed = localIssues.filter(d => d.pointer.startsWith(prefix));
        if (disputed.length !== item.scopes.length || !disputed.every(d => d.code === "UNGROUNDED_UPLOAD_COVERAGE")) continue;
        diagnostics.push({ ...planDiagnosticAt(["inputs", i], item,
          "These operations are not grounded in the current request. Select the prior product if it supplies the requested content, or the original with only the requested operations."),
          code: "DISPUTED_INPUT_ROLE" });
      }
    }
    diagnostics.push(...localIssues.filter(d => !diagnostics.some(parent => d.pointer.startsWith(parent.pointer + "/"))));
  }
  return { diagnostics, originalAvailable, targetRunId, inputs, workspaceIds, goalCandidate, requestTexts, resumedRequest: resume };
}

export function resolverInputs(workset: ConversationWorkingSet | undefined, uploads: TurnUploadCatalog,
  directories: readonly { id: string; name: string }[]) {
  const { goals, results, files: historyFiles } = historyChoices(workset);
  const goalCandidateIdByRunId = new Map([...goals].map(([id, run]) => [run, id]));
  const inputCandidates: object[] = [
    ...uploads.map(({ attachedToThisRun, ...upload }) => ({
      ...upload, kind: attachedToThisRun ? "current_upload" : "earlier_upload",
    })),
    ...directories.map(({ id, name }) => ({ id, name, kind: "visible_directory" })),
  ];
  for (const [id, file] of historyFiles) {
    const goal = goalCandidateIdByRunId.get(file.runId);
    inputCandidates.push("fileCount" in file
      ? { id, goal, kind: "registered_directory", path: file.path, fileCount: file.fileCount, version: file.directoryVersion }
      : { id, goal, kind: file.deliveryRole === "final" ? "delivered_file" : "process_file",
        ...(file.deliveryRole !== "final" && { registered: file.registered, checkFailed: file.checkFailed, verification: file.verification }),
        targetIds: file.targetIds, name: file.name, path: file.path, type: file.mimeType, bytes: file.bytes, version: file.sha256 });
  }
  for (const [id, card] of results) inputCandidates.push({ id, goal: goalCandidateIdByRunId.get(card.producer.runId),
    kind: card.kind === "run" ? "run_reply" : card.kind === "tool" ? "committed_read" : "step_result", version: card.payloadSha256,
    ...(card.kind !== "run" && { purpose: card.goal }), summary: card.summary, summaryTruncated: card.summaryTruncated });
  for (const { fileCandidateId: id, ...file } of workset?.workspaceSourceCandidates ?? [])
    if (id) inputCandidates.push({ id, kind: "workspace_file", ...file });
  return inputCandidates;
}

/** Same authorized links for initial resolution and in-flight amendments. */
export function priorGoalView(workset: ConversationWorkingSet | undefined, uploads: TurnUploadCatalog,
  submissionRunIds: Readonly<Record<string, readonly string[]>>, directories: readonly { id: string }[], allowResume = false) {
  const { goals, files, results, workspace } = historyChoices(workset);
  const priorGoalCandidates = [...goals].map(([candidateId, runId]) => {
    const priorRun = workset?.priorRuns?.find((item) => item.runId === runId);
    const submitted = uploads.filter(file => submissionRunIds[file.id]?.includes(runId)).map(file => file.id);
    const priorInput = priorRun?.input ?? workset?.planCursors.find(item => item.runId === runId)?.input;
    const cursor = workset?.planCursors.find((item) => item.runId === runId);
    const intent = workset?.resolvedIntents?.find((item) => item.runId === runId)?.resolution;
    const failure = workset?.failedBoundaries.find((item) => item.runId === runId);
    const resume = allowResume && resumableRequest(workset, runId, candidateId);
    return {
      candidateId, position: priorRun?.position,
      outputs: {
        replies: [...results].filter(([, c]) => c.producer.runId === runId && c.kind === "run").map(([id]) => id),
        steps: [...results].filter(([, c]) => c.producer.runId === runId && c.kind === "step").map(([id]) => id),
        delivered: [...files].filter(([, f]) => f.runId === runId && "deliveryRole" in f && f.deliveryRole === "final").map(([id]) => id),
        process: [...files].filter(([, f]) => f.runId === runId && !("fileCount" in f) && f.deliveryRole !== "final").map(([id]) => id),
        directories: [...files].filter(([, f]) => f.runId === runId && "fileCount" in f).map(([id]) => id),
        resultCatalog: workset && hasCompleteResultCatalog(workset, runId) ? "complete" : "partial_or_unknown",
        deliveredCount: workset?.artifactCounts?.[runId],
      },
      ...(priorInput === undefined ? {} : { input: priorInput }),
      ...(resume && { resumeClauses: resume.clauses }),
      ...(submitted.length ? { submittedUploadIds: submitted } : {}),
      goal: resume ? undefined : intent?.effectiveGoal ?? cursor?.goal ?? (
        workset?.activeGoal?.runId === runId ? workset.activeGoal.goal : undefined
      ) ?? priorInput,
      status: priorRun?.status ?? cursor?.status ?? (
        workset?.activeGoal?.runId === runId
          ? workset.activeGoal.status
          : failure === undefined ? undefined : "failed"
      ),
      ...(intent === undefined ? {} : {
        priorIntent: {
          mode: intent.mode,
          selectedInputIds: intent.inputs.flatMap(item => {
            switch (item.kind) {
              case "upload": return uploads.some(u => u.id === item.id && (!item.sha256 || u.sha256 === item.sha256)) ? [item.id] : [];
              case "visible_directory": return directories.some(d => d.id === item.id) ? [item.id] : [];
              case "result": return [...results].flatMap(([id, c]) => c.result.resultId === item.result.resultId &&
                (!item.payloadSha256 || c.payloadSha256 === item.payloadSha256) ? [id] : []);
              case "workspace_file": return [...workspace].flatMap(([id, f]) => f.path === item.path && f.sha256 === item.sha256 ? [id] : []);
              case "prior_artifact": return [...files].flatMap(([id, f]) => f.runId === item.runId && f.path === item.path &&
                f.sha256 === item.sha256 && ("directoryVersion" in f ? f.directoryVersion : undefined) === item.directoryVersion ? [id] : []);
            }
          }),
          requestedFiles: intent.taskIntent?.deliverables.filter(item => item.surface === "workspace_artifact")
            .map(({ purpose, kind, format, expectedArtifactCount }) => ({ kind, format, purpose, expectedArtifactCount })),
          evidenceStrategy: intent.evidenceStrategy,
          inheritedConstraintClauses: inheritedConstraintClauses(candidateId, intent.userConstraints),
          ...(intent.temporalScope === undefined ? {} : { temporalScope: intent.temporalScope }),
          ...(intent.pendingTemporalRequirements === undefined ? {} : { pendingTemporalRequirements: intent.pendingTemporalRequirements }),
          temporalRoles: intent.temporalRoles,
          ...(intent.recurringTime === undefined ? {} : { recurringTime: intent.recurringTime }),
        },
      }),
      ...(failure === undefined ? {} : {
        failedBoundary: {
          code: failure.code,
          message: failure.message,
          reasonCode: failure.reasonCode,
          category: failure.category,
        },
      }),
    };
  });
  // Keep aliases append-only while displaying goals in their actual conversation order.
  return priorGoalCandidates.sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity));
}
