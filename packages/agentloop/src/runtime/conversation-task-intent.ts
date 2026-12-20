import { planDiagnostic, planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import type { ConversationTaskIntent } from "./task-intent.ts";
import { canonicalArtifactFormatFamily } from "../shared/artifact-format.ts";
import { SKILL_AGENT_LOOP_ARTIFACT_KIND_VALUES } from "../skills/agentloop-metadata.ts";
import { artifactFormatMatchesKind } from "./tool-progress-policy.ts";

const maxOutputs = 8;

export const CONVERSATION_TASK_INTENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["schema", "operation", "requiresExecution", "deliverables"],
  properties: {
    schema: { type: "string", enum: ["agentloop.conversationTaskIntent/v1"] },
    operation: {
      type: "string",
      enum: ["answer", "lookup", "analysis", "create_artifact", "transform_artifact", "composite"],
      description: "The kind of work. Delivery obligations are declared independently in deliverables; answer, lookup and analysis may also produce requested files.",
    },
    requiresExecution: { type: "boolean" },
    deliverables: {
      type: "array",
      description: "Terminal user-requested outputs only. Never include scripts, temporary files, manifests, specs, or other implementation artifacts unless the user explicitly requested that item as a delivered output.",
      minItems: 1, maxItems: maxOutputs,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["targetId", "purpose", "expectedArtifactCount", "action", "kind", "surface"],
        properties: {
          targetId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
          purpose: { type: "string", minLength: 1, maxLength: 500,
            description: "The user-requested output at the user's granularity. For a named package without a user-enumerated inventory, name the package only; do not invent parenthetical contents or examples from capability metadata. Preserve explicitly requested additional outputs." },
          expectedArtifactCount: { type: "integer", minimum: 1, maximum: maxOutputs },
          action: { type: "string", enum: ["none", "create", "modify", "transform"] },
          kind: { type: "string", enum: SKILL_AGENT_LOOP_ARTIFACT_KIND_VALUES,
            description: "Semantic file family: document for prose formats (PDF, Word, plain text, Markdown); code for source, configuration or structured-data files including JSON; html for web pages; presentation/spreadsheet/image/audio for their respective file families. Use none only for a conversational answer without a file." },
          format: { type: "string", minLength: 1, maxLength: 32,
            description: "User-required file encoding only, including inherited requirements. Omit for an unspecified encoding or a suggested default. Never add a preferred format to the goal, purpose or constraints." },
          recommendedFormat: { type: "string", minLength: 1, maxLength: 32,
            description: "Optional application or model recommendation for a file without a user-required encoding. Never a condition of acceptance." },
          surface: { type: "string", enum: ["conversation", "workspace_artifact"],
            description: "Select workspace_artifact only for a user-requested file output or file modification. Analysis of an input attachment defaults to conversation, even when computation requires execute. For conversation put presentation in purpose, use action=none, kind=none and omit format." },
        },
      },
    },
  },
} as const;

const contract = CONVERSATION_TASK_INTENT_SCHEMA.properties;
const inventory = contract.deliverables;
const fields = inventory.items.properties;
const member = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === "string" && values.some(choice => choice === value);
const identifier = new RegExp(fields.targetId.pattern, "u");

export function validTargetId(value: unknown): value is string {
  return typeof value === "string" && identifier.test(value) && value.length <= fields.targetId.maxLength;
}

export function validOutputCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value)
    && value >= fields.expectedArtifactCount.minimum && value <= fields.expectedArtifactCount.maximum;
}

export function artifactInstanceId(id: string, count: number, ordinal: number): string {
  return count === 1 ? id : id + "." + ordinal;
}

const fileKinds = fields.kind.enum.filter(kind => kind !== "none");
const fileActions = fields.action.enum.filter(action => action !== "none");
const fileOperations = ["create_artifact", "transform_artifact"] as const;
function resolverFileKind(kind: unknown, format: unknown) {
  if (typeof format !== "string" || (kind !== undefined && !member(fileKinds, kind))) return kind;
  // Generic encodings have no specialized family to select. A payload's
  // family (e.g. source code inside an archive) cannot override the container.
  if (canonicalArtifactFormatFamily(format) === "zip") return "generic_file";
  return kind ?? fileKinds.find(candidate => candidate !== "document" && artifactFormatMatchesKind(format, candidate))
    ?? (artifactFormatMatchesKind(format, "document") ? "document" : undefined);
}
/** Use the same physical encoding contract for incomplete proposals. A
 * generic extension alone does not establish an encoding ambiguity. */
