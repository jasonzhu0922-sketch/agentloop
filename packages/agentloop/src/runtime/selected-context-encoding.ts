import { projectEvidenceContext } from "./evidence-context-projection.ts";
import { shareStageContextValues, type StageContextCopy } from "./stage-context-sharing.ts";

const instruction = "agentloop.assessmentEvidenceReference/v1.ref is a JSON Pointer to the exact value in this same JSON object. Resolve it locally without a Tool call. The reference shares encoding only; source identities, scopes, versions and authority remain distinct. It is not a durable Result address or evidenceRefs value.";

/** A phase producer calls this on its already selected typed input. No history
 * release, relevance inference, authority change or hidden model-maintenance
 * request. Keep the original representation unless the complete new encoding,
 * including its explanation, is smaller. Older consumers still receive full
 * content with the same local-reference protocol already used by Assessment. */
export function encodeSelectedContext(input: Readonly<Record<string, unknown>>, primaryKeys: readonly string[] = [], copies: readonly StageContextCopy[] = []) {
  const originalCharacters = JSON.stringify(input).length;
  if (Object.hasOwn(input, "contextEncoding")) return { view: input, applied: false, originalCharacters, encodedCharacters: originalCharacters };
  const shared = shareStageContextValues(input, copies);
  const projected = projectEvidenceContext(shared.view, { primaryKeys: [...new Set([
    ...(Object.hasOwn(input, "contextOrganization") ? ["contextOrganization"] : []), ...primaryKeys, ...shared.primaryRoots,
  ])] });
  const view = { ...projected.view, contextEncoding: { instruction } };
  const encodedCharacters = JSON.stringify(view).length;
  return projected.diagnostics.sharedReferences + shared.references > 0 && encodedCharacters < originalCharacters
    ? { view, applied: true, originalCharacters, encodedCharacters }
    : { view: input, applied: false, originalCharacters, encodedCharacters: originalCharacters };
}
