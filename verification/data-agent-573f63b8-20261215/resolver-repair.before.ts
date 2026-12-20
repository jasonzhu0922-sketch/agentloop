import { createHash } from "node:crypto";
import type { ModelMessage, ModelResponse } from "./contracts.ts";
import { parseToolArguments } from "./model-provider-policy.ts";
import { PLAN_FIELD_CORRECTION_TOOL, readPlanDiagnostics, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";

export const RESOLVER_CORRECTION_TOOL = { ...PLAN_FIELD_CORRECTION_TOOL, name: "submit_conversation_turn_correction",
  description: "Correct only the diagnosed fields of the exact unexecuted resolver candidate using expectedRevision and edits. All confirmed goal, entity, source, user constraints, time quote and history bindings remain unchanged. Runtime merges and revalidates the entire intent before planning or execution." } as const;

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
    return { revision: Number(event.data.candidateRevision), basis, candidate: event.data.privateResolverDraft, diagnostics };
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
