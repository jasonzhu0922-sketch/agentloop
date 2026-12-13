import { roundSupportTargetIds } from "./round-scope.ts";
import { planDiagnostic } from "./plan-diagnostics.ts";
import { AppError } from "../shared/errors.ts";
import { observationHash } from "../runtime/observation-identity.ts";
import { parseRuntimeResultRef } from "../runtime/runtime-result.ts";
import type { ExecutionPlan, PlanProposal, PlanStep, PlanStepProposal } from "./contracts.ts";
import type { RuntimeResultRecord } from "../runtime/runtime-result.ts";

/** Expand explicitly declared structural changes; never rename an invalid model definition. */
export function buildRecoveryRevision(proposal: PlanProposal, current: ExecutionPlan, availableResults: readonly RuntimeResultRecord[] = []): PlanProposal {
  if (proposal.basePlanVersion !== undefined && proposal.basePlanVersion !== current.version) {
    throw new AppError("PLAN_NOT_ADMITTED", "Recovery basePlanVersion is stale", 422);
  }
  if (proposal.replan === true) proposal = { ...proposal, basePlanVersion: current.version,
    retainedStepIds: current.steps.filter(step => step.retiredAt === undefined && step.status === "completed").map(step => step.id) };
  else proposal = resolveRecoveryCriteria(inheritRecoveryContracts(proposal, current), current);
  proposal = { ...proposal, steps: proposal.steps.map(step => {
    const { additionalInputResultRefs, ...rest } = step;
    if (additionalInputResultRefs === undefined) return rest;
    const inputs = new Map([...(step.inputResultRefs ?? []), ...additionalInputResultRefs].map(ref => [ref.resultId, ref]));
    if (inputs.size > 100) throw new AppError("PLAN_NOT_ADMITTED", "Combined recovery inputs exceed 100 refs", 422);
    return { ...rest, inputResultRefs: [...inputs.values()] };
  }) };
  if (proposal.replan === true) {
    const retainedStepIds = proposal.retainedStepIds ?? [];
    const completed = new Set(retainedStepIds);
    const producerByResult = new Map(availableResults.filter(result => result.producer.stepId !== undefined && completed.has(result.producer.stepId))
      .map(result => [result.ref.resultId, result.producer.stepId!]));
    proposal = { ...proposal, steps: proposal.steps.map(step => {
      const dependencies = new Set(step.dependencies);
      for (const ref of step.inputResultRefs ?? []) {
        const producer = producerByResult.get(ref.resultId);
        if (producer !== undefined && producer !== step.id) dependencies.add(producer);
      }
      return { ...step, dependencies: [...dependencies] };
    }) };
    const resolved = resolveRecoveryCriteria(inheritRecoveryContracts(proposal, current), current);
    assertRecoveryDependencyGraph(resolved, current);
    return resolved;
  }
  if (!proposal.stepReplacements?.length) return proposal;
  const reject = (message: string): never => { throw new AppError("PLAN_NOT_ADMITTED", message, 422, { recoveryStage: "structure" }); };
  const oldById = new Map(current.steps.map(step => [step.id, step]));
  const newIds = new Set(proposal.steps.map(step => step.id));
  const retained = new Set(proposal.retainedStepIds ?? []);
  if (retained.size !== (proposal.retainedStepIds?.length ?? 0)) reject("retainedStepIds must be unique");
  const replacements = new Map<string, string>();
  for (const { stepId, replacementStepId } of proposal.stepReplacements) {
    const old = oldById.get(stepId);
    if (!old || old.retiredAt !== undefined || old.status === "completed" && proposal.temporalScopeRevision === undefined) reject(`Cannot replace completed, retired or unknown Step ${stepId}`);
    if (!newIds.has(replacementStepId) || oldById.has(replacementStepId)) reject(`Replacement ${replacementStepId} must name a new Step definition`);
    if (retained.has(stepId) || replacements.has(stepId) || [...replacements.values()].includes(replacementStepId)) {
      reject(`Step replacement ${stepId} must be unique and cannot also be retained`);
    }
    replacements.set(stepId, replacementStepId);
  }
  // The declaration authorizes only dependency/parent changes on referenced dependents.
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of current.steps) {
      if (!retained.has(step.id) || replacements.has(step.id)) continue;
      if (!step.dependencies.some(id => replacements.has(id)) && !(step.parentId && replacements.has(step.parentId))) continue;
      if (step.status === "completed" || step.retiredAt !== undefined) reject(`Cannot rewire completed or retired Step ${step.id}`);
      const suffix = `.revision.${current.version + 1}`;
      const id = step.id.slice(0, 128 - suffix.length) + suffix;
      if (oldById.has(id) || newIds.has(id) || [...replacements.values()].includes(id)) reject(`Generated replacement id ${id} already exists`);
      replacements.set(step.id, id);
      changed = true;
    }
  }
  const rewire = (step: PlanStepProposal): PlanStepProposal => ({ ...step,
    dependencies: step.dependencies.map(id => replacements.get(id) ?? id),
    ...(step.parentId === undefined ? {} : { parentId: replacements.get(step.parentId) ?? step.parentId }),
  });
  const generated = current.steps.filter(step => retained.has(step.id) && replacements.has(step.id))
    .map(step => rewire({ ...persistedStepProposal(step), id: replacements.get(step.id)! }));
  return { ...proposal, retainedStepIds: [...retained].filter(id => !replacements.has(id)),
    steps: [...proposal.steps.map(rewire), ...generated] };
}

