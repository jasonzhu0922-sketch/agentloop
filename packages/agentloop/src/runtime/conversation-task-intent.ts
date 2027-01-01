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
  if (!isRecord(proposal) || !Array.isArray(proposal.fileRequests)) return [];
  const inferred = resolverFileKind(undefined, reference);
  if (!inferred || inferred === "generic_file") return [];
  return proposal.fileRequests.flatMap((file, index) =>
    isRecord(file) && file.format == null && (file.kind === undefined || file.kind === inferred)
      ? [index] : []);
}

/** The Resolver selects an output-request clause. Runtime verifies its provenance;
 * input mentions elsewhere in the message cannot establish output encodings. */
function requestQuote(proposal: unknown, index: number, userTexts: readonly string[]): string | undefined {
  if (!isRecord(proposal) || !Array.isArray(proposal.fileRequests)) return;
  const quote = proposal.fileRequests[index]?.requestQuote;
  return typeof quote === "string" && quote.trim() && quote.length <= resolverFileFields.requestQuote.maxLength
    && userTexts.some(text => text.includes(quote)) ? quote : undefined;
}

export function mentionsDeliveryEncoding(clause: string, family: string): boolean {
  const aliases: Record<string, RegExp> = {
    html: /网页|页面|网站/u, xlsx: /工作簿|电子表格/u, txt: /纯文本/u, pptx: /\b(?:powerpoint|ppt)\b|幻灯片|演示文稿/iu,
  };
  return (clause.normalize("NFKC").match(/[a-z0-9][a-z0-9_+-]*/giu) ?? [])
    .some(token => canonicalArtifactFormatFamily(token) === family)
    || (Object.hasOwn(aliases, family) && aliases[family]!.test(clause));
}

export function groundDeliveryFormats(intent: ConversationTaskIntent, userTexts: readonly string[], prior?: ConversationTaskIntent,
  proposal?: unknown, acceptedOffers: readonly string[] = []): ConversationTaskIntent {
  return { ...intent, deliverables: intent.deliverables.map((item, index) => {
    if (item.surface === "conversation") return item;
    const { format, recommendedFormat, kind, ...base } = item;
    const proposed = format ?? recommendedFormat ?? (item.kind === "html" ? "html" : undefined);
    if (!proposed) return item;
    const family = canonicalArtifactFormatFamily(proposed);
    const inherited = prior?.deliverables.find(output => output.targetId === item.targetId && output.kind === item.kind);
    const clause = requestQuote(proposal, index, userTexts) ?? "";
    const offered = isRecord(proposal) && Array.isArray(proposal.fileRequests) ? proposal.fileRequests[index]?.acceptedOfferQuote : undefined;
    const accepted = clause && typeof offered === "string" && offered.trim() && offered.length <= resolverFileFields.acceptedOfferQuote.maxLength
      && acceptedOffers.some(text => text.includes(offered)) ? offered : "";
    const required = mentionsDeliveryEncoding(clause, family) || mentionsDeliveryEncoding(accepted, family)
      || (inherited?.format && canonicalArtifactFormatFamily(inherited.format) === family);
    if (required && !recommendedFormat) return item;
    // A recommendation cannot establish its derived family either.
    const requestedKind = isRecord(proposal) ? proposal.fileRequests?.[index]?.kind : kind;
    return { ...base, ...(requestedKind === kind && kind !== undefined && kind !== "html" ? { kind } : {}), recommendedFormat: proposed };
  }) };
}

