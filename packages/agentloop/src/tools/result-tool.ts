import { createHash } from "node:crypto";
import { defineToolOutput } from "../runtime/tool-output-protocol.ts";
import { AppError, badRequest, forbidden, notFound } from "../shared/errors.ts";
import type { RuntimeResultRepository } from "../runtime/runtime-result-repository.ts";
import { isRuntimeResultId, RUNTIME_RESULT_ID_PATTERN, type RuntimeResultRef } from "../runtime/runtime-result.ts";
import type { RuntimeTool } from "./tool-registry.ts";

export const RESULT_READER_NAME = "read_result";
const MAX_RESULT_WINDOW_CHARACTERS = 12_000;
const MAX_RESULT_ARRAY_ITEMS = 200;

// Missing and inaccessible sources must remain indistinguishable.
function unavailableResult(resultId: string) {
  return new AppError("NOT_FOUND", "Runtime result not found", 404, {
    schema: "agentloop.resultReadDiagnostic/v1", namespace: "runtime_result_envelope",
    reason: "source_unavailable", resultId,
    repair: "Check the exact Result reference and current work inputs. Changing the view or window cannot grant access. If this input is required, request a work change or report the missing input.",
  });
}

interface ReadResultInput {
  readonly resultId: string;
  readonly view: "result" | "step_history" | "producer_exchange";
  readonly toolCallId?: string;
  readonly assistantEventSeq?: number;
  readonly pointer?: string;
  readonly offset: number;
  readonly limit: number;
  readonly characterOffset: number;
  readonly characterLimit: number;
}