function assertRecoveryDependencyGraph(proposal: PlanProposal, current: ExecutionPlan): void {
  const completedIds = new Set(proposal.retainedStepIds ?? []);
  const graph = new Map<string, readonly string[]>([
    ...current.steps.filter(step => completedIds.has(step.id)).map(step => [step.id, step.dependencies] as const),
    ...proposal.steps.map(step => [step.id, step.dependencies] as const),
  ]);
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new AppError("PLAN_NOT_ADMITTED", `Replan dependency graph contains a cycle at ${id}`, 422, { recoveryStage: "structure" });
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of graph.get(id) ?? []) if (graph.has(dependency)) visit(dependency);
    visiting.delete(id); visited.add(id);
  };
  for (const id of graph.keys()) visit(id);
}

const CONTRACT_FIELDS = ["targetIds", "sourceConstraint", "inputResultRefs", "requiredFacts", "evidenceContract", "executionContexts"] as const;

function recoveryContractHash(field: typeof CONTRACT_FIELDS[number], value: unknown): string {
  if (field === "sourceConstraint") {
    const source = value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    return observationHash(Object.fromEntries(["requiredToolSourceIds", "requiredUploadedSourceIds", "requiredVisibleDirectoryIds"].map(key =>
      [key, Array.isArray(source[key]) ? [...source[key]].sort() : source[key] ?? []])));
  }
  if (field === "targetIds" || field === "inputResultRefs" || field === "requiredFacts") {
    if (value === undefined) return observationHash([]);
    if (Array.isArray(value)) return observationHash([...value].sort((a, b) => observationHash(a).localeCompare(observationHash(b))));
  }
  return observationHash(value);
}

/** The existing replacement edge is the sole source of implicit contract inheritance.
 * Model parsing and direct host proposals both enter this boundary. */
