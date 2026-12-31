import { canBindSkillDeliveryOutputs } from "../skills/skill-execution-manifest.ts";
import type {
  ArtifactTarget,
  CapabilitySideEffect,
  ConversationTurnResolution,
  EvidenceContract,
  EvidenceKind,
  PlanStep,
  PlanStepProposal,
  PlanningCapability,
  PlanningToolSummary,
  SourceKind,
  StepExecutionBinding,
  RuntimeStepExecutionBinding,
} from "./contracts.ts";
import { CAPABILITY_DEFINITIONS, isBaseOperation, isMethodCapability } from "./capability-catalog.ts";
import type { UploadedSourceSummary } from "../runtime/contracts.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import { executionToolScope } from "../runtime/execution-tool-scope.ts";
import type { CanonicalRunState } from "../runtime/canonical-run-state.ts";
import { resolveCapabilityRequirements } from "./capability-requirements.ts";
import { ARTIFACT_CHECK_EVIDENCE, type ArtifactVerificationCapability } from "../acceptance/verification-capabilities.ts";

const ARTIFACT_EVIDENCE_KINDS = new Set<EvidenceKind>([
  "artifact_path",
  "artifact_non_empty",
  "artifact_acceptance",
  "artifact_openable",
  "format_matches_request",
]);

const SOURCE_EVIDENCE_KINDS = new Set<EvidenceKind>([
  "source_summary",
  "source_urls",
  "schema_summary",
  "record_counts",
  "table_coverage",
  "structured_extraction_artifact",
  "explicit_caveats",
]);