/** Read a bounded exact window from an authorized Runtime-owned result. */
export function createResultTool(repository: RuntimeResultRepository, options?: { readonly resolveEventData: (data: Readonly<Record<string, unknown>>, context: import("./tool-registry.ts").ToolExecutionContext) => Promise<Readonly<Record<string, unknown>>> }): RuntimeTool<ReadResultInput> {
  const tool: RuntimeTool<ReadResultInput> = {
    name: RESULT_READER_NAME,
    scopeRole: "base",
    assessmentResult: { kind: "context" },
    effect: "read",
    description: "Read bounded exact windows of authorized committed Runtime evidence without replaying producers or restoring revoked access. Copy nextRead to continue; history views do not consume dependency Results.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["resultId"],
      properties: {
        view: { type: "string", enum: ["result", "step_history", "producer_exchange"], description: "Defaults to result. step_history with /entries locates current-Step calls; producer_exchange requires toolCallId for an exact exchange." },
        toolCallId: { type: "string", minLength: 1, maxLength: 200 },
        assistantEventSeq: { type: "integer", minimum: 1, description: "Exact history index event sequence to disambiguate a reused ToolCall id" },
        resultId: {
          type: "string",
          minLength: 39,
          maxLength: 39,
          pattern: RUNTIME_RESULT_ID_PATTERN,
          description: "Complete opaque resultId copied exactly from agentloop.resultRef/v1; abbreviated prefixes are invalid.",
        },
        pointer: { type: "string", minLength: 1, maxLength: 2_000, description: "JSON Pointer into the persisted Result (for commands /stdout or /stderr). Copy resultPointer from file-read receipts; sourcePointer belongs to the original file." },
        offset: { type: "integer", minimum: 0, description: "Array offset in the persisted Result window, not the original source offset; defaults to 0." },
        limit: { type: "integer", minimum: 1, maximum: MAX_RESULT_ARRAY_ITEMS, description: "Maximum array items per window. Defaults to 50. Follow nextRead when the character budget fits fewer items." },
        characterOffset: { type: "integer", minimum: 0 },
        characterLimit: { type: "integer", minimum: 1, maximum: MAX_RESULT_WINDOW_CHARACTERS },
      },
    },
    observation: {
      capture: async (context, input) => {
        const { runId, planId, stepId, actorUserId, conversationId } = context.grant;
        if (!planId || !stepId) throw forbidden("Runtime result access requires a Plan-step-scoped Runtime grant");
        const record = await repository.readAuthorized({ resultId: input.resultId, runId, planId, stepId, actorUserId, conversationId });
        if (!record) throw unavailableResult(input.resultId);
        const version = record.payload.sha256 ?? createHash("sha256").update(record.payload.content).digest("hex");
        // The actual returned ranges and values below define observation
        // equality. Requested limits alone never manufacture a new fact.
        return { capability: RESULT_READER_NAME, recipeVersion: "runtime-result-window/v1", implementationVersion: "1",
          arguments: { view: input.view, pointer: input.pointer },
          dependencies: [], sourceScope: { runId, planId, stepId, conversationId, resultId: input.resultId, version,
            view: input.view, toolCallId: input.toolCallId, assistantEventSeq: input.assistantEventSeq } };
      },
      selections: (_input, result: any) => [
        { pointer: "/sourceResultRef", role: "scope" }, { pointer: "/source", role: "scope" },
        ...["pointer", "offset", "characterOffset"].filter(key => Object.hasOwn(result, key)).map(key => ({ pointer: `/${key}`, role: "scope" as const })),
        ...["returnedItems", "totalItems", "nextOffset", "returnedCharacters", "nextCharacterOffset"].filter(key => Object.hasOwn(result, key)).map(key => ({ pointer: `/${key}`, role: "completeness" as const })),
        { pointer: Object.hasOwn(result, "value") ? "/value" : "/content", role: "value" },
      ],
    },
    executionMode: "parallel",
    // The selected window is bounded before JSON escaping adds transport bytes.
    maxResultCharacters: MAX_RESULT_WINDOW_CHARACTERS * 6 + 32_000,
    replaySafe: true,
    availableDuringCompletionPreparation: true,
    publishesRuntimeResult: false,
    parse(input: unknown): ReadResultInput {
      if (input === null || typeof input !== "object" || Array.isArray(input)) throw badRequest("arguments must be an object");
      const value = input as Record<string, unknown>;
      const unknown = Object.keys(value).find(key => !["resultId", "view", "toolCallId", "assistantEventSeq", "pointer", "offset", "limit", "characterOffset", "characterLimit"].includes(key));
      if (unknown === "itemOffset" || unknown === "itemCount") {
        throw badRequest(`read_result.${unknown} is not allowed. For an array in the committed Result, use its resultId, pointer, offset and limit. For a saved file, copy its computer_read_file continuation with select.queries.`);
      }
      if (unknown !== undefined) throw badRequest(`read_result.${unknown} is not allowed; file paths and selectors belong to computer_read_file`);
      const resultId = typeof value.resultId === "string" ? value.resultId.trim() : "";
      if (!isRuntimeResultId(resultId)) {
        throw badRequest("resultId must be the complete opaque Runtime result id from agentloop.resultRef/v1; abbreviated prefixes are invalid");
      }
      const view = value.view ?? "result";
      if (!["result", "step_history", "producer_exchange"].includes(String(view))) throw badRequest("Unknown Result view");
      const toolCallId = value.toolCallId === undefined ? undefined : requireString(value.toolCallId, "toolCallId");
      if (toolCallId !== undefined && (toolCallId.length > 200 || view !== "producer_exchange")) throw badRequest("toolCallId requires producer_exchange view");
      if (value.assistantEventSeq !== undefined && view !== "producer_exchange") throw badRequest("assistantEventSeq requires producer_exchange view");
      const pointer = value.pointer === undefined ? undefined : requireString(value.pointer, "pointer");
      return {
        resultId,
        view: view as ReadResultInput["view"],
        ...(toolCallId === undefined ? {} : { toolCallId }),
        ...(value.assistantEventSeq === undefined ? {} : { assistantEventSeq: boundedInteger(value.assistantEventSeq, "assistantEventSeq", 1, Number.MAX_SAFE_INTEGER, 1) }),
        ...(pointer === undefined ? {} : { pointer }),
        offset: boundedInteger(value.offset, "offset", 0, Number.MAX_SAFE_INTEGER, 0),
        limit: boundedInteger(value.limit, "limit", 1, MAX_RESULT_ARRAY_ITEMS, 50),
        characterOffset: boundedInteger(value.characterOffset, "characterOffset", 0, Number.MAX_SAFE_INTEGER, 0),
        characterLimit: boundedInteger(value.characterLimit, "characterLimit", 1, MAX_RESULT_WINDOW_CHARACTERS, MAX_RESULT_WINDOW_CHARACTERS),
      };
    },
    async execute(context, input) {
      let valueCapacity = MAX_RESULT_WINDOW_CHARACTERS;
      if (context.readAdmission && !context.readAdmission.fits) {
        const allowed = context.readAdmission.take(MAX_RESULT_WINDOW_CHARACTERS);
        if (allowed < 1) throw badRequest("Context Result read capacity exhausted; batch reads or increase the model window", { reason: "read_capacity_insufficient" });
        input = { ...input, characterLimit: Math.min(input.characterLimit, allowed) };
        valueCapacity = allowed;
      }
      const planId = context.grant.planId;
      const stepId = context.grant.stepId;
      if (planId === undefined || stepId === undefined) {
        throw forbidden("Runtime result access requires a Plan-step-scoped Runtime grant");
      }
      const record = await repository.readAuthorized({
        resultId: input.resultId,
        runId: context.grant.runId,
        planId,
        stepId,
        actorUserId: context.grant.actorUserId,
        ...(context.grant.conversationId === undefined ? {} : { conversationId: context.grant.conversationId }),
      });
      if (record === undefined) throw unavailableResult(input.resultId);
      let payload = record.payload;
      if (input.view !== "result") {
        let history = await repository.readHistoryAuthorized({ resultId: input.resultId,
          runId: context.grant.runId, planId, stepId, actorUserId: context.grant.actorUserId,
          conversationId: context.grant.conversationId,
          assistantEventSeq: input.assistantEventSeq,
          ...(input.view === "producer_exchange" ? { toolCallId: input.toolCallId ?? record.producer.toolCallId } : {}) });
        if (!history) throw notFound("Authorized execution history");
        if (input.view === "producer_exchange" && history.assistant && typeof history.assistant === "object") {
          const assistant = history.assistant as Record<string, unknown>;
          const call = assistant.toolCall as Record<string, unknown>;
          if (options) {
            const resolved = await options.resolveEventData(call, context);
            history = { ...history, assistant: { ...assistant, toolCall: resolved } };
          } else if (call.argumentsRef !== undefined) {
            history = { ...history, gaps: [...(Array.isArray(history.gaps) ? history.gaps : []), "Exact arguments require the host's ToolArgumentsReferenceStore resolver; the displayed arguments are a projection."] };
          }
        }
        const content = JSON.stringify(history);
        payload = { ...record.payload, resultSchema: String(history.schema), content, contentFormat: "json", characters: content.length, bytes: Buffer.byteLength(content) };
      }
      const resultVersion = input.view === "result" ? record.payload.sha256 ?? createHash("sha256").update(payload.content).digest("hex") : createHash("sha256").update(payload.content).digest("hex");
      const source = {
        view: input.view,
        producer: record.producer,
        version: resultVersion,
        kind: record.kind,
        ...(record.producer.toolName === undefined ? {} : { toolName: record.producer.toolName }),
        ...(payload.resultSchema === undefined ? {} : { resultSchema: payload.resultSchema }),
        contentFormat: payload.contentFormat,
        characters: payload.characters,
        bytes: payload.bytes,
      };
      if (input.pointer === undefined) {
        return readTextWindow(payload.content, record.ref, source, input.characterOffset, input.characterLimit);
      }
      if (payload.contentFormat !== "json") {
        return {
          ...readTextWindow(payload.content, record.ref, source, input.characterOffset, input.characterLimit),
          pointer: input.pointer,
          pointerApplied: false,
          repair: "Text Runtime results do not have JSON pointer selectors. The pointer was ignored; use characterOffset/characterLimit or omit pointer on the next read.",
        };
      }
      const document = JSON.parse(payload.content) as unknown;
      let selected: unknown;
      try {
        selected = resolveJsonPointer(document, input.pointer);
      } catch (error) {
        if (error instanceof Error && /pointer does not exist|pointer array index is out of range/u.test(error.message)) {
          throw jsonResultPointerDiagnostic(document, input, resultVersion);
        }
        throw error;
      }
      const selectedArray = Array.isArray(selected) ? selected : undefined;
      if (typeof selected === "string") {
        return {
          ...readTextWindow(selected, record.ref, source, input.characterOffset, input.characterLimit),
          pointer: input.pointer,
          pointerApplied: true,
        };
      }
      const array = selectedArray !== undefined;
      let value = selectedArray === undefined
        ? selected
        : selectedArray.slice(input.offset, input.offset + input.limit);
      if (selectedArray) {
        // limit is an upper bound. Preserve item boundaries and keep an
        // oversized next item at its original offset for child navigation.
        let size = 2, count = 0;
        for (const item of value as unknown[]) {
          size += JSON.stringify(item).length + (count ? 1 : 0);
          if (size > valueCapacity) break;
          count++;
        }
        if (!count && selectedArray.length > input.offset) {
          if (valueCapacity < MAX_RESULT_WINDOW_CHARACTERS) throw badRequest("One required Result item exceeds context read capacity; select child pointers or use a larger window", {
            reason: "necessary_item_exceeds_capacity", resultId: input.resultId, pointer: input.pointer, valueCapacity });
          const item = [selectedArray[input.offset]];
          throw oversizedJsonSelection(input, item, JSON.stringify(item).length, valueCapacity, resultVersion);
        }
        value = (value as unknown[]).slice(0, count);
      }
      const serialized = JSON.stringify(value);
      if (serialized.length > valueCapacity) {
        throw oversizedJsonSelection(input, value, serialized.length, valueCapacity, resultVersion);
      }
      return {
        schema: "agentloop.resultRead/v1",
        sourceResultRef: record.ref,
        source,
        pointer: input.pointer,
        ...jsonReadSourceWindow(document, input.pointer),
        ...(array ? {
          offset: input.offset,
          limit: input.limit,
          returnedItems: (value as unknown[]).length,
          totalItems: selectedArray.length,
          nextOffset: input.offset + (value as unknown[]).length < selectedArray.length
            ? input.offset + (value as unknown[]).length
            : null,
        } : {}),
        value,
      };
    },
  };
  return { ...tool, async execute(context, input) {
    const result = await tool.execute(context, input) as Record<string, any>;
    const receipt = () => {
    const character = typeof result.nextCharacterOffset === "number";
    const next = character ? result.nextCharacterOffset : result.nextOffset;
    const nextRead = typeof next === "number" ? {
      name: RESULT_READER_NAME,
      arguments: { resultId: input.resultId, ...(input.view === "result" ? {} : { view: input.view }),
        ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
        ...(input.assistantEventSeq === undefined ? {} : { assistantEventSeq: input.assistantEventSeq }),
        ...(result.pointerApplied === false || input.pointer === undefined ? {} : { pointer: input.pointer }),
        ...(character ? { characterOffset: next, characterLimit: input.characterLimit }
          : { offset: next, limit: input.limit }) },
    } : null;
    return { ...result, nextRead, toolOutput: defineToolOutput({
      operation: { status: "succeeded" },
      content: { completeness: typeof next === "number" || (result.characterOffset ?? result.offset ?? 0) > 0 ? "partial" : "complete",
        scope: { resultId: input.resultId, view: input.view, version: result.source.version,
          ...(typeof result.content === 'string' ? { window: { unit: 'characters', offset: result.characterOffset, returned: result.returnedCharacters } }
            : Array.isArray(result.value) && typeof result.returnedItems === 'number'
              ? { window: { unit: 'items', offset: result.offset, returned: result.returnedItems } } : {}),
          ...(result.pointerApplied === false || input.pointer === undefined ? {} : { pointer: input.pointer }) } },
      ...(nextRead ? { continuation: { state: "ready", actions: [nextRead] } } : {}),
    }) };
    };
    const admission = context.readAdmission;
    if (admission?.fits && admission.commit) {
      while (!admission.fits(JSON.stringify(receipt()))) {
        if (Array.isArray(result.value) && result.value.length > 1) {
          result.value = result.value.slice(0, -1);
          result.returnedItems = result.value.length;
          result.nextOffset = (result.offset ?? input.offset) + result.value.length;
        } else if (typeof result.content === "string" && result.content.length > 1) {
          result.content = result.content.slice(0, Math.floor(result.content.length / 2));
          result.returnedCharacters = result.content.length;
          result.nextCharacterOffset = input.characterOffset + result.content.length;
          result.complete = false;
        } else throw badRequest("Required Result selection or minimum receipt exceeds context capacity; select children or use a larger model window", {
          reason: "necessary_item_exceeds_capacity", resultId: input.resultId, pointer: input.pointer, sourcePreserved: true });
      }
      if (!admission.commit(JSON.stringify(receipt()))) throw badRequest("Context Result capacity changed during admission", { reason: "read_capacity_insufficient" });
    }
    return receipt();
  } };
}