export function unresolvedFormatSlots(proposal: unknown, reference: string): number[] {
  if (!isRecord(proposal) || !Array.isArray(proposal.deliverables)) return [];
  const inferred = resolverFileKind(undefined, reference);
  if (!inferred || inferred === "generic_file") return [];
  return proposal.deliverables.flatMap((file, index) =>
    isRecord(file) && file.format == null && (file.kind === undefined || file.kind === inferred)
      ? [index] : []);
}

const resolverFileFields = {
  kind: { ...fields.kind, enum: fileKinds, description: "Family of the delivered file itself. Use generic_file for archives and other formats outside specialized families. Omit when format determines the family." },
  format: { anyOf: [{ type: "string", minLength: 1, maxLength: fields.format.maxLength }, { type: "null" }],
    description: "Exact encoding requested by the user (including a retained requirement). Use null only when the encoding is open, and then provide kind." },
  purpose: fields.purpose,
  expectedArtifactCount: { ...fields.expectedArtifactCount,
    description: "Omit for one file. Count separate files, regardless of the number of records in each file." },
  action: { ...fields.action, enum: fileActions, description: "Use modify to edit an existing file and transform to convert or restructure one. Omit for new files." },
  targetId: { ...fields.targetId, description: "Omit unless a time condition needs to identify this specific family." },
} as const;

/** Model decisions projected into the canonical inventory by Runtime. */
export const RESOLVER_TASK_INTENT_SCHEMA = {
  type: "object", additionalProperties: false,
  description: "Declare the complete requested file inventory before classifying the work. Include files the user accepted from a prior offer. Runtime binds delivery independently of the work category.",
  required: ["deliverables"],
  properties: {
    deliverables: {
      ...inventory,
      minItems: 0,
      description: "One entry per distinct terminal file family, including files accompanying a chat answer. Describe its purpose, format and kind together. Use [] for no file. Exclude inputs, records and intermediate work.",
      items: { ...inventory.items, required: ["purpose", "format"], properties: resolverFileFields,
        anyOf: [{ properties: { format: { type: "string" } } }, { required: ["kind"] }] },
    },
    conversationOutputs: { type: "array", minItems: inventory.minItems, maxItems: inventory.maxItems, items: fields.purpose,
      description: "Purposes of explicitly requested independent chat outputs. Use for separate answers alongside files or multiple independently assessable answers. Omit for an ordinary chat answer." },
    operation: { ...contract.operation, description: "Optional work category, independent of the declared files. Omit to derive it from the outputs." },
  },
} as const;

/** Only user-owned text and the selected prior output can make an encoding
 * binding. A model's paraphrase, a catalog default or the purpose it wrote
 * cannot supply that authority. Preserve the suggestion for inspection. */
export function groundDeliveryFormats(intent: ConversationTaskIntent, userTexts: readonly string[], prior?: ConversationTaskIntent): ConversationTaskIntent {
  const named = new Set(userTexts.flatMap(text => (text.normalize("NFKC").match(/[a-z0-9][a-z0-9_+-]*/giu) ?? [])
    .map(token => canonicalArtifactFormatFamily(token))));
  const aliases: Record<string, RegExp> = {
    html: /网页|页面|网站/u, xlsx: /工作簿|电子表格/u, txt: /纯文本/u, pptx: /\b(?:powerpoint|ppt)\b|幻灯片|演示文稿/iu,
  };
  return { ...intent, deliverables: intent.deliverables.map(item => {
    if (item.surface === "conversation") return item;
    const { format, recommendedFormat, ...base } = item;
    const proposed = format ?? recommendedFormat ?? (item.kind === "html" ? "html" : undefined);
    if (!proposed) return item;
    const family = canonicalArtifactFormatFamily(proposed);
    const inherited = prior?.deliverables.find(output => output.targetId === item.targetId && output.kind === item.kind);
    const required = named.has(family) || (Object.hasOwn(aliases, family) && userTexts.some(text => aliases[family]!.test(text)))
      || (inherited?.format && canonicalArtifactFormatFamily(inherited.format) === family);
    if (required && !recommendedFormat) return item;
    // HTML is also a concrete encoding. Leaving it in kind would silently
    // recreate the exact extension check after removing the suggestion.
    return { ...base, kind: item.kind === "html" ? "document" : item.kind, recommendedFormat: proposed };
  }) };
}

