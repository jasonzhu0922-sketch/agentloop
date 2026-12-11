import type {
  ArtifactTarget,
  CapabilitySideEffect,
  ConversationTurnResolution,
  ConversationWorkingSet,
  EvidenceContract,
  EvidenceKind,
  PlanStep,
  PlanStepProposal,
  PlanningCapability,
  PlanningToolSummary,
  SourceKind,
  StepExecutionBinding,
} from "./contracts.ts";
import type { UploadedSourceSummary } from "../runtime/contracts.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import { hasSkillSourceContract } from "../skills/agentloop-metadata.ts";
import { resolveCapabilityRequirements } from "./capability-requirements.ts";
import { ARTIFACT_CHECK_EVIDENCE, builtinArtifactVerificationCapabilities, type ArtifactVerificationCapability } from "../acceptance/verification-capabilities.ts";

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
  /** Runtime materialization of the immutable artifact instances owned by targetIds. */
  readonly artifactTargets?: readonly ArtifactTarget[];
  readonly availableToolNames: ReadonlySet<string>;
  readonly availableTools?: readonly PlanningToolSummary[];
  readonly availableSkills?: readonly PrivateSkill[];
  readonly availableCapabilities: readonly PlanningCapability[];
  readonly evidenceContract?: EvidenceContract;
}): StepExecutionBinding {
  const requiredCapabilities = uniqueStrings(input.step.requiredCapabilities);
  const requiredToolSourceIds = uniqueStrings(input.step.sourceConstraint?.requiredToolSourceIds ?? []);
  const requiredUploadedSourceIds = uniqueStrings(input.step.sourceConstraint?.requiredUploadedSourceIds ?? []);
  const requiredVisibleDirectoryIds = uniqueStrings(input.step.sourceConstraint?.requiredVisibleDirectoryIds ?? []);
  const resolvedToolNames = resolveToolNamesForCapabilities(
    requiredCapabilities,
    input.availableToolNames,
    input.availableTools,
    requiredToolSourceIds,
  );
  const evidenceKinds = uniqueEvidenceKinds(input.evidenceContract?.requiredKinds ?? []);
  const capabilityById = new Map(input.availableCapabilities.map((capability) => [capability.id, capability]));
  const evidenceProducers = evidenceKinds.flatMap((evidenceKind) => requiredCapabilities.flatMap((capabilityId) => {
    const capability = capabilityById.get(capabilityId);
    if (capability?.produces.includes(evidenceKind) !== true) return [];
    const scriptProvider = (input.availableSkills ?? []).find((skill) =>
      input.step.skillIds.includes(skill.id)
      && hasSkillSourceContract(skill.agentLoop)
      && skill.agentLoop.executionProfiles?.includes("local_script")
      && skill.agentLoop.sourceKinds.some((kind) => skillSourceProviderCapabilityId(skill.id, kind) === capabilityId)
    );
    return [{
      evidenceKind,
      capabilityId,
      ...(scriptProvider === undefined ? {} : { skillId: scriptProvider.id }),
      resolvedToolNames: resolveToolNamesForCapabilities(
        scriptProvider === undefined ? [capabilityId] : ["skill_local_script_execution"],
        input.availableToolNames,
        input.availableTools,
        requiredToolSourceIds,
      ),
    }];
  }));
  const artifactTargets = normalizeArtifactTargets(input.artifactTargets ?? []);
  const targetIds = uniqueStrings(input.step.targetIds ?? []);
  return {
    schema: "agentloop.stepExecutionBinding/v1",
    ...(input.step.executionContexts?.length ? { executionContexts: input.step.executionContexts } : {}),
    ...((input.step.inputResultRefs?.length ?? 0) === 0 ? {} : { inputResultRefs: input.step.inputResultRefs }),
    requiredCapabilities,
    resolvedToolNames,
    evidenceProducers,
    sourceKinds: inferSourceKinds(requiredCapabilities, evidenceKinds),
    sideEffect: requiredCapabilities.includes("authorized_tool_use")
      ? authorizedToolSideEffect((input.availableTools ?? []).filter(tool => resolvedToolNames.includes(tool.name)))
      : inferSideEffect(requiredCapabilities),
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
    const kind = target.kind.trim();
    if (kind.length === 0) throw new TypeError("artifact target kind must be non-empty");
    const format = target.format?.trim();
    return {
      id,
      ...(target.deliveryTargetId === undefined ? {} : { deliveryTargetId: target.deliveryTargetId }),
      ...(target.purpose === undefined ? {} : { purpose: target.purpose }),
      kind,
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

export function planningCapabilitiesFromToolNames(
  toolNames: readonly string[],
  sources?: readonly UploadedSourceSummary[],
): PlanningCapability[] {
  const available = new Set(toolNames);
  return CAPABILITY_DEFINITIONS
    .filter((definition) => capabilityIsAvailableForSources(definition.id, sources))
    .map((definition) => ({
      ...definition,
      resolvedToolNames: resolveToolNamesForCapabilities([definition.id], available),
    }))
    .filter((definition) => definition.resolvedToolNames.length > 0 || definition.id === "conversation_delivery")
    .map(({ resolvedToolNames: _resolvedToolNames, ...definition }) => definition.id === "artifact_acceptance"
      ? bindArtifactEvidenceCapabilities(definition, builtinArtifactVerificationCapabilities()) : definition);
}

/**
 * Merges kernel capabilities with host-declared source vocabulary. The host
 * owns vocabulary registration; the kernel only binds declared IDs to Tools.
 */
export function planningCapabilitiesFromTools(
  tools: readonly PlanningToolSummary[],
  sources?: readonly UploadedSourceSummary[],
): PlanningCapability[] {
  const staticCapabilities = planningCapabilitiesFromToolNames(tools.map((tool) => tool.name), sources);
  const verifierIndex = staticCapabilities.findIndex(capability => capability.id === "artifact_acceptance");
  if (verifierIndex >= 0) staticCapabilities[verifierIndex] = bindArtifactEvidenceCapabilities(staticCapabilities[verifierIndex]!,
    tools.find(tool => tool.name === "verify_artifact_acceptance")?.artifactVerification
      ?? builtinArtifactVerificationCapabilities());
  if (tools.length > 0) staticCapabilities.push({
    id: "authorized_tool_use", category: "tool_use", label: "Use Run-authorized Tools",
    description: "Use the existing Run-authorized Tool catalog without selecting a mandatory source or granting additional operation authority.",
    produces: ["source_summary", "explicit_caveats"], sourceKinds: [],
    sourceIds: [...new Set(tools.flatMap(tool => tool.source === undefined ? [] : [tool.source.id]))],
    sideEffect: authorizedToolSideEffect(tools), risk: "high",
  });
  const dynamic = new Map<string, PlanningCapability>();
  for (const tool of tools) {
    const source = tool.source;
    if (source === undefined) continue;
    for (const capability of source.capabilities) {
      const current = dynamic.get(capability.id);
      if (current === undefined) {
        dynamic.set(capability.id, {
          id: capability.id,
          category: capability.category,
          ...(capability.label === undefined ? {} : { label: capability.label }),
          ...(capability.description === undefined ? {} : { description: capability.description }),
          sourceIds: [source.id],
          produces: toolSourceCapabilityEvidenceKinds(capability.producesEvidenceKinds),
          sourceKinds: toolSourceCapabilitySourceKinds(capability.sourceKinds),
          sideEffect: "external_read",
          risk: "medium",
        });
        continue;
      }
      if (!current.sourceIds?.includes(source.id)) {
        dynamic.set(capability.id, { ...current, sourceIds: [...(current.sourceIds ?? []), source.id] });
      }
    }
  }
  return [...staticCapabilities, ...dynamic.values()];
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

function toolSourceCapabilityEvidenceKinds(values: readonly string[] | undefined): EvidenceKind[] {
  const supported = new Set<EvidenceKind>([
    "source_summary", "source_urls", "schema_summary", "record_counts", "table_coverage",
    "structured_extraction_artifact", "artifact_path", "artifact_non_empty",
    "artifact_acceptance", "artifact_openable", "format_matches_request", "basic_navigation",
    "delivery_receipt", "explicit_caveats",
  ]);
  const declared = values ?? ["source_summary", "explicit_caveats"];
  return uniqueEvidenceKinds(declared.filter((value): value is EvidenceKind => supported.has(value as EvidenceKind)));
}

function toolSourceCapabilitySourceKinds(values: readonly string[] | undefined): SourceKind[] {
  const supported = new Set<SourceKind>([
    "api", "database", "dataset", "document", "repository", "rubric", "uploaded_source",
    "visible_directory", "workspace_file", "web", "conversation_workset", "generated_artifact",
  ]);
  const declared = values ?? ["web"];
  return uniqueStrings(declared.filter((value): value is SourceKind => supported.has(value as SourceKind))) as SourceKind[];
}

const SKILL_SOURCE_PROVIDER_CAPABILITY_PREFIX = "skill_source_provider.";

/**
 * The Runtime selects source-provider Skills before planning. Their declared
 * evidence interface is then available to the Planner and is added to every
 * bound leaf by Admission; the Planner never needs to reconstruct it.
 */
export function planningCapabilitiesFromSkills(skills: readonly PrivateSkill[]): PlanningCapability[] {
  return skills.flatMap((skill) => {
    const metadata = skill.agentLoop;
    const produces = metadata?.producesEvidenceKinds ?? [];
    if (!hasSkillSourceContract(metadata)) return [];
    return metadata.sourceKinds.map((sourceKind) => ({
      id: skillSourceProviderCapabilityId(skill.id, sourceKind),
      category: "skill_source_provider",
      label: `Read ${skill.name} source`,
      produces: [...produces],
      sourceKinds: [sourceKind],
      sideEffect: "external_read",
      risk: "medium",
      constraints: ["requires the declaring source-provider Skill to be bound to the step"],
    }));
  });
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
  const toolCapabilities = input.availableTools === undefined
    ? planningCapabilitiesFromToolNames(input.availableToolNames, input.sources)
    : planningCapabilitiesFromTools(input.availableTools, input.sources);
  return [...toolCapabilities, ...planningCapabilitiesFromSkills(selectedSkills)];
}

export function skillSourceProviderCapabilityId(skillId: string, sourceKind: string): string {
  return `${SKILL_SOURCE_PROVIDER_CAPABILITY_PREFIX}${sourceKind}.${skillId}`;
}

/** Returns the declaring Skill ID encoded in a Skill source-provider capability. */
export function sourceProviderSkillIdFromCapabilityId(capabilityId: string): string | undefined {
  if (!capabilityId.startsWith(SKILL_SOURCE_PROVIDER_CAPABILITY_PREFIX)) return undefined;
  const remainder = capabilityId.slice(SKILL_SOURCE_PROVIDER_CAPABILITY_PREFIX.length);
  const separator = remainder.indexOf(".");
  if (separator <= 0 || separator === remainder.length - 1) return undefined;
  return remainder.slice(separator + 1);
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

/**
 * Returns ToolSources already represented by accepted Step Results from the
 * exact failed Run being continued. This is provenance-preserving reuse, not
 * a projection from prior prose or an artifact path.
 */
export function reusableToolSourceIdsForContinuation(input: {
  readonly resolution: ConversationTurnResolution | undefined;
  readonly workset: ConversationWorkingSet | undefined;
}): string[] {
  const { resolution, workset } = input;
  if (
    resolution?.relation !== "continue_prior"
    || resolution.inputMode === "refresh_sources"
    || resolution.targetRunId === undefined
  ) return [];
  const publishedStepIds = new Set((workset?.resultCards ?? [])
    .filter((card) => card.kind === "step" && card.producer.runId === resolution.targetRunId)
    .flatMap((card) => card.producer.stepId === undefined ? [] : [card.producer.stepId]));
  if (publishedStepIds.size === 0) return [];
  const cursor = workset?.planCursors.find((item) => item.runId === resolution.targetRunId);
  if (cursor === undefined) return [];
  return uniqueStrings(cursor.steps.flatMap((step) =>
    step.status === "completed" && publishedStepIds.has(step.id)
      ? step.executionBinding.requiredToolSourceIds ?? []
      : []
  ));
}

export function requiredToolSourceIdsForConversationTurn(input: {
  readonly input: string;
  readonly effectiveGoal: string;
  readonly allowedTools: readonly PlanningToolSummary[];
  readonly resolution: ConversationTurnResolution | undefined;
  readonly workset: ConversationWorkingSet | undefined;
}): string[] {
  const reusesBoundPriorResult = input.resolution?.targetResult !== undefined
    && input.resolution.inputMode === "prior_result"
    && input.resolution.evidenceDemand === "none";
  if (reusesBoundPriorResult) return [];
  // The resolver distinguishes an explicitly requested resource from a subject
  // that happens to contain one of its aliases. An explicit [] is a completed
  // classification, not missing metadata: merging substring matches back in
  // would turn catalog vocabulary into user authority. Keep the lexical path
  // only for direct/legacy callers without this optional field. Never match
  // model-authored effectiveGoal text as if it were the user's words.
  const required = input.resolution?.requiredCapabilityReferences === undefined
    ? requiredToolSourceIdsFromInput(input.input, input.allowedTools)
    : [];
  const explicitSources = (input.resolution?.requiredCapabilityReferences ?? []).filter((item) => item.kind !== "skill");
  const resolvedSources = resolveCapabilityRequirements(explicitSources, [], input.allowedTools);
  const reusable = new Set(reusableToolSourceIdsForContinuation({
    resolution: input.resolution,
    workset: input.workset,
  }));
  return uniqueStrings([
    ...required,
    ...resolvedSources.toolSourceIds,
    ...resolvedSources.missing.filter((item) => item.kind === "tool_source").map((item) => item.reference),
  ]).filter((sourceId) => !reusable.has(sourceId));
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
  if (capability === "authorized_tool_use") return true;
  if (capability === "external_api_call") return true;
  if (capability === "custom_tool_call") return true;
  const binding = CAPABILITY_TOOL_BINDINGS[capability];
  return binding !== undefined && binding.length > 0;
}

export function unknownPlanningCapabilities(
  capabilities: readonly string[],
  availableTools: readonly PlanningToolSummary[] = [],
  declaredCapabilities: readonly PlanningCapability[] = [],
): string[] {
  const dynamic = dynamicCapabilityIds(availableTools);
  const declared = new Set(declaredCapabilities.map((capability) => capability.id));
  return uniqueStrings(capabilities).filter((capability) =>
    CAPABILITY_TOOL_BINDINGS[capability] === undefined && !dynamic.has(capability) && !declared.has(capability)
  );
}

export function unsatisfiedToolCapabilities(
  capabilities: readonly string[],
  availableToolNames: ReadonlySet<string>,
  availableTools: readonly PlanningToolSummary[] = [],
  requiredToolSourceIds: readonly string[] = [],
): string[] {
  const dynamic = dynamicCapabilityIds(availableTools);
  return uniqueStrings(capabilities).filter((capability) =>
    (capabilityRequiresTool(capability) || dynamic.has(capability))
    && resolveToolNamesForCapabilities([capability], availableToolNames, availableTools, requiredToolSourceIds).length === 0
  );
}

export function resolveToolNamesForCapabilities(
  capabilities: readonly string[],
  availableToolNames: ReadonlySet<string>,
  availableTools: readonly PlanningToolSummary[] = [],
  requiredToolSourceIds: readonly string[] = [],
): string[] {
  const resolved = new Set<string>();
  for (const capability of capabilities) {
    if (capability === "authorized_tool_use") {
      for (const tool of availableTools) {
        if (availableToolNames.has(tool.name)) resolved.add(tool.name);
      }
      continue;
    }
    if (capability === "external_api_call") {
      for (const toolName of availableToolNames) {
        if (isExternalApiToolName(toolName)) resolved.add(toolName);
      }
      continue;
    }
    if (capability === "custom_tool_call") {
      for (const toolName of availableToolNames) {
        if (!CORE_WORKSPACE_TOOL_NAMES.has(toolName) && !isExternalApiToolName(toolName)) resolved.add(toolName);
      }
      continue;
    }
    const definition = CAPABILITY_TOOL_BINDINGS[capability];
    if (definition !== undefined) {
      for (const toolName of definition) {
        if (availableToolNames.has(toolName)) resolved.add(toolName);
      }
      continue;
    }
    for (const tool of availableTools) {
      if (
        availableToolNames.has(tool.name)
        && tool.source?.capabilities.some((declared) => declared.id === capability)
      ) {
        resolved.add(tool.name);
      }
    }
  }
  if (requiredToolSourceIds.length === 0) return [...resolved];
  const required = new Set(requiredToolSourceIds);
  const sourceByTool = new Map(availableTools.map((tool) => [tool.name, tool.source?.id]));
  // A ToolSource constraint binds the external provenance that a step must
  // use; it is not an allow-list for Runtime-owned tools. Skill activation,
  // workspace I/O, and artifact verification have no ToolSource identity and
  // must remain available alongside the constrained external Tool.
  return [...resolved].filter((toolName) => {
    const sourceId = sourceByTool.get(toolName);
    return sourceId === undefined || required.has(sourceId);
  });
}

function dynamicCapabilityIds(tools: readonly PlanningToolSummary[]): ReadonlySet<string> {
  return new Set(tools.flatMap((tool) => tool.source?.capabilities.map((capability) => capability.id) ?? []));
}

function isExternalApiToolName(toolName: string): boolean {
  return /(?:^mcp_|_mcp_|api|http|request|query|search|fetch|maps?|email|send|publish|collect|proof|source)/iu.test(toolName)
    && !CORE_WORKSPACE_TOOL_NAMES.has(toolName);
}

function inferSourceKinds(capabilities: readonly string[], evidenceKinds: readonly EvidenceKind[]): SourceKind[] {
  const kinds = new Set<SourceKind>();
  for (const capability of capabilities) {
    const match = capability.match(/^skill_source_provider\.([a-z]+)\./u);
    if (match !== null && isSkillSourceKind(match[1])) kinds.add(match[1]);
  }
  if (
    capabilities.includes("uploaded_source_read")
    || capabilities.includes("uploaded_source_materialization")
    || capabilities.includes("uploaded_table_extraction")
  ) kinds.add("uploaded_source");
  if (capabilities.includes("visible_directory_read") || capabilities.includes("visible_table_extraction")) kinds.add("visible_directory");
  if (capabilities.includes("web_research")) kinds.add("web");
  if (capabilities.includes("external_api_call")) kinds.add("web");
  if (capabilities.includes("runtime_result_json_materialization")) kinds.add("workspace_file");
  if (capabilities.includes("workspace_file_read") || capabilities.includes("workspace_structured_artifact_read") || capabilities.includes("workspace_table_computation") || capabilities.includes("workspace_artifact_write")) kinds.add("workspace_file");
  if (evidenceKinds.some((kind) => SOURCE_EVIDENCE_KINDS.has(kind)) && kinds.size === 0) {
    kinds.add("conversation_workset");
  }
  if (evidenceKinds.some((kind) => ARTIFACT_EVIDENCE_KINDS.has(kind))) kinds.add("generated_artifact");
  return [...kinds];
}

function isSkillSourceKind(value: string): value is SourceKind {
  return value === "api"
    || value === "database"
    || value === "dataset"
    || value === "document"
    || value === "repository"
    || value === "rubric";
}

/** Unknown effects remain conservatively described; metadata never grants access. */
function authorizedToolSideEffect(tools: readonly PlanningToolSummary[]): CapabilitySideEffect {
  if (tools.some(tool => tool.effect === undefined || (tool.effect === "write" && tool.source !== undefined))) return "external_write";
  if (tools.some(tool => tool.effect === "write")) return "workspace_write";
  return tools.some(tool => tool.source !== undefined) ? "external_read" : tools.length > 0 ? "workspace_read" : "none";
}

function inferSideEffect(capabilities: readonly string[]): CapabilitySideEffect {
  if (capabilities.includes("external_side_effect")) return "external_write";
  if (
    capabilities.includes("workspace_artifact_write")
    || capabilities.includes("workspace_table_computation")
    || capabilities.includes("runtime_result_json_materialization")
    || capabilities.includes("uploaded_source_materialization")
    || capabilities.includes("artifact_acceptance")
  ) return "workspace_write";
  if (capabilities.includes("custom_tool_call")) return "workspace_write";
  if (capabilities.includes("web_research")) return "external_read";
  if (capabilities.includes("external_api_call")) return "external_read";
  if (capabilities.includes("skill_local_script_execution")) return "external_read";
  if (
    capabilities.includes("uploaded_source_read")
    || capabilities.includes("uploaded_table_extraction")
    || capabilities.includes("visible_directory_read")
    || capabilities.includes("visible_table_extraction")
    || capabilities.includes("workspace_file_read")
    || capabilities.includes("workspace_structured_artifact_read")
    || capabilities.includes("skill_instruction_load")
  ) {
    return "workspace_read";
  }
  return "none";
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

const CORE_WORKSPACE_TOOL_NAMES = new Set([
  "read_source",
  "materialize_source_file",
  "visible_index_directory",
  "visible_find_files",
  "visible_read_file",
  "visible_read_files",
  "visible_search_text",
  "visible_extract_tables",
  "computer_list_directory",
  "computer_find_files",
  "computer_search_text",
  "computer_read_file",
  "computer_inspect_table",
  "computer_compute_table",
  "computer_write_file",
  "computer_patch_file",
  "computer_run_command",
  "convert_artifact",
  "verify_artifact_acceptance",
  "load_skill",
]);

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

const CAPABILITY_TOOL_BINDINGS: Record<string, readonly string[]> = {
  authorized_tool_use: [],
  uploaded_source_read: ["read_source"],
  uploaded_source_materialization: ["materialize_source_file"],
  uploaded_table_extraction: ["extract_source_tables"],
  visible_directory_read: [
    "visible_index_directory",
    "visible_find_files",
    "visible_read_file",
    "visible_read_files",
    "visible_search_text",
  ],
  visible_table_extraction: ["visible_extract_tables"],
  web_research: ["websearch", "webfetch"],
  workspace_file_read: [
    "computer_list_directory",
    "computer_find_files",
    "computer_search_text",
    "computer_read_file",
  ],
  workspace_structured_artifact_read: [
    "computer_read_file",
    "computer_inspect_table",
  ],
  workspace_table_computation: ["computer_compute_table"],
  workspace_command_computation: ["computer_run_command"],
  skill_local_script_execution: ["computer_run_command"],
  workspace_artifact_write: [
    "computer_write_file",
    "computer_patch_file",
    "computer_run_command",
    "convert_artifact",
  ],
  runtime_result_json_materialization: ["materialize_result_json"],
  external_api_call: [],
  custom_tool_call: [],
  artifact_acceptance: ["verify_artifact_acceptance"],
  skill_instruction_load: ["load_skill"],
  conversation_delivery: [],
};

const CAPABILITY_DEFINITIONS: readonly PlanningCapability[] = [
  {
    id: "uploaded_source_read",
    category: "information_retrieval",
    label: "Read uploaded source",
    produces: ["source_summary", "explicit_caveats"],
    sourceKinds: ["uploaded_source"],
    sideEffect: "none",
    risk: "low",
    constraints: ["requires uploaded source grant"],
  },
  {
    id: "uploaded_source_materialization",
    category: "source_materialization",
    label: "Materialize uploaded source original",
    description: "Copy authorized immutable uploaded-source bytes into the current Runtime workspace for file-level processing.",
    produces: ["source_summary"],
    sourceKinds: ["uploaded_source", "workspace_file"],
    sideEffect: "workspace_write",
    risk: "low",
    constraints: ["requires a ready uploaded source grant and Runtime workspace"],
  },
  {
    id: "uploaded_table_extraction",
    category: "structured_extraction",
    label: "Extract uploaded table",
    produces: ["source_summary", "schema_summary", "record_counts", "structured_extraction_artifact", "explicit_caveats"],
    sourceKinds: ["uploaded_source"],
    sideEffect: "workspace_write",
    risk: "low",
    constraints: ["requires at least one authorized tabular uploaded source"],
  },
  {
    id: "visible_directory_read",
    category: "information_retrieval",
    label: "Read visible directory",
    produces: ["source_summary", "explicit_caveats"],
    sourceKinds: ["visible_directory"],
    sideEffect: "workspace_read",
    risk: "low",
    constraints: ["requires visible directory grant"],
  },
  {
    id: "visible_table_extraction",
    category: "structured_extraction",
    label: "Extract visible table",
    produces: ["source_summary", "schema_summary", "record_counts", "structured_extraction_artifact", "explicit_caveats"],
    sourceKinds: ["visible_directory"],
    sideEffect: "workspace_read",
    risk: "low",
    constraints: ["requires a visible-directory table source selected by Runtime tools"],
  },
  {
    id: "web_research",
    category: "information_retrieval",
    label: "Research web sources",
    produces: ["source_summary", "source_urls", "explicit_caveats"],
    sourceKinds: ["web"],
    sideEffect: "external_read",
    risk: "medium",
  },
  {
    id: "workspace_file_read",
    category: "information_retrieval",
    label: "Read workspace files",
    produces: ["source_summary", "explicit_caveats"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_read",
    risk: "low",
  },
  {
    id: "workspace_structured_artifact_read",
    category: "structured_data",
    label: "Read structured workspace artifact",
    // This capability can inspect an extraction that was already produced by
    // another operation.  It cannot itself attest that an extraction happened:
    // a generic JSON read is not a source-bound extraction receipt.
    produces: ["source_summary", "schema_summary", "record_counts", "table_coverage", "explicit_caveats"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_read",
    risk: "low",
    constraints: ["requires a durable structured artifact produced by an earlier step"],
  },
  {
    id: "workspace_artifact_write",
    category: "artifact_production",
    label: "Write workspace artifact",
    produces: ["artifact_path", "artifact_non_empty"],
    sourceKinds: ["workspace_file", "generated_artifact"],
    sideEffect: "workspace_write",
    risk: "medium",
  },
  {
    id: "runtime_result_json_materialization",
    category: "structured_extraction",
    label: "Materialize Runtime Result as JSON",
    description: "Write an authorized JSON Runtime Result into a hash-bound, Runtime-owned workspace extraction artifact.",
    produces: ["structured_extraction_artifact", "artifact_path", "artifact_non_empty"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_write",
    risk: "low",
    constraints: ["requires an authorized JSON Runtime Result from the current Plan step"],
  },
  {
    id: "workspace_table_computation",
    category: "structured_data",
    label: "Compute over explicitly selected table records",
    produces: ["source_summary", "schema_summary", "record_counts", "table_coverage", "explicit_caveats"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_write",
    risk: "low",
    constraints: ["requires explicit table array selections and source version"],
  },
  {
    id: "workspace_command_computation",
    category: "structured_data",
    label: "Compute over hash-bound workspace inputs",
    description: "Run a generic workspace command that emits a standard computation artifact bound to immutable input references.",
    produces: ["explicit_caveats"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_write",
    risk: "medium",
    constraints: ["requires computer_run_command and immutable workspace input references"],
  },
  {
    id: "skill_local_script_execution",
    category: "skill_execution",
    label: "Execute selected Skill local script",
    description: "Run a selected Skill's bounded local query or analysis script without asserting that it creates a user-visible workspace artifact.",
    produces: ["explicit_caveats"],
    sourceKinds: [],
    sideEffect: "none",
    risk: "medium",
    constraints: ["requires computer_run_command and a selected Skill declaring executionProfiles: local_script"],
  },
  {
    id: "external_api_call",
    category: "external_integration",
    label: "Call external API capability",
    produces: ["source_summary", "explicit_caveats"],
    sourceKinds: ["web"],
    sideEffect: "external_read",
    risk: "medium",
    constraints: ["requires an authorized external API Tool"],
  },
  {
    id: "artifact_acceptance",
    category: "artifact_verification",
    label: "Record current artifact evidence",
    produces: ["artifact_path", "artifact_non_empty", "artifact_acceptance", "explicit_caveats"],
    sourceKinds: ["generated_artifact"],
    sideEffect: "workspace_read",
    risk: "low",
  },
  {
    id: "skill_instruction_load",
    category: "skill_application",
    label: "Load selected Skill instructions",
    produces: [],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_read",
    risk: "low",
    constraints: ["requires selected Skill binding"],
  },
  {
    id: "custom_tool_call",
    category: "external_integration",
    label: "Use authorized custom tool",
    produces: ["explicit_caveats"],
    sourceKinds: ["workspace_file"],
    sideEffect: "workspace_write",
    risk: "medium",
    constraints: ["requires an authorized custom Tool outside the core catalog"],
  },
  {
    id: "conversation_delivery",
    category: "conversation_delivery",
    label: "Deliver conversation answer",
    // Conversation delivery becomes durable only when TerminalCommitter writes
    // the RunOutcome.  It does not manufacture an artifact-style receipt
    // before assessment, which would create a second completion authority.
    produces: ["explicit_caveats"],
    sourceKinds: ["conversation_workset"],
    sideEffect: "none",
    risk: "low",
  },
];