function oversizedJsonSelection(input: ReadResultInput, value: unknown, characters: number, maximum: number, version: string) {
  const pointer = input.pointer!;
  const array = Array.isArray(value);
  const reason = array ? "array_item_too_large" : "object_too_large";
  const repair = array
    ? "An individual array item exceeds the window; reducing limit cannot split that item. Select its children or page a string child."
    : "Select children of this object; each listed read is a partial selection, not completion of the requested content.";
  const children = childStructure(value, pointer, array ? input.offset : 0);
  const suggestedRead = array
    ? boundedResultReadCall(value[0], `${pointer}/${input.offset}`, input, maximum)
    : boundedResultReadCall(value, pointer, input, maximum);
  return badRequest(
    `Selected Runtime result ${pointer} is a ${jsonType(value)} whose serialized value is ${characters} characters, above the ${maximum}-character model window. ${repair} characterLimit applies only when the selected value is a string.`,
    { schema: "agentloop.resultReadDiagnostic/v1", namespace: "runtime_result_envelope",
      resultId: input.resultId, version, view: input.view, pointer, reason,
      ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
      ...(input.assistantEventSeq === undefined ? {} : { assistantEventSeq: input.assistantEventSeq }),
      selectedType: jsonType(value), selectedCharacters: characters, maximumCharacters: maximum,
      ...(array ? { offset: input.offset, selectedItems: value.length,
        blockingPointer: `${pointer}/${input.offset}` } : {}),
      childPointers: children.map(child => child.pointer), children,
      omittedChildPointers: Math.max(0, (array ? value.length : isRecord(value) ? Object.keys(value).length : 0) - children.length),
      repair: repair + " characterLimit applies only when the selected value is a string.",
      recoverableRead: suggestedRead !== undefined, suggestedRead,
    });
}

