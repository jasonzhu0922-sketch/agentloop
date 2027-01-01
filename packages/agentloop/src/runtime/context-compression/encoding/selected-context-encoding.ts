import { projectEvidenceContext } from "./evidence-context-projection.ts";
import { shareStageContextValues, type StageContextCopy } from "./stage-context-sharing.ts";

const instruction = "agentloop.assessmentEvidenceReference/v1.ref is a JSON Pointer to the exact value in this same JSON object. Resolve it locally without a Tool call. The reference shares encoding only; source identities, scopes, versions and authority remain distinct. It is not a durable Result address or evidenceRefs value.";

/** A phase producer calls this on its already selected typed input. No history
 * release, relevance inference, authority change or hidden model-maintenance
 * request. Keep the original representation unless the complete new encoding,
 * including its explanation, is smaller. Older consumers still receive full
 * content with the same local-reference protocol already used by Assessment. */
export function encodeSelectedContext(input: Readonly<Record<string, unknown>>, primaryKeys: readonly string[] = [], copies: readonly StageContextCopy[] = []) {
  const original = JSON.stringify(input);
  const originalCharacters = original.length;
  if (Object.hasOwn(input, "contextEncoding") || original.includes("agentloop.assessmentEvidenceReference/v1")) return { view: input, applied: false, originalCharacters, encodedCharacters: originalCharacters };
  const shared = shareStageContextValues(input, copies);
  const projected = projectEvidenceContext(shared.view, { primaryKeys: [...new Set([
    ...(Object.hasOwn(input, "contextOrganization") ? ["contextOrganization"] : []), ...primaryKeys, ...shared.primaryRoots,
  ])] });
  const view = { ...projected.view, contextEncoding: { instruction } };
  const encodedCharacters = JSON.stringify(view).length;
  return projected.diagnostics.sharedReferences + shared.references > 0 && encodedCharacters < originalCharacters
    && verifySharedValues(projected.view, original)
    ? { view, applied: true, originalCharacters, encodedCharacters }
    : { view: input, applied: false, originalCharacters, encodedCharacters: originalCharacters };
}

/** Check against the actual serialized source. Resolve a single hop only,
 * then undo the canonical Result/stream encoding at its typed locations. */
export function verifySharedValues(view: Record<string,unknown>, original: string) {
  try {
    const root = JSON.parse(JSON.stringify(view));
    let remaining = original.length;
    function expand(value:any, depth:number):any {
      if (depth > 128) throw Error("Depth limit");
      if (!value || typeof value !== "object") return value;
      if (value.schema === "agentloop.assessmentEvidenceReference/v1") {
        const ref = value.ref;
        if (typeof ref !== "string" || ref.length > 2048 || !ref.startsWith("#/") || /~(?![01])/u.test(ref)) throw Error("Invalid anchor");
        let target = root;
        for (const token of ref.slice(2).split("/")) {
          const key = token.replaceAll("~1","/").replaceAll("~0","~");
          if (!target || typeof target !== "object" || !Object.hasOwn(target,key)) throw Error("Missing anchor");
          target = target[key];
        }
        const text = JSON.stringify(target);
        if (text.includes("agentloop.assessmentEvidenceReference/v1") || (remaining -= text.length) < 0) throw Error("Unbounded reference");
        return JSON.parse(text);
      }
      if (Array.isArray(value)) return value.map(child => expand(child,depth+1));
      return Object.fromEntries(Object.entries(value).map(([name,child])=>[name,expand(child,depth+1)]));
    }
    const actual = expand(root,0);
    const expected = JSON.parse(original);
    for (const [group,key] of [["evidence","toolCalls"],["decisionWorkingSet","currentEvidence"]]) {
      const calls = actual[group]?.[key];
      if (!Array.isArray(calls)) continue;
      for (const [i,call] of calls.entries()) {
        if (!call?.resultEncoding || expected[group]?.[key]?.[i]?.resultEncoding) continue;
        for (const [name,info] of Object.entries(call.resultEncoding.streams ?? {}) as [string, {prefix:string; suffix:string}][]) {
          call.result[name] = info.prefix + JSON.stringify(call.result[name]) + info.suffix;
        }
        call.result = JSON.stringify(call.result);
        delete call.resultEncoding;
      }
    }
    // The producer may reorder top-level primary keys only.
    return Object.keys(expected).length === Object.keys(actual).length
      && Object.keys(expected).every(key => Object.hasOwn(actual,key) && JSON.stringify(expected[key]) === JSON.stringify(actual[key]));
  } catch { return false; }
}
