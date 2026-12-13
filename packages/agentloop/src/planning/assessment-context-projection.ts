import { projectEvidenceContext } from "../runtime/evidence-context-projection.ts";
import { projectCommandResult } from "../runtime/command-result-projection.ts";
import { parseRuntimeResultRef } from "../runtime/runtime-result.ts";
export { EVIDENCE_CONTEXT_ENCODING_INSTRUCTION as ASSESSMENT_CONTEXT_ENCODING_INSTRUCTION } from "../runtime/evidence-context-projection.ts";

/** Keep literal canonicalIntent as the registered citable source. Its exact
 * nested copy uses the existing same-block encoding, not a new intent model.
 * The full canonical state, evidence identities and assessment rules survive. */
export function projectAssessmentContext(input: Readonly<Record<string, unknown>>, options: { readonly commandResultReader?: boolean } = {}) {
  const originalCharacters = JSON.stringify(input).length;
  let commandViews = 0;
  // The assessor has the same durable Result reader as execution. Carry
  // bounded command views rather than re-expanding every stdout in a fresh
  // phase. The authoritative evidence and Result remain unchanged. Without
  // that reader, preserve the complete legacy input.
  if (options.commandResultReader) {
    const projectCalls = (value: unknown) => Array.isArray(value) ? value.map(call => {
      if (!call || typeof call !== "object" || typeof call.result !== "string") return call;
      try {
        const value = JSON.parse(call.result);
        const ref = parseRuntimeResultRef(call.resultRef);
        const result = projectCommandResult(ref && value && typeof value === "object"
          ? { ...value, resultRef: ref } : value);
        if (!result) return call;
        commandViews++;
        return { ...call, result: JSON.stringify(result) };
      } catch { return call; }
    }) : value;
    const evidence = input.evidence as Record<string, unknown> | undefined;
    const workingSet = input.decisionWorkingSet as Record<string, unknown> | undefined;
    input = { ...input,
      ...(evidence ? { evidence: { ...evidence, toolCalls: projectCalls(evidence.toolCalls) } } : {}),
      ...(workingSet ? { decisionWorkingSet: { ...workingSet, currentEvidence: projectCalls(workingSet.currentEvidence) } } : {}),
    };
  }
  const finish = (result: ReturnType<typeof projectEvidenceContext>) => commandViews === 0 ? result : {
    ...result, diagnostics: { ...result.diagnostics, sourceCharacters: originalCharacters,
      commandViews, commandViewPolicy: "durable_result_reader;partial_streams_remain_readable" },
  };
  const state = input.canonicalRunState;
  const ref = { schema: "agentloop.assessmentEvidenceReference/v1", ref: "#/canonicalIntent" };
  const keys = Object.keys(input);
  if (input.canonicalIntent !== null && typeof input.canonicalIntent === "object" && !Array.isArray(input.canonicalIntent)
    && keys.indexOf("canonicalIntent") < keys.indexOf("canonicalRunState")
    && state !== null && typeof state === "object" && !Array.isArray(state)
    && Object.hasOwn(state, "intent")) {
    const record = state as Record<string, unknown>;
    const serialized = JSON.stringify(input.canonicalIntent);
    if (serialized === JSON.stringify(record.intent) && serialized.length > JSON.stringify(ref).length) {
      const result = projectEvidenceContext({ ...input, canonicalRunState: { ...record, intent: ref } });
      return finish({ ...result, diagnostics: { ...result.diagnostics,
        sourceCharacters: JSON.stringify(input).length, sharedReferences: result.diagnostics.sharedReferences + 1 } });
    }
  }
  return finish(projectEvidenceContext(input));
}