function jsonType(value: unknown): string { return Array.isArray(value) ? "array" : value === null ? "null" : typeof value; }
function childStructure(value: unknown, pointer: string, offset = 0) {
  const entries = Array.isArray(value) ? value.slice(0, 16).map((item, index) => [String(offset + index), item] as const)
    : isRecord(value) ? Object.entries(value).sort((a, b) => JSON.stringify(b[1]).length - JSON.stringify(a[1]).length).slice(0, 16) : [];
  return entries.flatMap(([key, child]) => {
    const childPointer = `${pointer}/${escapePointerToken(key)}`;
    // Do not truncate a pointer into an executable but incorrect identity.
    return childPointer.length > 2000 ? [] : [{ pointer: childPointer, selectedType: jsonType(child),
      selectedCharacters: JSON.stringify(child).length,
      ...(typeof child === "string" ? { stringCharacters: child.length } : {}) }];
  });
}
function resultReadCall(input: ReadResultInput, pointer: string, selection: Record<string, unknown> = {}) {
  if (pointer.length > 2000) return undefined;
  return { name: RESULT_READER_NAME, arguments: { resultId: input.resultId,
    ...(input.view === "result" ? {} : { view: input.view }),
    ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
    ...(input.assistantEventSeq === undefined ? {} : { assistantEventSeq: input.assistantEventSeq }), pointer, ...selection } };
}

