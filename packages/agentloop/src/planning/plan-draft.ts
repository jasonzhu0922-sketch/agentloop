import { z } from "zod";
import { AppError } from "../shared/errors.ts";
import { RUNTIME_RESULT_ID_PATTERN } from "../runtime/runtime-result.ts";
import { planDiagnostic, planDiagnosticAt, type PlanDiagnostic } from "./plan-diagnostics.ts";
import { EVIDENCE_KINDS, type EvidenceKind } from "./contracts.ts";

const id = z.string().trim().min(1).max(128);
const ids = z.array(id).max(100).refine(items => new Set(items).size === items.length, "Identifiers must be unique");
const evidenceKind = z.enum(EVIDENCE_KINDS).exclude(["basic_navigation"]);
const basis = z.strictObject({ kind: z.enum(["user_requirement", "necessary_condition"]), targetIds: ids,
  rationale: z.string().trim().min(1).max(4000) });

/** One source for host types, model schema and structural diagnostics.
 * Omitted collections mean no additional declaration, never waiver of Runtime authority. */
export const PLAN_DRAFT_SCHEMA = z.strictObject({
  schema: z.literal("agentloop.planDraft/v1"),
  shape: z.enum(["single_leaf", "fact_then_produce", "multi_deliverable", "pipeline", "recovery_patch"]).optional(),
  roundScope: z.union([z.strictObject({ kind: z.enum(["delivery", "prerequisite"]), targetIds: ids,
    purpose: z.string().min(1), completionBoundary: z.string().min(1), continuation: z.string().min(1) }), z.strictObject({
    schema: z.literal("agentloop.roundScope/v2"), kind: z.literal("exploration"), supportsTargetIds: ids.min(1).max(8),
    purpose: z.string().trim().min(1).max(4000), completionBoundary: z.string().trim().min(1).max(4000),
    continuation: z.string().trim().min(1).max(4000), stopCondition: z.string().trim().min(1).max(4000),
  })]).nullable().optional(),
  leaves: z.array(z.strictObject({
    key: id.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u), objective: z.string().trim().min(1).max(20000),
    targetIds: ids.min(0).max(8),
    role: z.enum(["fact_acquisition", "produce", "deliver", "repair"]).optional(),
    dependsOn: ids.describe("Local leaf keys for work that must finish first. Future outputs flow through dependencies; they are not existing Result IDs.").optional(),
    skillBindings: z.array(z.strictObject({ skillId: id, role: z.enum(["primary_builder", "source_provider", "support", "qa"]),
      reason: z.string().trim().min(1).max(1000) })).max(20).optional(),
    requiredCapabilities: ids.optional(),
    inputs: z.array(z.strictObject({ kind: z.enum(["result", "uploaded_source", "visible_directory"]),
      id: id.describe("Copy an existing identity from the corresponding Runtime catalog. kind=result requires a published rr_* Result, never a local leaf key or a future output.") })).max(100)
      .refine(values => new Set(values.map(value => `${value.kind}/${value.id}`)).size === values.length, "Input selections must be unique").optional(),
    requiredFacts: z.array(z.strictObject({ id, description: z.string().trim().min(1).max(2000),
      evidenceKinds: z.array(evidenceKind).min(1).max(20), basis })).max(20).optional(),
    resultRequirements: z.array(z.strictObject({ id: id.max(100), description: z.string().trim().min(1).max(2000),
      targetIds: ids.min(1).max(8).describe("Optional scope override. When omitted, Runtime uses this requirement's explicit basis.targetIds; do not repeat the same target list.").optional(), basis,
      checks: ids.max(32).optional(), blocking: z.boolean() })).max(32).optional(),
    receipts: z.array(evidenceKind).max(20).optional(),
    caveatPolicy: z.enum(["none", "mark_unverified_facts", "strict_fail_on_missing_source"]).optional(),
  })).min(1).max(20),
});

export const PLAN_DRAFT_FACT_FIELDS = Object.keys(PLAN_DRAFT_SCHEMA.shape.leaves.element.shape.requiredFacts.unwrap().element.shape);