export function createStepExecutionBinding(input: {
  readonly step: PlanStepProposal;
  readonly state?: CanonicalRunState;
  /** Runtime materialization of the immutable artifact instances owned by targetIds. */
  readonly artifactTargets?: readonly ArtifactTarget[];
  readonly availableToolNames: ReadonlySet<string>;
  readonly availableTools?: readonly PlanningToolSummary[];
  readonly availableSkills?: readonly PrivateSkill[];
  readonly availableCapabilities: readonly PlanningCapability[];
  readonly evidenceContract?: EvidenceContract;
}): StepExecutionBinding {
  const requiredCapabilities = uniqueStrings(input.step.requiredCapabilities).filter(id =>
    id !== "authorized_tool_use" || !input.step.requiredCapabilities.some(isMethodCapability));
  const requiredToolSourceIds = uniqueStrings(input.step.sourceConstraint?.requiredToolSourceIds ?? []);
  const requiredUploadedSourceIds = uniqueStrings(input.step.sourceConstraint?.requiredUploadedSourceIds ?? []);
  const requiredVisibleDirectoryIds = uniqueStrings(input.step.sourceConstraint?.requiredVisibleDirectoryIds ?? []);
  // Optional operations can participate in this method under the same grant
  // and source constraints. They neither supply required evidence nor block admission.
  const optional = (input.availableSkills ?? []).filter(skill => input.step.skillIds.includes(skill.id))
    .flatMap(skill => skill.agentLoop?.optionalToolCapabilities ?? []).filter(id => id !== "authorized_tool_use");
  const resolvedToolNames = resolveToolNamesForCapabilities(
    [...requiredCapabilities, ...optional],
    input.availableToolNames,
    input.availableTools,
    requiredToolSourceIds,
  );
  const ownsGoal = input.state && input.step.targetIds?.length && Object.values(input.state.targets)
    .every(target => target.status === "accepted" || input.step.targetIds!.includes(target.targetId));
  const named = ownsGoal ? resolveCapabilityRequirements(input.state!.intent.turnResolution?.requiredCapabilityReferences ?? [],
    [], (input.availableTools ?? []).filter(tool => input.availableToolNames.has(tool.name))).toolNames : [];
  const evidenceKinds = uniqueEvidenceKinds(input.evidenceContract?.requiredKinds ?? []);
  const capabilityById = new Map(input.availableCapabilities.map((capability) => [capability.id, capability]));
  const evidenceProducers = evidenceKinds.flatMap((evidenceKind) => requiredCapabilities.flatMap((capabilityId) => {
    const capability = capabilityById.get(capabilityId);
    if (capability?.produces.includes(evidenceKind) !== true) return [];
    const scriptProvider = (input.availableSkills ?? []).find(skill => input.step.skillIds.includes(skill.id)
      && planningCapabilitiesFromSkills([skill]).some(operation => operation.id === capabilityId));
    const operation = scriptProvider?.executionEntrypoints?.flatMap(executor => executor.actions.map(action => ({ executor, action })))
      .find(({executor, action}) => skillOperationCapabilityId(scriptProvider.id, executor.id, action.id) === capabilityId);
    return [{
      evidenceKind,
      capabilityId,
      ...(scriptProvider === undefined ? {} : { skillId: scriptProvider.id, executorId: operation!.executor.id, actionId: operation!.action.id }),
      resolvedToolNames: resolveToolNamesForCapabilities(
        scriptProvider === undefined ? [capabilityId] : ["skill_local_script_execution"],
        input.availableToolNames,
        input.availableTools,
        requiredToolSourceIds,
      ).filter(name => scriptProvider !== undefined || (input.availableTools ?? []).some(tool => tool.name === name
        && operationProduces(tool, capabilityId, evidenceKind))),
    }];
  }));
  const artifactTargets = normalizeArtifactTargets(input.artifactTargets ?? []);
  const targetIds = uniqueStrings(input.step.targetIds ?? []);
  return {
    schema: "agentloop.stepExecutionBinding/v1",
    ...(input.step.executionContexts?.length ? { executionContexts: input.step.executionContexts } : {}),
    ...(input.step.fileInputIds && { fileInputIds: input.step.fileInputIds }),
    ...((input.step.inputResultRefs?.length ?? 0) === 0 ? {} : { inputResultRefs: input.step.inputResultRefs }),
    requiredCapabilities,
    resolvedToolNames: uniqueStrings([...resolvedToolNames, ...named, ...evidenceProducers.flatMap(producer => producer.resolvedToolNames)]),
    evidenceProducers,
    sourceKinds: inferSourceKinds(requiredCapabilities, evidenceKinds, capabilityById),
    sideEffect: optional.length > 0 || requiredCapabilities.includes("authorized_tool_use")
      ? authorizedToolSideEffect((input.availableTools ?? []).filter(tool => resolvedToolNames.includes(tool.name)))
      : strongestSideEffect(requiredCapabilities.flatMap(id => capabilityById.get(id)?.sideEffect ? [capabilityById.get(id)!.sideEffect] : [])),
    evidenceKinds,
    targetIds,
    ...(artifactTargets.length === 0 ? {} : { artifactTargets }),
    ...(requiredToolSourceIds.length === 0 ? {} : { requiredToolSourceIds }),
    ...(requiredUploadedSourceIds.length === 0 ? {} : { requiredUploadedSourceIds }),
    ...(requiredVisibleDirectoryIds.length === 0 ? {} : { requiredVisibleDirectoryIds }),
  };
}

function normalizeArtifactTargets(targets: readonly ArtifactTarget[]): readonly ArtifactTarget[] {
  const seen = new Set<string>();
  return targets.map((target) => {
    const id = target.id.trim();
    if (id.length === 0 || seen.has(id)) throw new TypeError("artifact target IDs must be unique non-empty strings");
    seen.add(id);
    const kind = target.kind?.trim();
    if (kind === "") throw new TypeError("artifact target kind must be non-empty");
    const format = target.format?.trim();
    return {
      id,
      ...(target.deliveryTargetId === undefined ? {} : { deliveryTargetId: target.deliveryTargetId }),
      ...(target.purpose === undefined ? {} : { purpose: target.purpose }),
      ...(kind === undefined ? {} : { kind }),
      ...(format === undefined || format.length === 0 ? {} : { format }),
      terminalRequired: target.terminalRequired,
    };
  });
}

export function stepRequiredCapabilities(step: Pick<PlanStep, "requiredCapabilities" | "executionBinding">): readonly string[] {
  return step.executionBinding.requiredCapabilities;
}

export function stepResolvedToolNames(step: Pick<PlanStep, "executionBinding">): readonly string[] {
  return step.executionBinding.resolvedToolNames;
}

export function stepUsesTool(
  step: Pick<PlanStep, "executionBinding">,
  predicate: (toolName: string) => boolean,
): boolean {
  return stepResolvedToolNames(step).some(predicate);
}

export function stepHasTool(
  step: Pick<PlanStep, "executionBinding">,
  toolName: string,
): boolean {
  return stepResolvedToolNames(step).includes(toolName);
}

