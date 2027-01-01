import { createHash } from "node:crypto";
import type { ModelInvocation, ModelMessage, ModelResponse, RuntimePromptSections } from "./contracts.ts";
import { decideContextProjection, type ContextProjectionNeed, type ContextProjectionProvision } from "./context-projection.ts";
import { measureContextValue, stageInputMeasurements } from "./context-input-metrics.ts";

/** Ephemeral renderer-owned provenance. It is deliberately not a vendor or
 * proxy field. A serialized/old host loses this proof, never gains authority.
 * The owner must only register sources preserved losslessly in this section. */
const sectionSources = new WeakMap<object, { digest: string; sources: readonly ContextProjectionNeed[] }>();
const sectionNeeds = new WeakMap<object, readonly ContextProjectionNeed[]>();
const sectionInputMetrics = new WeakMap<object, { digest: string; metrics: NonNullable<ReturnType<typeof stageInputMeasurements>> }>();
const nativeSources = new WeakMap<object, { role: string; content: string; sources: readonly ContextProjectionNeed[] }>();
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
type Section = RuntimePromptSections["sections"][number];

export function contextSourceKey(source: ContextProjectionNeed): string {
  return hash(JSON.stringify([source.sourceId, source.version, source.scope, source.selection]));
}

export function bindContextSources(section: Section, sources: readonly ContextProjectionNeed[]): void {
  sectionSources.set(section, { digest: hash(section.content), sources: sources.map(source => Object.freeze({ ...source })) });
}

/** Required input is independent of the content carrier. A changed carrier
 * invalidates its provisions, not the phase's still-outstanding requirements. */
export function bindContextNeeds(section: Section, needs: readonly ContextProjectionNeed[]): void {
  sectionNeeds.set(section, needs.map(need => Object.freeze({ ...need })));
  const metrics = stageInputMeasurements(needs);
  if (metrics) sectionInputMetrics.set(section, { digest: hash(section.content), metrics });
  else sectionInputMetrics.delete(section);
}

/** Source ownership comes from the phase, never inferred from message text.
 * Only exact text carried in the encoded native role is eligible for proof. */
export function bindNativeContextSources(message: ModelMessage, sources: readonly ContextProjectionNeed[]): void {
  nativeSources.set(message, { role: message.role, content: message.content, sources: sources.map(source => Object.freeze({ ...source })) });
}

export function contextNeedsForSections(sections: RuntimePromptSections["sections"] | undefined): readonly ContextProjectionNeed[] {
  return sections?.flatMap(section => sectionNeeds.get(section) ?? []) ?? [];
}

export function contextSourcesForSections(sections: RuntimePromptSections["sections"] | undefined): readonly ContextProjectionNeed[] {
  return sections?.flatMap(section => {
    const registration = sectionSources.get(section);
    return registration?.digest === hash(section.content) ? registration.sources : [];
  }) ?? [];
}

/** Scope is a real owner boundary, never inferred from Result text. */
export function scopeContextSources(sources: readonly Omit<ContextProjectionNeed, "scope">[], scope: unknown): readonly ContextProjectionNeed[] {
  return sources.map(source => ({ ...source, scope: JSON.stringify(scope) }));
}

/** The producer declares a selected structured view, not an inferred domain
 * dependency. Do not use a reference/preview's digest as its original body's. */
export function contextValueSource(id: string, value: unknown, scope: unknown): ContextProjectionNeed {
  return { id, sourceId: id, version: hash(JSON.stringify(value)), scope: JSON.stringify(scope),
    precision: "exact", kind: "selected_context", selection: "selected_view" };
}

type Atom = readonly unknown[];
type Message = Readonly<Record<string, any>>;
type Protocol = "chat-completions" | "responses";
const authority = (role: string) => role === "system" || role === "developer" ? "authority" : role;
const text = (value: unknown): string | undefined => typeof value === "string" ? value
  : Array.isArray(value) && value.every(part => typeof part?.text === "string") ? value.map(part => part.text).join("") : undefined;

