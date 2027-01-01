import { randomUUID } from "node:crypto";
import type { ModelAdapter, ModelInvocation } from "../contracts.ts";
import type { DomainContextProjection } from "../domain-context.ts";
import { estimateModelInputTokens } from "./admission.ts";
import { evaluateCompression } from "./evaluate.ts";
import type { ContextCompressionEngine } from "./candidates.ts";
import { defaultEngine } from "./default-engine.ts";
import { encodeDomainProjection } from "./encoding/domain.ts";
import { ModelRequestInvalidated } from "../model-request-guard.ts";

interface Selection {
  model: ModelAdapter;
  engine?: ContextCompressionEngine;
  signal?: AbortSignal;
  current: () => boolean;
  usableInputTokens: number;
  targetInputTokens: number;
  scale?: number;
}

function firstChange(direct: ModelInvocation, candidate: ModelInvocation) {
  const other = candidate.runtimeContext!.promptSections!.sections;
  return direct.runtimeContext!.promptSections!.sections.findIndex((section,i) =>
    section.content !== other[i]?.content ||
    JSON.stringify(section.historyPrefixV2) !== JSON.stringify(other[i]?.historyPrefixV2));
}

/** Each alternative has a separate encoding root. Costs are only ranking hints.
 * Always re-encode the complete joint choice, including the original history. */
async function choose(options: Selection & {
  direct: ModelInvocation;
  alternatives: readonly ModelInvocation[];
  combine: (active: readonly boolean[]) => ModelInvocation;
  requirePreview?: boolean;
}) {
  const { direct, model, signal, current, engine = defaultEngine, usableInputTokens } = options;
  const targetInputTokens = Math.min(usableInputTokens, options.targetInputTokens);
  const measure = async (request: ModelInvocation) => {
    signal?.throwIfAborted();
    const preview = await model.previewInput?.(request, signal);
    if ((!preview && options.requirePreview) || (preview && !preview.verified)) throw Error("Unverified provider encoding");
    const tokens = Math.ceil((preview?.tokens ?? estimateModelInputTokens(model,request)) * (options.scale ?? 1));
    if (!Number.isSafeInteger(tokens) || tokens <= 0) throw Error("Invalid provider estimate");
    return { tokens, matchingSections:preview?.matchingSections };
  };
  const fallback = (reason: string) => {
    signal?.throwIfAborted();
    if (!current()) throw new ModelRequestInvalidated("Stale projection");
    return { value:direct, diagnostics:{engine:engine.id.slice(0,64),version:engine.version.slice(0,32),reason} };
  };
  const nonce = randomUUID();
  const groups = options.alternatives.map((candidate,i) => {
    const id = nonce + "/" + i;
    return { id, options:[
      { id:id+"/0", estimatedDeltaTokens:0, requires:[], conflicts:[] },
      { id:id+"/1", estimatedDeltaTokens:-Math.max(1,Math.ceil((direct.runtimeContext!.content.length
        - candidate.runtimeContext!.content.length)/4)), requires:[], conflicts:[], firstChangedSection:firstChange(direct,candidate) },
    ] };
  });
  if (!groups.length) return fallback("no_reversible_gain");
  let before: Awaited<ReturnType<typeof measure>>;
  try { before = await measure(direct); }
  catch { return fallback("unsupported_trial"); }
  return evaluateCompression<ModelInvocation>({
    engine, signal, current, baseline: direct,
    input: { phase: direct.phase, groups, budget:{ baselineInputTokens:before.tokens, usableInputTokens, targetInputTokens },
      ...(before.matchingSections === undefined ? {} : { prefix: { matchingSections:before.matchingSections } }) },
    render: async ids => {
      const selected = groups.map(group => ids.has(group.options[1].id));
      const value = options.combine(selected);
      return { ...await measure(value), value, firstChangedSection:firstChange(direct,value) };
    },
  });
}

export function chooseCarrier(options: Selection & { direct: ModelInvocation; shared: ModelInvocation }) {
  return choose({...options,alternatives:[options.shared],combine:()=>options.shared});
}

/** The stage and domain roots may be shared independently. The Runtime
 * authorizes the same inputs and preserves native pairs in every variant. */
export async function selectExecutionCarrier(options: Selection & {
  projection?: DomainContextProjection;
  typedStage: boolean;
  prepare: (domainContent: string | undefined, directStage: boolean) => ModelInvocation;
}) {
  const { projection, signal, engine = defaultEngine } = options;
  signal?.throwIfAborted();
  const candidate = projection && options.model.previewInput && encodeDomainProjection(projection);
  if (!options.typedStage && !candidate) return { content:undefined, directStage:false,
    diagnostics:{ engine:engine.id.slice(0,64), version:engine.version.slice(0,32), groups:0, evaluated:1, reason:"no_reversible_gain" } };
  const direct = options.prepare(projection?.content, options.typedStage);
  const stage = options.typedStage && options.prepare(projection?.content,false);
  const stageChoice = stage && firstChange(direct,stage) >= 0 ? stage : undefined;
  const domain = candidate && options.prepare(candidate.content,!!stageChoice);
  const alternatives = [...(stageChoice ? [stageChoice] : []), ...(domain ? [domain] : [])];
  let combined: ModelInvocation | undefined;
  const result = await choose({...options,direct,alternatives,requirePreview:true,combine: active => {
    if (active.length === 1) return alternatives[0];
    if (!active[0]) return domain!;
    if (!active[1]) return stageChoice!;
    return combined = options.prepare(candidate!.content,false);
  }});
  const shared = candidate && (result.value === domain || result.value === combined);
  return { content:shared ? candidate.content : undefined,
    directStage:!!stageChoice && result.value !== stageChoice && result.value !== combined,
    diagnostics:{...result.diagnostics, sharedValues:shared ? candidate.links.size : 0,
      mappedSelections:shared ? candidate.locations.size : 0} };
}
