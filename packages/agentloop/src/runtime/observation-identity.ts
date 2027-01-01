import { createHash } from "node:crypto";
import type { ToolExecutionContext } from "../tools/tool-registry.ts";
import { markActionFailedBeforeEffect } from "./action-effect.ts";

/** Select from the saved Result. JSON inside a string needs explicit decoding.
 * JSON values are kept as lexical text, including unsafe integers and NULL. */
export interface ObservationSelector {
  readonly pointer: string;
  readonly encoding?: "json-string";
  readonly select?: string;
}
export interface ObservationSelection extends ObservationSelector {
  readonly role: "value" | "scope" | "completeness" | "status" | "caveats" | "freshness";
}
export interface ObservationDependency {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly selection?: ObservationSelector;
  /** Capture fence detects in-flight replacement, even when bytes are restored.
   * It is audit only and never part of content/request equivalence. */
  readonly captureFence?: string;
}
export interface ObservationInputReference {
  readonly path: string;
  readonly selection?: ObservationSelector;
}
export interface ObservationRequest {
  readonly capability: string;
  readonly recipeVersion: string;
  readonly implementationVersion: string;
  readonly arguments: unknown;
  readonly dependencies: readonly ObservationDependency[];
  /** Adapter owns current source identity, authorization and output restrictions. */
  readonly sourceScope: unknown;
  readonly publication?: unknown;
}
export interface ToolObservationAdapter<T = unknown> {
  /** Called at the effect boundary and checked again on completion. No model key. */
  capture(context: ToolExecutionContext, input: T): Promise<ObservationRequest>;
  readonly selections: readonly ObservationSelection[] | ((input: T, result: unknown) => readonly ObservationSelection[]);
  readonly acquisition?: {
    readonly kind: ObservationSelector;
    readonly origin: ObservationSelector;
    readonly collectedAt?: ObservationSelector;
  };
}
export interface RuntimeObservation {
  readonly schema: "agentloop.observationIdentity/v2";
  readonly integrity: "verified" | "unknown";
  readonly reason?: string;
  readonly requestKey?: string;
  readonly signature?: string;
  readonly request?: ObservationRequest;
  readonly selections?: readonly (ObservationSelection & { readonly sha256: string; readonly characters: number })[];
  readonly acquisition?: { readonly kind: "fresh" | "reuse" | "unknown"; readonly origin?: string; readonly collectedAt?: string };
  readonly publication?: { readonly signature: string; readonly target: unknown };
}

/** Producer semantics, not a governance switch. Every invocation is governed;
 * missing semantics remain unknown rather than activating another algorithm. */
export interface SkillObservationRecipe {
  readonly schema: "agentloop.observationRecipe/v1";
  readonly capability: string;
  readonly source: { readonly id: string; readonly version: string };
  readonly semanticInputs: readonly string[];
  readonly dependencyInputs: readonly string[];
  readonly publicationInputs: readonly string[];
  readonly selections: readonly ObservationSelection[];
  readonly acquisition?: ToolObservationAdapter["acquisition"];
  /** Generic JSON selection; normalization and business meaning stay in the producer. */
  readonly argumentSelections?: readonly { readonly input: string; readonly selectors: readonly ObservationSelector[] }[];
  readonly dependencySelections?: readonly { readonly input: string; readonly selectors: readonly ObservationSelector[] }[];
}