export function stepSourceKinds(step: Pick<PlanStep, "executionBinding">): readonly SourceKind[] {
  return step.executionBinding.sourceKinds;
}

export function stepHasSourceKind(step: Pick<PlanStep, "executionBinding">, kind: SourceKind): boolean {
  return step.executionBinding.sourceKinds.includes(kind);
}

/** The registered kernel operation is composed only with a source repository.
 * Callers supply the live authorized tools and source summaries, never history. */
export function uploadReader(tools: readonly PlanningToolSummary[]) {
  return tools.find(tool => tool.name === "read_source" && !tool.source
    && tool.capabilities?.some(capability => capability.id === "uploaded_source_read"));
}

export function uploadInputFacts(sources: readonly UploadedSourceSummary[], tools: readonly PlanningToolSummary[]) {
  const reader = uploadReader(tools);
  return sources.map(({ id, originalName, mimeType, status, chunkCount, truncated }) => ({
    id, originalName, mimeType, status, chunkCount, truncated,
    extractedText: status !== "ready" ? "not_ready" : chunkCount <= 0 ? "empty"
      : reader ? "readable" : "reader_unavailable",
  }));
}

/** Current candidates derive exclusively from registered, allowed operations. */
function operationProduces(tool: PlanningToolSummary, capabilityId: string, kind: EvidenceKind): boolean {
  if (capabilityId === "artifact_acceptance" && tool.artifactVerification?.some(check =>
    check.readiness === "ready" && check.checks.some(id => ARTIFACT_CHECK_EVIDENCE[id as keyof typeof ARTIFACT_CHECK_EVIDENCE] === kind))) return true;
  return tool.capabilities?.some(item => (capabilityId === "authorized_tool_use" || item.id === capabilityId)
    && item.producesEvidenceKinds?.includes(kind)) === true;
}

export function planningCapabilitiesFromTools(
  tools: readonly PlanningToolSummary[],
  sources?: readonly UploadedSourceSummary[],
): PlanningCapability[] {
  const catalog = new Map(CAPABILITY_DEFINITIONS.map(item => [item.id, item]));
  const available = new Map<string, PlanningCapability>();
  for (const tool of tools) for (const declaration of tool.capabilities ?? []) {
    if (!capabilityIsAvailableForSources(declaration.id, sources)) continue;
    const definition = tool.source ? undefined : catalog.get(declaration.id);
    const current = available.get(declaration.id);
    const capability: PlanningCapability = current ?? definition ?? {
      id: declaration.id, category: declaration.category,
      ...(declaration.label === undefined ? {} : { label: declaration.label }),
      ...(declaration.description === undefined ? {} : { description: declaration.description }),
      produces: operationCapabilityEvidenceKinds(declaration.producesEvidenceKinds),
      sourceKinds: operationCapabilitySourceKinds(declaration.sourceKinds),
      sideEffect: authorizedToolSideEffect([tool]), risk: tool.effect === "read" ? "medium" : "high",
    };
    available.set(declaration.id, { ...capability,
      produces: uniqueEvidenceKinds([...(current?.produces ?? []), ...operationCapabilityEvidenceKinds(declaration.producesEvidenceKinds)]),
      sourceKinds: uniqueStrings([...(current?.sourceKinds ?? []), ...operationCapabilitySourceKinds(declaration.sourceKinds)]) as SourceKind[],
      ...(tool.source === undefined ? {} : { sideEffect: strongestSideEffect([capability.sideEffect, authorizedToolSideEffect([tool])]) }),
      sourceIds: uniqueStrings([...(capability.sourceIds ?? []), ...(tool.source ? [tool.source.id] : [])]) });
  }
  const verifier = available.get("artifact_acceptance");
  if (verifier) available.set(verifier.id, bindArtifactEvidenceCapabilities(verifier,
    tools.filter(tool => tool.capabilities?.some(item => item.id === verifier.id)).flatMap(tool => tool.artifactVerification ?? [])));
  if (tools.length > 0) available.set("authorized_tool_use", {
    id: "authorized_tool_use", category: "tool_use", label: "Use Run-authorized Tools",
    description: "Explicitly select the entire current Run-authorized catalog.",
    produces: uniqueEvidenceKinds(tools.flatMap(tool => (tool.capabilities ?? [])
      .flatMap(item => operationCapabilityEvidenceKinds(item.producesEvidenceKinds)))), sourceKinds: [],
    sourceIds: uniqueStrings(tools.flatMap(tool => tool.source ? [tool.source.id] : [])),
    sideEffect: authorizedToolSideEffect(tools), risk: "high",
  });
  const delivery = catalog.get("conversation_delivery")!;
  available.set(delivery.id, delivery);
  return [...available.values()];
}

