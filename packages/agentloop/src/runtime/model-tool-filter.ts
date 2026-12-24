import { createHash } from "node:crypto";
import type { RuntimeTool, ToolRegistry, ToolSourceDescriptor, MaterializedTools } from "../tools/tool-registry.ts";
import type { CapabilityGrant } from "./contracts.ts";
import type { CurrentDecisionContext, CurrentDecisionViewProjection } from "./current-decision-view.ts";
import type { SkillActivation } from "./skill-activation.ts";
import { activationMatchesGrant } from "./skill-activation.ts";

export type ModelToolCandidate = Readonly<{
  name: string;
  operationName: string;
  scopeRole?: RuntimeTool["scopeRole"];
  builtin?: true;
  source?: Pick<ToolSourceDescriptor, "id" | "transport" | "toolName">;
  skillAction?: RuntimeTool["skillActionIdentity"];
  capabilityIds: readonly string[];
  effect?: RuntimeTool["effect"];
}>;
export type ModelToolFacts = { readonly status: "unavailable" | "stale" }
  | { readonly status: "current"; readonly revision: string; readonly value: unknown; readonly isCurrent: () => boolean };
export interface ModelToolFilterInput {
  readonly decision: CurrentDecisionViewProjection;
  readonly work: Readonly<{
    methodIds: readonly string[];
    activeSkillIds: readonly string[];
    targetSurfaces: readonly string[];
    capabilityIds: readonly string[];
    hasUploads: boolean;
    hasVisibleDirectories: boolean;
    hasFileWork: boolean;
    otherWork: boolean;
    fullCatalogExplicit: boolean;
    previousVisibilityRejection: boolean;
  }>;
  readonly candidates: readonly ModelToolCandidate[];
  readonly required: readonly { readonly name: string; readonly reason: string }[];
  readonly controls: readonly string[];
  readonly facts: Omit<Extract<ModelToolFacts, {status:"current"}>, "isCurrent"> | Exclude<ModelToolFacts, {status:"current"}>;
}
export type ModelToolFilterDecision =
  | { readonly mode: "inherit"; readonly reason: string }
  | { readonly mode: "exclude"; readonly excluded: readonly { readonly name: string; readonly reason: string }[] };
export interface ModelToolFilter {
  readonly id: string;
  readonly version: string;
  select(input: ModelToolFilterInput): ModelToolFilterDecision;
}

const code = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/u.test(v);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) freeze(item);
  }
  return value;
}
function record(value: unknown, keys: string[]) {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length && keys.every(k => Object.getOwnPropertyDescriptor(value,k)?.enumerable
      && "value" in Object.getOwnPropertyDescriptor(value,k)!);
}

/** A receiver belongs to exactly one invocation of project. Never retain it on the assembler. */
export function toolFactsReceiver() {
  let closed = false, count = 0, captured: ModelToolFacts | undefined;
  return {
    capture(value: ModelToolFacts) { if (!closed) { count++; captured = value; } },
    close(valid: boolean): ModelToolFacts {
      closed = true;
      if (!valid || count !== 1 || !captured) return { status: "unavailable" };
      try {
        if (captured.status === "current" && typeof captured.revision === "string" && captured.revision.length > 0
            && captured.revision.length <= 256 && typeof captured.isCurrent === "function") {
          const { revision, value, isCurrent } = captured;
          return { status: "current", revision, value, isCurrent };
        }
        return { status: captured.status === "stale" ? "stale" : "unavailable" };
      } catch { return { status: "unavailable" }; }
    },
  };
}