// Inspect protocol fields, never parse model-facing text or resolve business
// pointers. Unknown SDK transformations conservatively invalidate the proof.
function messageAtoms(message: Message, protocol: Protocol): Atom[] {
  if (message.type === "reasoning" || message.type === "item_reference") return [];
  if (protocol === "responses" && message.type === "function_call") return [["call", message.call_id, message.name, message.arguments]];
  if (protocol === "responses" && message.type === "function_call_output") return [["result", message.call_id, message.output]];
  if (message.role === "tool") return [["result", message.tool_call_id, text(message.content)]];
  const atoms: Atom[] = [];
  const content = text(message.content);
  if (content || message.role !== "assistant") atoms.push(["text", authority(message.role), content]);
  if (protocol === "chat-completions" && typeof message.reasoning_content === "string" && message.reasoning_content.length) {
    atoms.push(["reasoning", message.reasoning_content]);
  }
  for (const call of message.tool_calls ?? []) atoms.push(["call", call.id, call.function?.name, call.function?.arguments]);
  return atoms;
}

// A recovered transcript can end with unowned, reconstructed pairs. Only
// a model checkpoint can own a frontier read, never a synthetic assistant.
function frontierRead(messages: readonly ModelMessage[]) {
  const owner = messages.findLast(message => message.role === "assistant" && message.executionHistoryBasis);
  if (owner?.role !== "assistant" || owner.toolCalls?.length !== 1 || owner.reasoningContent !== undefined) return;
  const call = owner.toolCalls[0];
  if (owner.content.trim() || owner.executionHistoryBasis?.toolEffects?.[call.name] !== "read") return;
  const result = messages.findLast(message => message.role === "tool" && message.toolCallId === call.id);
  if (result?.role !== "tool" || result.name !== call.name) return;
  const continuation = result.toolReceipt?.output?.continuation;
  return continuation?.state === "blocked" && continuation.actions?.length === 0 ? result : undefined;
}

/** The final attempt binds the complete native result to a protocol atom.
 * No receipt of business use, successful adoption or permission to release. */
export function presentedNativeRead(messages: readonly ModelMessage[], response: ModelResponse) {
  const attempt = response.promptDiagnostics?.attempts.at(-1)?.contextPresentation as
    { wireVerified?: boolean; phase?: string; nativeResultDigest?: string } | undefined;
  if (attempt?.wireVerified !== true || attempt.phase !== "execution" || !attempt.nativeResultDigest) return;
  const message = frontierRead(messages);
  if (message && attempt.nativeResultDigest === hash(JSON.stringify([message.toolCallId, message.content]))) {
    return { toolCallId: message.toolCallId, outputDigest: attempt.nativeResultDigest };
  }
}

export const responsesEmptyInputText = "Continue.";

/** One invocation's complete temporary mapping. Persistent diagnostics are
 * bounded and cannot be used as a durable release receipt. */