export function observationHash(value: unknown): string {
  return sha256(JSON.stringify(value, (_key, entry) => entry && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b, "en"))) : entry) ?? "undefined");
}
export function verifiedObservation(value: unknown): RuntimeObservation | undefined {
  try {
    const item = record(value);
    if (item?.schema !== "agentloop.observationIdentity/v2" || item.integrity !== "verified"
      || !hex(item.requestKey) || !hex(item.signature) || !Array.isArray(item.selections) || !record(item.request)
      || !Array.isArray(item.request.dependencies) || typeof item.request.capability !== "string"
      || typeof item.request.recipeVersion !== "string" || typeof item.request.implementationVersion !== "string"
      || item.request.sourceScope === undefined) return undefined;
    if (item.selections.some(entry => !record(entry) || !hex(entry.sha256) || !Number.isSafeInteger(entry.characters) || entry.characters < 0
      || !roles.includes(String(entry.role)) || !validSelector(entry))) return undefined;
    assertSelections(item.selections);
    if (item.requestKey !== observationRequestKey(item.request as unknown as ObservationRequest)) return undefined;
    const observation = value as RuntimeObservation;
    if (item.signature !== scopedSignature(observation.request!, observation.selections!, observation.acquisition)) return undefined;
    return value as RuntimeObservation;
  } catch { return undefined; }
}
export function parseRuntimeObservation(value: unknown): RuntimeObservation | undefined {
  const item = record(value);
  return verifiedObservation(value) ?? (item?.schema === "agentloop.observationIdentity/v2" && item.integrity === "unknown"
    && typeof item.reason === "string" ? value as RuntimeObservation : undefined);
}
export function successfulObservation(input: {
  readonly runtimeObservation?: RuntimeObservation;
  readonly isError?: boolean;
  readonly invocationStatus?: string;
  readonly operationStatus?: string;
}): RuntimeObservation | undefined {
  return !input.isError && input.invocationStatus === "completed" && input.operationStatus === "succeeded"
    ? verifiedObservation(input.runtimeObservation) : undefined;
}

export function unknownObservation(reason = "producer_semantics_unavailable"): RuntimeObservation {
  return { schema: "agentloop.observationIdentity/v2", integrity: "unknown", reason };
}

/** The sole semantic fact representation. Unknown invocations remain exact
 * audit records, but cannot become observed facts by hashing their envelope. */
export function observationFact(input: Parameters<typeof successfulObservation>[0]): Record<string, unknown> | undefined {
  const observation = successfulObservation(input);
  return observation ? { schema: "agentloop.observationFact/v1", signature: observation.signature } : undefined;
}

export function observationBasis(input: readonly Parameters<typeof successfulObservation>[0][]): string {
  const facts = input.flatMap(item => { const fact = observationFact(item); return fact ? [fact] : []; });
  return observationHash([...new Set(facts.map(fact => JSON.stringify(fact)))].sort());
}

/** Invoked only by the registered Tool wrapper, before the Result is committed.
 * It never skips an invocation or grants access, freshness or replay permission. */
