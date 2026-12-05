import { createHash } from "node:crypto";

const sha = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
const BLOCK = 1024;
const LIMIT = 256 * 1024;
interface Fingerprint { bytes: number; digest: string; blocks: readonly string[]; sampledBytes: number }
interface HistoryFingerprint { count: number; hashes: readonly string[] }
function fingerprint(text: string): Fingerprint {
  const bytes = Buffer.from(text);
  const sample = bytes.subarray(0, LIMIT);
  const blocks: string[] = [];
  for (let offset = 0; offset < sample.length; offset += BLOCK) blocks.push(sha(sample.subarray(offset, offset + BLOCK)));
  return { bytes: bytes.length, digest: sha(bytes), blocks, sampledBytes: sample.length };
}

/** Adapter-owned, bounded hashes only. No raw prompts or public scope identifiers. */
export class PromptCacheDiagnostics {
  private readonly entries = new Map<string, { at: number; parts: Record<string, Fingerprint>; history?: HistoryFingerprint }>();
  observe(scope: string, wire: Record<string, unknown>, protocol: string, layout?: string): Readonly<Record<string, unknown>> {
    const now = Date.now();
    for (const [key, entry] of this.entries) if (now - entry.at > 10 * 60 * 1000) this.entries.delete(key);
    const previous = this.entries.get(scope);
    const historyLayout = layout === "history-prefix-v1";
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
    this.entries.set(scope, { at: now, parts, history: historyPrint });
    return { comparisonScope: "same_adapter_run_phase_protocol_layout", unit: "bytes_lower_bound",
      comparisonAvailable: previous !== undefined, sampleLimitBytes: LIMIT, blockBytes: BLOCK,
      components: comparisons, changedComponents: previous === undefined ? [] : Object.keys(parts).filter(key => parts[key].digest !== previous.parts[key]?.digest),
      jsonReadEvidence: nativeJsonReadEvidence(items),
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
