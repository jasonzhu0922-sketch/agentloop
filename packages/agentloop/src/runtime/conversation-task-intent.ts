import { planDiagnostic, planDiagnosticAt, type PlanDiagnostic } from "../planning/plan-diagnostics.ts";
import type { ConversationTaskIntent } from "./task-intent.ts";
import { canonicalArtifactFormatFamily } from "../shared/artifact-format.ts";
import { contract, inventory, fields, fileKinds, resolverFileFields, RESOLVER_TASK_INTENT_SCHEMA } from "./resolver-delivery-schema.ts";
export { CONVERSATION_TASK_INTENT_SCHEMA, RESOLVER_TASK_INTENT_SCHEMA } from "./resolver-delivery-schema.ts";
import { artifactFormatMatchesKind } from "./tool-progress-policy.ts";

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

export function conversationTaskMutatesArtifact(intent: ConversationTaskIntent | undefined): boolean {
  return intent?.operation === "transform_artifact"
    || intent?.deliverables.some((deliverable) => deliverable.surface === "workspace_artifact"
      && (deliverable.action === "modify" || deliverable.action === "transform")) === true;
}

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

/** An open encoding leaves the file request itself as the source. Reuse
 * purpose for that clause instead of asking for a second attestation.
 * The Resolver owns the meaning of the clause, including accepted offers. */
export function fileRequestDiagnostics(task: ConversationTaskIntent, proposal: unknown, userTexts: readonly string[], additionalCreationsOnly = false): PlanDiagnostic[] {
  if (!isRecord(proposal) || !Array.isArray(proposal.deliverables)) return [];
  const files = proposal.deliverables;
  const issues: PlanDiagnostic[] = [];
  const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
  const sources = userTexts.map(normalize);
  for (const [index, item] of task.deliverables.entries()) {
    if (additionalCreationsOnly && item.action !== "create") continue;
    if (item.surface === "conversation" || item.format || sources.some(text => text.includes(normalize(item.purpose)))) continue;
    issues.push({ ...planDiagnosticAt(["taskIntent", "deliverables", index], files[index],
      additionalCreationsOnly ? "Separate creations alongside a transformation require an independent user request. Remove helper files or identify the additional requested output."
      : "No user clause identifies this file. Remove it for a conversational result. If the user requested a file without specifying its encoding, quote that request in purpose and use kind with format=null."),
      code: "UNSUPPORTED_FILE_REQUEST", removable: true });
  }
  return issues;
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
  }
  if (member(fileOperations, operation)) {
    diagnostics.push({ ...planDiagnostic("taskIntent.operation", operation,
      "Remove the file category. Declare each requested file and its action once in deliverables."),
      code: "OUTPUT_CONFLICT", removable: true });
  }
  if (conversationOutputs !== undefined) {
    if (!Array.isArray(conversationOutputs)) {
      invalid("taskIntent.conversationOutputs", conversationOutputs, "Provide a list of independently requested chat outputs.", "INVALID_OUTPUT_TYPE");
    } else if (conversationOutputs.length + (Array.isArray(requested) ? requested.length : 0) > inventory.maxItems) {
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
  if (diagnostics.some(d => d.pointer === "/taskIntent/operation" || d.pointer === "/taskIntent/deliverables" || d.pointer.startsWith("/taskIntent/conversationOutputs"))) return { diagnostics };
  const files = Array.isArray(requested) ? requested.map((item, index) => isRecord(item) ? ({
    targetId: item.targetId === undefined ? "output-" + (index + 1) : item.targetId,
    kind: resolverFileKind(item.kind, item.format), purpose: item.purpose,
    ...(item.format == null ? {} : { format: item.format }),
    expectedArtifactCount: item.expectedArtifactCount === undefined ? 1 : item.expectedArtifactCount,
    surface: "workspace_artifact",
    action: item.action === undefined ? "create" : item.action,
  }) : item) : [];
  const purpose = effectiveGoal.trim();
  const chatPurposes: string[] = Array.isArray(conversationOutputs) && conversationOutputs.length ? conversationOutputs : filesDeclared ? [] :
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
  if (!diagnostics.length && member(fileOperations, record.operation) && count === 0) {
    const message = record.operation + " requires a file family. For an inline answer correct the operation.";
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