function bindArtifactEvidenceCapabilities(
  definition: PlanningCapability, artifactVerification: readonly ArtifactVerificationCapability[],
): PlanningCapability {
  const checks = new Set(artifactVerification.filter(capability => capability.readiness === "ready")
    .flatMap(capability => capability.checks));
  const producedChecks = Object.entries(ARTIFACT_CHECK_EVIDENCE)
    .filter(([check]) => checks.has(check)).map(([, kind]) => kind as EvidenceKind);
  return { ...definition, artifactVerification, produces: [...new Set<EvidenceKind>([
    "artifact_acceptance", "explicit_caveats", ...producedChecks,
  ])] };
}

function operationCapabilityEvidenceKinds(values: readonly string[] | undefined): EvidenceKind[] {
  const supported = new Set<EvidenceKind>([
    "source_summary", "source_urls", "schema_summary", "record_counts", "table_coverage",
    "structured_extraction_artifact", "artifact_path", "artifact_non_empty",
    "artifact_acceptance", "artifact_openable", "format_matches_request", "basic_navigation",
    "delivery_receipt", "explicit_caveats",
  ]);
  const declared = values ?? [];
  return uniqueEvidenceKinds(declared.filter((value): value is EvidenceKind => supported.has(value as EvidenceKind)));
}

function operationCapabilitySourceKinds(values: readonly string[] | undefined): SourceKind[] {
  const supported = new Set<SourceKind>([
    "api", "database", "dataset", "document", "repository", "rubric", "uploaded_source",
    "visible_directory", "workspace_file", "web", "runtime_result", "conversation_workset", "generated_artifact",
  ]);
  const declared = values ?? [];
  return uniqueStrings(declared.filter((value): value is SourceKind => supported.has(value as SourceKind))) as SourceKind[];
}

const SKILL_OPERATION_CAPABILITY_PREFIX = "skill_operation:";

/** The caller supplies the scoped, authorized candidates. Before resolution
 * targets are unknown. Once bound, only operations with usable slots survive. */
export function methodCapabilities(tools: readonly PlanningToolSummary[], skills: readonly PrivateSkill[],
  sources?: readonly UploadedSourceSummary[], targets?: Parameters<typeof canBindSkillDeliveryOutputs>[1]) {
  const operations = planningCapabilitiesFromSkills(skills, targets);
  const business = planningCapabilitiesFromTools(tools.filter(tool => !isBaseOperation(tool)), sources)
    .filter(capability => isMethodCapability(capability.id));
  return { operations, methods: [...business, ...operations] };
}

/** An admitted operation names its package. Never require the model to also
 * name the declaring Skill or deduce an owner from an unlisted string. */
export function selectedMethodSkills(skillIds: readonly string[], capabilityIds: readonly string[],
  operations: readonly PlanningCapability[]) {
  return [...new Set([...skillIds, ...capabilityIds.flatMap(id => {
    const skillId = skillIdFromOperationCapabilityId(id);
    return skillId && operations.some(operation => operation.id === id) ? [skillId] : [];
  })])];
}

/** Candidates are projections of package operations, never aggregate consumption metadata. */
export function planningCapabilitiesFromSkills(skills: readonly PrivateSkill[],
  deliveryTargets?: Parameters<typeof canBindSkillDeliveryOutputs>[1],
): PlanningCapability[] {
  return skills.flatMap(skill => (skill.executionEntrypoints ?? []).flatMap(executor => executor.actions
    .filter(action => deliveryTargets === undefined || canBindSkillDeliveryOutputs(action, deliveryTargets)).map(action => ({
    id: skillOperationCapabilityId(skill.id, executor.id, action.id), category: "skill_operation",
    label: `${skill.name}/${executor.id}/${action.id}`, description: action.description,
    produces: operationCapabilityEvidenceKinds(action.producesEvidenceKinds),
    sourceKinds: operationCapabilitySourceKinds(action.sourceKinds),
    sideEffect: action.effect === "read" ? "external_read" as const : "workspace_write" as const,
    risk: action.effect === "read" ? "medium" as const : "high" as const,
    constraints: ["requires the declaring Skill and its current package version", ...action.inputs.filter(input => input.required).map(input => `input:${input.name}`),
      ...(action.deliveryOutputs ?? []).filter(slot => slot.required).map(slot => `required_output:${slot.kind}${slot.format ? ":" + slot.format : ""}`)],
  }))));
}

