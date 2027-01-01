import { isHistoryPromptLayout } from "./prompt-layout.ts";
import { createHash } from "node:crypto";
import type { RuntimePromptSections } from "./contracts.ts";

const sha = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
const BLOCK = 1024;
const LIMIT = 256 * 1024;
interface Fingerprint { bytes: number; digest: string; blocks: readonly string[]; sampledBytes: number }
interface HistoryFingerprint { count: number; hashes: readonly string[] }
const TOOL_LIMIT = 256;
const RUNTIME_SECTION_LIMIT = 32;
interface ToolFingerprint { nameSha256: string; definitionSha256: string; schemaSha256: string }
interface ToolCatalogFingerprint {
  count: number; setSha256: string; definitionsSha256: string;
  entries: readonly ToolFingerprint[]; comparable: boolean;
}
function toolCatalogFingerprint(value: unknown): ToolCatalogFingerprint {
  const tools = Array.isArray(value) ? value : [];
  const entries = tools.map(tool => {
    const name = tool?.type === "function" ? tool.function?.name ?? tool.name : tool?.name;
    return { name: typeof name === "string" ? name : undefined, definitionSha256: sha(JSON.stringify(tool)),
      schemaSha256: sha(JSON.stringify(tool?.function?.parameters ?? tool?.parameters ?? tool?.inputSchema ?? null)) };
  });
  const comparable = entries.every(entry => entry.name !== undefined)
    && new Set(entries.map(entry => entry.name)).size === entries.length;
  const fingerprintEntry = (entry: typeof entries[number]) => ({ nameSha256: sha(entry.name ?? ""),
    definitionSha256: entry.definitionSha256, schemaSha256: entry.schemaSha256 });
  // Preserve wire order for append verification. Only membership/definition
  // digests are canonicalized; neither representation is a permission source.
  const canonical = [...entries].sort((a, b) => (a.name ?? "") < (b.name ?? "") ? -1 : (a.name ?? "") > (b.name ?? "") ? 1
    : a.definitionSha256.localeCompare(b.definitionSha256)).map(fingerprintEntry);
  return { count: tools.length, setSha256: sha(JSON.stringify(canonical.map(entry => entry.nameSha256))),
    definitionsSha256: sha(JSON.stringify(canonical)), entries: entries.slice(0, TOOL_LIMIT).map(fingerprintEntry), comparable };
}
function compareToolCatalog(next: ToolCatalogFingerprint, old: ToolCatalogFingerprint | undefined, orderedUnchanged: boolean) {
  const complete = next.count <= TOOL_LIMIT && (old?.count ?? 0) <= TOOL_LIMIT && next.comparable && (old?.comparable ?? true);
  const previous = new Map(old?.entries.map(entry => [entry.nameSha256, entry.definitionSha256]));
  const current = new Map(next.entries.map(entry => [entry.nameSha256, entry.definitionSha256]));
  const added = next.entries.filter(entry => !previous.has(entry.nameSha256)).map(entry => entry.nameSha256);
  const removed = old?.entries.filter(entry => !current.has(entry.nameSha256)).map(entry => entry.nameSha256) ?? [];
  const changed = next.entries.filter(entry => previous.has(entry.nameSha256)
    && previous.get(entry.nameSha256) !== entry.definitionSha256).map(entry => entry.nameSha256);
  const schemas = new Map(old?.entries.map(entry => [entry.nameSha256, entry.schemaSha256]));
  const schemaChanged = next.entries.filter(entry => schemas.has(entry.nameSha256)
    && schemas.get(entry.nameSha256) !== entry.schemaSha256).map(entry => entry.nameSha256);
  return { count: next.count, setSha256: next.setSha256, definitionsSha256: next.definitionsSha256,
    entries: next.entries, entryOrder: "provider_wire", entryLimit: TOOL_LIMIT, entriesTruncated: next.count > TOOL_LIMIT,
    comparison: old === undefined ? "initial" : !next.comparable || !old.comparable ? "unknown"
      : next.definitionsSha256 === old.definitionsSha256 ? orderedUnchanged ? "unchanged" : "order_only"
        : next.setSha256 === old.setSha256 ? "definitions_changed" : "membership_changed",
    ...(old === undefined || !complete ? {} : { added, removed, changed, schemaChanged }),
    detailComparisonComplete: complete,
    semantics: "hashed_tool_names_and_entire_wire_definitions;not_authorization_or_provider_cache_proof" };
}
function fingerprint(text: string): Fingerprint {
  const bytes = Buffer.from(text);
  const sample = bytes.subarray(0, LIMIT);
  const blocks: string[] = [];
  for (let offset = 0; offset < sample.length; offset += BLOCK) blocks.push(sha(sample.subarray(offset, offset + BLOCK)));
  return { bytes: bytes.length, digest: sha(bytes), blocks, sampledBytes: sample.length };
}