export function prepareContextPresentation(invocation: ModelInvocation, encoded: { messages: readonly Message[]; promptLayout: string }, protocol: Protocol = "chat-completions", insertedEmptyInputSentinel = false) {
  const started = performance.now();
  const needs: ContextProjectionNeed[] = [];
  const provisions: ContextProjectionProvision[] = [];
  const declaredSources: ContextProjectionNeed[] = [];
  const stageNeeds = [
    ...contextNeedsForSections(invocation.systemPromptSections?.sections),
    ...contextNeedsForSections(invocation.runtimeContext?.promptSections?.sections),
  ];
  const scope = JSON.stringify([invocation.runId, invocation.phase]);
  const sections = [...(invocation.systemPromptSections?.sections ?? []), ...(invocation.runtimeContext?.promptSections?.sections ?? [])];
  const inputMeasurements = sections.flatMap(section => {
    const registration = sectionInputMetrics.get(section);
    return registration?.digest === hash(section.content) ? [{ sectionKey: hash(section.key), ...registration.metrics }] : [];
  });
  const add = (source: ContextProjectionNeed, target: string, carrier: "inline" | "native" = "inline") => {
    needs.push(source); provisions.push({ ...source, target, carrier });
  };
  const block = (id: string, content: string, carrier: "inline" | "native" = "inline", kind: ContextProjectionNeed["kind"] = "selected_context") => add({ id, sourceId: id,
    version: hash(content), scope, precision: "exact", kind }, id, carrier);
  // Exact selected representations, not canonical history or private fields
  // omitted by the encoder. Fine-grained semantic sources come from renderers.
  for (const [index, message] of encoded.messages.entries()) block(`encoded:${index}`,
    JSON.stringify(messageAtoms(message, protocol).filter(atom => atom[0] !== "reasoning")), "native");
  for (const tool of invocation.tools) block(`tool:${tool.name}`, JSON.stringify(tool), "inline", "tool_schema");
  for (const [owner, sections] of [["system", invocation.systemPromptSections], ["runtime", invocation.runtimeContext?.promptSections]] as const) {
    for (const source of contextSourcesForSections(sections?.sections)) { declaredSources.push(source); add(source, owner); }
  }
  const encodedAtoms = encoded.messages.flatMap(message => messageAtoms(message, protocol));
  for (const [index, message] of invocation.messages.entries()) {
    const registration = nativeSources.get(message);
    if (!registration || message.role !== registration.role || message.content !== registration.content
      || !encodedAtoms.some(atom => atom[0] === "text" && atom[1] === registration.role && atom[2] === registration.content)) continue;
    for (const source of registration.sources) { declaredSources.push(source); add(source, `native-source:${index}`, "native"); }
  }
  // Bind one native frontier result to the actual protocol atom. Never infer
  // provision from successful completion or the bounded diagnostic samples.
  const frontier = invocation.phase === "execution" ? frontierRead(invocation.messages) : undefined;
  const nativeResultDigest = frontier
    && encodedAtoms.some(atom => atom[0] === "result" && atom[1] === frontier.toolCallId && atom[2] === frontier.content)
    ? hash(JSON.stringify([frontier.toolCallId, frontier.content])) : undefined;
  const declaredIdentities = new Set(declaredSources.map(contextSourceKey));
  const versionsByScope = new Map<string, Set<string>>();
  for (const source of declaredSources) {
    const key = JSON.stringify([source.sourceId, source.scope, source.selection]);
    const versions = versionsByScope.get(key) ?? new Set<string>();
    versions.add(source.version); versionsByScope.set(key, versions);
  }
  // Exact encoding atoms only. Do not parse Prompt text or infer semantic
  // duplication. Native call/result pairs stay intact even when bytes repeat.
  const atomBytes = new Map<string, number>();
  let encodedAtomBytes = 0, repeatedAtomBytes = 0;
  for (const message of encoded.messages) for (const atom of messageAtoms(message, protocol)) {
    if (atom[0] === "reasoning") continue;
    const serialized = JSON.stringify(atom), bytes = Buffer.byteLength(serialized);
    encodedAtomBytes += bytes;
    if (atomBytes.has(serialized)) repeatedAtomBytes += bytes;
    else atomBytes.set(serialized, bytes);
  }
  const expected = JSON.stringify(protocol === "responses" && insertedEmptyInputSentinel
    ? [...encodedAtoms, ["text", "user", responsesEmptyInputText]] : encodedAtoms);
  const expectedTools = invocation.tools.map(tool => ({ name: tool.name, description: tool.description,
    parameters: tool.inputSchema, ...(tool.strict === undefined ? {} : { strict: tool.strict }) }));
  const preparationMs = performance.now() - started;
  const summarize = (verified: boolean, verificationStarted: number, wire: Message, wireProtocol: Protocol) => {
    const decisions = decideContextProjection({ needs, provisions,
      presentedTargets: verified ? new Set(provisions.map(provision => provision.target!)) : new Set() });
    const counts = { satisfied: 0, read_required: 0, unsatisfied: 0 };
    for (const decision of decisions) counts[decision.satisfaction]++;
    const stageDecisions = decideContextProjection({ needs: stageNeeds, provisions,
      presentedTargets: verified ? new Set(provisions.map(provision => provision.target!)) : new Set() });
    const stageCounts = { satisfied: 0, read_required: 0, unsatisfied: 0 };
    for (const decision of stageDecisions) stageCounts[decision.satisfaction]++;
    return { schema: "agentloop.contextPresentation/v1", phase: invocation.phase,
      basis: "renderer_sources_and_encoded_protocol", sourceCount: needs.length,
      declaredSourceCount: declaredSources.length,
      semanticCoverage: "local_renderer_declarations_only",
      continuationCoverage: "adapter_owned_not_a_release_receipt",
      stageRequirements: { coverage: stageNeeds.length === 0 ? "unknown" : "declared_phase_inputs_only",
        count: stageNeeds.length, counts: stageCounts, completeBusinessNeedCoverage: false,
        samples: stageDecisions.slice(0, 16).map((decision, index) => ({ sourceKey: contextSourceKey(stageNeeds[index]),
          satisfaction: decision.satisfaction, reason: decision.reason })), omitted: Math.max(0, stageNeeds.length - 16) },
      inputMeasurements: { coverage: inputMeasurements.length ? "local_phase_assemblies_only" : "unknown",
        sections: inputMeasurements.slice(0, 8), omittedSections: Math.max(0, inputMeasurements.length - 8),
        wireRangeCoverage: "unknown", semanticDuplicateCoverage: "unknown" },
      wireComposition: {
        boundary: "sdk_encoded_before_http_dispatch;not_provider_received",
        accounting: "serialized_wire_components;estimates_not_provider_usage;input_measurements_are_non_additive_subcomponents",
        ...(wireProtocol === "responses" ? { instructions: measureContextValue(wire.instructions ?? ""),
          input: measureContextValue(wire.input ?? []) } : { messages: measureContextValue(wire.messages ?? []) }),
        tools: measureContextValue(wire.tools ?? []), toolCount: Array.isArray(wire.tools) ? wire.tools.length : 0,
      },
      accounting: {
        basis: "selected_renderer_declarations_and_encoded_atoms",
        declaredIdentities: declaredIdentities.size,
        repeatedDeclarations: declaredSources.length - declaredIdentities.size,
        multipleVersionSelections: [...versionsByScope.values()].filter(versions => versions.size > 1).length,
        // Multiple versions may be intentional comparison evidence, not an error.
        encodedAtomBytes, repeatedAtomBytes,
        usage: "not_provider_tokens_or_billing", semanticDuplicateCoverage: "unknown",
      },
      ...(verified && nativeResultDigest ? { nativeResultDigest } : {}),
      wireVerified: verified, counts, recovery: "unknown", releaseAuthorized: false, durableReleaseReceipt: false,
      preparationMs, verificationMs: performance.now() - verificationStarted,
      samples: decisions.slice(0, 32).map((decision, index) => ({
        sourceKey: contextSourceKey(needs[index]),
        satisfaction: decision.satisfaction, carrier: decision.carrier,
      })), omittedSourceCount: Math.max(0, needs.length - 32) };
  };
  return {
    verify(wire: Message, protocol: Protocol) {
      const verificationStarted = performance.now();
      const actual = protocol === "responses"
        ? [["text", "authority", wire.instructions], ...(wire.input ?? []).flatMap((message: Message) => messageAtoms(message, protocol))]
        : (wire.messages ?? []).flatMap((message: Message) => messageAtoms(message, protocol));
      const tools = (wire.tools ?? []).map((tool: Message) => {
        const fn = protocol === "responses" ? tool : tool.function;
        return { name: fn?.name, description: fn?.description, parameters: fn?.parameters,
          ...(fn?.strict === undefined ? {} : { strict: fn.strict }) };
      });
      return summarize(JSON.stringify(actual) === expected
        && JSON.stringify(tools) === JSON.stringify(expectedTools), verificationStarted, wire, protocol);
    },
  };
}