/**
 * Builds the capability catalog for one concrete Plan selection.  Candidate
 * Skills may be visible during planning, but only selected Skills authorize
 * Skill-owned capabilities at Admission.  Keeping this closure shared by the
 * Planner preview and Runtime Admission prevents the two boundaries from
 * validating different capability sets.
 */
export function planningCapabilitiesForSelectedSkills(input: {
  readonly selectedSkillIds: readonly string[];
  readonly availableSkills: readonly PrivateSkill[];
  readonly availableToolNames: readonly string[];
  readonly availableTools?: readonly PlanningToolSummary[];
  readonly sources?: readonly UploadedSourceSummary[];
}): PlanningCapability[] {
  const selected = new Set(input.selectedSkillIds);
  const selectedSkills = input.availableSkills.filter((skill) =>
    selected.has(skill.id) || selected.has(skill.name)
  );
  const toolCapabilities = planningCapabilitiesFromTools(input.availableTools ?? [], input.sources);
  return [...toolCapabilities, ...planningCapabilitiesFromSkills(selectedSkills)];
}

export function skillOperationCapabilityId(skillId: string, executorId: string, actionId: string): string {
  return `${SKILL_OPERATION_CAPABILITY_PREFIX}${encodeURIComponent(skillId)}:${executorId}:${actionId}`;
}

export function skillIdFromOperationCapabilityId(capabilityId: string): string | undefined {
  if (!capabilityId.startsWith(SKILL_OPERATION_CAPABILITY_PREFIX)) return undefined;
  const encoded = capabilityId.slice(SKILL_OPERATION_CAPABILITY_PREFIX.length).split(":")[0];
  try { return encoded ? decodeURIComponent(encoded) : undefined; } catch { return undefined; }
}

/**
 * Resolves source names deliberately mentioned in user input. Source aliases
 * are host registration data, so this remains independent of a transport,
 * provider, or individual Tool name.
 */
export function requiredToolSourceIdsFromInput(input: string, tools: readonly PlanningToolSummary[]): string[] {
  const normalizedInput = normalizeSourceMatchText(input);
  if (normalizedInput.length === 0) return [];
  const sources = new Map<string, NonNullable<PlanningToolSummary["source"]>>();
  for (const tool of tools) {
    if (tool.source !== undefined && !sources.has(tool.source.id)) sources.set(tool.source.id, tool.source);
  }
  return [...sources.values()]
    .filter((source) => [source.id, ...(source.aliases ?? [])]
      .map(normalizeSourceMatchText)
      .some((alias) => alias.length > 0 && normalizedInput.includes(alias)))
    .map((source) => source.id);
}

/** Source requirements and availability share one catalog resolution.
 * A prior Step's source contract proves neither execution nor a waiver. */
export function resolveTurnCapabilities(input: {
  readonly input: string;
  readonly allowedTools: readonly PlanningToolSummary[];
  readonly resolution: ConversationTurnResolution | undefined;
  readonly skills?: readonly PrivateSkill[];
}) {
  const availability = resolveCapabilityRequirements(input.resolution?.requiredCapabilityReferences ?? [],
    input.skills ?? [], input.allowedTools);
  // Direct execute() has no Resolver. Its registered source aliases remain
  // a caller contract and never supplement a resolved conversation.
  const requiredToolSourceIds = !input.resolution ? requiredToolSourceIdsFromInput(input.input, input.allowedTools)
    : uniqueStrings([...availability.toolSourceIds,
      ...availability.missing.filter(item => item.kind === "tool_source").map(item => item.reference)]);
  return { ...availability, requiredToolSourceIds };
}