export type PlanDraft = z.infer<typeof PLAN_DRAFT_SCHEMA>;

/** New drafts distinguish an unfinished method choice from an intentional
 * no-Skill path. v1 remains readable for hosts and persisted checkpoints. */
const legacyLeaf = PLAN_DRAFT_SCHEMA.shape.leaves.element;
export const PLAN_DRAFT_V2_SCHEMA = PLAN_DRAFT_SCHEMA.extend({
  schema: z.literal("agentloop.planDraft/v2"),
  leaves: z.array(legacyLeaf.omit({ skillBindings: true, requiredCapabilities: true }).extend({
    execution: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("skills"), bindings: legacyLeaf.shape.skillBindings.unwrap().min(1), additionalCapabilityIds: ids.optional() }),
      z.strictObject({ kind: z.literal("capabilities"), capabilityIds: ids.min(1) }),
      z.strictObject({ kind: z.literal("conversation") }),
    ]),
  })).min(1).max(20),
});
export type PlanDraftV2 = z.infer<typeof PLAN_DRAFT_V2_SCHEMA>;

export const PLAN_DRAFT_TOOL = {
  name: "submit_outcome_plan",
  strict: false,
  description: "Submit an agentloop.planDraft/v1 semantic draft. Runtime binds the exact goal, allocates Step identities and compiles execution contracts. Omit unused optional fields. Catalog identities remain exact; no execution is authorized by this draft.",
  inputSchema: z.toJSONSchema(PLAN_DRAFT_SCHEMA, { target: "draft-7" }),
} as const;

export const PLAN_DRAFT_V2_TOOL = { ...PLAN_DRAFT_TOOL,
  description: "Submit agentloop.planDraft/v2. Every leaf must explicitly choose execution: skills with exact bindings, capabilities with exact capabilityIds, or conversation using existing inputs. Other optional fields may be omitted. Runtime compiles the execution contract; candidates do not select dependencies.",
  inputSchema: z.toJSONSchema(PLAN_DRAFT_V2_SCHEMA, { target: "draft-7" }),
} as const;

