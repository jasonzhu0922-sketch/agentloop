import { prepareStageContextRequirements, type StageContextRequirement } from "./stage-context-requirements.ts";
import { createHash } from "node:crypto";
import type { RuntimePromptSections } from "./contracts.ts";
import type { StageContextCopy } from "./context-compression/index.ts";
import { bindStageInputMeasurements } from "./context-input-metrics.ts";

export interface StageContextInput extends StageContextRequirement {
  readonly role: "goal" | "constraints" | "local_contract" | "candidate" | "unresolved" | "evidence" | "capabilities" | "facts" | "input";
  /** Native user text retains its native role and is never copied inline. */
  readonly carrier?: "native";
  /** An independently selected candidate may be absent or stale; that cannot
   * remove the requirement declared by the formal owner. */
  readonly provided?: { readonly value: unknown };
}

type Section = RuntimePromptSections["sections"][number];
type Assembly = ReturnType<typeof assembleStageContext>;
type RenderStageContext = (view: Readonly<Record<string, unknown>>, primaryKeys: readonly string[], copies: readonly StageContextCopy[], direct?: boolean) => string;
type RenderWorkSplit = (view: Readonly<Record<string, unknown>>, primaryKeys: readonly string[], copies: readonly StageContextCopy[], direct?: boolean) => NonNullable<Section["historyPrefixV2"]>;
const typedSections = new WeakMap<Section, {
  digest: string; assembly: Assembly;
  render: RenderStageContext;
  renderWorkSplit?: RenderWorkSplit;
}>();
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Transient typed handoff to the Runtime assembler. Serialization, mutation
 * or an old host loses the optimization and retains its complete legacy input. */
export function bindStageContextSection(section: Section, assembly: Assembly,
  render: RenderStageContext, renderWorkSplit?: RenderWorkSplit) {
  typedSections.set(section, { digest: digest(section.content), assembly: { ...assembly, view: structuredClone(assembly.view) }, render, renderWorkSplit });
}

export function stageContextForSection(section: Section) {
  const registered = typedSections.get(section);
  return registered?.digest === digest(section.content) ? registered : undefined;
}

/** A phase-owned assembly, not a fact store or relevance classifier. Declare
 * current inputs from formal owners first; remaining context cannot overwrite
 * them. The directory locates values without repeating them or changing their
 * authority. History/advisory status must be explicitly supplied by the phase,
 * never guessed from age, field names, or absence from a dependency graph. */
export function assembleStageContext(input: {
  readonly scope: unknown;
  readonly required: readonly StageContextInput[];
  readonly supporting?: Readonly<Record<string, unknown>>;
  readonly historicalKeys?: readonly string[];
  readonly advisoryKeys?: readonly string[];
}) {
  const view: Record<string, unknown> = {};
  const supplied: Record<string, unknown> = {};
  const roles: Record<string, string[]> = {};
  const missing: string[] = [], unmatched: string[] = [], native: string[] = [];
  const primaryKeys: string[] = [];
  const keys = new Set<string>();
  for (const item of input.required) {
    if (["__proto__", "prototype", "constructor", "contextOrganization"].includes(item.key) || keys.has(item.key)) {
      throw new TypeError(`Duplicate or reserved stage input: ${item.key}`);
    }
    keys.add(item.key);
    const value = item.provided ? item.provided.value : item.value;
    if (value === undefined) {
      if (item.value !== undefined || !item.optional) missing.push(item.key);
      continue;
    }
    if (item.value !== undefined && JSON.stringify(value) === JSON.stringify(item.value)) (roles[item.role] ??= []).push(item.key);
    else unmatched.push(item.key);
    supplied[item.key] = value;
    if (item.carrier === "native") native.push(item.key);
    else { view[item.key] = value; primaryKeys.push(item.key); }
    if (item.value === undefined && !item.optional) missing.push(item.key);
  }
  for (const [key, value] of Object.entries(input.supporting ?? {})) {
    if (keys.has(key) || ["__proto__", "prototype", "constructor", "contextOrganization"].includes(key)) {
      throw new TypeError(`Supporting context cannot overwrite stage input: ${key}`);
    }
    if (value !== undefined) view[key] = value;
  }
  const contextualKeys = (selected: readonly string[] = []) => selected.filter(key => {
    if (keys.has(key)) throw new TypeError(`Current stage input cannot be classified as historical/advisory: ${key}`);
    return Object.hasOwn(view, key);
  });
  // Put the compact directory before auxiliary context, while exact current
  // inputs remain directly visible. No JSON pointers cross encoding roots.
  const organized = { contextOrganization: {
    schema: "agentloop.stageContextOrganization/v1", current: roles,
    ...(native.length ? { native } : {}),
    ...(missing.length ? { missing } : {}),
    ...(unmatched.length ? { unmatched } : {}),
    historical: contextualKeys(input.historicalKeys), advisory: contextualKeys(input.advisoryKeys),
    instruction: "Current inputs are selected for this decision; other fields provide supporting context. This directory changes no instruction authority or recorded status. Native inputs remain in their original messages. Missing or unmatched inputs do not satisfy current needs. A candidate alone does not prove execution. History and advisory material do not prove current facts or resolve open failures.",
  }, ...view };
  const declarations = prepareStageContextRequirements({ scope: input.scope, required: input.required, supplied });
  bindStageInputMeasurements(declarations.needs, input);
  const nativeIds = new Set(input.required.filter(item => item.carrier === "native").map(item => item.sourceId));
  return { view: organized, needs: declarations.needs,
    sources: declarations.sources.filter(source => !nativeIds.has(source.sourceId)),
    nativeSources: declarations.sources.filter(source => nativeIds.has(source.sourceId)),
    primaryKeys };
}
