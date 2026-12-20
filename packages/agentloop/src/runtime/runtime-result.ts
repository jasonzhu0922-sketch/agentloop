import { validResultAssessment, type ResultAssessmentDefinition } from "./result-assessment.ts";
import { createHash, randomUUID } from "node:crypto";
import type { ExecutionPlan, PlanStep } from "../planning/contracts.ts";
import type { AgentLoopToolEvidence } from "./contracts.ts";
import { parseEffectiveTemporalContext, type EffectiveTemporalContext } from "./runtime-clock.ts";

export type RuntimeResultKind = "tool" | "step" | "run";

export type RuntimeResultBindingRelation =
  | "dependency"
  | "continue_prior"
  | "refine_prior"
  | "correct_prior"
  | "challenge_prior";

export interface RuntimeResultRef {
  readonly schema: "agentloop.resultRef/v1";
  readonly resultId: string;
}

export const RUNTIME_RESULT_ID_PATTERN = "^rr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const RUNTIME_RESULT_ID_REGEX = new RegExp(RUNTIME_RESULT_ID_PATTERN, "u");

export function isRuntimeResultId(value: unknown): value is string {
  return typeof value === "string" && RUNTIME_RESULT_ID_REGEX.test(value);
}

/** A global declaration that a Plan/Step consumes a Runtime Result. */
export interface RuntimeResultBinding {
  readonly schema: "agentloop.resultBinding/v1";
  readonly result: RuntimeResultRef;
  readonly relation: RuntimeResultBindingRelation;
}