/** Adapter-owned, bounded hashes only. No raw prompts or public scope identifiers. */
export class PromptCacheDiagnostics {
  private readonly entries = new Map<string, { at: number; parts: Record<string, Fingerprint>; runtimeHashes?: string[]; history?: HistoryFingerprint; tools: ToolCatalogFingerprint }>();
  /** Read-only, typed Runtime section continuity. A hint, never a cache receipt. */
  matchingSections(scope: string, runtime?: RuntimePromptSections) {
    const entry = this.entries.get(scope);
    if (!entry?.runtimeHashes || !runtime || Date.now() - entry.at > 10 * 60 * 1000) return;
    let i = 0;
    while (i < entry.runtimeHashes.length && i < runtime.sections.length
      && sha(JSON.stringify(runtime.sections[i])) === entry.runtimeHashes[i]) i++;
    return i;
  }

  observe(scope: string, wire: Record<string, unknown>, protocol: string, layout?: string,
    sections?: { system?: RuntimePromptSections; runtime?: RuntimePromptSections }): Readonly<Record<string, unknown>> {
    const started = performance.now();
    const now = Date.now();
    for (const [key, entry] of this.entries) if (now - entry.at > 10 * 60 * 1000) this.entries.delete(key);
    const previous = this.entries.get(scope);
    const historyLayout = isHistoryPromptLayout(layout);
    const items = (protocol === "responses" ? wire.input ?? [] : wire.messages ?? []) as Record<string, unknown>[];
    const history = historyLayout ? items.slice(protocol === "responses" ? 0 : 1, -1) : undefined;
    const historyPrint: HistoryFingerprint | undefined = history === undefined ? undefined : {
      count: history.length, hashes: history.slice(0, 4096).map(item => sha(JSON.stringify(item))),
    };
    let commonItems = 0;
    if (historyPrint && previous?.history) {
      while (commonItems < Math.min(historyPrint.hashes.length, previous.history.hashes.length)
        && historyPrint.hashes[commonItems] === previous.history.hashes[commonItems]) commonItems++;
    }
    const typedParts: Record<string, string> = {};
    if (sections?.system || sections?.runtime) {
      for (const [owner, source] of [["system", sections.system], ["runtime", sections.runtime]] as const) {
        const groups = new Map<string, unknown[]>();
        for (const section of source?.sections ?? []) {
          const group = section.key === "runtime.skills.body" ? "skillBody"
            : `${owner}${section.stability === "stable" ? "Stable" : "Dynamic"}`;
          if (layout === "history-prefix-v2" && section.historyPrefixV2 !== undefined) {
            for (const [key, content] of [[`${owner}Work`, section.historyPrefixV2.stableContent], [group, section.historyPrefixV2.dynamicContent]]) {
              const values = groups.get(key) ?? [];
              values.push([section.key, content]); groups.set(key, values);
            }
          } else {
            const values = groups.get(group) ?? [];
            values.push([section.key, section.content]); groups.set(group, values);
          }
        }
        for (const [group, values] of groups) typedParts[group] = JSON.stringify(values);
      }
    }
    const parts = Object.fromEntries(Object.entries({
      tools: JSON.stringify(wire.tools ?? []),
      instructions: protocol === "responses" ? String(wire.instructions ?? "") : JSON.stringify(historyLayout
        ? items.slice(0, 1) : items.filter(message => message.role === "system" || message.role === "developer")),
      history: JSON.stringify(history ?? (protocol === "responses" ? wire.input ?? [] : items.filter(message => message.role !== "system" && message.role !== "developer"))),
      ...(historyLayout ? {
        runtimeState: JSON.stringify(items.at(-1)),
        // Preserve final SDK item order. This is a component-level diagnostic,
        // never a claim about a provider's internal tools/token ordering.
        orderedPrefix: JSON.stringify(protocol === "responses"
          ? { instructions: wire.instructions ?? "", input: items.slice(0, -1) }
          : { messages: items.slice(0, -1) }),
      } : {}),
      ...typedParts,
    }).map(([key, content]) => [key, fingerprint(content)]));
    const comparisons = Object.fromEntries(Object.entries(parts).map(([key, next]) => {
      const old = previous?.parts[key];
      let lowerBound = 0;
      if (old) {
        for (let index = 0; index < Math.min(old.blocks.length, next.blocks.length); index++) {
          if (old.blocks[index] !== next.blocks[index]) break;
          lowerBound += Math.min(BLOCK, old.sampledBytes - index * BLOCK, next.sampledBytes - index * BLOCK);
        }
      }
      return [key, { bytes: next.bytes, sha256: next.digest, ...(old === undefined ? {} : {
        unchanged: old.digest === next.digest, commonPrefixBytesLowerBound: lowerBound,
        sampleLimitReached: Math.min(old.bytes, next.bytes) > LIMIT && lowerBound === LIMIT,
      }) }];
    }));
    this.entries.delete(scope);
    if (this.entries.size >= 64) this.entries.delete(this.entries.keys().next().value!);
    const tools = toolCatalogFingerprint(wire.tools ?? []);
    const toolCatalog = compareToolCatalog(tools, previous?.tools, previous?.parts.tools.digest === parts.tools.digest);
    const runtimeSections = sections?.runtime?.sections;
    this.entries.set(scope, { at: now, parts, history: historyPrint, tools,
      runtimeHashes: runtimeSections?.slice(0,RUNTIME_SECTION_LIMIT).map(s => sha(JSON.stringify(s))) });
    return { comparisonScope: "same_diagnostics_store_model_run_phase_protocol_layout",
      comparisonBoundary: "sdk_encoded_before_http_dispatch;not_provider_received_or_cache_hit", unit: "bytes_lower_bound",
      comparisonAvailable: previous !== undefined, sampleLimitBytes: LIMIT, blockBytes: BLOCK,
      components: comparisons, changedComponents: previous === undefined ? [] : Object.keys(parts).filter(key => parts[key].digest !== previous.parts[key]?.digest),
      removedComponents: previous === undefined ? [] : Object.keys(previous.parts).filter(key => !(key in parts)),
      jsonReadEvidence: nativeJsonReadEvidence(items),
      toolCatalog,
      typedSectionCoverage: sections?.system || sections?.runtime
        ? "typed_assembly_groups;wire_integrity_reported_separately_by_contextPresentation"
        : "unknown",
      ...(runtimeSections === undefined ? {} : { runtimeSectionSizes: {
        accounting: "typed_section_content_bytes_before_wire_wrapping;not_provider_tokens",
        count: runtimeSections.length, omitted: Math.max(0, runtimeSections.length - RUNTIME_SECTION_LIMIT),
        sections: runtimeSections.slice(0, RUNTIME_SECTION_LIMIT).map(section => ({
          keySha256: sha(section.key), stability: section.stability,
          bytes: Buffer.byteLength(layout === "history-prefix-v2" ? section.historyPrefixV2?.dynamicContent ?? section.content : section.content),
          ...(layout === "history-prefix-v2" && section.historyPrefixV2 !== undefined
            ? { admittedWorkBytes: Buffer.byteLength(section.historyPrefixV2.stableContent) } : {}),
        })),
      } }),
      diagnosticDurationMs: performance.now() - started,
      ...(historyPrint === undefined ? {} : { historyContinuity: {
        itemCount: historyPrint.count, commonPrefixItems: commonItems, sampleLimitItems: 4096,
        change: previous?.history === undefined ? "initial"
          : commonItems < Math.min(historyPrint.count, previous.history.count, 4096) || historyPrint.count < previous.history.count ? "rebuild"
            : previous.history.count > 4096 ? "sampled_prefix_only"
              : historyPrint.count === previous.history.count ? "unchanged" : "append",
        semantics: "provider_wire_items;rebuilds_may_be_required_by_current_history_projection_or_continuation",
      } }),
      semantics: "component_comparisons_do_not_establish_provider_token_order_or_cache_hits" };
  }
}

