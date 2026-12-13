import { createHash } from "node:crypto";
import type { ModelInvocation, RuntimePromptSections } from "./contracts.ts";
import { decideContextProjection, type ContextProjectionNeed, type ContextProjectionProvision } from "./context-projection.ts";

/** Ephemeral renderer-owned provenance. It is deliberately not a vendor or
 * proxy field. A serialized/old host loses this proof, never gains authority.
 * The owner must only register sources preserved losslessly in this section. */
const sectionSources = new WeakMap<object, { digest: string; sources: readonly ContextProjectionNeed[] }>();
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
type Section = RuntimePromptSections["sections"][number];

export function contextSourceKey(source: ContextProjectionNeed): string {
  return hash(JSON.stringify([source.sourceId, source.version, source.scope, source.selection]));
}

export function bindContextSources(section: Section, sources: readonly ContextProjectionNeed[]): void {
  sectionSources.set(section, { digest: hash(section.content), sources: sources.map(source => Object.freeze({ ...source })) });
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

/** One invocation's complete temporary mapping. Persistent diagnostics are
 * bounded and cannot be used as a durable release receipt. */
export function prepareContextPresentation(invocation: ModelInvocation, encoded: { messages: readonly Message[]; promptLayout: string }, protocol: Protocol = "chat-completions") {
  const started = performance.now();
  const needs: ContextProjectionNeed[] = [];
  const provisions: ContextProjectionProvision[] = [];
  const scope = JSON.stringify([invocation.runId, invocation.phase]);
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
    for (const source of contextSourcesForSections(sections?.sections)) add(source, owner);
  }
  const expected = JSON.stringify(encoded.messages.flatMap(message => messageAtoms(message, protocol)));
  const expectedTools = invocation.tools.map(tool => ({ name: tool.name, description: tool.description,
    parameters: tool.inputSchema, ...(tool.strict === undefined ? {} : { strict: tool.strict }) }));
  const preparationMs = performance.now() - started;
  const summarize = (verified: boolean, verificationStarted: number) => {
    const decisions = decideContextProjection({ needs, provisions,
      presentedTargets: verified ? new Set(provisions.map(provision => provision.target!)) : new Set() });
    const counts = { satisfied: 0, read_required: 0, unsatisfied: 0 };
    for (const decision of decisions) counts[decision.satisfaction]++;
    return { schema: "agentloop.contextPresentation/v1", phase: invocation.phase,
      basis: "renderer_sources_and_encoded_protocol", sourceCount: needs.length,
      declaredSourceCount: needs.length - encoded.messages.length - invocation.tools.length,
      semanticCoverage: "local_renderer_declarations_only",
      continuationCoverage: "adapter_owned_not_a_release_receipt",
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
        && JSON.stringify(tools) === JSON.stringify(expectedTools), verificationStarted);
    },
  };
}
