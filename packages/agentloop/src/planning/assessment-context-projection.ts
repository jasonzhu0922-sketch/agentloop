import { projectEvidenceContext } from "../runtime/evidence-context-projection.ts";
export { EVIDENCE_CONTEXT_ENCODING_INSTRUCTION as ASSESSMENT_CONTEXT_ENCODING_INSTRUCTION } from "../runtime/evidence-context-projection.ts";

/** Keep literal canonicalIntent as the registered citable source. Its exact
 * nested copy uses the existing same-block encoding, not a new intent model.
 * The full canonical state, evidence identities and assessment rules survive. */
export function projectAssessmentContext(input: Readonly<Record<string, unknown>>) {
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
      return { ...result, diagnostics: { ...result.diagnostics,
        sourceCharacters: JSON.stringify(input).length, sharedReferences: result.diagnostics.sharedReferences + 1 } };
    }
  }
  return projectEvidenceContext(input);
}