export function unknownToolSourceIds(
  sourceIds: readonly string[],
  availableTools: readonly PlanningToolSummary[],
): string[] {
  const available = new Set(availableTools.flatMap((tool) => tool.source === undefined ? [] : [tool.source.id]));
  return uniqueStrings(sourceIds).filter((sourceId) => !available.has(sourceId));
}

export function unknownUploadedSourceIds(sourceIds: readonly string[], availableUploadedSourceIds: readonly string[]): string[] {
  const available = new Set(availableUploadedSourceIds);
  return uniqueStrings(sourceIds).filter((sourceId) => !available.has(sourceId));
}

export function unknownVisibleDirectoryIds(
  directoryIds: readonly string[],
  availableVisibleDirectoryIds: readonly string[],
): string[] {
  const available = new Set(availableVisibleDirectoryIds);
  return uniqueStrings(directoryIds).filter((directoryId) => !available.has(directoryId));
}

export function unresolvedToolSourceIds(
  sourceIds: readonly string[],
  resolvedToolNames: readonly string[],
  availableTools: readonly PlanningToolSummary[],
): string[] {
  const sourceByToolName = new Map(availableTools.map((tool) => [tool.name, tool.source?.id]));
  const resolvedSourceIds = new Set(resolvedToolNames.map((toolName) => sourceByToolName.get(toolName)));
  return uniqueStrings(sourceIds).filter((sourceId) => !resolvedSourceIds.has(sourceId));
}

export function capabilityRequiresTool(capability: string): boolean {
  return capability !== "conversation_delivery" && !capability.startsWith(SKILL_OPERATION_CAPABILITY_PREFIX);
}

export function unknownPlanningCapabilities(
  capabilities: readonly string[],
  availableTools: readonly PlanningToolSummary[] = [],
  declaredCapabilities: readonly PlanningCapability[] = [],
): string[] {
  const known = new Set([...CAPABILITY_DEFINITIONS.map(item => item.id), "authorized_tool_use",
    ...availableTools.flatMap(tool => (tool.capabilities ?? []).map(item => item.id)),
    ...declaredCapabilities.map(item => item.id)]);
  return uniqueStrings(capabilities).filter(capability => !known.has(capability));
}

/** Script execution is a method dependency, independent of the delivery surface. */
export function skillToolRequirements(skill: PrivateSkill): string[] {
  const capabilities = new Set(skill.agentLoop?.requiredToolCapabilities ?? []);
  if (skill.executionEntrypoints?.length || skill.agentLoop?.executionProfiles?.includes("local_script")) capabilities.add("skill_local_script_execution");
  return [...capabilities];
}

/** A catalog declaration can establish eligibility, never actual activation. */
export function activationPrerequisiteMet(tool: PlanningToolSummary, skills: readonly {
  id: string; contentHash?: string; package?: { packageHash: string };
}[]): boolean {
  const required = tool.requiresSkillActivation;
  return !required || skills.some(skill => skill.id === required.skillId && !!skill.contentHash && skill.contentHash === required.contentHash
    && skill.package?.packageHash === required.packageHash);
}

export function unsatisfiedToolCapabilities(
  capabilities: readonly string[],
  availableToolNames: ReadonlySet<string>,
  availableTools: readonly PlanningToolSummary[] = [],
  requiredToolSourceIds: readonly string[] = [],
): string[] {
  return uniqueStrings(capabilities).filter(capability => capabilityRequiresTool(capability)
    && resolveToolNamesForCapabilities([capability], availableToolNames, availableTools, requiredToolSourceIds).length === 0);
}

export function resolveToolNamesForCapabilities(
  capabilities: readonly string[],
  availableToolNames: ReadonlySet<string>,
  availableTools: readonly PlanningToolSummary[] = [],
  requiredToolSourceIds: readonly string[] = [],
): string[] {
  const requested = new Set(capabilities), sources = new Set(requiredToolSourceIds);
  return availableTools.filter(tool => availableToolNames.has(tool.name)
    && (sources.size === 0 || tool.source === undefined || sources.has(tool.source.id))
    && (requested.has("authorized_tool_use") || tool.capabilities?.some(item => requested.has(item.id))))
    .map(tool => tool.name);
}