/** Preserve every valid decision; only local graph keys become durable plan-local identities. */
export function expandPlanDraft(value: unknown, goal: string, options: {
  readonly availableReceiptKinds?: readonly EvidenceKind[];
} = {}): Record<string, unknown> {
  const v2 = (value as { schema?: string } | null)?.schema === "agentloop.planDraft/v2";
  const parsed = (v2 ? PLAN_DRAFT_V2_SCHEMA : PLAN_DRAFT_SCHEMA).safeParse(value);
  if (!parsed.success) {
    throw new AppError("PLANNING_ERROR", parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "), 422, {
      validationBoundary: "plan_draft_arguments",
      planDiagnostics: parsed.error.issues.flatMap((issue): PlanDiagnostic[] => {
        // A malformed optional selection is one decision. Correcting only its
        // required id/kind can trap a saved candidate whose selection is wrong.
        if (issue.path[0] === "leaves" && typeof issue.path[1] === "number" && issue.path[2] === "inputs" && typeof issue.path[3] === "number") {
          const leaf = (value as { leaves?: { inputs?: unknown[] }[] })?.leaves?.[issue.path[1]];
          return [{ ...planDiagnosticAt(issue.path.slice(0, 4), leaf?.inputs?.[issue.path[3]],
            `${issue.message}. Replace this input with an existing catalog selection or remove this selection; use dependsOn for future output`), removable: true }];
        }
        let actual: unknown = value;
        for (const part of issue.path) actual = actual && typeof actual === "object" ? (actual as Record<string, unknown>)[String(part)] : undefined;
        return issue.code === "unrecognized_keys" ? issue.keys.map(key => ({ ...planDiagnosticAt([...issue.path, key],
          actual && typeof actual === "object" ? (actual as Record<string, unknown>)[key] : undefined, "remove unsupported field"), code: issue.code }))
          : [{ ...planDiagnosticAt(issue.path, actual, issue.message), code: issue.code }];
      }),
    });
  }
  const draft: PlanDraft = v2 ? { ...parsed.data, schema: "agentloop.planDraft/v1",
    leaves: (parsed.data as PlanDraftV2).leaves.map(({ execution, ...leaf }) => ({ ...leaf,
      skillBindings: execution.kind === "skills" ? execution.bindings : [],
      requiredCapabilities: execution.kind === "skills" ? execution.additionalCapabilityIds ?? []
        : execution.kind === "capabilities" ? execution.capabilityIds : ["conversation_delivery"],
    })) } : parsed.data as PlanDraft;
  const keyMap = new Map(draft.leaves.map((leaf, index) => [leaf.key, `outcome.${index + 1}`]));
  if (keyMap.size !== draft.leaves.length) throw new AppError("PLANNING_ERROR", "Draft leaf keys must be unique", 422);
  for (const leaf of draft.leaves) if (leaf.dependsOn?.some(key => !keyMap.has(key))) {
    throw new AppError("PLANNING_ERROR", `Draft ${leaf.key} refers to an unknown dependency`, 422);
  }
  const inputDiagnostics: PlanDiagnostic[] = [];
  const relationshipDiagnostics: PlanDiagnostic[] = [];
  // Diagnose ownership on the submitted fields before generated Step ids and
  // delivery checks obscure the repair location. Admission remains authority;
  // these diagnostics only enable the existing exact field-correction turn.
  const owners = new Map<string, number[]>();
  draft.leaves.forEach((leaf, index) => leaf.targetIds.forEach(id => owners.set(id, [...(owners.get(id) ?? []), index])));
  const duplicates = [...owners].filter(([, indexes]) => indexes.length > 1);
  for (const index of new Set(duplicates.flatMap(([, indexes]) => indexes))) {
    relationshipDiagnostics.push(planDiagnostic(`leaves[${index}].targetIds`, draft.leaves[index].targetIds,
      `exactly one producer per delivery target; duplicated: ${duplicates.map(([id]) => id).join(", ")}. Prerequisite leaves use [] and dependsOn; requiredFacts.basis.targetIds carry support without ownership`));
  }
  const receiptKinds = options.availableReceiptKinds === undefined ? undefined : new Set(options.availableReceiptKinds);
  const effectiveRole = (leaf: PlanDraft["leaves"][number]) => leaf.role ?? (leaf.targetIds.length ? "deliver" : "fact_acquisition");
  if (draft.roundScope?.kind === "prerequisite" && draft.leaves.some(leaf =>
    effectiveRole(leaf) !== "fact_acquisition" || leaf.targetIds.length > 0)) {
    relationshipDiagnostics.push(planDiagnostic("roundScope", draft.roundScope,
      "roundScope=prerequisite is a separate source-only round; use roundScope=null for a prerequisite leaf that feeds delivery in this Plan"));
  }
  for (const [index, leaf] of draft.leaves.entries()) {
    const role = effectiveRole(leaf);
    const ownsTargets = new Set(leaf.targetIds);
    const supportedTargets = new Set(draft.roundScope?.kind === "exploration" ? draft.roundScope.supportsTargetIds : leaf.targetIds);
    const unsupportedRequirements = (leaf.resultRequirements ?? []).filter(requirement =>
      draft.roundScope?.kind !== "exploration" && role === "fact_acquisition" && ownsTargets.size === 0
      || (requirement.targetIds ?? requirement.basis.targetIds).some(targetId => !supportedTargets.has(targetId)));
    if (unsupportedRequirements.length > 0) {
      relationshipDiagnostics.push(planDiagnostic(`leaves[${index}].resultRequirements`, leaf.resultRequirements,
        role === "fact_acquisition" && ownsTargets.size === 0
          ? "[] on a targetless fact_acquisition leaf; express source obligations in requiredFacts"
          : "result requirements scoped only to targetIds owned by this leaf"));
      if (role === "fact_acquisition" && ownsTargets.size === 0) relationshipDiagnostics.push(
        planDiagnostic(`leaves[${index}].requiredFacts`, leaf.requiredFacts,
          "retain all existing valid facts and move any distinct source obligation from the invalid resultRequirements here; source facts may support reachable downstream targets"),
      );
    }
    for (const [position, kind] of (leaf.receipts ?? []).entries()) {
      // The legacy delivery_receipt declaration is an audit marker normalized
      // away by Admission; retain its existing read compatibility.
      if (receiptKinds !== undefined && kind !== "delivery_receipt" && !receiptKinds.has(kind)) relationshipDiagnostics.push({
        ...planDiagnostic(`leaves[${index}].receipts[${position}]`, kind,
          `a mandatory receipt with an available producer; current kinds: ${JSON.stringify([...receiptKinds])}. Requested format and content remain canonical target properties`),
        removable: true,
      });
    }
  }
  for (const [index, leaf] of draft.leaves.entries()) for (const [position, input] of (leaf.inputs ?? []).entries()) {
    if (input.kind === "result" && !new RegExp(RUNTIME_RESULT_ID_PATTERN).test(input.id)) inputDiagnostics.push({
      ...planDiagnostic(`leaves[${index}].inputs[${position}]`, input,
        "an existing input selection from the matching Runtime catalog; replace this selection or remove it. Future leaf output uses dependsOn, never kind=result"),
      removable: true,
    });
  }
  const diagnostics = [...inputDiagnostics, ...relationshipDiagnostics];
  if (diagnostics.length) throw new AppError("PLANNING_ERROR", diagnostics.map(item => item.expected).join("; "), 422, {
    planDiagnostics: diagnostics,
  });
  const shape = draft.shape ?? (draft.leaves.length === 1 ? "single_leaf"
    : draft.leaves.some(leaf => (leaf.role ?? (leaf.targetIds.length ? "deliver" : "fact_acquisition")) === "fact_acquisition") ? "fact_then_produce"
    : draft.leaves.some(leaf => leaf.dependsOn?.length) ? "pipeline" : "multi_deliverable");
  return { schema: "agentloop.outcomePlan/v3", goal, shape, roundScope: draft.roundScope ?? null,
    leaves: draft.leaves.map(({ key, inputs, receipts, caveatPolicy, ...leaf }) => {
      // Facts already declare their evidence demand. receipts adds to that
      // demand; omitting it must not erase grounding before Admission binds
      // producers or reuses evidence through dependency edges.
      const requiredKinds = [...new Set([...(leaf.requiredFacts ?? []).flatMap(fact => fact.evidenceKinds), ...(receipts ?? [])])];
      return { ...leaf, id: keyMap.get(key),
      dependsOn: (leaf.dependsOn ?? []).map(key => keyMap.get(key)),
      role: leaf.role ?? (leaf.targetIds.length ? "deliver" : "fact_acquisition"),
      skillBindings: leaf.skillBindings ?? [], requiredCapabilities: leaf.requiredCapabilities ?? [],
      requiredFacts: leaf.requiredFacts ?? [], resultRequirements: (leaf.resultRequirements ?? []).map(requirement => ({ ...requirement,
        targetIds: requirement.targetIds ?? requirement.basis.targetIds, checks: requirement.checks ?? [] })),
      ...(!inputs?.some(input => input.kind === "result") ? {} : { inputResultRefs: inputs.filter(input => input.kind === "result")
        .map(input => ({ schema: "agentloop.resultRef/v1", resultId: input.id })) }),
      ...(!inputs?.some(input => input.kind !== "result") ? {} : { sourceConstraint: { bindings: ["uploaded_source", "visible_directory"]
        .map(kind => ({ kind, ids: inputs.filter(input => input.kind === kind).map(input => input.id) })).filter(binding => binding.ids.length) } }),
      ...(!requiredKinds.length ? {} : { evidenceContract: { requiredKinds, caveatPolicy: caveatPolicy ?? "none" } }),
    }; }) };
}