/** Only explicit native read receipts in the final SDK body. A durable result,
 * a working-set reference and actual model comprehension are separate facts.
 * Bounds/hashes permit comparison without logging paths, values or prompts. */
function nativeJsonReadEvidence(items: readonly Record<string, any>[]) {
  const receipts: Record<string, unknown>[] = [];
  let totalReceipts = 0;
  for (const item of items) {
    if (item.role !== "tool" && item.type !== "function_call_output") continue;
    const content = item.role === "tool" ? item.content : item.output;
    if (typeof content !== "string") continue;
    let value: Record<string, any>;
    try { value = JSON.parse(content); } catch { continue; }
    if (!["agentloop.jsonRead/v1", "agentloop.contextJsonRead/v1"].includes(value?.schema) || !Array.isArray(value.queries)) continue;
    totalReceipts++;
    if (receipts.length === 16) continue;
    receipts.push({ receiptSha256: sha(content), sourceSha256: /^[a-f0-9]{64}$/u.test(value.sha256) ? value.sha256 : undefined,
      queryCount: value.queries.length, queriesTruncated: value.queries.length > 32,
      queries: value.queries.slice(0, 32).map((query: Record<string, any>) => {
        if (!query || typeof query !== "object") return { malformed: true };
        const hasValue = Object.hasOwn(query, "value") || Object.hasOwn(query, "values");
        return { selectorSha256: sha(JSON.stringify({ pointer: query.sourcePointer ?? query.pointer, offset: query.offset, returned: query.returned })),
          found: query.found, sourceComplete: query.sourceComplete ?? query.complete,
          valuesComplete: query.found !== false && hasValue && query.valueOmitted !== true,
          ...(hasValue ? { valueSha256: sha(JSON.stringify(Object.hasOwn(query, "value") ? query.value : query.values)) } : {}),
        };
      }) });
  }
  return { scope: "explicit_native_json_receipts_only;not_materialized_evidence_or_model_comprehension", totalReceipts,
    receiptsTruncated: totalReceipts > receipts.length, receipts };
}