function inferSourceKinds(capabilities: readonly string[], evidenceKinds: readonly EvidenceKind[], definitions: ReadonlyMap<string, PlanningCapability>): SourceKind[] {
  const kinds = new Set<SourceKind>(capabilities.flatMap(id => definitions.get(id)?.sourceKinds ?? []));
  if (evidenceKinds.some(kind => SOURCE_EVIDENCE_KINDS.has(kind)) && kinds.size === 0) kinds.add("conversation_workset");
  if (evidenceKinds.some(kind => ARTIFACT_EVIDENCE_KINDS.has(kind))) kinds.add("generated_artifact");
  return [...kinds];
}

/** Unknown effects remain conservatively described; metadata never grants access. */
function authorizedToolSideEffect(tools: readonly PlanningToolSummary[]): CapabilitySideEffect {
  if (tools.some(tool => tool.effect === undefined || (tool.effect === "write" && tool.source !== undefined))) return "external_write";
  if (tools.some(tool => tool.effect === "write")) return "workspace_write";
  return tools.some(tool => tool.source !== undefined) ? "external_read" : tools.length > 0 ? "workspace_read" : "none";
}

function strongestSideEffect(effects: readonly CapabilitySideEffect[]): CapabilitySideEffect {
  const order: readonly CapabilitySideEffect[] = ["external_write", "workspace_write", "external_read", "workspace_read", "none"];
  return order.find(effect => effects.includes(effect)) ?? "none";
}

function uniqueEvidenceKinds(values: readonly EvidenceKind[]): EvidenceKind[] {
  return uniqueStrings(values) as EvidenceKind[];
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

function normalizeSourceMatchText(value: string): string {
  return value
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}


function capabilityIsAvailableForSources(
  capability: string,
  sources: readonly UploadedSourceSummary[] | undefined,
): boolean {
  if (sources === undefined) return true;
  if (capability === "uploaded_source_materialization") {
    return sources.some((source) => source.status === "ready");
  }
  if (capability !== "uploaded_table_extraction") return true;
  return sources.some((source) => source.status === "ready" && isTabularUpload(source.extension));
}

function isTabularUpload(extension: string): boolean {
  return extension === ".csv" || extension === ".xlsx" || extension === ".xlsm";
}

// These generic workspace operations can create a new file from supplied content.
// Patch and conversion operations require an existing input.
export function supportsDirectFileCreation(tools: readonly PlanningToolSummary[]): boolean {
  return tools.some(tool => tool.createsArtifactsFromContent === true);
}




/** Compile current-work obligations independently from local method selection. */
export function createGoalStepExecutionBinding(input: Parameters<typeof createStepExecutionBinding>[0] & {
  readonly state: CanonicalRunState;
}): RuntimeStepExecutionBinding {
  const fixed = createStepExecutionBinding(input);
  const { intent } = input.state;
  const tools = (input.availableTools ?? []).filter(tool => input.availableToolNames.has(tool.name));
  const uniqueOperations = (fixed.requiredToolSourceIds ?? []).flatMap(id => {
    const options = tools.filter(tool => tool.source?.id === id);
    return options.length === 1 && !options[0]!.capabilities?.length ? [options[0]!.name] : [];
  });
  const binding: RuntimeStepExecutionBinding = {
    ...fixed, schema: "agentloop.stepExecutionBinding/v2", sideEffect: "unknown",
    methodSelection: { kind: "at_dispatch", intentId: intent.id, intentRevision: intent.revision },
    resolvedToolNames: uniqueStrings([...fixed.resolvedToolNames, ...uniqueOperations]),
  };
  // A validator may only name operations available to this work. Never
  // resolve the entire catalog as a surrogate method for a named operation.
  const scope = new Set(executionToolScope({ state: input.state, step: { executionBinding: binding }, tools }).names);
  const evidenceProducers = [...binding.evidenceProducers];
  for (const evidenceKind of binding.evidenceKinds) {
    for (const capability of input.availableCapabilities) {
      if (capability.id === "authorized_tool_use" || !capability.produces.includes(evidenceKind) || binding.requiredCapabilities.includes(capability.id)) continue;
      const resolvedToolNames = tools.filter(tool => scope.has(tool.name)
        && operationProduces(tool, capability.id, evidenceKind)).map(tool => tool.name);
      if (resolvedToolNames.length) evidenceProducers.push({ evidenceKind, capabilityId: capability.id, resolvedToolNames });
    }
  }
  return { ...binding, evidenceProducers };
}