export async function executeWithObservation<T>(input: {
  readonly adapter?: ToolObservationAdapter<T>;
  readonly context: ToolExecutionContext;
  readonly input: T;
  readonly execute: (context: ToolExecutionContext) => Promise<unknown>;
}): Promise<unknown> {
  const adapter = input.adapter;
  let before: ObservationRequest | undefined;
  if (adapter) {
    try {
      before = await adapter.capture(input.context, input.input);
      input.context.beforeObservation?.({ ...before, sourceScope: { declared: before.sourceScope,
        actorUserId: input.context.grant.actorUserId, runId: input.context.grant.runId } });
    }
    catch (error) { throw markActionFailedBeforeEffect(error); }
  }
  let context = input.context;
  const admission = context.readAdmission;
  if (before && adapter && admission?.fits && admission.commit) {
    const encodeReceipt = (content: string) => {
      const value = JSON.parse(content);
      const selections = typeof adapter.selections === "function" ? adapter.selections(input.input, value) : adapter.selections;
      const request: ObservationRequest = { ...before!, sourceScope: { declared: before!.sourceScope,
        actorUserId: context.grant.actorUserId, runId: context.grant.runId } };
      return JSON.stringify({ ...value, runtimeObservation: createRuntimeObservation(request, value, selections, adapter.acquisition) });
    };
    context = { ...context, readAdmission: { ...admission,
      fits: content => admission.fits!(encodeReceipt(content)),
      commit: content => admission.commit!(encodeReceipt(content)) } };
  }
  const raw = await input.execute(context);
  const body = record(raw);
  if (!body) return raw;
  // A returned envelope cannot declare its own trusted identity.
  const { runtimeObservation: _untrusted, ...result } = body;
  // Opaque producer payloads remain unchanged. Runtime attaches the universal
  // unknown classification to the commit/evidence metadata, not business data.
  if (!adapter || !before) return raw;
  const unknown = (reason: string) => ({ ...result, runtimeObservation: unknownObservation(reason) });
  try {
    const after = await adapter.capture(input.context, input.input);
    if (observationHash(before) !== observationHash(after)) return unknown("input_or_scope_changed_during_execution");
    if (result.timedOut === true || result.cancelled === true || result.truncated === true
      || "exitCode" in result && result.exitCode !== 0) return unknown("operation_not_complete");
    const selectionRecipe = typeof adapter.selections === "function" ? adapter.selections(input.input, result) : adapter.selections;
    const request: ObservationRequest = { ...before, sourceScope: { declared: before.sourceScope,
      actorUserId: input.context.grant.actorUserId, runId: input.context.grant.runId } };
    return { ...result, runtimeObservation: createRuntimeObservation(request, result, selectionRecipe, adapter.acquisition) };

  } catch {
    // Preserve the operation and audit even if identity cannot be proved. Do
    // not throw an error that might cause an already executed effect to replay.
    return unknown("observation_selection_or_input_verification_failed");
  }
}

export function createRuntimeObservation(request: ObservationRequest, result: unknown,
  selectionRecipe: readonly ObservationSelection[], acquisitionRecipe?: ToolObservationAdapter["acquisition"]): RuntimeObservation {
  assertSelections(selectionRecipe);
  const serialized = observationSource(result);
  const selections = selectionRecipe.map(selection => {
    const text = selectObservationText(serialized, selection);
    if (text === undefined) throw new Error("missing_selection");
    return { ...selection, sha256: sha256(text), characters: text.length };
  });
  let acquisition: NonNullable<RuntimeObservation["acquisition"]> = { kind: "unknown" };
  if (acquisitionRecipe) {
    const scalar = (selector: ObservationSelector) => {
      const selected = selectObservationText(serialized, selector);
      const value = selected === undefined ? undefined : JSON.parse(selected);
      if (typeof value !== "string" || !value.length) throw new Error("invalid_acquisition");
      return value;
    };
    const kind = scalar(acquisitionRecipe.kind);
    if (!["fresh", "reuse", "unknown"].includes(kind)) throw new Error("invalid_acquisition_kind");
    acquisition = { kind: kind as typeof acquisition.kind, origin: scalar(acquisitionRecipe.origin),
      ...(acquisitionRecipe.collectedAt ? { collectedAt: scalar(acquisitionRecipe.collectedAt) } : {}) };
  }
  const requestKey = observationRequestKey(request);
  return { schema: "agentloop.observationIdentity/v2", integrity: "verified", requestKey,
    signature: scopedSignature(request, selections, acquisition), request, selections, acquisition,
    ...(request.publication === undefined ? {} : { publication: { signature: observationHash(request.publication), target: request.publication } }) };
}

function requestIdentity(request: ObservationRequest) {
  const { publication: _, ...identity } = request;
  return { ...identity, dependencies: request.dependencies.map(({ captureFence: _fence, ...dependency }) => dependency) };
}

/** Same trusted source/authorization/version and semantic input, independent of
 * invocation handles, publication targets and capture fences. */
export function observationRequestKey(request: ObservationRequest): string {
  return observationHash(requestIdentity(request));
}

/** Invocation identity includes the submitted arguments. Once the producer
 * attests to a collection, its source, version and actual selections own
 * equivalence. A producer without a collection recipe still owns its declared
 * deterministic input/dependency identity (e.g. a versioned file window). */