/** Use raw field presence; SDKs default unsupported cache reads to zero. */
export function providerCacheUsage(raw: Record<string, any> | undefined) {
  const number = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const details = raw?.input_tokens_details ?? raw?.prompt_tokens_details;
  const read = number(raw?.prompt_cache_hit_tokens) ?? number(details?.cached_tokens);
  const write = number(details?.cache_creation_input_tokens) ?? number(details?.cache_write_tokens);
  const total = number(raw?.input_tokens) ?? number(raw?.prompt_tokens);
  const noCache = number(raw?.prompt_cache_miss_tokens)
    ?? (total !== undefined && (read !== undefined || write !== undefined) && total >= (read ?? 0) + (write ?? 0)
      ? total - (read ?? 0) - (write ?? 0) : undefined);
  return { cacheUsageReporting: read === undefined && write === undefined ? "unreported" as const : "reported" as const,
    ...(read === undefined ? {} : { cacheReadInputTokens: read }),
    ...(write === undefined ? {} : { cacheWriteInputTokens: write }),
    ...(noCache === undefined ? {} : { inputTokensNoCache: noCache }) };
}

const errorDiagnostics = new WeakMap<object, Readonly<Record<string, unknown>>>();
export function attachPromptDiagnostics<T extends object>(error: T, diagnostics: Readonly<Record<string, unknown>>): T {
  errorDiagnostics.set(error, diagnostics);
  return error;
}
export function promptDiagnosticsFromError(error: unknown) {
  return error !== null && typeof error === "object" ? errorDiagnostics.get(error) : undefined;
}
