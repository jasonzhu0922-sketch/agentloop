import { z } from "zod";
import { AppError } from "../shared/errors.ts";
import { RUNTIME_RESULT_ID_PATTERN } from "../runtime/result-id.ts";
import { planDiagnostic, planDiagnosticAt, type PlanDiagnostic } from "./plan-diagnostics.ts";
import { EVIDENCE_KINDS, type EvidenceKind } from "./evidence-kinds.ts";

const id = z.string().trim().min(1).max(128);
const ids = z.array(id).max(100).refine(items => new Set(items).size === items.length, "Identifiers must be unique");
// Physical checks are derived from the authoritative delivery target and
// verifier readiness. An optional model receipt cannot demand new checks.
const evidenceKind = z.enum(EVIDENCE_KINDS).exclude(["basic_navigation", "artifact_openable", "format_matches_request", "delivery_receipt"]);
const basis = z.strictObject({ kind: z.enum(["user_requirement", "necessary_condition"]), targetIds: ids,
  rationale: z.string().trim().min(1).max(4000) });

/** One source for host types, model schema and structural diagnostics.
 * Omitted collections mean no additional declaration, never waiver of Runtime authority. */
const compiledDraftSchema = z.strictObject({
  schema: z.literal("agentloop.planDraft/v2"),
  shape: z.enum(["single_leaf", "fact_then_produce", "multi_deliverable", "pipeline", "recovery_patch"]).optional(),
  roundScope: z.union([z.strictObject({ kind: z.enum(["delivery", "prerequisite"]), targetIds: ids,
    purpose: z.string().min(1), completionBoundary: z.string().min(1), continuation: z.string().min(1) }), z.strictObject({
    schema: z.literal("agentloop.roundScope/v2"), kind: z.literal("exploration"), supportsTargetIds: ids.min(1).max(8),
    purpose: z.string().trim().min(1).max(4000), completionBoundary: z.string().trim().min(1).max(4000),
    continuation: z.string().trim().min(1).max(4000), stopCondition: z.string().trim().min(1).max(4000),
  })]).nullable().optional(),
  leaves: z.array(z.strictObject({
    key: id.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u), objective: z.string().trim().min(1).max(20000)
      .describe("Local business purpose and use of inputs for this leaf. Inherit the current goal and constraints. Delivery responsibility comes only from targetIds. Do not redefine scope, format or necessity."),
    targetIds: ids.min(0).max(8).describe("Delivery targets this leaf produces. Each outstanding target has exactly one producer. Prerequisite leaves use [] and dependsOn expresses their support."),
    role: z.enum(["fact_acquisition", "produce", "deliver", "repair"]).optional(),
    dependsOn: ids.describe("Local leaf keys for work that must finish first. Future outputs flow through dependencies; they are not existing Result IDs.").optional(),
    skillBindings: z.array(z.strictObject({ skillId: id, role: z.enum(["primary_builder", "source_provider", "support", "qa"]),
      reason: z.string().trim().min(1).max(1000).optional() })).max(20).optional(),
    requiredCapabilities: ids.optional(),
    inputs: z.array(z.strictObject({ kind: z.enum(["result", "uploaded_source", "visible_directory", "selected_file"]),
      id: id.describe("Copy an existing identity from the corresponding Runtime catalog. kind=result requires an offered committed rr_* Result, never a local leaf key or a future output.") })).max(100)
      .refine(values => new Set(values.map(value => `${value.kind}/${value.id}`)).size === values.length, "Input selections must be unique").optional(),
    resultRequirements: z.array(z.strictObject({ id: id.max(100), description: z.string().trim().min(1).max(2000),
      targetIds: ids.min(1).max(8).describe("Optional scope override. When omitted, Runtime uses this requirement's explicit basis.targetIds; do not repeat the same target list.").optional(), basis,
      checks: ids.max(32).describe("Registered file verifier check IDs only. Omit for conversation targets and put semantic properties in description.").optional(),
      checksRequired: z.boolean().describe("True only when the user or an explicit application contract requires these checks before delivery; otherwise they are optional verification methods. Requires nonempty checks and a user_requirement or necessary_condition basis.").optional(), blocking: z.boolean() })).max(32).optional(),
    receipts: z.array(evidenceKind).max(20).optional(),
    caveatPolicy: z.enum(["none", "mark_unverified_facts", "strict_fail_on_missing_source"]).optional(),
  })).min(1).max(20),
});

type CompiledDraft = z.infer<typeof compiledDraftSchema>;

