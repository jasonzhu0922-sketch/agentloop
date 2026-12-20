import type { ConversationWorkingSet } from "../planning/contracts.ts";
import { planDiagnostic } from "../planning/plan-diagnostics.ts";
import { conversationGoalRunIds } from "./conversation-history-discovery.ts";

/** Aliases exist only for the current authorized projection. No default by chronology. */
export function historyChoices(workset: ConversationWorkingSet | undefined) {
  const goals = new Map(conversationGoalRunIds(workset).map((id, i) => ["goal_candidate_" + (i + 1), id]));
  const results = new Map((workset?.resultCards ?? []).map((card, i) => ["result_candidate_" + (i + 1), card]));
  const paths = [...new Set([
    ...(workset?.reusableArtifacts ?? []).filter(file => file.reusable).map(file => file.path),
    ...(workset?.artifactDirectories ?? []).map(item => item.path),
  ])];
  return { goals, results, paths };
}

export function historySchema({ goals, results, paths }: ReturnType<typeof historyChoices>) {
  const result = { type: "object", additionalProperties: false, required: ["resultCandidateId"],
    properties: { resultCandidateId: { type: "string", enum: [...results.keys()],
      description: "Use the published Result supplying the content, even if a later attempt failed." } } };
  const objects: object[] = [];
  if (goals.size && paths.length) objects.push({
    type: "object", additionalProperties: false, required: ["path"],
    properties: { path: { type: "string", enum: paths, description: "Use an existing file or its registered folder." } },
  });
  if (goals.size && results.size) objects.push(result);
  if (goals.size && results.size > 1) objects.push({ type: "array", minItems: 2, maxItems: results.size,
    uniqueItems: true, items: result, description: "Select distinct published inputs together for comparison or synthesis." });
  return {
    // A prior relation must identify its goal directly or through the selected objects.
    constraint: goals.size > 1 ? { anyOf: [
      { required: ["relation"], properties: { relation: { enum: ["new_goal"] } } },
      { required: ["targetGoalCandidateId"] },
      ...(objects.length ? [{ required: ["inputMode"], properties: { inputMode: { type: ["object", "array"] } } }] : []),
    ] } : {},
    properties: {
      inputMode: { description: "Select existing content to reuse. Runtime binds the objects and their producers.", oneOf: [
        ...objects,
        { type: "string", enum: ["none"], description: "No prior work product needed, including uploads alone." },
        { type: "string", enum: ["refresh_sources"], description: "Acquire a new observation from the underlying sources." },
      ] },
      ...(goals.size > 1 ? { targetGoalCandidateId: { type: "string", enum: [...goals.keys()],
        description: "Select the prior goal when no object identifies it or when continuing a different goal. Uploads alone do not identify a goal." } } : {}),
    },
  };
}

export function isHistoryDiagnostic(diagnostic: { code: string }) {
  return diagnostic.code === "HISTORY_SELECTION" || diagnostic.code === "UNAVAILABLE_GOAL_SELECTOR";
}
function historyDiagnostic(path: "inputMode" | "targetGoalCandidateId", value: unknown, expected: string) {
  return { ...planDiagnostic(path, value, expected), code: "HISTORY_SELECTION" };
}

/** A path can identify different versions. A selected goal may disambiguate, never guess. */
function historyArtifact(workset: ConversationWorkingSet | undefined, path: string | undefined, goal: string | undefined) {
  const files = (workset?.reusableArtifacts ?? []).filter(file => file.reusable && (path ? file.path === path : file.runId === goal))
    .map(({ runId, path }) => ({ runId, path }));
  const folders = (workset?.artifactDirectories ?? []).filter(item => path && item.path === path)
    .map(({ runId, path, directoryVersion }) => ({ runId, path, directoryVersion }));
  const candidates = [...files, ...folders];
  const matches = candidates.length === 1 ? candidates : candidates.filter(item => item.runId === goal);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Only semantic choices cross this boundary. All returned identities come from the same catalog. */
export function bindHistory(workset: ConversationWorkingSet | undefined, relation: unknown,
  goalId: unknown, input: unknown, implicitEdit: boolean) {
  const { goals, results, paths } = historyChoices(workset);
  const id = typeof goalId === "string" ? goalId.trim() : undefined;
  const prior = relation !== "new_goal";
  const goal = id !== undefined ? goals.get(id) : prior && goals.size === 1 ? [...goals.values()][0] : undefined;
  const invalidGoal = goalId !== undefined && !goals.has(id ?? "");
  const single = (value: unknown, key: string) => {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1) return;
    const field = (value as Record<string, unknown>)[key];
    return typeof field === "string" && field.length ? field : undefined;
  };
  const path = single(input, "path");
  const multiple = Array.isArray(input);
  const items = multiple ? input : [input];
  const cards = items.flatMap(item => {
    const card = results.get(single(item, "resultCandidateId") ?? "");
    return card ? [card] : [];
  });
  const explicitObject = input !== undefined && input !== "none" && input !== "refresh_sources";
  const invalidInput = explicitObject && !path &&
    (!goals.size || cards.length !== items.length || multiple && cards.length < 2 ||
      new Set(cards.map(card => card.result.resultId)).size !== cards.length);
  const artifact = path || (input === undefined && implicitEdit && goal && prior)
    ? historyArtifact(workset, path, goal) : undefined;
  const producers = new Set(cards.map(card => card.producer.runId));
  const targetRunId = goal ?? artifact?.runId ?? (!invalidInput && producers.size === 1 ? cards[0].producer.runId : undefined);
  const missingGoal = prior && !targetRunId && !multiple;
  const diagnostics: ReturnType<typeof historyDiagnostic>[] = [];
  if (invalidInput || path && !artifact || missingGoal && input !== "refresh_sources" && (paths.length || results.size)) {
    const expected = path ? "inputMode.path must select one unambiguous Runtime-issued reusable prior artifact path."
      : invalidInput ? "Choose one inputMode from the current schema using only issued objects."
      : "Select the Result(s) or file supplying the content. For goal-only work, select the prior goal instead.";
    diagnostics.push(historyDiagnostic("inputMode", input, expected));
  }
  if (goals.size > 1 && (missingGoal || invalidGoal)) {
    diagnostics.push(historyDiagnostic("targetGoalCandidateId", goalId,
      "Select a goal only for goal-only work, refresh, disambiguation or a goal different from the input producer."));
  } else if (invalidGoal && (!prior || goals.size === 1)) {
    diagnostics.push({ ...historyDiagnostic("targetGoalCandidateId", goalId, "Remove the unavailable goal selector."),
      code: "UNAVAILABLE_GOAL_SELECTOR" });
  }
  return { targetRunId, targetArtifact: artifact, diagnostics, invalidGoal, invalidInput: invalidInput || !!path && !artifact,
    targetResult: !invalidInput && !multiple ? cards[0]?.result : undefined,
    comparisonResults: !invalidInput && multiple ? cards.map(card => card.result) : undefined };
}