export function inheritRecoveryContracts<T extends { readonly basePlanVersion?: number; readonly stepReplacements?: PlanProposal["stepReplacements"]; readonly steps: readonly Record<string, unknown>[] }>(proposal: T, current: ExecutionPlan): T;
export function inheritRecoveryContracts(proposal: PlanProposal, current: ExecutionPlan): PlanProposal;
export function inheritRecoveryContracts(proposal: any, current: ExecutionPlan): any {
  if (proposal.basePlanVersion !== undefined && proposal.basePlanVersion !== current.version) throw new AppError("PLAN_NOT_ADMITTED", "Recovery basePlanVersion is stale", 422);
  const steps = proposal.steps.map((step: Record<string, unknown>, index: number) => {
    const replacement = proposal.stepReplacements?.find((ref: { replacementStepId: string }) => ref.replacementStepId === step.id);
    const additions = step.additionalInputResultRefs;
    if (additions !== undefined && (!Array.isArray(additions) || additions.length > 100
      || additions.some(ref => parseRuntimeResultRef(ref) === undefined)
      || new Set(additions.map(ref => (ref as { resultId: string }).resultId)).size !== additions.length
      || additions.length > 0 && (replacement === undefined || proposal.basePlanVersion === undefined))) {
      throw new AppError("PLAN_NOT_ADMITTED", "additionalInputResultRefs requires a versioned replacement and unique valid refs", 422);
    }
    if (step.contractMode !== undefined && step.contractMode !== "inherit_replacement" && step.contractMode !== "define") throw new AppError("PLAN_NOT_ADMITTED", "Unknown recovery contractMode", 422);
    if (step.contractMode === "inherit_replacement") {
      if (replacement === undefined || proposal.basePlanVersion === undefined) throw new AppError("PLAN_NOT_ADMITTED", "inherit_replacement requires stepReplacements and basePlanVersion", 422);
      for (const field of [...CONTRACT_FIELDS, "successCriteria", "retainedCriterionRefs", "criterionChanges", "contractChanges"]) {
        if (step[field] !== undefined) {
          const path = `planRevision.steps[${index}].${field}`;
          throw new AppError("PLAN_NOT_ADMITTED", `inherit_replacement cannot redefine ${field}; remove this override or use contractMode=define for explicit business differences`, 422, {
            recoveryStage: "parse", planDiagnostics: [{ ...planDiagnostic(path, step[field],
              "omit this inherited field; remove=true deletes an override, whereas [] declares an empty list", [path, `planRevision.steps[${index}].contractMode`]), removable: true }],
          });
        }
      }
    }
    const legacyMatches = proposal.replan !== true && replacement === undefined && Array.isArray(step.targetIds) && step.targetIds.length > 0
      ? current.steps.filter(old => old.retiredAt === undefined && !proposal.retainedStepIds?.includes(old.id)
        && observationHash([...old.executionBinding.targetIds].sort()) === observationHash([...(step.targetIds as string[])].sort())) : [];
    if (replacement === undefined && legacyMatches.length !== 1) return step;
    const source = replacement === undefined ? legacyMatches[0] : current.steps.find(old => old.id === replacement.stepId && old.retiredAt === undefined);
    if (source === undefined) throw new AppError("PLAN_NOT_ADMITTED", `Cannot replace unknown or retired Step ${replacement?.stepId}`, 422);
    const original = persistedStepProposal(source);
    const expanded = { ...step };
    const changes = step.contractChanges as PlanStepProposal["contractChanges"];
    if (changes !== undefined && (!Array.isArray(changes) || changes.some(change => change === null || typeof change !== "object" || !CONTRACT_FIELDS.includes(change.field)
      || typeof change.rationale !== "string" || !change.rationale.trim() || Object.keys(change).some(key => key !== "field" && key !== "rationale"))
      || new Set(changes.map(change => change.field)).size !== changes.length)) throw new AppError("PLAN_NOT_ADMITTED", "contractChanges needs unique known fields and explicit rationale", 422);
    for (const field of CONTRACT_FIELDS) {
      if (replacement === undefined && original[field] === undefined) continue;
      if (step[field] === undefined) {
        if (changes?.some(change => change.field === field)) throw new AppError("PLAN_NOT_ADMITTED", `contractChanges.${field} requires an explicit candidate value`, 422);
        if (original[field] !== undefined) expanded[field] = structuredClone(original[field]);
      } else if (recoveryContractHash(field, step[field]) !== recoveryContractHash(field, original[field]) && !changes?.some(change => change.field === field)) {
        throw new AppError("PLAN_NOT_ADMITTED", `Replacement ${String(step.id)} changes ${field}; declare contractChanges with rationale`, 422, {
          recoveryStage: "admission", contractDifference: { path: `planRevision.steps[${index}].${field}`, original: original[field], candidate: step[field],
            allowedPaths: [`planRevision.steps[${index}].${field}`, `planRevision.steps[${index}].contractChanges`] },
        });
      }
    }
    // An omitted condition list is a reference to exact definitions, never an empty waiver.
    if (replacement !== undefined && step.successCriteria === undefined && step.retainedCriterionRefs === undefined) {
      if (proposal.basePlanVersion === undefined) throw new AppError("PLAN_NOT_ADMITTED", "Recovery contract inheritance requires basePlanVersion", 422);
      expanded.successCriteria = [];
      expanded.retainedCriterionRefs = original.successCriteria.map(criterion => ({ stepId: source.id, criterionId: criterion.id }));
    }
    const { contractMode: _mode, ...resolved } = expanded;
    return resolved;
  });
  return { ...proposal, ...(proposal.roundScope ?? current.roundScope ? { roundScope: proposal.roundScope ?? current.roundScope } : {}), goal: proposal.goal ?? current.goal,
    selectedSkillIds: proposal.selectedSkillIds ?? [...new Set([
      ...current.steps.filter(step => proposal.retainedStepIds?.includes(step.id)).flatMap(step => step.skillIds),
      ...steps.flatMap((step: Record<string, unknown>) => Array.isArray(step.skillIds) ? step.skillIds : []),
    ])], steps };
}