/** Generated IDs distinguish rows, not user requests. Compare normalized
 * file contracts before binding targets, retaining explicitly addressed
 * families (e.g. distinct time scopes) and the user's requested counts. */
export function duplicateFileDiagnostics(task: ConversationTaskIntent, proposal: unknown): PlanDiagnostic[] {
  if (!isRecord(proposal) || !Array.isArray(proposal.deliverables)) return [];
  const requested = proposal.deliverables;
  const seen = new Map<string, number>();
  return task.deliverables.flatMap((output, index) => {
    if (output.surface !== "workspace_artifact" || requested[index]?.targetId !== undefined) return [];
    const key = JSON.stringify([output.purpose, output.kind, output.format, output.recommendedFormat,
      output.action, output.expectedArtifactCount]);
    const first = seen.get(key);
    if (first === undefined) {
      seen.set(key, index);
      return [];
    }
    return [{ ...planDiagnosticAt(["taskIntent", "deliverables", index], requested[index],
      `This is the same file as entry ${first} after defaults. Remove the duplicate or distinguish the separately requested output by its actual purpose. Preserve the requested number of files.`),
      code: "DUPLICATE_OUTPUT", removable: true }];
  });
}

export function resolveTaskIntent(value: unknown, mode: unknown, effectiveGoal: string) {
  const diagnostics: PlanDiagnostic[] = [];
  const invalid = reportInvalid(diagnostics);
  if (!isRecord(value)) {
    invalid("taskIntent", value, "Declare the requested file inventory; use {deliverables:[]} when no file is required.", "INVALID_OUTPUT_TYPE");
    return { diagnostics };
  }
  const { deliverables: requested, conversationOutputs, operation } = value;
  const filesDeclared = Array.isArray(requested) && requested.length > 0;
  const fileOperation = member(fileOperations, operation);
  const rejectUnknownFields = (record: Record<string, unknown>, properties: object, path: readonly (string | number)[]) => {
    for (const key of Object.keys(record)) if (!Object.hasOwn(properties, key)) diagnostics.push({
      ...planDiagnosticAt([...path, key], record[key], "Remove a field that this decision does not accept."),
      code: "UNKNOWN_OUTPUT_FIELD", removable: true,
    });
  };
  rejectUnknownFields(value, RESOLVER_TASK_INTENT_SCHEMA.properties, ["taskIntent"]);
  if (!Array.isArray(requested)) {
    invalid("taskIntent.deliverables", requested, "Declare every requested or user-accepted file, independently of the work category. Use [] only when no file is required.", "INVALID_OUTPUT_TYPE");
  } else if (requested.length > inventory.maxItems) {
    invalid("taskIntent.deliverables", requested,
      "Declare at most " + inventory.maxItems + " requested file families; use [] when no file is required.", "OUTPUT_COUNT_OUT_OF_RANGE");
  } else if (fileOperation && !filesDeclared) {
    invalid("taskIntent.deliverables", requested, "A declared file operation requires the requested file families.", "OUTPUT_CONFLICT");
  }
  if (conversationOutputs !== undefined) {
    if (!Array.isArray(conversationOutputs)) {
      invalid("taskIntent.conversationOutputs", conversationOutputs, "Provide a list of independently requested chat outputs.", "INVALID_OUTPUT_TYPE");
    } else if (conversationOutputs.length < inventory.minItems || conversationOutputs.length + (Array.isArray(requested) ? requested.length : 0) > inventory.maxItems) {
      invalid("taskIntent.conversationOutputs", conversationOutputs, "Provide at most " + inventory.maxItems
        + " terminal output families across chat and files.", "OUTPUT_COUNT_OUT_OF_RANGE");
    } else for (const [index, purpose] of conversationOutputs.entries()) {
      if (typeof purpose !== "string" || !purpose.trim() || purpose.length > fields.purpose.maxLength) {
        invalid("taskIntent.conversationOutputs[" + index + "]", purpose, "Describe the requested chat output in at most "
          + fields.purpose.maxLength + " characters.", "INVALID_OUTPUT_TYPE");
      }
    }
  }
  if (Array.isArray(requested) && requested.length <= inventory.maxItems) for (const [index, item] of requested.entries()) {
    if (!isRecord(item)) continue; // canonical item validator owns this shape error
    const path = "taskIntent.deliverables[" + index + "]";
    rejectUnknownFields(item, resolverFileFields, ["taskIntent", "deliverables", index]);
    if (item.format === undefined || item.format === null && item.kind === undefined) invalid(path, item,
      "Preserve this file and specify its requested encoding in format. For an open encoding provide format=null and kind.", "MISSING_OUTPUT_FIELD");
    if (item.kind === "none") invalid(path + ".kind", item.kind, "Choose a physical file family. Only requested files belong in deliverables.", "OUTPUT_CONFLICT");
    if (item.action === "none") invalid(path + ".action", item.action, "Choose a file action or omit it for a new file.", "OUTPUT_CONFLICT");
  }
  // Work classification never removes a declared delivery obligation.
  if (filesDeclared && mode === "reply") {
    invalid("mode", mode, "File delivery requires execute. For a chat answer, remove the file declaration.", "OUTPUT_CONFLICT");
    invalid("taskIntent", value, "Declare a file only if the user asked to receive one.", "OUTPUT_CONFLICT");
    return { diagnostics: diagnostics.filter(d => d.pointer === "/mode" || d.pointer === "/taskIntent") };
  }
  if (diagnostics.some(d => d.pointer === "/taskIntent/deliverables" || d.pointer.startsWith("/taskIntent/conversationOutputs"))) return { diagnostics };
  const files = Array.isArray(requested) ? requested.map((item, index) => isRecord(item) ? ({
    targetId: item.targetId === undefined ? "output-" + (index + 1) : item.targetId,
    kind: resolverFileKind(item.kind, item.format), purpose: item.purpose,
    ...(item.format == null ? {} : { format: item.format }),
    expectedArtifactCount: item.expectedArtifactCount === undefined ? 1 : item.expectedArtifactCount,
    surface: "workspace_artifact",
    action: item.action === undefined ? operation === "transform_artifact" ? "transform" : "create" : item.action,
  }) : item) : [];
  const purpose = effectiveGoal.trim();
  const chatPurposes: string[] = Array.isArray(conversationOutputs) ? conversationOutputs : filesDeclared ? [] :
    [purpose && purpose.length <= fields.purpose.maxLength ? purpose : "Answer the current user request."];
  const inline = chatPurposes.map((text, index) => ({
    targetId: chatPurposes.length === 1 ? "answer" : "answer-" + index, purpose: text,
    expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation",
  }));
  const inferred = !filesDeclared ? "answer"
    : inline.length || files.some(item => item?.action === "create") && files.some(item => item?.action === "modify" || item?.action === "transform") ? "composite"
    : files.some(item => item?.action === "modify" || item?.action === "transform") ? "transform_artifact" : "create_artifact";
  const normalized = parseConversationTaskIntent({ schema: contract.schema.enum[0],
    operation: operation === undefined ? inferred : operation, requiresExecution: mode === "execute",
    deliverables: [...files, ...inline] }, undefined, diagnostics);
  // Canonical projection can also detect a downstream conflict for the same
  // field. Present each editable path only once, and never alongside its parent.
  const unique = diagnostics.filter((d, i) => diagnostics.findIndex(first => first.pointer === d.pointer) === i
    && !diagnostics.some(other => d.pointer.startsWith(other.pointer + "/")));
  return { intent: normalized, diagnostics: unique };
}

