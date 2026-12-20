import { isHistoryDiagnostic } from "./resolver-history.ts";
import { createHash } from "node:crypto";
import { METHOD_CONFIRMATION_SCHEMA, METHOD_ROLE_CONFLICT } from "./resolver-methods.ts";
import type { ModelMessage, ModelResponse } from "./contracts.ts";
import { parseToolArguments } from "./model-provider-policy.ts";
import { PLAN_FIELD_CORRECTION_TOOL, readPlanDiagnostics, planDiagnostic, applyPlanFieldEdits, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";

const { edits } = PLAN_FIELD_CORRECTION_TOOL.inputSchema.properties;
const correctionSchema = { type: "object", additionalProperties: false, required: ["edits"], properties: { edits } } as const;

export const RESOLVER_CORRECTION_TOOL = {
  name: "submit_conversation_turn_correction",
  description: "Repair the current unexecuted resolver candidate. Runtime binds the draft and validates the merged decision against the current user request.",
  inputSchema: correctionSchema,
} as const;


/** Follow only parser-issued pointers through the current model schema. */
function fieldSchema(schema: unknown, pointer: string): unknown {
  for (const token of pointer.slice(1).split("/")) {
    const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!schema || typeof schema !== "object") return {};
    type Node = { type?: string; items?: unknown; properties?: Record<string, unknown>; anyOf?: Node[] };
    const node: Node = schema;
    const owner = node.properties && Object.hasOwn(node.properties, key) ? node
      : node.anyOf?.find(branch => branch.properties && Object.hasOwn(branch.properties, key)) ?? node;
    schema = owner.type === "array" ? owner.items : owner.properties?.[key];
  }
  return schema ?? {};
}

export function resolverCorrectionTool(checkpoint: ResolverCheckpoint, replacementSchema?: unknown) {
  if (requiresLocalEdit(checkpoint)) {
    const schema = correctionSchema;
    const items = schema.properties.edits.items;
    const choices = checkpoint.diagnostics.map(({ pointer, removable, code }) => {
      const properties = { pointer: { type: "string", enum: [pointer] },
        value: code === METHOD_ROLE_CONFLICT ? METHOD_CONFIRMATION_SCHEMA
          : code === "NO_SELECTED_UPLOAD" ? { type: "array", maxItems: 0, items: {} }
          : fieldSchema(replacementSchema, pointer) };
      if (code === "UNKNOWN_OUTPUT_FIELD" || code === "UNAVAILABLE_GOAL_SELECTOR") return {
        ...items, required: ["pointer", "remove"],
        properties: { pointer: properties.pointer, remove: { type: "boolean", enum: [true] } },
      };
      // Array members are replace-only unless the diagnostic explicitly allows deletion.
      if (pointer === "/targetGoalCandidateId" && !Object.hasOwn(checkpoint.candidate as object, "targetGoalCandidateId")
        || pointer === "/uploadCoverage" || pointer === "/inputMode" || pointer.endsWith("/format")
        || !removable && (code === "MISSING_OUTPUT_FIELD" || /^\d+$/u.test(pointer.split("/").at(-1)!))) {
        return { ...items, properties, required: ["pointer", "value"] };
      }
      return { anyOf: [
        { ...items, properties, required: ["pointer", "value"] },
        { ...items, required: ["pointer", "remove"],
          properties: { pointer: properties.pointer, remove: { type: "boolean", enum: [true] } } },
      ] };
    });
    return { ...RESOLVER_CORRECTION_TOOL,
      inputSchema: { ...schema, properties: { ...schema.properties,
        edits: { ...schema.properties.edits, items: choices.length === 1 ? choices[0] : { anyOf: choices } },
      } } };
  }
  const replacement = replacementSchema && typeof replacementSchema === "object" && !Array.isArray(replacementSchema)
    ? replacementSchema as Record<string, unknown> : { type: "object" };
  return { ...RESOLVER_CORRECTION_TOOL,
    description: "Edit only the diagnosed fields, or replace the current unexecuted candidate when dependent semantic decisions must change together.",
    inputSchema: { ...correctionSchema, required: [], properties: { edits, replacement },
      oneOf: [{ required: ["edits"] }, { required: ["replacement"] }] },
  };
}

function requiresLocalEdit(checkpoint: ResolverCheckpoint) {
  return checkpoint.diagnostics.some(d => isHistoryDiagnostic(d) || d.pointer === "/inputMode"
    || d.code === METHOD_ROLE_CONFLICT || d.pointer === "/uploadCoverage"
    || d.pointer === "/taskIntent" || d.pointer.startsWith("/taskIntent/"))
    || checkpoint.diagnostics.every(d => d.removable);
}

export function applyResolverFieldEdits(checkpoint: ResolverCheckpoint, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a resolver correction object.");
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, "replacement")) {
    if (requiresLocalEdit(checkpoint)) throw new Error("Use edits for the diagnosed fields.");
    if (Object.keys(record).length !== 1) throw new Error("Submit either edits or replacement.");
    if (!record.replacement || typeof record.replacement !== "object" || Array.isArray(record.replacement)) {
      throw new Error("replacement must be a resolver candidate object.");
    }
    return structuredClone(record.replacement);
  }
  if (Object.keys(record).some(key => key !== "edits")) throw new Error("The resolver correction accepts only edits.");
  if (!Array.isArray(record.edits) || record.edits.length < edits.minItems || record.edits.length > edits.maxItems) {
    throw new Error("edits must contain " + edits.minItems + " to " + edits.maxItems + " field changes.");
  }
  for (const edit of record.edits) {
    const diagnostic = checkpoint.diagnostics.find(item => item.pointer === edit?.pointer);
    if (diagnostic?.code === "UNAVAILABLE_GOAL_SELECTOR" && edit.remove !== true) throw new Error("Remove the unavailable goal selector.");
    if (diagnostic?.code === "UNKNOWN_OUTPUT_FIELD" && edit.remove !== true) throw new Error("Remove the undeclared output field.");
    if (diagnostic?.pointer === "/uploadCoverage" && edit.remove === true) throw new Error("Supply the corrected uploadCoverage array.");
    if (diagnostic?.pointer === "/inputMode" && edit.remove === true) throw new Error("Select one inputMode.");
    if (diagnostic?.pointer.endsWith("/format") && edit.remove === true) throw new Error("Select the requested encoding or use null when open.");
  }
  return applyPlanFieldEdits(checkpoint.candidate, checkpoint.revision, checkpoint.diagnostics,
    { expectedRevision: checkpoint.revision, edits: record.edits });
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
