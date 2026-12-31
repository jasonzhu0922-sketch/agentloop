import type { RuntimeContextSnapshot } from "./contracts.ts";
import { promptContentDigest } from "./prompt-sections.ts";
import { hasProviderProtocolText, withoutPartialProviderMarker } from "./provider-protocol-text.ts";

// Reserved execution/provider framing is not a user deliverable. Keep the
// completion and public-event boundaries in agreement; raw events remain
// available to Runtime recovery and diagnostics.
const INTERNAL_SCHEMA = /"schema"\s*:\s*"agentloop\.(?:runtimeEvidenceRecord|serverEvidence|currentTurnState|planDraft|planDraftCorrection|planningCheckpoint|planningDecisionView|resolverDraft|initialPlanningFailure)\/v\d+"/i;
const INTERNAL_ENVELOPES = ["runtime_evidence_record", "current_turn_state", "plan_revision_decision"];
const INTERNAL_TAG = new RegExp(`<\\/?(?:${[...INTERNAL_ENVELOPES, "work_product_progress"].join("|")})\\b`, "i");

export function isInternalEvidenceMarkupCandidate(value: string): boolean {
  return hasProviderProtocolText(value)
    || INTERNAL_TAG.test(value)
    || INTERNAL_SCHEMA.test(value)
    || /\bSERVER-PROVIDED EVIDENCE\b/i.test(value)
    || /<\/?think\b[^>]*>/i.test(value)
    || /\btoolResultsOverride\b/i.test(value);
}

export const INTERNAL_OUTPUT_WITHHELD = "本次答复包含内部运行信息，已隐藏。";

/** Never turn a contaminated terminal answer into a seemingly valid excerpt. */
export function publicDeliveryText(value: string): string {
  return isInternalEvidenceMarkupCandidate(value) ? INTERNAL_OUTPUT_WITHHELD : value;
}

/** Cumulative stream projection; incomplete reserved markers wait for more text. */
export function publicAssistantContent(content: string): string {
  let result = content;
  const openings = INTERNAL_ENVELOPES.map(tag => `<${tag}`);
  for (const open of openings) {
    const close = `</${open.slice(1)}>`;
    for (;;) {
      const start = result.toLowerCase().indexOf(open);
      if (start < 0) break;
      const end = result.toLowerCase().indexOf(close, start + open.length);
      result = result.slice(0, start) + (end < 0 ? "" : result.slice(end + close.length));
      if (end < 0) break;
    }
  }
  // Untagged Runtime JSON and provider framing are also inadmissible. Do not
  // publish their payload while waiting for the candidate repair turn.
  if (isInternalEvidenceMarkupCandidate(result)) return "";
  result = withoutPartialProviderMarker(result);
  for (const marker of [...openings, "<work_product_progress", "<think", "</think", '"schema"']) {
    for (let length = Math.min(marker.length - 1, result.length); length > 0; length--) {
      if (result.slice(-length).toLowerCase() === marker.slice(0, length).toLowerCase()) {
        result = result.slice(0, -length);
        break;
      }
    }
  }
  // A schema key split over deltas may already be complete, with its value
  // still arriving. Withhold that suffix until it is known to be ordinary JSON.
  return result.replace(/"schema"\s*(?::\s*(?:"(?:agentloop\.)?[^"\n]*)?)?$/i, "");
}

/**
 * Runtime prompt sections are server-owned inputs. Keep their provenance
 * attached to the model invocation and reject a candidate that reproduces a
 * section (including its structured payload), independent of the wrapper's
 * spelling. This is intentionally an exact/near-exact echo check: summaries
 * and conclusions derived from the evidence remain valid user answers.
 */
export type RuntimeContextProvenance = RuntimeContextSnapshot | readonly RuntimeContextSnapshot[] | undefined;
const protectedSourcesCache = new WeakMap<RuntimeContextSnapshot, readonly string[]>();

export function isRuntimeContextEcho(value: string, context: RuntimeContextProvenance): boolean {
  if (!context || !value) return false;
  const normalizedValue = normalizeForEcho(value);
  if (!normalizedValue) return false;
  for (const source of protectedRuntimeSources(context)) {
    const normalizedSource = normalizeForEcho(source);
    if (normalizedSource.length >= 32 && normalizedValue.includes(normalizedSource)) return true;
    for (const json of jsonPayloads(source)) {
      const normalizedJson = normalizeForEcho(json);
      if (normalizedJson.length >= 32 && normalizedValue.includes(normalizedJson)) return true;
    }
  }
  return false;
}