/** Provenance of an exact stored JSON read window, never a redirected read. */
function jsonReadSourceWindow(document: unknown, pointer: string): Record<string, unknown> {
  if (!isRecord(document) || document.schema !== "agentloop.jsonRead/v1" || !Array.isArray(document.queries)) return {};
  const index = document.queries.findIndex((_, index) => pointer === `/queries/${index}/value`);
  const query = document.queries[index];
  if (!isRecord(query) || !Array.isArray(query.value)) return {};
  return { sourceWindow: {
    path: document.path,
    sourcePointer: query.sourcePointer,
    sourceRange: query.sourceRange,
    offset: query.offset,
    returned: query.returned,
    totalItems: query.totalItems,
    nextOffset: query.nextOffset,
  } };
}

function readTextWindow(
  content: string,
  sourceResultRef: RuntimeResultRef,
  source: Readonly<Record<string, unknown>>,
  characterOffset: number,
  characterLimit: number,
) {
  if (characterOffset > content.length) throw badRequest("characterOffset exceeds Runtime result length");
  const window = content.slice(characterOffset, characterOffset + characterLimit);
  return {
    schema: "agentloop.resultRead/v1" as const,
    sourceResultRef,
    source,
    characterOffset,
    returnedCharacters: window.length,
    nextCharacterOffset: characterOffset + window.length < content.length
      ? characterOffset + window.length
      : null,
    content: window,
  };
}

