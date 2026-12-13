import type { HumanLoopRequest } from "./human-loop.ts";
import type { RuntimeHumanLoopAnswer } from "./user-authority.ts";
import type { UploadedSourceSummary } from "./contracts.ts";

/** Shadow projection only. This is neither a grant nor a new source of truth.
 * No semantic equivalence of questions or inference from arbitrary text. */
export function observeDecisionInputs(input: {
  readonly runId: string;
  readonly requests: readonly HumanLoopRequest[];
  readonly answers: readonly RuntimeHumanLoopAnswer[];
  /** Stage assembly input only; this does not prove inclusion in the encoded request. */
  readonly stageSources: readonly Pick<UploadedSourceSummary, "id" | "sha256" | "status">[];
  readonly currentSources: readonly Pick<UploadedSourceSummary, "id" | "sha256" | "status">[];
}) {
  const current = new Map(input.currentSources.map(source => [source.id, source]));
  const catalog = new Map(input.stageSources.map(source => [source.id, source]));
  const answersByRequest = new Map<string, RuntimeHumanLoopAnswer[]>();
  for (const answer of input.answers) {
    const answers = answersByRequest.get(answer.requestId) ?? [];
    answers.push(answer);
    answersByRequest.set(answer.requestId, answers);
  }
  const requests = input.requests.filter(request => request.runId === input.runId).map(request => {
    // Only the owner's formal transition closes this request. A new file,
    // another answer or a newer timestamp cannot close it.
    const candidates = (answersByRequest.get(request.id) ?? []).filter(answer => answer.requestRevision === request.revision - 1
      && answer.planId === request.planId && answer.stepId === request.stepId);
    const answer = request.status === "answered" && candidates.length === 1 ? candidates[0] : undefined;
    // Observe optional owner metadata without requiring the host to expose
    // the newest input-control enum. This does not enable that control.
    const fields: readonly { id: string; valueType: string; required: boolean; minFiles?: number; maxFiles?: number }[] =
      request.responseSchema.type === "form" ? request.responseSchema.fields : [];
    const values = answer?.value !== null && typeof answer?.value === "object" && !Array.isArray(answer.value)
      ? answer.value as Record<string, unknown> : undefined;
    const files = fields.filter(field => field.valueType === "source_files").map(field => {
      const value = values?.[field.id];
      const sourceIds = Array.isArray(value) && value.every(id => typeof id === "string" && id.length > 0)
        && new Set(value).size === value.length && value.length >= (field.minFiles ?? (field.required ? 1 : 0))
        && (field.maxFiles === undefined || value.length <= field.maxFiles) ? value as string[] : undefined;
      return {
        fieldId: field.id,
        binding: answer === undefined || sourceIds === undefined ? "unknown" as const : "accepted" as const,
        sources: (sourceIds ?? []).map(sourceId => {
          const stageSource = catalog.get(sourceId), source = current.get(sourceId);
          return {
            sourceId,
            // A catalog cannot prove a grant, reader, retention or a read.
            availability: source === undefined || stageSource === undefined ? "unknown" as const
              : source.sha256 !== stageSource.sha256 ? "version_mismatch" as const
              : source.status === "ready" && stageSource.status === "ready" ? "ready_metadata" as const : "not_ready" as const,
            contentProvision: "not_observed" as const,
            recovery: "unknown" as const,
          };
        }),
      };
    });
    return {
      requestId: request.id, revision: request.revision,
      scope: { runId: request.runId, ...(request.planId === undefined ? {} : { planId: request.planId }),
        ...(request.stepId === undefined ? {} : { stepId: request.stepId }) },
      status: request.status,
      answerEvidence: answer === undefined ? "unknown" as const : "accepted" as const,
      legacyFileFields: fields.filter(field => field.valueType === "file_ref").length,
      files,
    };
  });
  const files = requests.flatMap(request => request.files), sources = files.flatMap(field => field.sources);
  // Persist counts only: no names, questions, values, source IDs or bodies.
  return {
    schema: "agentloop.decisionInputObservation/v1" as const,
    mode: "shadow" as const,
    boundary: "prepared" as const,
    readBoundary: "independent_owner_reads" as const,
    // Separate assembly inputs from actual presentation, receipt and grants.
    // Field-correction requests and older adapters may present less than the catalog.
    presentation: "unknown" as const,
    transport: "not_observed" as const,
    authorization: "not_observed" as const,
    counts: {
      requests: requests.length,
      openRequests: requests.filter(request => request.status === "open").length,
      answeredRequests: requests.filter(request => request.status === "answered").length,
      answersWithEvidence: requests.filter(request => request.answerEvidence === "accepted").length,
      answersUnknown: requests.filter(request => request.status === "answered" && request.answerEvidence === "unknown").length,
      fileFields: files.length,
      acceptedFileFields: files.filter(field => field.binding === "accepted").length,
      unknownFileFields: files.filter(field => field.binding === "unknown").length,
      legacyFileFields: requests.reduce((total, request) => total + request.legacyFileFields, 0),
      // Count binding edges; equal bytes and repeated IDs across requests do
      // not merge the underlying request/field/source relationships.
      sourceBindings: sources.length,
      readyMetadata: sources.filter(source => source.availability === "ready_metadata").length,
      notReady: sources.filter(source => source.availability === "not_ready").length,
      versionMismatch: sources.filter(source => source.availability === "version_mismatch").length,
      availabilityUnknown: sources.filter(source => source.availability === "unknown").length,
      contentNotObserved: sources.length,
      recoveryUnknown: sources.length,
      stageCatalogSources: input.stageSources.length,
      currentSources: input.currentSources.length,
    },
  };
}