export function projectModelTools(input: {
  filter: ModelToolFilter; registry: ToolRegistry; grant: CapabilityGrant; context?: CurrentDecisionContext;
  decision: CurrentDecisionViewProjection; active: readonly SkillActivation[]; controls: readonly string[];
  materialized: MaterializedTools; facts: ModelToolFacts; fullCatalogExplicit: boolean;
  previousVisibilityRejection: boolean;
}) {
  const { filter, registry, grant, context, decision, materialized, facts } = input;
  const started = performance.now();
  const candidates: ModelToolCandidate[] = [];
  const required: ModelToolFilterInput["required"][number][] = [];
  const outcome = (reason: string, excluded = new Map<string,string>()) => {
    const counts = new Map<string,number>();
    for (const why of excluded.values()) counts.set(why,(counts.get(why) ?? 0)+1);
    return { excluded, diagnostic: {
      id: code(filter.id) ? filter.id : "invalid", version: code(filter.version) ? filter.version : "invalid",
      reason, facts: facts.status, ...(facts.status === "current" ? { revisionDigest: hash(facts.revision) } : {}),
      candidates: materialized.definitions.length, protected: required.length, controls: input.controls.length,
      excluded: excluded.size, reasons: Object.fromEntries(counts),
      excludedHashes: [...excluded.keys()].slice(0,32).map(hash), elapsedMs: performance.now()-started,
    } };
  };
  try {
    if (!code(filter.id) || !code(filter.version)) return outcome("invalid_plugin");
    const step = context?.step;
    if (!context || !step || step.id !== decision.identity.stepId || context.canonicalState.runId !== decision.identity.runId
        || context.canonicalState.revision !== decision.identity.canonicalState?.revision) return outcome("missing_work");
    const state = context.canonicalState, binding = step.executionBinding;
    const targets = binding.targetIds.map(id => state.targets[id]!);
    const gap = decision.currentGap, evidence = decision.evidence;
    const hasFileWork = !!(binding.artifactTargets?.length || grant.artifactTargetIds?.length || gap.fileWork?.length
      || gap.unboundDeliveryTargetIds.length || decision.workProducts.counts.objects || targets.some(t => t.surface === "workspace_artifact"));
    const pending = new Set([...gap.receipts.missingRequiredEvidenceKinds,...gap.receipts.missingToolEvidenceKinds,...gap.receipts.failedEvidenceKinds]);
    // An evidence obligation can have several alternative producers. Preserve
    // the last legal route, without turning every alternative into a mandate.
    const groups = [...pending].map(kind => {
      const allowed = new Set(binding.evidenceProducers.filter(p=>p.evidenceKind===kind).flatMap(p=>p.resolvedToolNames));
      return materialized.definitions.map(d=>d.name).filter(n=>allowed.has(n)||allowed.has(registry.operationNameOf(n)));
    });
    const producers = new Set(groups.filter(group=>group.length===1).flat());
    if (evidence?.requiredWorkflowAction) producers.add("computer_run_command");
    if (pending.size || evidence?.requiredWorkflowAction) for (const name of evidence?.evidenceProducingToolNames ?? []) producers.add(name);
    for (const {name} of materialized.definitions) {
      const tool = registry.getTool(name)!;
      const operationName = registry.operationNameOf(name);
      const source = tool.source ?? tool.executionDelegate?.source;
      candidates.push({name, operationName, scopeRole:tool.scopeRole, effect:tool.effect,
        ...(tool.builtin && !source && !tool.executionDelegate ? {builtin:true as const} : {}),
        ...(source ? {source:{id:source.id,transport:source.transport,toolName:source.toolName}} : {}),
        skillAction:tool.skillActionIdentity, capabilityIds:tool.capabilities?.map(c=>c.id) ?? []});
      const reason = ["request_human_loop","resolve_temporal_scope"].includes(operationName) || tool.scopeRole === "orchestration" ? "decision"
        : tool.providesTemporalDefinition ? "temporal_definition"
        : operationName === "read_result" && gap.unreadResultRefs.length ? "bound_input"
        : producers.has(name) || producers.has(operationName) ? "evidence"
        : hasFileWork && (tool.scopeRole === "delivery" || ["register_artifacts","verify_artifact_acceptance"].includes(operationName)) ? "delivery"
        : tool.availableDuringCompletionPreparation ? "completion_read" : undefined;
      if (reason) required.push({name,reason});
    }
    const work = {
      // deriveSkillLifecycle already checked version, body and activation identity.
      // Inline methods deliberately have no filesystem execution root.
      methodIds: step.skillIds, activeSkillIds: input.active.filter(a=>activationMatchesGrant(a,grant)).map(a=>a.skillId),
      capabilityIds: binding.requiredCapabilities, targetSurfaces: targets.map(t=>t.surface),
      hasUploads: !!(grant.uploadedSources.length || grant.selectedFiles?.length || context.hasSupplementalUploads
        || binding.requiredUploadedSourceIds?.length || binding.fileInputIds?.length || state.intent.understanding.evidence.uploadedInput),
      hasVisibleDirectories: !!(grant.visibleDirectories.length || binding.requiredVisibleDirectoryIds?.length),
      hasFileWork, fullCatalogExplicit: input.fullCatalogExplicit,
      otherWork: Object.values(state.steps).some(s=>s.stepId !== step.id && s.status !== "satisfied" && s.status !== "retired")
        || Object.values(state.targets).some(t=>t.status !== "accepted" && !binding.targetIds.includes(t.targetId)),
      previousVisibilityRejection: input.previousVisibilityRejection,
    };
    const view: ModelToolFilterInput = { decision, work, candidates, required, controls:input.controls,
      facts: facts.status === "current" ? {status:"current",revision:facts.revision,value:facts.value} : {status:facts.status} };
    const selection = filter.select(freeze(structuredClone(view)));
    if ((selection as unknown) instanceof Promise) {
      void Promise.resolve(selection).catch(()=>{});
      return outcome("async_filter");
    }
    if (selection.mode === "inherit" && record(selection,["mode","reason"]) && code(selection.reason)) return outcome(selection.reason);
    if (selection.mode !== "exclude" || !record(selection,["mode","excluded"]) || !Array.isArray(selection.excluded)
        || !selection.excluded.length || selection.excluded.length > Math.min(candidates.length,512)) return outcome("invalid_decision");
    const names = new Set(candidates.map(c=>c.name)), seen = new Set<string>(), excluded = new Map<string,string>();
    for (const item of selection.excluded) {
      if (!record(item,["name","reason"]) || !code(item.reason) || !names.has(item.name) || seen.has(item.name)) return outcome("invalid_exclusion");
      seen.add(item.name);
      if (!required.some(r=>r.name===item.name)) excluded.set(item.name,item.reason);
    }
    if (groups.some(group=>group.length && group.every(name=>excluded.has(name)))) return outcome("missing_evidence_route");
    if (excluded.size === names.size) return outcome("empty_operations");
    return outcome(excluded.size ? "applied" : "protected",excluded);
  } catch { return outcome("filter_error"); }
}