function scopedSignature(request: ObservationRequest, selections: NonNullable<RuntimeObservation["selections"]>,
  acquisition: RuntimeObservation["acquisition"]) {
  if (!acquisition || acquisition.kind === "unknown") {
    if (acquisition?.origin !== undefined) throw new Error("unverified_acquisition");
    return observationHash([observationRequestKey(request), selections]);
  }
  if (!["fresh", "reuse"].includes(acquisition.kind) || typeof acquisition.origin !== "string" || !acquisition.origin.trim()
    || acquisition.collectedAt !== undefined && (typeof acquisition.collectedAt !== "string" || !acquisition.collectedAt.trim()))
    throw new Error("invalid_acquisition");
  const { arguments: _, ...source } = requestIdentity(request);
  // Without a selected actual scope the arguments may be the only
  // distinction between windows of the same collection.
  const scope = selections.some(entry => entry.role === "scope") ? source : requestIdentity(request);
  return observationHash([scope, acquisition.origin, acquisition.collectedAt, selections]);
}

/** A status transition alone is not newly acquired content. The complete
 * observation still participates in facts/assessment; only progress ignores it. */
export function observationProgressIdentity(input: Parameters<typeof successfulObservation>[0]): string | undefined {
  const observation = successfulObservation(input);
  const selections = observation?.selections?.filter(selection => selection.role !== 'status');
  return observation && selections?.length ? scopedSignature(observation.request!, selections, observation.acquisition) : undefined;
}

/** Shared execution/compaction/assessment/recovery view of selected Result
 * values. Missing or partial view is explicit, independently of source status. */
export function projectObservationResult(value: unknown, maximumCharacters = 12_000): Record<string, unknown> | undefined {
  const body = record(value);
  const identity = verifiedObservation(body?.runtimeObservation);
  if (!body || !identity) return undefined;
  const serialized = observationSource(body);
  let remaining = maximumCharacters;
  const ordered = [...identity.selections!].sort((a, b) => Number(a.role === "value") - Number(b.role === "value"));
  const values = ordered.map(selection => {
    const text = selectObservationText(serialized, selection);
    if (text === undefined || sha256(text) !== selection.sha256) throw new Error("Saved observation selection no longer matches");
    const returnedCharacters = Math.min(text.length, Math.max(0, remaining));
    remaining -= returnedCharacters;
    return { ...selection, encoding: "json_lexical_text", sourceSelection: selection,
      text: text.slice(0, returnedCharacters), characterOffset: 0, returnedCharacters,
      complete: returnedCharacters === text.length,
      ...(returnedCharacters < text.length ? { nextCharacterOffset: returnedCharacters } : {}) };
  });
  return { schema: "agentloop.observationView/v1", resultRef: body.resultRef, runtimeObservation: identity,
    values, viewComplete: values.every(item => item.complete),
    sourceSemantics: { scope: identity.request!.sourceScope,
      completeness: identity.selections!.some(selection => selection.role === "completeness") ? "selected" : "unspecified",
      status: identity.selections!.some(selection => selection.role === "status") ? "selected" : "unspecified",
      caveats: identity.selections!.some(selection => selection.role === "caveats") ? "selected" : "unspecified" },
    exitCode: body.exitCode, timedOut: body.timedOut, cancelled: body.cancelled, truncated: body.truncated,
    outputArtifacts: body.outputArtifacts, deliveryBinding: body.deliveryBinding,
    readProtocol: Object.fromEntries(["schema", "path", "sha256", "revisionId", "nextRead", "nextOffset", "nextCharacterOffset", "contentLocation"]
      .filter(key => body[key] !== undefined).map(key => [key, body[key]])),
    instruction: "Values are exact lexical JSON text selected from this Result. Decode only the explicit sourceSelection.encoding=json-string before applying sourceSelection.select; a JSON Pointer cannot cross a string. View completeness describes only the presented selection, never source completeness. Complete values are usable here without rereading. Partial values are a reading gap: use this resultRef with sourceSelection.pointer, explicit string decoding and character windows; do not rerun effects. Publication and acquisition lineage are audit, not extra independent proof." };
}

