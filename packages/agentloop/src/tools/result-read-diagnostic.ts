import { isRuntimeResultId } from "../runtime/runtime-result.ts";

export interface ResultReadDiagnostic {
  readonly schema: "agentloop.resultReadDiagnostic/v1";
  readonly namespace?: "runtime_result_envelope";
  readonly resultId?: string;
  readonly version?: string;
  readonly view?: string;
  readonly pointer?: string;
  readonly reason?: string;
  readonly selectedType?: string;
  readonly selectedCharacters?: number;
  readonly maximumCharacters?: number;
  readonly offset?: number;
  readonly selectedItems?: number;
  readonly blockingPointer?: string;
  readonly toolCallId?: string;
  readonly assistantEventSeq?: number;
  readonly childPointers?: readonly string[];
  readonly children?: readonly { pointer: string; selectedType: string; selectedCharacters: number; stringCharacters?: number }[];
  readonly omittedChildPointers?: number;
  readonly sourcePointer?: string;
  readonly resultPointer?: string;
  readonly availablePointers?: readonly string[];
  readonly repair?: string;
  readonly recoverableRead?: boolean;
  readonly suggestedRead?: { name: "read_result"; arguments: Readonly<Record<string, unknown>> };
}
const record = (value: unknown): Record<string, any> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined;
const text = (value: unknown, maximum: number): value is string => typeof value === "string" && value.length <= maximum;
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const pointer = (value: unknown): value is string => text(value, 2000) && value.startsWith("/");
const types = ["array", "object", "string", "null", "boolean", "number", "missing"];

/** Public allowlist, never a spread of AppError.details. Invalid executable
 * identities are omitted, never truncated into another valid call. */
export function boundedResultReadDiagnostic(value: unknown): ResultReadDiagnostic | undefined {
  const input = record(value);
  if (input?.schema !== "agentloop.resultReadDiagnostic/v1") return undefined;
  const out: Record<string, any> = { schema: input.schema };
  if (input.namespace === "runtime_result_envelope") out.namespace = input.namespace;
  if (isRuntimeResultId(input.resultId)) out.resultId = input.resultId;
  if (typeof input.version === "string" && /^[a-f0-9]{64}$/u.test(input.version)) out.version = input.version;
  if (["result", "step_history", "producer_exchange"].includes(input.view)) out.view = input.view;
  for (const key of ["pointer", "blockingPointer", "sourcePointer", "resultPointer"]) if (pointer(input[key])) out[key] = input[key];
  if (["array_item_too_large", "array_window_too_large", "object_too_large", "pointer_missing", "source_unavailable"].includes(input.reason)) out.reason = input.reason;
  if (types.includes(input.selectedType)) out.selectedType = input.selectedType;
  for (const key of ["selectedCharacters", "maximumCharacters", "offset", "selectedItems", "omittedChildPointers", "assistantEventSeq"])
    if (integer(input[key])) out[key] = input[key];
  if (text(input.toolCallId, 200)) out.toolCallId = input.toolCallId;
  if (text(input.repair, 1200)) out.repair = input.repair;
  for (const key of ["childPointers", "availablePointers"]) if (Array.isArray(input[key]))
    out[key] = input[key].slice(0, 16).filter((item: unknown) => key === "childPointers" ? pointer(item) : text(item, 4100));
  if (Array.isArray(input.children)) out.children = input.children.slice(0, 16).flatMap((raw: unknown) => {
    const child = record(raw);
    return child && pointer(child.pointer) && types.includes(child.selectedType) && integer(child.selectedCharacters)
      ? [{ pointer: child.pointer, selectedType: child.selectedType, selectedCharacters: child.selectedCharacters,
        ...(integer(child.stringCharacters) ? { stringCharacters: child.stringCharacters } : {}) }] : [];
  });
  const call = record(input.suggestedRead), args = record(call?.arguments);
  if (call?.name === "read_result" && args && isRuntimeResultId(args.resultId)
    && (out.resultId === undefined || out.resultId === args.resultId) && pointer(args.pointer)) {
    const clean: Record<string, unknown> = { resultId: args.resultId, pointer: args.pointer };
    if (["step_history", "producer_exchange"].includes(args.view)) clean.view = args.view;
    if (text(args.toolCallId, 200) && clean.view === "producer_exchange") clean.toolCallId = args.toolCallId;
    for (const [key, min, max] of [["offset", 0, Number.MAX_SAFE_INTEGER], ["limit", 1, 200], ["characterOffset", 0, Number.MAX_SAFE_INTEGER], ["characterLimit", 1, 12000], ["assistantEventSeq", 1, Number.MAX_SAFE_INTEGER]] as const)
      if (integer(args[key]) && args[key] >= min && args[key] <= max) clean[key] = args[key];
    out.suggestedRead = { name: "read_result", arguments: clean };
  }
  out.recoverableRead = input.recoverableRead === true && out.suggestedRead !== undefined;
  // Bound the entire transport as well as individual fields. Keep identity,
  // reason and executable correction before optional structural detail.
  if (JSON.stringify(out).length > 20000) { delete out.availablePointers; delete out.childPointers; delete out.children; }
  return out as unknown as ResultReadDiagnostic;
}

export function resultReadDiagnosticFromContent(content: string): ResultReadDiagnostic | undefined {
  try { return boundedResultReadDiagnostic(JSON.parse(content)?.resultReadDiagnostic); } catch { return undefined; }
}

/** A corrected selection may be partial. It does not close a different
 * source, a different window obligation, or prove full-source coverage. */
export function correctsRead(diagnostic: ResultReadDiagnostic, value: unknown): boolean {
  const result = record(value), source = record(result?.source);
  if (result?.schema !== "agentloop.resultRead/v1" || result.pointerApplied === false
    || !diagnostic.resultId || record(result.sourceResultRef)?.resultId !== diagnostic.resultId) return false;
  if (diagnostic.reason === "source_unavailable") return true;
  if (!diagnostic.version || source?.version !== diagnostic.version || source?.view !== diagnostic.view) return false;
  const pointer = diagnostic.suggestedRead?.arguments.pointer;
  return typeof pointer === "string" && result.pointer === pointer;
}

/** Ineffective array-limit edits retain the same failing original item. Other
 * windows remain distinct; permission and dependency scope is added by caller. */
export function resultReadFailureSelection(diagnostic: ResultReadDiagnostic) {
  return { resultId: diagnostic.resultId, version: diagnostic.version, view: diagnostic.view,
    toolCallId: diagnostic.toolCallId, assistantEventSeq: diagnostic.assistantEventSeq,
    reason: diagnostic.reason, pointer: diagnostic.blockingPointer ?? diagnostic.pointer,
    ...(diagnostic.blockingPointer ? {} : { offset: diagnostic.offset, selectedItems: diagnostic.selectedItems }) };
}