export function resolveJsonPointer(document: unknown, pointer: string): unknown {
  if (pointer === "") return document;
  if (!pointer.startsWith("/")) throw badRequest("pointer must be a JSON Pointer beginning with /");
  let current = document;
  for (const rawToken of pointer.slice(1).split("/")) {
    const token = rawToken.replace(/~1/gu, "/").replace(/~0/gu, "~");
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/u.test(token)) throw badRequest(`pointer array index is invalid: ${token}`);
      const index = Number(token);
      if (index >= current.length) throw badRequest(`pointer array index is out of range: ${token}`);
      current = current[index];
      continue;
    }
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, token)) {
      throw badRequest(`pointer does not exist: ${pointer}`);
    }
    current = (current as Record<string, unknown>)[token];
  }
  return current;
}

function escapePointerToken(value: string): string {
  return value.replace(/~/gu, "~0").replace(/\//gu, "~1");
}

/**
 * A computer_read_json result has two pointer namespaces: the source pointer
 * addresses the original JSON file, while read_result must address the
 * persisted result envelope. Keep that distinction explicit instead of
 * silently translating arbitrary pointers.
 */
function jsonResultPointerDiagnostic(document: unknown, input: ReadResultInput, version: string) {
  const pointer = input.pointer!;
  const identity = { resultId: input.resultId, version, view: input.view, pointer, reason: "pointer_missing", selectedType: "missing" };
  if (!isRecord(document) || document.schema !== "agentloop.jsonRead/v1" || !Array.isArray(document.queries)) {
    return badRequest(`pointer does not exist: ${pointer}`, {
      schema: "agentloop.resultReadDiagnostic/v1", namespace: "runtime_result_envelope", ...identity,
      children: childStructure(document, ""), childPointers: childStructure(document, "").map(child => child.pointer),
      repair: "This pointer is absent in the authorized Runtime envelope. File pointers belong to computer_read_file; preserve the producer navigation and its authorization/version checks.",
    });
  }
  const queries = document.queries;
  const pairs = queries.slice(0, 8).flatMap((query, index) => {
    if (!isRecord(query)) return [];
    const sourcePointer = typeof query.sourcePointer === "string" ? query.sourcePointer
      : typeof query.pointer === "string" ? query.pointer : "?";
    return `${sourcePointer} -> /queries/${index}/value`;
  });
  const matchingIndex = queries.findIndex((query) => isRecord(query) && (query.pointer === pointer || query.sourcePointer === pointer));
  if (matchingIndex >= 0) {
    const resultPointer = `/queries/${matchingIndex}/value`;
    return badRequest(
      `pointer does not exist in the Runtime result envelope: ${pointer}; this is a sourcePointer. Use the supplied suggestedRead (under resultPointer ${resultPointer}) with read_result, or use computer_read_file select.kind=json with a query for that sourcePointer`,
      {
        schema: "agentloop.resultReadDiagnostic/v1", ...identity,
        namespace: "runtime_result_envelope",
        sourcePointer: pointer,
        resultPointer,
        recoverableRead: true,
        suggestedRead: boundedResultReadCall(queries[matchingIndex]?.value, resultPointer, input),
      },
    );
  }
  const singleQueryHint = queries.length === 1 && (pointer === "/value" || pointer === "/result")
    ? " For this single query, the exact value is at /queries/0/value."
    : "";
  return badRequest(
    `pointer does not exist in the Runtime result envelope: ${pointer}; read_result uses /queries/<index>/value, not the source JSON pointer.${singleQueryHint} Available sourcePointer -> resultPointer pairs: ${pairs.join("; ") || "none"}`,
    { schema: "agentloop.resultReadDiagnostic/v1", ...identity, namespace: "runtime_result_envelope", availablePointers: pairs },
  );
}

/** Size-directed structural navigation, not a claim about semantic relevance.
 * Small sibling fields remain visible in children; no field-name heuristics.
 * The bounded search never parses JSON encoded strings or opens files. */
function boundedResultReadCall(value: unknown, pointer: string, input: ReadResultInput, maximum = MAX_RESULT_WINDOW_CHARACTERS, depth = 0): Record<string, unknown> | undefined {
  if (pointer.length > 2000 || depth > 16) return undefined;
  if (typeof value === "string") return resultReadCall(input, pointer, { characterOffset: 0, characterLimit: Math.min(maximum, Math.max(1, value.length)) });
  if (Array.isArray(value) && value.length && JSON.stringify([value[0]]).length <= maximum)
    return resultReadCall(input, pointer, { offset: 0, limit: 1 });
  if (JSON.stringify(value)?.length <= maximum) return resultReadCall(input, pointer);
  const children = childStructure(value, pointer).sort((a, b) => b.selectedCharacters - a.selectedCharacters);
  for (const child of children) {
    const token = child.pointer.slice(pointer.length + 1).replace(/~1/gu, "/").replace(/~0/gu, "~");
    const nested = boundedResultReadCall((value as any)[token], child.pointer, input, maximum, depth + 1);
    if (nested) return nested;
  }
  // Extremely deep structure remains readable as exact serialized text.
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw badRequest(`${name} must be a non-empty string`);
  return value;
}

function boundedInteger(value: unknown, name: string, minimum: number, maximum: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw badRequest(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value as number;
}