export const MAX_OBSERVATION_SELECTIONS = 32;
const roles = ["value", "scope", "completeness", "status", "caveats", "freshness"];
function observationSource(value: unknown): string {
  const body = record(value);
  if (!body) return JSON.stringify(value);
  const { runtimeObservation: _identity, resultRef: _publication, ...source } = body;
  return JSON.stringify(source);
}
export function assertSelections(selections: readonly ObservationSelection[]): void {
  if (!Array.isArray(selections) || selections.length < 1 || selections.length > MAX_OBSERVATION_SELECTIONS
    || selections.some(selection => !roles.includes(selection.role) || !validSelector(selection))
    || !selections.some(selection => selection.role === "value")) {
    throw new Error("Observation selections require a value; source scope is captured separately and omitted completeness/caveats remain unspecified");
  }
}
export function validSelector(value: unknown): value is ObservationSelector {
  const item = record(value);
  return !!item && pointer(item.pointer) && (item.encoding === undefined || item.encoding === "json-string")
    && (item.select === undefined || item.encoding === "json-string" && pointer(item.select));
}

export function selectObservationText(json: string, selector: ObservationSelector): string | undefined {
  let text = selectJsonLexeme(json, selector.pointer);
  if (text === undefined || selector.encoding === undefined) return text;
  const decoded: unknown = JSON.parse(text);
  if (typeof decoded !== "string") return undefined;
  return selectJsonLexeme(decoded, selector.select ?? "");
}

/** A lexical JSON Pointer reader. JSON.parse alone would round large numbers;
 * slicing the validated original text also preserves null, empty arrays and
 * whitespace. Duplicate keys are rejected instead of silently selecting one. */
function selectJsonLexeme(source: string, pointerValue: string): string | undefined {
  if (!pointer(pointerValue)) return undefined;
  JSON.parse(source); // syntax only; values below are never reserialized
  const target = pointerValue === "" ? [] : pointerValue.slice(1).split("/").map(part => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  let index = 0;
  let found: string | undefined;
  const space = () => { while (/\s/u.test(source[index] ?? "") && index < source.length) index++; };
  const stringEnd = () => {
    index++;
    while (index < source.length) {
      if (source[index] === "\\") index += 2;
      else if (source[index++] === '"') return;
    }
  };
  const visit = (path: string[]) => {
    space(); const start = index;
    if (source[index] === "{") {
      index++; space(); const keys = new Set<string>();
      while (source[index] !== "}") {
        space(); const keyStart = index; stringEnd();
        const key = JSON.parse(source.slice(keyStart, index)) as string;
        if (keys.has(key)) throw new Error("Ambiguous duplicate JSON key");
        keys.add(key); space(); index++; visit([...path, key]); space();
        if (source[index] !== ",") break;
        index++;
      }
      index++;
    } else if (source[index] === "[") {
      index++; space(); let ordinal = 0;
      while (source[index] !== "]") {
        visit([...path, String(ordinal++)]); space();
        if (source[index] !== ",") break;
        index++;
      }
      index++;
    } else if (source[index] === '"') stringEnd();
    else { while (index < source.length && !/[\s,\]}]/u.test(source[index])) index++; }
    if (path.length === target.length && path.every((part, n) => part === target[n])) found = source.slice(start, index);
  };
  visit([]);
  return found;
}
function pointer(value: unknown): value is string { return typeof value === "string" && (value === "" || value.startsWith("/")) && !/~(?:[^01]|$)/u.test(value); }
function record(value: unknown): Record<string, any> | undefined { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined; }
function sha256(text: string): string { return createHash("sha256").update(text).digest("hex"); }
function hex(value: unknown): boolean { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