/** Reserve explicit and retained identities before allocating IDs for new outputs. */
function bindDeliveryIdentities(outputs: unknown[], prior: ConversationTaskIntent | undefined) {
  const explicit = new Set(outputs.flatMap(item => isRecord(item) && validTargetId(item.targetId) ? [item.targetId] : []));
  const occupied = new Set(explicit);
  const retained = outputs.map(item => {
    if (!isRecord(item) || item.targetId !== undefined) return item;
    const matches = (prior?.deliverables ?? []).filter(old => !occupied.has(old.targetId) &&
      old.surface === item.surface && old.purpose === (typeof item.purpose === "string" ? item.purpose.trim() : item.purpose)
      && old.action === item.action && old.expectedArtifactCount === item.expectedArtifactCount);
    if (matches.length !== 1) return item;
    occupied.add(matches[0]!.targetId);
    return { ...item, targetId: matches[0]!.targetId };
  });
  const unmatchedChat = retained.flatMap((item, index) =>
    isRecord(item) && item.surface === "conversation" && item.targetId === undefined ? [index] : []);
  const priorChat = prior?.deliverables.filter(item => item.surface === "conversation" && !occupied.has(item.targetId)) ?? [];
  if (unmatchedChat.length === 1 && priorChat.length === 1) {
    const index = unmatchedChat[0]!;
    retained[index] = { ...retained[index] as Record<string, unknown>, targetId: priorChat[0]!.targetId };
  }
  // Removed IDs remain reserved so that a new output cannot inherit an old receipt.
  const reserve = (id: string, count: unknown) => {
    occupied.add(id);
    if (validOutputCount(count)) for (let ordinal = 1; ordinal <= count; ordinal++)
      occupied.add(artifactInstanceId(id, count, ordinal));
  };
  for (const item of [...prior?.deliverables ?? [], ...retained])
    if (isRecord(item) && validTargetId(item.targetId)) reserve(item.targetId, item.expectedArtifactCount);
  let file = 0, chat = 0;
  return retained.map((item, index) => {
    if (!isRecord(item) || item.targetId !== undefined) return item;
    file = Math.max(file, index);
    let targetId: string;
    const count = validOutputCount(item.expectedArtifactCount) ? item.expectedArtifactCount : 1;
    do {
      targetId = item.surface === "conversation" ? (chat++ === 0 ? "answer" : "answer-" + (chat - 1)) : "output-" + ++file;
    } while (occupied.has(targetId) || Array.from({ length: count }, (_, index) => artifactInstanceId(targetId, count, index + 1))
      .some(id => occupied.has(id)));
    reserve(targetId, count);
    return { ...item, targetId };
  });
}

/** The inventory inherits the decision's authoritative request. Optional
 * narrower source claims are verified without deciding the inventory again. */
export function fileRequestDiagnostics(task: ConversationTaskIntent, proposal: unknown, userTexts: readonly string[],
  prior?: ConversationTaskIntent): PlanDiagnostic[] {
  if (!isRecord(proposal) || !Array.isArray(proposal.fileRequests)) return [];
  const files = proposal.fileRequests;
  return task.deliverables.flatMap((item, index) => {
    if (item.surface === "conversation") return [];
    const inherited = prior?.deliverables.some(output => output.surface === item.surface && output.targetId === item.targetId
      && output.purpose === item.purpose && output.kind === item.kind && output.action === item.action
      && output.expectedArtifactCount === item.expectedArtifactCount
      && output.format === item.format && output.recommendedFormat === item.recommendedFormat);
    if (inherited || requestQuote(proposal, index, userTexts)) return [];
    const quote = files[index]?.requestQuote;
    // The Resolver's inventory is the semantic decision. Its authority is the
    // current request/accepted answers already bound to the decision, not a
    // second copy of the same user words on every file. Optional quotes select
    // a narrower source (notably an encoding instruction); explicit conflicts
    // still return to the owner of that choice.
    if (quote === undefined) return [];
    return [{ ...planDiagnosticAt(["taskIntent", "fileRequests", index, "requestQuote"], quote,
      "requestQuote does not match the current user request or accepted answer. Only a resumed unexecuted request admits its original clause. Select the exact current clause; do not concatenate history or quote the prior assistant. Correct this source field; preserve the file inventory and unrelated decisions."),
      code: "INVALID_OUTPUT_SOURCE" }];
  });
}

/** Generated IDs distinguish rows, not user requests. Compare normalized
 * file contracts before binding targets, retaining explicitly addressed
 * families (e.g. distinct time scopes) and the user's requested counts. */
