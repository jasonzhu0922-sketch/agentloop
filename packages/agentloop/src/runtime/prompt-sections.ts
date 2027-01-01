import { createHash } from "node:crypto";
import type { RuntimePromptSections } from "./contracts.ts";
import { assertPromptLayout } from "./prompt-layout.ts";
import { bindContextNeeds, bindContextSources } from "./context-presentation.ts";
import type { ContextProjectionNeed } from "./context-projection.ts";

export interface PromptBlock {
  readonly key: string;
  readonly content: string;
  /** Original representation of exactly the same typed values. Transient. */
  readonly directContent?: string;
  readonly stability?: "stable" | "dynamic";
  readonly sections?: RuntimePromptSections["sections"];
  /** Alternative valid representations, built from the same typed source. */
  readonly stableContent?: string;
  readonly dynamicContent?: string;
  readonly historyPrefixV2?: RuntimePromptSections["sections"][number]["historyPrefixV2"];
  /** Renderer-owned exact sources; transient, never serialized to a provider. */
  readonly contextSources?: readonly ContextProjectionNeed[];
  /** Phase-owned required input; never inferred from this block's content. */
  readonly contextNeeds?: readonly ContextProjectionNeed[];
}

export const promptContentDigest = (content: string): string => createHash("sha256").update(content).digest("hex");

type Rendered = { content:string; promptSections:RuntimePromptSections };
const originals = new WeakMap<RuntimePromptSections["sections"], { digest:string; direct:Rendered }>();
export function directPrompt(content:string, sections:RuntimePromptSections) {
  const registered = originals.get(sections.sections);
  if (registered && registered.digest === promptContentDigest(content)) {
    assertPromptSections(sections,content);
    return registered.direct;
  }
}

export function renderPromptBlocks(blocks: readonly PromptBlock[], separator = "\n"): Rendered {
  const content = blocks.map(block => block.content).join(separator);
  const sections = blocks.flatMap(block => block.sections ?? (block.stableContent !== undefined || block.dynamicContent !== undefined
    ? [
      ...(block.stableContent === undefined ? [] : [{ key: `${block.key}.body`, stability: "stable" as const, content: block.stableContent }]),
      ...(block.dynamicContent === undefined ? [] : [{ key: `${block.key}.identity`, stability: "dynamic" as const, content: block.dynamicContent }]),
    ]
    : [{ key: block.key, stability: block.stability ?? "dynamic", content: block.content,
        ...(block.historyPrefixV2 === undefined ? {} : { historyPrefixV2: block.historyPrefixV2 }) }]));
  for (const block of blocks) {
    // Alternate stable/dynamic representations need their own source mapping.
    // Do not project a legacy-only witness onto either alternate by assumption.
    if (block.contextSources && block.sections === undefined && block.stableContent === undefined && block.dynamicContent === undefined) {
      const section = sections.find(section => section.key === block.key);
      if (section) bindContextSources(section, block.contextSources);
    }
    if (block.contextNeeds && block.sections === undefined && block.stableContent === undefined && block.dynamicContent === undefined) {
      const section = sections.find(section => section.key === block.key);
      if (section) bindContextNeeds(section, block.contextNeeds);
    }
  }
  const digest = promptContentDigest(content);
  if (blocks.some(b => b.directContent !== undefined || b.sections && originals.has(b.sections))) {
    const direct = renderPromptBlocks(blocks.map(({directContent, ...block}) => {
      const nested = block.sections && originals.get(block.sections);
      if (nested && nested.digest !== promptContentDigest(block.content) && directContent === undefined) {
        throw new TypeError("Stale typed prompt alternative");
      }
      return { ...block, content:directContent ?? nested?.direct.content ?? block.content,
        ...(nested && {sections:nested.direct.promptSections.sections}) };
    }), separator);
    if (direct.content !== content || direct.promptSections.sections.some((s,i) => s.content !== sections[i]?.content)) {
      originals.set(sections,{digest,direct});
    }
  }
  return { content, promptSections: { schema: "agentloop.runtimePromptSections/v1" as const,
    legacyContentSha256: digest, sections } };
}