/** The same admitted inputs are used by Context, execution and Result publication. */
export function runtimeResultBindingsForStep(
  plan: Pick<ExecutionPlan, "resultBindings" | "steps">,
  step: Pick<PlanStep, "dependencies"> & Partial<Pick<PlanStep, "executionBinding">>,
): readonly RuntimeResultBinding[] {
  const bindings: RuntimeResultBinding[] = [...(plan.resultBindings ?? []),
    ...(step.executionBinding?.inputResultRefs ?? []).map(result => ({ schema: "agentloop.resultBinding/v1" as const, result, relation: "dependency" as const })),
    ...step.dependencies.flatMap(id => {
    const result = plan.steps.find(candidate => candidate.id === id)?.evidence?.publishedResult;
    return result === undefined ? [] : [{ schema: "agentloop.resultBinding/v1" as const, result: result.ref, relation: "dependency" as const }];
  })];
  const seen = new Set<string>();
  return bindings.filter(binding => {
    const identity = `${binding.relation}:${binding.result.resultId}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

/** Step dependencies and explicitly selected inputs must be observed. Other Plan bindings remain available context. */
export function unreadRuntimeResultRefs(
  bindings: readonly RuntimeResultBinding[],
  evidence: readonly AgentLoopToolEvidence[],
  selectedInputs: readonly RuntimeResultRef[] = [],
): readonly RuntimeResultRef[] {
  const coverage = new Map<string, { total: number; windows: { start: number; end: number }[] }>();
  for (const call of evidence) {
    if (call.isError || call.operationStatus === "failed" || call.invocationStatus === "failed"
      || call.invocationStatus === "rejected" || call.toolName !== "read_result") continue;
    let value: any;
    try { value = JSON.parse(call.result); } catch { continue; }
    if (value?.source?.view !== undefined && value.source.view !== "result" || value?.pointer !== undefined && value.pointerApplied !== false) continue;
    const ref = parseRuntimeResultRef(value?.sourceResultRef);
    const total = value?.source?.characters;
    const start = value?.characterOffset;
    const count = value?.returnedCharacters;
    if (!ref || !Number.isInteger(total) || !Number.isInteger(start) || !Number.isInteger(count)
      || total < 0 || start < 0 || count < 0 || start + count > total) continue;
    const entry: { total: number; windows: { start: number; end: number }[] } = coverage.get(ref.resultId) ?? { total, windows: [] };
    if (entry.total !== total) continue;
    entry.windows.push({ start, end: start + count });
    coverage.set(ref.resultId, entry);
  }
  const consumed = new Set([...coverage].filter(([, entry]) => {
    let end = 0;
    for (const window of entry.windows.sort((a, b) => a.start - b.start)) {
      if (window.start > end) return false;
      end = Math.max(end, window.end);
    }
    return end === entry.total;
  }).map(([id]) => id));
  const required = [...selectedInputs, ...bindings.filter(binding => binding.relation === "dependency").map(binding => binding.result)];
  return [...new Map(required.filter(ref => !consumed.has(ref.resultId)).map(ref => [ref.resultId, ref])).values()];
}

export function parseRuntimeResultBinding(value: unknown): RuntimeResultBinding | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const result = parseRuntimeResultRef(record.result);
  if (
    record.schema !== "agentloop.resultBinding/v1"
    || result === undefined
    || !isRuntimeResultBindingRelation(record.relation)
  ) return undefined;
  return { schema: "agentloop.resultBinding/v1", result, relation: record.relation };
}

/** Merge independently derived inputs without adding the same binding twice.
 * Duplicates within either source remain visible to admission validation. */
export function mergeRuntimeResultBindings(
  first: readonly RuntimeResultBinding[],
  second: readonly RuntimeResultBinding[],
): readonly RuntimeResultBinding[] {
  const identities = new Set(first.flatMap((binding) => {
    const parsed = parseRuntimeResultBinding(binding);
    return parsed === undefined ? [] : [`${parsed.relation}:${parsed.result.resultId}`];
  }));
  const seenSecond = new Set<string>();
  return [...first, ...second.filter((binding) => {
    const parsed = parseRuntimeResultBinding(binding);
    if (parsed === undefined) return true;
    const identity = `${parsed.relation}:${parsed.result.resultId}`;
    const repeatedWithinSecond = seenSecond.has(identity);
    seenSecond.add(identity);
    return repeatedWithinSecond || !identities.has(identity);
  })];
}

export interface RuntimeResultPayload {
  readonly content: string;
  readonly contentFormat: "json" | "text";
  readonly resultSchema?: string;
  readonly characters: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface RuntimeResultRecord {
  /** Captured from the trusted producer; selects content within this immutable Result. */
  readonly assessment?: ResultAssessmentDefinition;
  /** Immutable interpretation at production, never the producer Run's later state. */
  readonly temporalContext?: EffectiveTemporalContext;
  readonly schema: "agentloop.runtimeResult/v1";
  readonly ref: RuntimeResultRef;
  readonly kind: RuntimeResultKind;
  readonly producer: {
    readonly runId: string;
    readonly planId?: string;
    readonly stepId?: string;
    readonly actionId?: string;
    readonly toolCallId?: string;
    readonly toolName?: string;
  };
  readonly inputs: readonly RuntimeResultRef[];
  readonly publication: {
    readonly status: "committed" | "published";
    readonly assessmentRef?: string;
    readonly decision?: "approved" | "caveated";
  };
  readonly payload: RuntimeResultPayload;
  readonly createdAt: number;
}

/** A bounded server view of the same Runtime Result, never a second identity. */
export interface RuntimeResultCard {
  readonly temporalContext?: EffectiveTemporalContext;
  readonly schema: "agentloop.resultCard/v1";
  readonly result: RuntimeResultRef;
  /** Canonical repository payload version, optional for legacy cards. */
  readonly payloadSha256?: string;
  readonly kind: RuntimeResultKind;
  readonly producer: RuntimeResultRecord["producer"];
  readonly summary: string;
  readonly summaryTruncated: boolean;
  readonly characters: number;
  readonly goal: string;
  readonly artifactPaths: readonly string[];
  readonly evidenceRefs: readonly string[];
}

/** Preserve peer inputs without giving the first entry special authority. */
export function selectedTurnResults(turn?: { readonly targetResult?: RuntimeResultRef; readonly comparisonResults?: readonly RuntimeResultRef[] }): readonly RuntimeResultRef[] {
  return turn?.comparisonResults ?? (turn?.targetResult ? [turn.targetResult] : []);
}

/** A failed Run may still supply several published Step Results for a pure continuation. */
export function runtimeResultBindingsForConversationTurn(input: {
  readonly resolution?: {
    readonly relation: RuntimeResultBindingRelation | "new_goal";
    readonly inputMode: string;
    readonly targetRunId?: string;
    readonly targetResult?: RuntimeResultRef;
    readonly comparisonResults?: readonly RuntimeResultRef[];
  };
  readonly resultCards?: readonly RuntimeResultCard[];
}): readonly RuntimeResultBinding[] {
  const resolution = input.resolution;
  if (resolution === undefined || resolution.relation === "new_goal") return [];
  const selected = selectedTurnResults(resolution);
  const relation = resolution.relation;
  if (selected.length) return selected.map(result => ({ schema: "agentloop.resultBinding/v1", result, relation }));
  if (
    resolution.relation !== "continue_prior"
    || resolution.inputMode === "refresh_sources"
    || resolution.targetRunId === undefined
  ) return [];
  const seen = new Set<string>();
  return (input.resultCards ?? [])
    .filter((card) => card.producer.runId === resolution.targetRunId)
    .filter((card) => {
      if (seen.has(card.result.resultId)) return false;
      seen.add(card.result.resultId);
      return true;
    })
    .map((card) => ({
      schema: "agentloop.resultBinding/v1" as const,
      result: card.result,
      relation: "continue_prior" as const,
    }));
}

/** A compact execution-context entry that preserves the same Result identity. */
export interface RuntimeResultContextEntry {
  readonly schema: "agentloop.resultContextEntry/v1";
  readonly result: RuntimeResultRef;
  readonly kind: RuntimeResultKind;
  readonly producer: RuntimeResultRecord["producer"];
  readonly resultSchema?: string;
  readonly selectors?: readonly Readonly<Record<string, unknown>>[];
}

export function createRuntimeResultCard(input: {
  readonly result: RuntimeResultRecord;
  readonly goal: string;
  readonly summary: string;
  readonly summaryTruncated: boolean;
  readonly artifactPaths?: readonly string[];
  readonly evidenceRefs?: readonly string[];
}): RuntimeResultCard {
  return {
    schema: "agentloop.resultCard/v1",
    result: input.result.ref,
    payloadSha256: input.result.payload.sha256,
    kind: input.result.kind,
    producer: input.result.producer,
    ...(input.result.temporalContext === undefined ? {} : { temporalContext: input.result.temporalContext }),
    goal: input.goal,
    summary: input.summary,
    summaryTruncated: input.summaryTruncated,
    characters: input.result.payload.characters,
    artifactPaths: Object.freeze([...(input.artifactPaths ?? [])]),
    evidenceRefs: Object.freeze([...(input.evidenceRefs ?? [])]),
  };
}

export function parseRuntimeResultCard(value: unknown): RuntimeResultCard | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.temporalContext !== undefined && !parseEffectiveTemporalContext(record.temporalContext)) return undefined;
  const result = parseRuntimeResultRef(record.result);
  const producer = record.producer;
  const kind = record.kind;
  const strings = [record.summary, record.goal];
  const artifactPaths = record.artifactPaths;
  const evidenceRefs = record.evidenceRefs;
  if (
    record.schema !== "agentloop.resultCard/v1"
    || record.payloadSha256 !== undefined && (typeof record.payloadSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(record.payloadSha256))
    || result === undefined
    || !["tool", "step", "run"].includes(String(kind))
    || producer === null
    || typeof producer !== "object"
    || Array.isArray(producer)
    || !strings.every((item) => typeof item === "string")
    || typeof record.summaryTruncated !== "boolean"
    || !Number.isInteger(record.characters)
    || (record.characters as number) < 0
    || !Array.isArray(artifactPaths)
    || !artifactPaths.every((item) => typeof item === "string")
    || !Array.isArray(evidenceRefs)
    || !evidenceRefs.every((item) => typeof item === "string")
  ) return undefined;
  const producerRecord = producer as Record<string, unknown>;
  if (typeof producerRecord.runId !== "string" || !optionalStrings(producerRecord, ["planId", "stepId", "actionId", "toolCallId", "toolName"])) return undefined;
  return {
    schema: "agentloop.resultCard/v1",
    result,
    ...(record.payloadSha256 === undefined ? {} : { payloadSha256: record.payloadSha256 as string }),
    kind: kind as RuntimeResultKind,
    producer: producer as RuntimeResultRecord["producer"],
    ...(record.temporalContext === undefined ? {} : { temporalContext: record.temporalContext as EffectiveTemporalContext }),
    summary: record.summary as string,
    summaryTruncated: record.summaryTruncated as boolean,
    characters: record.characters as number,
    goal: record.goal as string,
    artifactPaths: artifactPaths as string[],
    evidenceRefs: evidenceRefs as string[],
  };
}

export function createRuntimeResult(input: {
  readonly assessment?: ResultAssessmentDefinition;
  readonly temporalContext?: EffectiveTemporalContext;
  readonly kind: RuntimeResultKind;
  readonly producer: RuntimeResultRecord["producer"];
  readonly value: unknown;
  readonly inputs?: readonly RuntimeResultRef[];
  readonly publication: RuntimeResultRecord["publication"];
  readonly createdAt?: number;
}): RuntimeResultRecord {
  const serialized = serializeRuntimeResult(input.value);
  const schema = resultSchema(input.value);
  return {
    schema: "agentloop.runtimeResult/v1",
    ref: { schema: "agentloop.resultRef/v1", resultId: `rr_${randomUUID()}` },
    kind: input.kind,
    assessment: structuredClone(input.assessment ?? { kind: "result", selections: [{ role: "value", pointer: "" }] }),
    producer: input.producer,
    ...(input.temporalContext === undefined ? {} : { temporalContext: structuredClone(input.temporalContext) }),
    inputs: Object.freeze([...(input.inputs ?? [])]),
    publication: input.publication,
    payload: {
      content: serialized.content,
      contentFormat: serialized.format,
      ...(schema === undefined ? {} : { resultSchema: schema }),
      characters: serialized.content.length,
      bytes: Buffer.byteLength(serialized.content),
      sha256: createHash("sha256").update(serialized.content).digest("hex"),
    },
    createdAt: input.createdAt ?? Date.now(),
  };
}

export function parseRuntimeResult(value: unknown): RuntimeResultRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.assessment !== undefined && !validResultAssessment(record.assessment)) return undefined;
  if (record.temporalContext !== undefined && !parseEffectiveTemporalContext(record.temporalContext)) return undefined;
  const ref = parseRuntimeResultRef(record.ref);
  const producer = record.producer;
  const publication = record.publication;
  const payload = record.payload;
  if (
    record.schema !== "agentloop.runtimeResult/v1"
    || !["tool", "step", "run"].includes(String(record.kind))
    || ref === undefined
    || producer === null
    || typeof producer !== "object"
    || Array.isArray(producer)
    || publication === null
    || typeof publication !== "object"
    || Array.isArray(publication)
    || payload === null
    || typeof payload !== "object"
    || Array.isArray(payload)
    || !Array.isArray(record.inputs)
    || typeof record.createdAt !== "number"
  ) return undefined;
  const producerRecord = producer as Record<string, unknown>;
  const publicationRecord = publication as Record<string, unknown>;
  const payloadRecord = payload as Record<string, unknown>;
  const content = payloadRecord.content;
  if (
    typeof producerRecord.runId !== "string"
    || !optionalStrings(producerRecord, ["planId", "stepId", "actionId", "toolCallId", "toolName"])
    || !["committed", "published"].includes(String(publicationRecord.status))
    || !optionalStrings(publicationRecord, ["assessmentRef"])
    || (publicationRecord.decision !== undefined && !["approved", "caveated"].includes(String(publicationRecord.decision)))
    || typeof content !== "string"
    || !["json", "text"].includes(String(payloadRecord.contentFormat))
    || (payloadRecord.resultSchema !== undefined && typeof payloadRecord.resultSchema !== "string")
    || typeof payloadRecord.characters !== "number"
    || typeof payloadRecord.bytes !== "number"
    || typeof payloadRecord.sha256 !== "string"
    || payloadRecord.characters !== content.length
    || payloadRecord.bytes !== Buffer.byteLength(content)
    || !/^[a-f0-9]{64}$/u.test(payloadRecord.sha256)
    || payloadRecord.sha256 !== createHash("sha256").update(content).digest("hex")
    || !Number.isFinite(record.createdAt)
    || (record.createdAt as number) < 0
  ) return undefined;
  if (payloadRecord.contentFormat === "json" && !isJson(content)) return undefined;
  const inputs = record.inputs.map(parseRuntimeResultRef);
  if (inputs.some((item) => item === undefined)) return undefined;
  if (
    (record.kind === "tool" && publicationRecord.status !== "committed")
    || (record.kind !== "tool" && publicationRecord.status !== "published")
    || (record.kind === "step" && (
      typeof producerRecord.planId !== "string"
      || typeof producerRecord.stepId !== "string"
      || typeof publicationRecord.assessmentRef !== "string"
      || !["approved", "caveated"].includes(String(publicationRecord.decision))
    ))
  ) return undefined;
  return value as RuntimeResultRecord;
}

export function parseRuntimeResultJson(value: string): RuntimeResultRecord | undefined {
  try {
    return parseRuntimeResult(JSON.parse(value));
  } catch {
    return undefined;
  }
}

export function parseRuntimeResultRef(value: unknown): RuntimeResultRef | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.schema !== "agentloop.resultRef/v1"
    || !isRuntimeResultId(record.resultId)
  ) return undefined;
  return { schema: "agentloop.resultRef/v1", resultId: record.resultId };
}

export function serializeRuntimeResult(value: unknown): { content: string; format: "json" | "text" } {
  if (typeof value === "string") return { content: value, format: "text" };
  try {
    return { content: JSON.stringify(value) ?? "null", format: "json" };
  } catch {
    return { content: "Runtime returned a value that could not be serialized", format: "text" };
  }
}

function resultSchema(value: unknown): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const schema = (value as Record<string, unknown>).schema;
  return typeof schema === "string" && schema.length > 0 ? schema : undefined;
}

function optionalStrings(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => record[key] === undefined || typeof record[key] === "string");
}

function isRuntimeResultBindingRelation(value: unknown): value is RuntimeResultBindingRelation {
  return value === "dependency"
    || value === "continue_prior"
    || value === "refine_prior"
    || value === "correct_prior"
    || value === "challenge_prior";
}

function isJson(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}