export function duplicateFileDiagnostics(task: ConversationTaskIntent, proposal: unknown): PlanDiagnostic[] {
  if (!isRecord(proposal) || !Array.isArray(proposal.fileRequests)) return [];
  const requested = proposal.fileRequests;
  const seen = new Map<string, number>();
  return task.deliverables.flatMap((output, index) => {
    if (output.surface !== "workspace_artifact" || requested[index]?.targetId !== undefined) return [];
    const key = JSON.stringify([output.purpose, output.kind, output.format, output.recommendedFormat,
      output.action, output.expectedArtifactCount, output.ifMatches]);
    const first = seen.get(key);
    if (first === undefined) {
      seen.set(key, index);
      return [];
    }
    return [{ ...planDiagnosticAt(["taskIntent", "fileRequests", index], requested[index],
      `This is the same file as entry ${first} after defaults. Remove the duplicate or distinguish the separately requested output by its actual purpose. Preserve the requested number of files.`),
      code: "DUPLICATE_OUTPUT", removable: true }];
  });
}

export function resolveTaskIntent(value: unknown, mode: unknown, effectiveGoal: string, authority?: {
  conditionalDelivery?: boolean;
  readonly userTexts: readonly string[];
  readonly prior?: ConversationTaskIntent;
  readonly acceptedOffers?: readonly string[];
  readonly inheritOmitted?: boolean;
}) {
  // On a continuation the prior inventory is already authoritative. A
  // regenerated name, paraphrase or omitted encoding is not a delivery edit.
  const retained = authority?.inheritOmitted && authority.prior;
  const priorFiles = retained && retained.deliverables.filter(item => item.surface === "workspace_artifact");
  const restatement = priorFiles && priorFiles.length > 0 && isRecord(value) && Array.isArray(value.fileRequests)
    && (value.conversationOutputs === undefined || Array.isArray(value.conversationOutputs) && !value.conversationOutputs.length) && !value.deliveryChangeQuote
    && (!value.fileRequests.length || value.fileRequests.length === priorFiles.length
      && value.fileRequests.every((item: unknown, index: number) => {
        const previous = priorFiles[index]!;
        return isRecord(item) && !item.acceptedOfferQuote && !item.ifMatches
          && (!item.action || item.action === previous.action)
          && (item.expectedArtifactCount === undefined || item.expectedArtifactCount === previous.expectedArtifactCount)
          && (item.kind === undefined || item.kind === previous.kind)
          && (item.format == null || typeof item.format === "string" && previous.format !== undefined
            && canonicalArtifactFormatFamily(item.format) === canonicalArtifactFormatFamily(previous.format));
      }));
  if ((value === undefined || restatement) && authority?.inheritOmitted && authority.prior)
    return { intent: parseConversationTaskIntent({
      ...authority.prior, requiresExecution: mode === "execute" || authority.prior.requiresExecution,
    }), diagnostics: [] };
  const diagnostics: PlanDiagnostic[] = [];
  const invalid = reportInvalid(diagnostics);
  if (!isRecord(value)) {
    invalid("taskIntent", value, "Declare the requested file inventory; use {fileRequests:[]} when no file is required.", "INVALID_OUTPUT_TYPE");
    return { diagnostics };
  }
  const { fileRequests: requested, conversationOutputs, operation } = value;
  const filesDeclared = Array.isArray(requested) && requested.length > 0;
  const rejectUnknownFields = (record: Record<string, unknown>, properties: object, path: readonly (string | number)[]) => {
    for (const key of Object.keys(record)) if (!Object.hasOwn(properties, key)) diagnostics.push({
      ...planDiagnosticAt([...path, key], record[key], "Remove a field that this decision does not accept."),
      code: "UNKNOWN_OUTPUT_FIELD", removable: true,
    });
  };
  rejectUnknownFields(value, RESOLVER_TASK_INTENT_SCHEMA.properties, ["taskIntent"]);
  if (!Array.isArray(requested)) {
    invalid("taskIntent.fileRequests", requested, "Declare every requested or user-accepted file, independently of the work category. Use [] only when no file is required.", "INVALID_OUTPUT_TYPE");
  } else if (requested.length > inventory.maxItems) {
    invalid("taskIntent.fileRequests", requested,
      "Declare at most " + inventory.maxItems + " requested file families; use [] when no file is required.", "OUTPUT_COUNT_OUT_OF_RANGE");
  }
  if (member(fileOperations, operation)) {
    diagnostics.push({ ...planDiagnostic("taskIntent.operation", operation,
      "Remove the file category. Declare each requested file and its action once in fileRequests."),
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
    const path = "taskIntent.fileRequests[" + index + "]";
    if (item.surface === "conversation" || item.kind === "none" || item.action === "none") {
      invalid(path, item, "fileRequests accepts files only. Omit taskIntent when delivery is unchanged; use fileRequests=[] for a user-requested chat-only replacement.", "OUTPUT_CONFLICT");
      continue;
    }
    rejectUnknownFields(item, authority?.conditionalDelivery ? { ...resolverFileFields, ifMatches: fields.ifMatches } : resolverFileFields, ["taskIntent", "fileRequests", index]);
    if (authority?.conditionalDelivery && typeof item.ifMatches !== "boolean") invalid(path + ".ifMatches", item.ifMatches,
      "Decide if a complete no-match calls for an inline finding (true) or the file is required regardless (false).", "MISSING_OUTPUT_FIELD");
    if (item.format === undefined) invalid(path, item,
      "Preserve this file. Specify the requested encoding or use format=null when open.", "MISSING_OUTPUT_FIELD");
    if (item.kind !== undefined && !member(resolverFileFields.kind.enum, item.kind)) invalid(path + ".kind", item.kind,
      "Omit kind unless the user specified a file family. Runtime derives the family of a concrete format.", "INVALID_OUTPUT_TYPE");
  }
  // Work classification never removes a declared delivery obligation.
  if (filesDeclared && mode === "reply") {
    invalid("mode", mode, "File delivery requires execute. For a chat answer, remove the file declaration.", "OUTPUT_CONFLICT");
    invalid("taskIntent", value, "Declare a file only if the user asked to receive one.", "OUTPUT_CONFLICT");
    return { diagnostics: diagnostics.filter(d => d.pointer === "/mode" || d.pointer === "/taskIntent") };
  }
  if (diagnostics.some(d => d.pointer === "/taskIntent/operation" || d.pointer === "/taskIntent/fileRequests" || d.pointer.startsWith("/taskIntent/conversationOutputs"))) return { diagnostics };
  const files = Array.isArray(requested) ? requested.map(item => isRecord(item) ? ({
    ...(item.targetId === undefined ? {} : { targetId: item.targetId }),
    kind: resolverFileKind(item.kind, item.format), purpose: item.purpose,
    ...(item.ifMatches === true ? { ifMatches: true } : {}),
    ...(item.format == null ? {} : { format: item.format }),
    expectedArtifactCount: item.expectedArtifactCount === undefined ? 1 : item.expectedArtifactCount,
    surface: "workspace_artifact",
    action: item.action === undefined ? "create" : item.action,
  }) : item) : [];
  const purpose = effectiveGoal.trim();
  const chatPurposes: string[] = Array.isArray(conversationOutputs) && conversationOutputs.length ? conversationOutputs : filesDeclared ? [] :
    [purpose && purpose.length <= fields.purpose.maxLength ? purpose : "Answer the current user request."];
  const inline = chatPurposes.map((text, index) => ({
    ...(!authority?.prior && chatPurposes.length > 1 ? { targetId: "answer-" + index } : {}), purpose: text,
    expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation",
  }));
  const inferred = !filesDeclared ? "answer"
    : inline.length || files.some(item => item?.action === "create") && files.some(item => item?.action === "modify" || item?.action === "transform") ? "composite"
    : files.some(item => item?.action === "modify" || item?.action === "transform") ? "transform_artifact" : "create_artifact";
  let normalized = parseConversationTaskIntent({ schema: contract.schema.enum[0],
    operation: operation === undefined ? inferred : operation, requiresExecution: mode === "execute",
    deliverables: bindDeliveryIdentities([...files, ...inline], authority?.prior) }, undefined, diagnostics);
  if (normalized && authority) {
    normalized = parseConversationTaskIntent(groundDeliveryFormats(normalized, authority.userTexts, authority.prior,
      value, authority.acceptedOffers), undefined, diagnostics);
    if (normalized) {
      const requests = fileRequestDiagnostics(normalized, value, authority.userTexts, authority.prior);
      diagnostics.push(...requests, ...duplicateFileDiagnostics(normalized, value)
        .filter(issue => !requests.some(other => other.pointer === issue.pointer)));
      const weakened = normalized.deliverables.some(item => item.ifMatches && authority.prior?.deliverables.some(old =>
        old.targetId === item.targetId && old.surface === "workspace_artifact" && !old.ifMatches));
      const removedFiles = weakened || authority.inheritOmitted && !(filesDeclared && files.every((_: unknown, index: number) =>
        !!requestQuote(value, index, authority.userTexts))) && authority.prior?.deliverables.some(old =>
        old.surface === "workspace_artifact" && !normalized!.deliverables.some(item => item.targetId === old.targetId));
      const deliveryQuote = value.deliveryChangeQuote;
      if (removedFiles && !(typeof deliveryQuote === "string" && deliveryQuote.trim() && deliveryQuote.length <= 500
          && authority.userTexts.some(text => text.includes(deliveryQuote)))) diagnostics.push(
        planDiagnostic("taskIntent.deliveryChangeQuote", deliveryQuote, "Quote the current user clause replacing or removing the prior files."));
    }
  }
  // Canonical projection can also detect a downstream conflict for the same
  // field. Present each editable path only once, and never alongside its parent.
  for (const diagnostic of diagnostics) {
    // Diagnostics point to the writable proposal, never to Canonical's read-only inventory.
    if (diagnostic.pointer.startsWith("/taskIntent/deliverables")) {
      Object.assign(diagnostic, { pointer: diagnostic.pointer.replace("/taskIntent/deliverables", "/taskIntent/fileRequests"),
        expected: diagnostic.expected.replaceAll("taskIntent.deliverables", "taskIntent.fileRequests"),
        path: diagnostic.path.replace("taskIntent.deliverables", "taskIntent.fileRequests"),
        allowedPaths: diagnostic.allowedPaths.map(path => path.replace("taskIntent.deliverables", "taskIntent.fileRequests")) });
    }
  }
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
    if (item.ifMatches !== undefined && (item.ifMatches !== true || action !== "create" || surface !== "workspace_artifact"
      || format !== undefined || kind !== undefined || n !== 1)) {
      fail(path+".ifMatches", item.ifMatches, "Conditional creation requires one new output with open format and family. Preserve explicit file requirements and set ifMatches=false.", "OUTPUT_CONFLICT");
    }
    if (!validTargetId(targetId))
      fail(path+".targetId", targetId, path+".targetId must match "+fields.targetId.pattern+" with at most "+fields.targetId.maxLength+" characters.");
    else if (targetIds.has(targetId)) fail(path+".targetId", targetId, path+".targetId must be unique across taskIntent.deliverables.");
    else targetIds.add(targetId);
    if (typeof purpose !== "string" || !purpose.trim() || purpose.length > fields.purpose.maxLength)
      fail(path+".purpose", purpose, path+".purpose must be a non-empty string no longer than "+fields.purpose.maxLength+" characters.", "INVALID_OUTPUT_TYPE");
    for (const key of ["action", "kind", "surface"] as const) {
      if (key === "kind" && kind === undefined && surface === "workspace_artifact" && format === undefined) continue;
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
    if (member(fields.action.enum, action) && member(fields.surface.enum, surface)
      && (kind === "none" ? action !== "none" || surface !== "conversation" : action === "none" || surface !== "workspace_artifact")) {
      fail(path, item, path+" has conflicting kind, action, format or delivery surface. Inline outputs use kind=none without a format. A file uses a file action and may omit kind and format when neither was specified.", "OUTPUT_CONFLICT");
      continue;
    }
    if (typeof format === "string" && member(fields.kind.enum, kind) && !artifactFormatMatchesKind(format, kind)) {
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
      ...(output.ifMatches ? { ifMatches: true as const } : {}),
      ...(output.recommendedFormat ? { recommendedFormat: output.recommendedFormat.trim() } : {}),
      action: output.action, ...(output.kind === undefined ? {} : { kind: output.kind }),
      ...(output.format === undefined ? {} : { format: output.format.trim() }), surface: output.surface });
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
