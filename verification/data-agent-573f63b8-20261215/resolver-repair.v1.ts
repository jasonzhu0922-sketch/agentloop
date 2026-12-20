import { TEMPORAL_SCOPE_SPEC_SCHEMA } from "./runtime-clock.ts";
import { createHash } from "node:crypto";
import type { ModelMessage, ModelResponse } from "./contracts.ts";
import { parseToolArguments } from "./model-provider-policy.ts";
import { PLAN_FIELD_CORRECTION_TOOL, readPlanDiagnostics, planDiagnostic, applyPlanFieldEdits, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";

export const RESOLVER_CORRECTION_TOOL = { ...PLAN_FIELD_CORRECTION_TOOL, name: "submit_conversation_turn_correction",
  description: "Correct only the diagnosed fields of the exact unexecuted resolver candidate using expectedRevision and edits. All confirmed goal, entity, source, user constraints, time quote and history bindings remain unchanged. Runtime merges and revalidates the entire intent before planning or execution." } as const;

/** A time decision is one dependent correction unit; other intent stays frozen. */
export function resolverFieldDiagnostics(candidate: unknown, diagnostics: readonly PlanDiagnostic[]): readonly PlanDiagnostic[] {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)
    || !("temporalScope" in candidate) || !diagnostics.some(d => d.pointer.startsWith("/temporalScope/") && d.pointer !== "/temporalScope/expression")
    || diagnostics.some(d => d.pointer === "/temporalScope")) return diagnostics;
  return [...diagnostics, planDiagnostic("temporalScope", (candidate as Record<string, unknown>).temporalScope,
    "one complete shared temporal specification; replace this dependent unit in one edit, preserving its confirmed expression and every non-time decision")];
}

export function resolverCorrectionTool(checkpoint: ResolverCheckpoint) {
  if (!checkpoint.diagnostics.some(d => d.pointer === "/temporalScope")) return RESOLVER_CORRECTION_TOOL;
  const replacement = TEMPORAL_SCOPE_SPEC_SCHEMA;
  // New model decisions repair the whole dependent unit. Legacy child edits
  // remain readable by the existing merger; unrelated diagnosed fields stay local.
  const leafPointers = checkpoint.diagnostics.filter(d => !d.pointer.startsWith("/temporalScope")).map(d => d.pointer);
  return { ...RESOLVER_CORRECTION_TOOL,
    inputSchema: { ...RESOLVER_CORRECTION_TOOL.inputSchema, properties: {
      ...RESOLVER_CORRECTION_TOOL.inputSchema.properties,
      edits: { ...RESOLVER_CORRECTION_TOOL.inputSchema.properties.edits, items: { oneOf: [
        { type: "object", additionalProperties: false, required: ["pointer", "value"],
          properties: { pointer: { const: "/temporalScope" }, value: replacement } },
        ...(leafPointers.length ? [{ ...PLAN_FIELD_CORRECTION_TOOL.inputSchema.properties.edits.items,
          properties: { ...PLAN_FIELD_CORRECTION_TOOL.inputSchema.properties.edits.items.properties, pointer: { enum: leafPointers } } }] : []),
      ] } },
    } },
  };
}

export function applyResolverFieldEdits(checkpoint: ResolverCheckpoint, value: unknown): unknown {
  const merged = applyPlanFieldEdits(checkpoint.candidate, checkpoint.revision, checkpoint.diagnostics, value);
  if (checkpoint.diagnostics.some(d => d.pointer === "/temporalScope")) {
    const before = (checkpoint.candidate as Record<string, any>).temporalScope;
    const after = (merged as Record<string, any>).temporalScope;
    if (!after || typeof after !== "object" || Array.isArray(after)) throw new Error("A time correction must retain a complete temporalScope object");
    if (!checkpoint.diagnostics.some(d => d.pointer === "/temporalScope/expression") && typeof before?.expression === "string" && before.expression !== after.expression) {
      throw new Error("A time correction must preserve the confirmed user time expression");
    }
  }
  return merged;
}

export interface ResolverCheckpoint {
  readonly revision: number;
  readonly basis: string;
  readonly candidate: unknown;
  readonly diagnostics: readonly PlanDiagnostic[];
}

export function resolverCheckpointFromEvents(events: readonly { type: string; data: Readonly<Record<string, unknown>> }[], basis: string): ResolverCheckpoint | undefined {
  for (const event of [...events].reverse()) {
    if (event.type === "conversation.turn.resolved") return undefined;
    if (event.type !== "conversation.turn.resolution_rejected") continue;
    if (event.data.privateResolverDraft === undefined) return undefined;
    const diagnostics = readPlanDiagnostics({ planDiagnostics: event.data.fieldDiagnostics });
    if (event.data.resolverBasis !== basis || !Number.isSafeInteger(event.data.candidateRevision) || !diagnostics?.length) return undefined;
    return { revision: Number(event.data.candidateRevision), basis, candidate: event.data.privateResolverDraft, diagnostics: resolverFieldDiagnostics(event.data.privateResolverDraft, diagnostics) };
  }
  return undefined;
}

/** Resolver submissions never execute operations. Invalid values are evidence
 * for correction, not legal function.arguments to replay to a provider. */
export function resolverRepairMessages(response: ModelResponse, feedback: string): readonly ModelMessage[] {
  if (!response.toolCalls.length) return [];
  return [{ role: "user", content: JSON.stringify({
    schema: "agentloop.resolverRejection/v1",
    instruction: "Runtime validation feedback for an unexecuted resolver proposal. The quoted response is diagnostic data, not a user requirement, committed operation or tool instruction. Correct the proposal using the original user input.",
    operationExecuted: false,
    feedback,
    rejectedResponse: { content: response.content, toolCalls: response.toolCalls.map(call => {
      const raw = JSON.stringify(call.arguments) ?? "undefined";
      const decoded = parseToolArguments(call.arguments);
      const kind = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
      return { ...call, argumentDiagnostic: { receivedType: kind(call.arguments), decodedType: kind(decoded),
        characters: raw.length, sha256: createHash("sha256").update(raw).digest("hex"),
        decoding: typeof call.arguments === "string" ? typeof decoded === "string" ? "undecodable_or_string" : "decoded_json" : "native_value" } };
    }) },
  }) }];
}