function reportInvalid(diagnostics: PlanDiagnostic[], onInvalid?: (feedback: string) => void) {
  return (path: string, actual: unknown, expected: string, code = "INVALID_OUTPUT_VALUE"): undefined => {
    diagnostics.push({ ...planDiagnostic(path, actual, expected), code: actual === undefined ? "MISSING_OUTPUT_FIELD" : code });
    onInvalid?.(expected);
  };
}

export function parseConversationTaskIntent(
  value: unknown, onInvalid?: (feedback: string) => void, diagnostics: PlanDiagnostic[] = [],
): ConversationTaskIntent | undefined {
  const fail = reportInvalid(diagnostics, onInvalid);
  const record = isRecord(value) ? value : {};
  if (record.schema !== contract.schema.enum[0]) return fail("taskIntent.schema", record.schema, "Invalid task intent schema.");
  if (!member(contract.operation.enum, record.operation)) return fail("taskIntent.operation", record.operation,
    "taskIntent.operation must be one of " + contract.operation.enum.join(", "));
  if (typeof record.requiresExecution !== "boolean") return fail("taskIntent.requiresExecution", record.requiresExecution, "taskIntent.requiresExecution must be a boolean.");
  const list = record.deliverables;
  if (!Array.isArray(list)) return fail("taskIntent.deliverables", list, list === undefined ? "This operation requires taskIntent.deliverables. Supply the requested terminal output families." : "taskIntent.deliverables must be an array.", "INVALID_OUTPUT_TYPE");
  if (list.length < inventory.minItems || list.length > inventory.maxItems) return fail("taskIntent.deliverables", list,
    "Expected 1 to " + inventory.maxItems + " terminal output families, received " + list.length + ". Count files separately from records.", "OUTPUT_COUNT_OUT_OF_RANGE");
  const targetIds = new Set<string>(), concreteIds = new Set<string>();
  const deliverables: ConversationTaskIntent["deliverables"][number][] = [];
  let count = 0;
  for (const [index, item] of list.entries()) {
    const path = "taskIntent.deliverables[" + index + "]";
    if (!isRecord(item)) {
      fail(path, item, path + " must be an object.", "INVALID_OUTPUT_TYPE");
      continue;
    }
    const { action, kind, surface, targetId, purpose, expectedArtifactCount: n, format } = item;
    const before = diagnostics.length;
    if (!validTargetId(targetId))
      fail(path+".targetId", targetId, path+".targetId must match "+fields.targetId.pattern+" with at most "+fields.targetId.maxLength+" characters.");
    else if (targetIds.has(targetId)) fail(path+".targetId", targetId, path+".targetId must be unique across taskIntent.deliverables.");
    else targetIds.add(targetId);
    if (typeof purpose !== "string" || !purpose.trim() || purpose.length > fields.purpose.maxLength)
      fail(path+".purpose", purpose, path+".purpose must be a non-empty string no longer than "+fields.purpose.maxLength+" characters.", "INVALID_OUTPUT_TYPE");
    for (const key of ["action", "kind", "surface"] as const) {
      const choices = fields[key].enum;
      if (!member(choices, item[key])) fail(path+"."+key, item[key], path+"."+key+" must be one of "+choices.join(", "), "INVALID_OUTPUT_TYPE");
    }
    if (!validOutputCount(n))
      fail(path+".expectedArtifactCount", n, path+".expectedArtifactCount must be an integer from 1 to "+fields.expectedArtifactCount.maximum+
        " counting separate terminal outputs, not records.", typeof n === "number" && Number.isInteger(n) ? "OUTPUT_COUNT_OUT_OF_RANGE" : "INVALID_OUTPUT_TYPE");
    if (format !== undefined && (typeof format !== "string" || !format.trim() || format.length > fields.format.maxLength))
      fail(path+".format", format, path+".format must be a non-empty string no longer than "+fields.format.maxLength+" characters.", "INVALID_OUTPUT_TYPE");
    if (item.recommendedFormat !== undefined && (format !== undefined || surface !== "workspace_artifact"
        || typeof item.recommendedFormat !== "string" || !item.recommendedFormat.trim()
        || item.recommendedFormat.length > fields.recommendedFormat.maxLength)) {
      fail(path+".recommendedFormat", item.recommendedFormat, "Use one optional recommendation only for files without a required format.", "OUTPUT_CONFLICT");
    }
    // Report independent conflicts even if another scalar field is malformed.
    const output = item as unknown as ConversationTaskIntent["deliverables"][number];
    if (kind === "none" && format !== undefined && action === "none" && surface === "conversation") {
      const message = "Inline answers have no file encoding. Remove format for text in the conversation, or select the requested file kind.";
      fail(path+".format", format, message, "OUTPUT_CONFLICT");
      fail(path+".kind", kind, message, "OUTPUT_CONFLICT");
      continue;
    }
    if (member(fields.kind.enum, kind) && member(fields.action.enum, action) && member(fields.surface.enum, surface)
      && (kind === "none" ? action !== "none" || surface !== "conversation" : action === "none" || surface !== "workspace_artifact")) {
      fail(path, item, path+" has conflicting kind, action, format or delivery surface. Inline outputs use kind=none without a format. A file requires a physical family and a file action.", "OUTPUT_CONFLICT");
      continue;
    }
    if (typeof format === "string" && member(fields.kind.enum, kind) && !artifactFormatMatchesKind(format, output.kind)) {
      const message = path+".format="+JSON.stringify(format)+" cannot be satisfied by a physical "+kind+" artifact. Preserve the requested encoding and correct the incompatible family or format.";
      fail(path+".kind", kind, message, "OUTPUT_CONFLICT");
      fail(path+".format", format, message, "OUTPUT_CONFLICT");
      continue;
    }
    if (diagnostics.length !== before) continue;
    if (surface === "workspace_artifact") {
      count += output.expectedArtifactCount;
      for (let ordinal = 1; ordinal <= output.expectedArtifactCount; ordinal++) {
        const concrete = artifactInstanceId(output.targetId, output.expectedArtifactCount, ordinal);
        if (!validTargetId(concrete)) {
          fail(path+".targetId", output.targetId, path+".targetId must be at most "+(fields.targetId.maxLength-2)+" characters for multiple artifacts.");
          break;
        }
        if (concreteIds.has(concrete)) fail(path+".targetId", output.targetId, "Expanded file identities must be unique.", "OUTPUT_CONFLICT");
        concreteIds.add(concrete);
      }
    }
    deliverables.push({ targetId: output.targetId, purpose: output.purpose.trim(), expectedArtifactCount: output.expectedArtifactCount,
      ...(output.recommendedFormat ? { recommendedFormat: output.recommendedFormat.trim() } : {}),
      action: output.action, kind: output.kind, ...(output.format === undefined ? {} : { format: output.format.trim() }), surface: output.surface });
  }
  if (count > inventory.maxItems) {
    for (const [i,item] of list.entries()) if (item?.surface === "workspace_artifact" && item.expectedArtifactCount > 1)
      fail("taskIntent.deliverables["+i+"].expectedArtifactCount", item.expectedArtifactCount, "Request at most "+inventory.maxItems+
        " workspace artifacts in total. Preserve explicit user cardinality.", "OUTPUT_COUNT_OUT_OF_RANGE");
  }
  if (!diagnostics.length && record.operation === "transform_artifact"
    && deliverables.some(item => item.action === "create")
    && deliverables.some(item => item.action === "transform" || item.action === "modify")) {
    const message = "Separate creations alongside a transformation require independent user outcomes. Select composite for independent outcomes or remove helper files from the inventory.";
    fail("taskIntent.operation", record.operation, message, "OUTPUT_CONFLICT");
    for (const [index, item] of deliverables.entries()) if (item.action === "create") {
      fail("taskIntent.deliverables[" + index + "]", item, message, "OUTPUT_CONFLICT");
      diagnostics[diagnostics.length - 1] = { ...diagnostics.at(-1)!, removable: true };
    }
  }
  if (!diagnostics.length && record.operation === "create_artifact" && count === 0) {
    const message = "create_artifact requires a file family. For an inline answer correct the operation.";
    fail("taskIntent.operation", record.operation, message, "OUTPUT_CONFLICT");
    fail("taskIntent.deliverables", list, message, "OUTPUT_CONFLICT");
  }
  if (diagnostics.length) return undefined;
  return { schema: contract.schema.enum[0], operation: record.operation,
    requiresExecution: record.requiresExecution, deliverables };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
