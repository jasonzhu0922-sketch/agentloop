import type { ResolverModule, ResolverView, ResolverCorrection, ResolverPreparation, ResolverPurpose } from "../module-api/resolver.ts";
import { AppError } from "../shared/errors.ts";
import type { WorkPolicy } from "./work-policy.ts";

export interface ResolverDecisions {
  readonly resolver: ResolverModule;
  readonly resolverKnowledge?: { readonly source: string; readonly content: string };
}

import { decisionView, freeze } from "./decision-view.ts";

export function bindResolver(decisions: ResolverDecisions, policy: WorkPolicy): ResolverDecisions {
  const module = decisions?.resolver;
  const d = module?.descriptor;
  const opening = policy.allowFirstAnswer || policy.allowFirstMethods;
  if (!d || typeof module.prepare !== "function" || d.contract !== "resolver/v4"
      || typeof d.id !== "string" || !d.id.trim() || typeof d.version !== "string" || !d.version.trim()
      || !["model", "deterministic"].includes(d.kind) || !Array.isArray(d.purposes)
      || !d.purposes.includes("conversation") || !d.purposes.includes("run_input")
      || opening && (d.kind !== "model" || !d.purposes.includes("first_decision")))
    throw new TypeError("An explicit resolver/v4 module supporting all enabled decision purposes is required");
  const knowledge = decisions.resolverKnowledge;
  if (knowledge && (typeof knowledge.source !== "string" || !knowledge.source.trim()
      || typeof knowledge.content !== "string" || !knowledge.content.trim())) throw new TypeError("Invalid resolver knowledge");
  return freeze({ resolver: { descriptor: { id: d.id, version: d.version, kind: d.kind,
    contract: d.contract, purposes: [...d.purposes] }, prepare: module.prepare.bind(module) },
    ...(knowledge && { resolverKnowledge: { source: knowledge.source, content: knowledge.content } }) });
}

export function resolverScope(module: ResolverModule, purpose: ResolverPurpose) {
  const { id, version, kind, contract } = module.descriptor;
  return { id, version, kind, contract, purpose, ...(purpose === "first_decision" && { methods: "methods/v1", firstDecision: "work/v2" }) };
}

function invalid(): never {
  throw new AppError("PLANNING_ERROR", "Resolver preparation is invalid for this decision", 422,
    { initialPlanningTechnicalFailure: true, reason: "invalid_resolver_preparation" });
}

export function prepareResolver(module: ResolverModule, view: ResolverView, correction?: ResolverCorrection): ResolverPreparation {
  // No shared references in either direction, including nested catalog entries.
  let prepared: ResolverPreparation;
  try {
    prepared = module.prepare(decisionView(view), decisionView(correction));
  } catch {
    invalid();
  }
  if (!prepared || Object.keys(prepared).length !== 2) invalid();
  if (prepared?.kind === "model" && module.descriptor.kind === "model"
      && typeof prepared.prompt?.instructions === "string" && prepared.prompt.instructions.trim()
      && Object.keys(prepared.prompt).every(key => key === "instructions"))
    return { kind: "model", prompt: { instructions: prepared.prompt.instructions } };
  if (prepared?.kind !== "proposal" || module.descriptor.kind !== "deterministic" || view.purpose === "first_decision") invalid();
  const candidate = prepared.proposal;
  if (!candidate || Object.keys(candidate).length !== 2 || !candidate.arguments || typeof candidate.arguments !== "object" || Array.isArray(candidate.arguments)
      || !(view.purpose === "run_input" ? candidate.control === "submit_run_input_decision"
        : candidate.control === "resolve_conversation_turn" || candidate.control === "clarify_goal")) invalid();
  try {
    return { kind: "proposal", proposal: structuredClone(candidate) };
  } catch {
    invalid();
  }
}