/** Hash pairing detects stale projections, never grants authority. */
export function assertPromptSections(value: RuntimePromptSections, content: string): void {
  if (!value || value.schema !== "agentloop.runtimePromptSections/v1"
    || value.legacyContentSha256 !== promptContentDigest(content)
    || !Array.isArray(value.sections) || value.sections.length === 0 || value.sections.length > 256) {
    throw new TypeError("Invalid or stale prompt sections");
  }
  const keys = new Set<string>();
  let bytes = 0;
  for (const section of value.sections) {
    if (!section || typeof section.key !== "string" || !/^[a-zA-Z0-9_.:-]{1,160}$/u.test(section.key)
      || keys.has(section.key) || !["stable", "dynamic"].includes(section.stability) || typeof section.content !== "string") {
      throw new TypeError("Invalid prompt section");
    }
    keys.add(section.key);
    const split = section.historyPrefixV2;
    if (split !== undefined && (!split || section.key !== "runtime.base" || section.stability !== "dynamic"
      || typeof split.stableContent !== "string" || split.stableContent.length === 0
      || typeof split.dynamicContent !== "string" || split.dynamicContent.length === 0)) {
      throw new TypeError("Invalid history-prefix-v2 work split");
    }
    bytes += Buffer.byteLength(section.content) + (split === undefined ? 0
      : Buffer.byteLength(split.stableContent) + Buffer.byteLength(split.dynamicContent));
    if (bytes > 16 * 1024 * 1024) throw new TypeError("Prompt sections exceed size limit");
  }
}

export function appendDynamicPromptSection(content: string, sections: RuntimePromptSections | undefined, key: string, addition: string,
  contextSources?: readonly ContextProjectionNeed[]): { content:string; promptSections?:RuntimePromptSections } {
  if (sections !== undefined) assertPromptSections(sections, content);
  const nextContent = `${content}\n${addition}`;
  const section = { key, stability: "dynamic" as const, content: addition };
  if (contextSources) bindContextSources(section, contextSources);
  if (!sections) return { content: nextContent };
  const append = (base: RuntimePromptSections, text: string): Rendered => ({
    content:text, promptSections:{ ...base, legacyContentSha256:promptContentDigest(text), sections:[...base.sections,section] },
  });
  const updated = append(sections,nextContent);
  const direct = directPrompt(content,sections);
  if (direct) originals.set(updated.promptSections.sections, {
    digest:updated.promptSections.legacyContentSha256,
    direct:append(direct.promptSections, direct.content + "\n" + addition),
  });
  return updated;
}

export function assertModelPromptSections(invocation: import("./contracts.ts").ModelInvocation): void {
  if (invocation.promptLayout !== undefined) assertPromptLayout(invocation.promptLayout);
  if (invocation.systemPromptSections !== undefined) {
    assertPromptSections(invocation.systemPromptSections, invocation.systemPrompt);
    if (invocation.systemPromptSections.sections.some(section => section.historyPrefixV2 !== undefined)) throw new TypeError("Work split requires Runtime context");
  }
  const context = invocation.runtimeContext;
  if (context?.promptSections !== undefined) {
    if (typeof context.content !== "string") throw new TypeError("Invalid Runtime context content");
    assertPromptSections(context.promptSections, context.content);
    if (context.phase !== "execution" && context.promptSections.sections.some(section => section.historyPrefixV2 !== undefined)) {
      throw new TypeError("Work split requires execution context");
    }
    if (!context.promptSections.sections.some(section => section.key === "runtime.base")) throw new TypeError("Missing runtime base prompt section");
  }
}

/** New client to old Host: transmit the original complete representation. */
export function legacyModelInvocation(invocation: import("./contracts.ts").ModelInvocation): import("./contracts.ts").ModelInvocation {
  assertModelPromptSections(invocation);
  const { systemPromptSections: _system, promptLayout: _layout, runtimeContext, ...rest } = invocation;
  if (runtimeContext === undefined) return rest;
  const { promptSections: _sections, ...context } = runtimeContext;
  return { ...rest, runtimeContext: context };
}
