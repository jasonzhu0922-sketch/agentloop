import { ORIGINAL_INPUT_SCHEMA_TITLE } from "./resolver-control.ts";
import { isMethodDiagnostic, METHOD_CONFIRMATION_SCHEMA, METHOD_ROLE_CONFLICT, UNGROUNDED_METHOD } from "./method-references.ts";
import { fieldEditsSchema as edits, applyPlanFieldEdits, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";

export function isHistoryDiagnostic(diagnostic: { code: string }) {
  return diagnostic.code === "HISTORY_SELECTION" || diagnostic.code === "FILE_SOURCE_REQUIRED" || diagnostic.code === "UNAVAILABLE_GOAL_SELECTOR";
}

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
    type Node = { type?: string; items?: unknown; properties?: Record<string, unknown>; anyOf?: Node[]; oneOf?: Node[] };
    const node: Node = schema;
    const owner = node.properties && Object.hasOwn(node.properties, key) ? node
      : (node.anyOf ?? node.oneOf)?.find(branch => branch.properties && Object.hasOwn(branch.properties, key)) ?? node;
    schema = owner.type === "array" ? owner.items : owner.properties?.[key];
  }
  return schema ?? {};
}

// When the parser must replace an incomplete file member, its valid edit
// action is still independent of a missing format or a disputed source.
function retainedAction(checkpoint: ResolverCheckpoint, pointer: string) {
  const index = /^\/taskIntent\/fileRequests\/(\d+)$/u.exec(pointer)?.[1];
  if (!index) return;
  const candidate = checkpoint.candidate as { taskIntent?: { fileRequests?: { action?: unknown }[] } };
  const action = candidate?.taskIntent?.fileRequests?.[Number(index)]?.action;
  return action === "modify" || action === "transform" ? action : undefined;
}

function correctionValue(schema: unknown, checkpoint: ResolverCheckpoint, pointer: string, code: string) {
  const field = fieldSchema(schema, pointer) as { items?: { oneOf?: { title?: string }[] };
    required?: string[]; properties?: Record<string, unknown> };
  if (code === "FILE_SOURCE_REQUIRED") {
    const originals = field.items?.oneOf?.filter(choice => choice.title === ORIGINAL_INPUT_SCHEMA_TITLE);
    if (originals?.length) return { ...field, minItems: 1, contains: { oneOf: originals } };
  }
  const action = retainedAction(checkpoint, pointer);
  if (!action) return field;
  return { ...field, required: [...field.required ?? [], "action"],
    properties: { ...field.properties, action: { type: "string", enum: [action] } } };
}

function removalOnly(code: string) {
  return code === UNGROUNDED_METHOD || code === "UNKNOWN_TIME_FIELD" || code === "UNKNOWN_OUTPUT_FIELD" || code === "UNAVAILABLE_GOAL_SELECTOR";
}

export function resolverCorrectionTool(checkpoint: ResolverCheckpoint, replacementSchema?: unknown) {
  if (requiresLocalEdit(checkpoint)) {
    const schema = correctionSchema;
    const items = schema.properties.edits.items;
    const choices = checkpoint.diagnostics.map(({ pointer, removable, code }) => {
      const properties = { pointer: { type: "string", enum: [pointer] },
        value: code === METHOD_ROLE_CONFLICT ? METHOD_CONFIRMATION_SCHEMA
          : correctionValue(replacementSchema, checkpoint, pointer, code) };
      if (removalOnly(code)) return {
        ...items, required: ["pointer", "remove"],
        properties: { pointer: properties.pointer, remove: { type: "boolean", enum: [true] } },
      };
      // Array members are replace-only unless the diagnostic explicitly allows deletion.
      if (pointer === "/effectiveGoal" || pointer === "/relation" || code === "DISPUTED_GOAL" && pointer === "/taskIntent"
        || pointer === "/targetGoalCandidateId" && !Object.hasOwn(checkpoint.candidate as object, "targetGoalCandidateId")
        || pointer === "/inputs" || pointer.endsWith("/format")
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
  return checkpoint.diagnostics.some(d => isHistoryDiagnostic(d) || d.pointer === "/inputs" || d.pointer.startsWith("/inputs/")
    || isMethodDiagnostic(d)
    || ["/requirements", "/mode", "/evidenceStrategy", "/effectiveGoal"].includes(d.pointer)
    || d.pointer.startsWith("/requirements/")
    || d.pointer === "/catalogNeeds" || d.pointer.startsWith("/catalogNeeds/")
    || d.pointer === "/memoryAction" || d.pointer === "/memoryIntents"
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
    if (diagnostic && edit.remove !== true) {
      const action = retainedAction(checkpoint, diagnostic.pointer);
      if (action && edit.value?.action !== action) throw new Error("Preserve the existing file action when correcting this member.");
    }
    if (diagnostic && edit.remove === true && (["/relation", "/effectiveGoal"].includes(diagnostic.pointer)
        || diagnostic.code === "DISPUTED_GOAL" && diagnostic.pointer === "/taskIntent")) throw new Error("Supply the corrected decision.");
    if (diagnostic && removalOnly(diagnostic.code) && edit.remove !== true) throw new Error(diagnostic.expected);
    // The shared editor can replace a fully diagnosed array. A rejected
    // name must never be swapped through its parent collection either.
    if (edit?.pointer === "/requiredCapabilityReferences" && checkpoint.diagnostics.some(d => d.code === UNGROUNDED_METHOD))
      throw new Error("Remove only the diagnosed method entries by their individual pointers.");
    if (diagnostic?.pointer === "/inputs" && edit.remove === true) throw new Error("Supply the corrected inputs array.");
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