/** One model draft protocol; the compiler owns its internal method mapping. */
const compiledLeaf = compiledDraftSchema.shape.leaves.element;
export const PLAN_DRAFT_V2_SCHEMA = compiledDraftSchema.extend({
  schema: z.literal("agentloop.planDraft/v2"),
  leaves: z.array(compiledLeaf.omit({ skillBindings: true, requiredCapabilities: true }).extend({
    execution: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("skills"), bindings: compiledLeaf.shape.skillBindings.unwrap().min(1), additionalCapabilityIds: ids.optional() }),
      z.strictObject({ kind: z.literal("capabilities"), capabilityIds: ids.min(1) }),
      z.strictObject({ kind: z.literal("conversation") }).describe("Deliver text using existing inputs. A leaf owning a workspace_artifact must select a file-producing Skill or capability."),
    ]),
  })).min(1).max(20),
});
export const PLAN_EXECUTION_JSON_SCHEMA = z.toJSONSchema(PLAN_DRAFT_V2_SCHEMA.shape.leaves.element.shape.execution, { target: "draft-7" });
export type PlanDraftV2 = z.infer<typeof PLAN_DRAFT_V2_SCHEMA>;

// A host can submit this shorter input to the task-aware compiler. The
// standalone schema retains its explicit-method contract without a TaskSpec.
const deliveryLeaf = PLAN_DRAFT_V2_SCHEMA.shape.leaves.element.partial({ execution: true });
const deliveryDraft = PLAN_DRAFT_V2_SCHEMA.extend({ leaves: z.array(deliveryLeaf).min(1).max(20) });
export type PlanDraftV2Input = z.infer<typeof deliveryDraft>;

export const PLAN_DRAFT_V2_TOOL = {
  name: "submit_outcome_plan",
  strict: false,
  description: "Submit agentloop.planDraft/v2. Every leaf must explicitly choose execution: skills with exact bindings, capabilities with exact capabilityIds, or conversation using existing inputs. Other optional fields may be omitted. Use local leaf keys and dependsOn for necessary dependencies. Runtime compiles persistent identities and the execution contract.",
  inputSchema: z.toJSONSchema(PLAN_DRAFT_V2_SCHEMA, { target: "draft-7" }),
} as const;

export const DELIVERY_PLAN_DRAFT_V2_TOOL = { ...PLAN_DRAFT_V2_TOOL,
  description: "Submit agentloop.planDraft/v2. For ordinary delivery from supplied context, omit execution on a producing or delivering leaf owning only directDeliveryTargetIds. Specify execution for an additional method or source choice and for all other work.",
  inputSchema: z.toJSONSchema(deliveryDraft, { target: "draft-7" }),
} as const;

/** Project legal model choices from the current catalogs onto the one draft
 * schema. Catalog absence is unknown; an explicitly empty catalog offers none.
 * Admission remains the authority, including after a grant changes. */
export function planDraftToolForCurrentMethods<T extends { inputSchema: object }>(tool: T, input: {
  readonly selectedFileIds?: readonly string[];
  readonly receiptKinds?: readonly EvidenceKind[];
  readonly skillIds?: readonly string[]; readonly capabilityIds?: readonly string[]; readonly artifactTargetIds?: readonly string[];
}): T {
  const inputSchema = structuredClone(tool.inputSchema) as Record<string, any>;
  const leaf = inputSchema.properties.leaves.items;
  const kinds = leaf.properties.inputs.items.properties.kind;
  if (!input.selectedFileIds?.length) kinds.enum = kinds.enum.filter((kind: string) => kind !== "selected_file");
  else leaf.properties.inputs.description = "For multi-leaf work assign each selected_file to its consumers. A single leaf inherits selected originals. IDs: " + input.selectedFileIds.join(", ");
  if (input.receiptKinds !== undefined) {
    const receipts = leaf.properties.receipts;
    const kinds = (receipts.items.enum as EvidenceKind[]).filter(kind => input.receiptKinds!.includes(kind));
    if (kinds.length) receipts.items.enum = kinds;
    else delete leaf.properties.receipts;
  }
  const execution = leaf.properties.execution;
  const branches = execution.anyOf ?? execution.oneOf;
  const selected = branches.filter((branch: any) => {
    const kind = branch.properties.kind.const;
    if (kind === "skills" && input.skillIds !== undefined) {
      if (!input.skillIds.length) return false;
      branch.properties.bindings.items.properties.skillId.enum = [...input.skillIds];
      if (input.capabilityIds !== undefined) {
        if (input.capabilityIds.length) branch.properties.additionalCapabilityIds.items.enum = [...input.capabilityIds];
        else branch.properties.additionalCapabilityIds.maxItems = 0;
      }
    }
    if (kind === "capabilities" && input.capabilityIds !== undefined) {
      if (!input.capabilityIds.length) return false;
      branch.properties.capabilityIds.items.enum = [...input.capabilityIds];
    }
    return true;
  });
  if (execution.anyOf) execution.anyOf = selected;
  else execution.oneOf = selected;
  if (input.artifactTargetIds?.length) leaf.allOf = [...(leaf.allOf ?? []), {
    if: { properties: { targetIds: { contains: { enum: [...input.artifactTargetIds] } } }, required: ["targetIds"] },
    then: { properties: { execution: { properties: { kind: { enum: selected.map((branch: any) => branch.properties.kind.const)
      .filter((kind: string) => kind !== "conversation") } } } } },
  }];
  return { ...tool, inputSchema };
}