/** Withhold a stream suffix while it could still become an exact context echo. */
export function mayContinueRuntimeContextEcho(content: string, context: RuntimeContextProvenance): boolean {
  if (!context || !content) return false;
  const normalized = normalizeForEcho(content);
  if (isRuntimeContextEcho(content, context)) return true;
  for (const source of protectedRuntimeSources(context)) {
    const candidate = normalizeForEcho(source);
    if (candidate.length < 32) continue;
    const rawCandidate = source.replace(/\s+/gu, " ").trim();
    const rawOutput = content.replace(/\s+/gu, " ").trim();
    // Keep the stream withheld once its text contains the beginning of a
    // protected section. Checking a bounded prefix avoids quadratic scans of
    // long answers and continues holding later chunks after the initial match.
    const rawProbe = rawCandidate.slice(0, Math.min(rawOutput.length, 32));
    const normalizedProbe = candidate.slice(0, Math.min(normalized.length, 32));
    if (rawProbe.length > 0 && rawOutput.includes(rawProbe)) return true;
    if (normalizedProbe.length > 0 && normalized.includes(normalizedProbe)) return true;
  }
  return false;
}

/** Build a rewrite context that retains instructions but omits structured protected bodies. */
export function withoutStructuredRuntimePayloads(context: RuntimeContextSnapshot | undefined): RuntimeContextSnapshot | undefined {
  if (!context) return context;
  const strip = (value: string) => {
    const found = jsonPayloadRanges(value);
    const ranges = found.filter(range => !found.some(parent => parent !== range
      && parent.start <= range.start && parent.end >= range.end)).sort((a, b) => b.start - a.start);
    let result = value;
    for (const range of ranges) result = `${result.slice(0, range.start)}[protected Runtime payload omitted]${result.slice(range.end)}`;
    return result;
  };
  if (context.promptSections === undefined) return { ...context, content: strip(context.content) };
  const sections = context.promptSections.sections.map(section => ({ ...section, content: strip(section.content) }));
  const content = sections.map(section => section.content).join("\n");
  return { ...context, content, promptSections: { ...context.promptSections, sections,
    legacyContentSha256: promptContentDigest(content) } };
}

function protectedRuntimeSources(value: Exclude<RuntimeContextProvenance, undefined>): string[] {
  // Typed prompt sections are authoritative provenance. Compare structured
  // bodies at any size; compare longer plain dynamic blocks exactly so short
  // ordinary phrases do not become false positives. Legacy contexts have no
  // section metadata, so retain their complete server-authored content.
  const contexts = (Array.isArray(value) ? value : [value as RuntimeContextSnapshot]) as readonly RuntimeContextSnapshot[];
  return contexts.flatMap(context => {
    const cached = protectedSourcesCache.get(context);
    if (cached !== undefined) return [...cached];
    const sections: readonly { readonly stability: "stable" | "dynamic"; readonly content: string }[] =
      context.promptSections?.sections.filter(section => Boolean(section.content))
        ?? (context.content ? [{ stability: "dynamic", content: context.content }] : []);
    const sources = sections.flatMap(section => {
      const source = section.content;
      const payloads = jsonPayloads(source);
      return payloads.length > 0 ? [source, ...payloads]
        : section.stability === "dynamic" && source.trim().length >= 128 ? [source] : [];
    });
    protectedSourcesCache.set(context, sources);
    return sources;
  });
}

function normalizeForEcho(value: string): string {
  // Ignore XML framing and insignificant JSON/string whitespace so removing
  // the envelope cannot turn an internal payload into an apparently clean
  // answer. No marker name is used to decide whether the content is protected.
  return value.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ").trim();
}

function jsonPayloads(source: string): string[] {
  return jsonPayloadRanges(source).map(range => source.slice(range.start, range.end));
}

function jsonPayloadRanges(source: string): Array<{ start: number; end: number }> {
  const result: Array<{ start: number; end: number }> = [];
  // Runtime sections can contain JSON embedded in a neutral XML-like block.
  // Scan balanced object/array values while respecting quoted braces.
  const starts: number[] = [];
  let excessDepth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index]!;
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{" || char === "[") {
      if (starts.length < 128) starts.push(index);
      else excessDepth++;
    } else if ((char === "}" || char === "]") && excessDepth > 0) excessDepth--;
    else if ((char === "}" || char === "]") && starts.length > 0) {
      const start = starts.pop()!;
      const candidate = source.slice(start, index + 1);
      try { JSON.parse(candidate); result.push({ start, end: index + 1 }); } catch { /* not a complete JSON payload */ }
    }
  }
  return result;
}