/** Shared by model parsing and host-authored recovery. No new evidence or
 * read grants are created by carrying a criterion reference. */
export function resolveRecoveryCriteria(proposal: PlanProposal, current: ExecutionPlan): PlanProposal {
  const differences: Array<{ stepId: string; replacementStepId: string; original: unknown; candidate: unknown }> = [];
  const reject = (message: string): never => { throw new AppError("PLAN_NOT_ADMITTED", message, 422, { recoveryStage: "admission" }); };
  if (proposal.basePlanVersion !== undefined && proposal.basePlanVersion !== current.version) reject("Recovery basePlanVersion is stale");
  const referenced = proposal.steps.some(step => step.retainedCriterionRefs?.length || step.criterionChanges?.length || step.contractChanges?.length);
  if (referenced && proposal.basePlanVersion === undefined) reject("Recovery criterion references require basePlanVersion");
  const source = (stepId: string, criterionId: string) => {
    const step = current.steps.find(step => step.id === stepId && step.retiredAt === undefined);
    const criterion = step?.successCriteria.find(criterion => criterion.id === criterionId);
    if (!step || !criterion || criterionId.startsWith("delivery_target:")) reject(`Unknown retained criterion ${stepId}/${criterionId}`);
    return { step: step!, criterion: criterion! };
  };
  // Basis targetIds record the goal supported by a prerequisite as well as
  // delivery ownership. Match Admission's reachable-consumer scope, including
  // retained dependents and replacement edges, without changing any criterion.
  const replacements = new Map(proposal.stepReplacements?.map(edge => [edge.stepId, edge.replacementStepId]) ?? []);
  const graph = [...current.steps.filter(step => proposal.retainedStepIds?.includes(step.id) && step.retiredAt === undefined)
    .map(step => ({ id: step.id, dependencies: step.dependencies, targetIds: step.executionBinding.targetIds })), ...proposal.steps];
  const relatedTargets = (step: PlanStepProposal) => {
    const reached = new Set([step.id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const node of graph) if (!reached.has(node.id) && node.dependencies.some(id => reached.has(replacements.get(id) ?? id))) {
        reached.add(node.id); changed = true;
      }
    }
    return new Set([...roundSupportTargetIds(proposal.roundScope),
      ...graph.filter(node => reached.has(node.id)).flatMap(node => node.targetIds ?? [])]);
  };
  const steps = proposal.steps.map(step => {
    const supportedTargets = relatedTargets(step);
    const criteria = [...step.successCriteria];
    for (const ref of step.retainedCriterionRefs ?? []) {
      const original = source(ref.stepId, ref.criterionId);
      if (criteria.some(criterion => criterion.id === ref.criterionId)) reject(`Retained criterion ${ref.criterionId} must not be redefined`);
      if (original.criterion.basis?.targetIds.some(id => !supportedTargets.has(id))) reject(`Retained criterion ${ref.criterionId} must preserve target ownership`);
      criteria.push(structuredClone(original.criterion));
    }
    if (!criteria.length) reject(`Recovery Step ${step.id} needs at least one new or retained criterion`);
    for (const change of step.criterionChanges ?? []) {
      const original = source(change.stepId, change.criterionId);
      if (!change.rationale.trim() || original.criterion.basis?.targetIds.some(id => !change.targetIds.includes(id)) || change.targetIds.some(id => !step.targetIds?.includes(id))) reject(`Criterion change ${change.criterionId} needs rationale and owned targetIds`);
      if (step.retainedCriterionRefs?.some(ref => ref.stepId === change.stepId && ref.criterionId === change.criterionId)) reject(`Criterion ${change.criterionId} cannot be both retained and changed`);
    }
    const replacementSource = proposal.stepReplacements?.find(ref => ref.replacementStepId === step.id)?.stepId;
    const originalsForStep = proposal.replan === true ? [] : current.steps.filter(old => old.retiredAt === undefined && !(proposal.retainedStepIds ?? []).includes(old.id)
      && (replacementSource !== undefined ? old.id === replacementSource : (step.targetIds?.length ?? 0) > 0
        && observationHash([...old.executionBinding.targetIds].sort()) === observationHash([...(step.targetIds ?? [])].sort())));
    for (const original of originalsForStep) for (const criterion of original.successCriteria) {
      if (criterion.id.startsWith("delivery_target:")) continue;
      if (!criteria.some(candidate => candidate.id === criterion.id)
        && !step.criterionChanges?.some(change => change.stepId === original.id && change.criterionId === criterion.id)) {
        differences.push({ stepId: original.id, replacementStepId: step.id, original: criterion, candidate: null });
      }
    }
    // Full legacy proposals still work. A reused identity must preserve its
    // admitted definition or explicitly declare the semantic change. Omission
    // is visible to the independent assessor, never treated as retained.
    for (const [index, criterion] of criteria.entries()) {
      const replacementSource = proposal.stepReplacements?.find(ref => ref.replacementStepId === step.id)?.stepId;
      const originals = proposal.replan === true ? [] : current.steps.filter(old => old.retiredAt === undefined && !(proposal.retainedStepIds ?? []).includes(old.id)
        && (replacementSource !== undefined ? old.id === replacementSource : observationHash([...old.executionBinding.targetIds].sort()) === observationHash([...(step.targetIds ?? [])].sort())))
        .flatMap(old => old.successCriteria.filter(c => c.id === criterion.id).map(c => ({ stepId: old.id, criterion: c })));
      for (const original of originals) {
        const inherited = { ...original.criterion, ...criterion };
        if (observationHash(original.criterion) !== observationHash(inherited)
          && !step.criterionChanges?.some(change => change.stepId === original.stepId && change.criterionId === criterion.id)) {
          differences.push({ stepId: original.stepId, replacementStepId: step.id, original: original.criterion, candidate: inherited });
        }
        if (!step.criterionChanges?.some(change => change.stepId === original.stepId && change.criterionId === criterion.id)) criteria[index] = inherited;
      }
    }
    const { retainedCriterionRefs: _refs, ...expanded } = step;
    return { ...expanded, successCriteria: criteria };
  });
  if (differences.length) {
    const first = differences[0]!;
    const indices = [...new Set(differences.map(diff => proposal.steps.findIndex(step => step.id === diff.replacementStepId)))];
    throw new AppError("PLAN_NOT_ADMITTED", differences.map(diff => diff.candidate === null
      ? `Omitting criterion ${(diff.original as { id: string }).id} requires explicit criterionChanges`
      : `Criterion ${(diff.original as { id: string }).id} changes an admitted definition; use retainedCriterionRefs or an explicit criterionChanges entry`).join("; "), 422, {
      recoveryStage: "admission",
      // Keep the old first-difference shape for old consumers; current planners
      // receive the complete set and can correct all affected leaves together.
      criterionDifference: { ...first, differences },
      planDiagnostics: indices.map(index => ({ code: "RECOVERY_CRITERIA_DIFFERENCE", stage: "admission", path: `planRevision.steps[${index}].successCriteria`,
        pointer: `/planRevision/steps/${index}/successCriteria`, actualType: "array",
        expected: "Retain every unchanged original criterion by reference, or declare each explicit change; the complete differences are supplied together",
        allowedPaths: ["successCriteria", "retainedCriterionRefs", "criterionChanges"].map(key => `planRevision.steps[${index}].${key}`) })),
    });
  }
  return { ...proposal, steps };
}

/** Only scheduling identity changes; evidence, provenance and source bindings survive. */
function persistedStepProposal(step: PlanStep): PlanStepProposal {
  const binding = step.executionBinding;
  return {
    id: step.id, kind: step.kind, parentId: step.parentId, objective: step.objective,
    dependencies: step.dependencies, role: step.role, refinementState: step.refinementState,
    requiredFacts: step.requiredFacts, skillIds: step.skillIds, requiredCapabilities: step.requiredCapabilities,
    executionContexts: binding.executionContexts,
    inputResultRefs: binding.inputResultRefs, targetIds: binding.targetIds,
    sourceConstraint: {
      requiredToolSourceIds: binding.requiredToolSourceIds,
      requiredUploadedSourceIds: binding.requiredUploadedSourceIds,
      requiredVisibleDirectoryIds: binding.requiredVisibleDirectoryIds,
    },
    evidenceContract: step.evidenceContract,
    successCriteria: step.successCriteria.filter(criterion => !criterion.id.startsWith("delivery_target:")
      || !binding.targetIds.includes(criterion.id.slice("delivery_target:".length))),
  };
}