/** Preserve every valid decision; only local graph keys become durable plan-local identities. */
export function expandPlanDraft(value: unknown, goal: string, options: {
  readonly availableReceiptKinds?: readonly EvidenceKind[];
  readonly directDeliveryMethods?: ReadonlyMap<string, "conversation_delivery" | "workspace_artifact_write">;
} = {}) {
  const schema = options.directDeliveryMethods?.size ? deliveryDraft : PLAN_DRAFT_V2_SCHEMA;
  const parsed = schema.safeParse(value);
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
        if (issue.path[0] === "leaves" && issue.path[2] === "receipts" && typeof issue.path[3] === "number") {
          return [{ ...planDiagnosticAt(issue.path, actual, `Remove unsupported receipt ${JSON.stringify(actual)} or select an available additional receipt.`),
            removable: true, code: issue.code }];
        }
        return issue.code === "unrecognized_keys" ? issue.keys.map(key => ({ ...planDiagnosticAt([...issue.path, key],
          actual && typeof actual === "object" ? (actual as Record<string, unknown>)[key] : undefined, "remove unsupported field"), code: issue.code }))
          : [{ ...planDiagnosticAt(issue.path, actual, issue.message), code: issue.code }];
      }),
    });
  }
  const draft: CompiledDraft = { ...parsed.data,
    leaves: (parsed.data as PlanDraftV2Input).leaves.map(({ execution, ...leaf }, index) => {
      if (execution === undefined) {
        const methods = leaf.targetIds.map(id => options.directDeliveryMethods?.get(id));
        if (!methods.length || !methods.every(method => method !== undefined) || leaf.inputs?.length
          || leaf.role === "fact_acquisition" || leaf.role === "repair" || parsed.data.shape === "recovery_patch"
          || parsed.data.roundScope?.kind === "exploration" || parsed.data.roundScope?.kind === "prerequisite") {
          const message = "Choose an execution method for this leaf; its owned targets and inputs do not determine an ordinary delivery method.";
          throw new AppError("PLANNING_ERROR", message, 422, { validationBoundary: "plan_draft_arguments",
            planDiagnostics: [planDiagnosticAt(["leaves", index, "execution"], undefined, message)] });
        }
        return { ...leaf, skillBindings: [], requiredCapabilities: [...new Set(methods)] };
      }
      return { ...leaf, skillBindings: execution.kind === "skills" ? execution.bindings : [],
        requiredCapabilities: execution.kind === "skills" ? execution.additionalCapabilityIds ?? []
          : execution.kind === "capabilities" ? execution.capabilityIds : ["conversation_delivery"] };
    }),
  };
  const keyMap = new Map(draft.leaves.map((leaf, index) => [leaf.key, `outcome.${index + 1}`]));
  if (keyMap.size !== draft.leaves.length) throw new AppError("PLANNING_ERROR", "Draft leaf keys must be unique", 422);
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
      `exactly one producer per delivery target; duplicated: ${duplicates.map(([id]) => id).join(", ")}. Prerequisite leaves use [] and dependsOn`));
  }
  const receiptKinds = options.availableReceiptKinds === undefined ? undefined : new Set(options.availableReceiptKinds);
  const effectiveRole = (leaf: CompiledDraft["leaves"][number]) => leaf.role ?? (leaf.targetIds.length ? "deliver" : "fact_acquisition");
  if (draft.roundScope?.kind === "prerequisite" && draft.leaves.some(leaf =>
    effectiveRole(leaf) !== "fact_acquisition" || leaf.targetIds.length > 0)) {
    relationshipDiagnostics.push(planDiagnostic("roundScope", draft.roundScope,
      "roundScope=prerequisite is a separate source-only round; use roundScope=null for a prerequisite leaf that feeds delivery in this Plan"));
  }
  for (const [index, leaf] of draft.leaves.entries()) {
    const role = effectiveRole(leaf);
    leaf.dependsOn?.forEach((key, i) => {
      if (keyMap.has(key) && key !== leaf.key) return;
      const alternatives = [...keyMap.keys()].filter(other => other !== leaf.key);
      relationshipDiagnostics.push({ ...planDiagnosticAt(["leaves", index, "dependsOn", i], key,
        `Draft ${leaf.key} refers to an unknown dependency or itself. Remove this dependency`
        + (alternatives.length ? ` or select another leaf: ${alternatives.join(", ")}.` : ".")),
        removable: true });
    });
    if (receiptKinds) leaf.receipts?.forEach((kind, i) => {
      if (!receiptKinds.has(kind)) relationshipDiagnostics.push({ ...planDiagnosticAt(["leaves", index, "receipts", i], kind,
        `Remove unsupported receipt ${kind} or select an additional receipt produced by available methods.`), removable: true });
    });
    const ownsTargets = new Set(leaf.targetIds);
    const supportedTargets = new Set(draft.roundScope?.kind === "exploration" ? draft.roundScope.supportsTargetIds : leaf.targetIds);
    const unsupportedRequirements = (leaf.resultRequirements ?? []).filter(requirement =>
      draft.roundScope?.kind !== "exploration" && role === "fact_acquisition" && ownsTargets.size === 0
      || (requirement.targetIds ?? requirement.basis.targetIds).some(targetId => !supportedTargets.has(targetId)));
    if (leaf.skillBindings && new Set(leaf.skillBindings.map(binding => JSON.stringify([binding.skillId, binding.role]))).size !== leaf.skillBindings.length) {
      relationshipDiagnostics.push(planDiagnosticAt(["leaves", index, "execution", "bindings"], leaf.skillBindings,
        "Select each Skill and role combination only once"));
    }
    if (unsupportedRequirements.length > 0) {
      relationshipDiagnostics.push(planDiagnostic(`leaves[${index}].resultRequirements`, leaf.resultRequirements,
        role === "fact_acquisition" && ownsTargets.size === 0
          ? "[] on a targetless fact_acquisition leaf; downstream leaves use its dependency Result"
          : "result requirements scoped only to targetIds owned by this leaf"));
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
  const shape: NonNullable<CompiledDraft["shape"]> = draft.shape ?? (draft.leaves.length === 1 ? "single_leaf"
    : draft.leaves.some(leaf => (leaf.role ?? (leaf.targetIds.length ? "deliver" : "fact_acquisition")) === "fact_acquisition") ? "fact_then_produce"
    : draft.leaves.some(leaf => leaf.dependsOn?.length) ? "pipeline" : "multi_deliverable");
  return { goal, shape, roundScope: draft.roundScope ?? null,
    leaves: draft.leaves.map(({ key, inputs, receipts, caveatPolicy, ...leaf }) => {
      return { ...leaf, id: keyMap.get(key),
      dependsOn: (leaf.dependsOn ?? []).map(key => keyMap.get(key)),
      role: leaf.role ?? (leaf.targetIds.length ? "deliver" : "fact_acquisition"),
      skillBindings: (leaf.skillBindings ?? []).map(binding => ({ ...binding, reason: binding.reason ?? leaf.objective.slice(0, 1000) })), requiredCapabilities: leaf.requiredCapabilities ?? [],
      resultRequirements: (leaf.resultRequirements ?? []).map(requirement => ({ ...requirement,
        targetIds: requirement.targetIds ?? requirement.basis.targetIds, checks: requirement.checks ?? [] })),
      ...(!inputs?.some(input => input.kind === "result") ? {} : { inputResultRefs: inputs.filter(input => input.kind === "result")
        .map(input => ({ schema: "agentloop.resultRef/v1", resultId: input.id })) }),
      ...(!inputs?.some(input => input.kind === "selected_file") ? {} : {
        fileInputIds: inputs.filter(input => input.kind === "selected_file").map(input => input.id) }),
      ...(!inputs?.some(input => input.kind !== "result" && input.kind !== "selected_file") ? {} : { sourceConstraint: { bindings: ["uploaded_source", "visible_directory"]
        .map(kind => ({ kind, ids: inputs.filter(input => input.kind === kind).map(input => input.id) })).filter(binding => binding.ids.length) } }),
      ...(!receipts?.length ? {} : { evidenceContract: { requiredKinds: [...new Set(receipts)], caveatPolicy: caveatPolicy ?? "none" } }),
    }; }) };
}
