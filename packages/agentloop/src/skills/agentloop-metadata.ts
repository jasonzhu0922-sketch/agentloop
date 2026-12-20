export const SKILL_AGENT_LOOP_ROLE_VALUES = [
  "primary_builder",
  "source_provider",
  "support",
  "qa",
] as const;

export const SKILL_AGENT_LOOP_ARTIFACT_KIND_VALUES = [
  "html",
  "document",
  "presentation",
  "spreadsheet",
  "image",
  "audio",
  "code",
  "generic_file",
  "none",
] as const;

export const SKILL_AGENT_LOOP_SOURCE_KIND_VALUES = [
  "api",
  "database",
  "dataset",
  "document",
  "repository",
  "rubric",
  "web",
] as const;

export const SKILL_AGENT_LOOP_QA_KIND_VALUES = [
  "browser",
  "content",
  "openability",
  "playwright",
  "visual",
] as const;

export const SKILL_AGENT_LOOP_EXECUTION_PROFILE_VALUES = [
  "local_script",
  "runtime_tool_use",
] as const;

/**
 * Evidence a source-provider Skill can emit from its bounded execution
 * interface. Delivery and derived analysis are intentionally owned by the
 * consuming workflow, not by the provider.
 */
export const SKILL_AGENT_LOOP_PRODUCED_EVIDENCE_KIND_VALUES = [
  "source_summary",
  "source_urls",
  "schema_summary",
  "record_counts",
  "table_coverage",
  "structured_extraction_artifact",
  "explicit_caveats",
] as const;

export type SkillAgentLoopRole = typeof SKILL_AGENT_LOOP_ROLE_VALUES[number];
export type SkillAgentLoopArtifactKind = typeof SKILL_AGENT_LOOP_ARTIFACT_KIND_VALUES[number];
export type SkillAgentLoopSourceKind = typeof SKILL_AGENT_LOOP_SOURCE_KIND_VALUES[number];
export type SkillAgentLoopQaKind = typeof SKILL_AGENT_LOOP_QA_KIND_VALUES[number];
export type SkillAgentLoopExecutionProfile = typeof SKILL_AGENT_LOOP_EXECUTION_PROFILE_VALUES[number];
export type SkillAgentLoopProducedEvidenceKind = typeof SKILL_AGENT_LOOP_PRODUCED_EVIDENCE_KIND_VALUES[number];

/** Roles describe workflow participation; declared source/evidence is the interface. */
export function hasSkillSourceContract(metadata: SkillAgentLoopMetadata | undefined): metadata is SkillAgentLoopMetadata & { readonly producesEvidenceKinds: readonly SkillAgentLoopProducedEvidenceKind[] } {
  return metadata !== undefined && metadata.sourceKinds.length > 0 && (metadata.producesEvidenceKinds?.length ?? 0) > 0;
}

export interface SkillAgentLoopMetadata {
  readonly roles: readonly SkillAgentLoopRole[];
  readonly artifactKinds: readonly SkillAgentLoopArtifactKind[];
  readonly sourceKinds: readonly SkillAgentLoopSourceKind[];
  readonly qaKinds: readonly SkillAgentLoopQaKind[];
  readonly executionProfiles?: readonly SkillAgentLoopExecutionProfile[];
  /** Compact domain labels used as optional recall hints, never authorization. */
  readonly semanticTags?: readonly string[];
  /** Representative task phrasings shown to semantic planning for low-confidence recall. */
  readonly intentExamples?: readonly string[];
  /** Evidence emitted by this Skill's source-reading execution interface. */
  readonly producesEvidenceKinds?: readonly SkillAgentLoopProducedEvidenceKind[];
  /** Package names bound with this Skill before Plan admission. */
  readonly requiredSkillNames?: readonly string[];
  /** Operation capability dependencies of this selected method. Registration
   * owns implementations; this requirement never grants a Tool. */
  readonly requiredToolCapabilities?: readonly string[];
  /** Additional methods usable when supplied, never admission prerequisites. */
  readonly optionalToolCapabilities?: readonly string[];
}

export const SKILL_AGENT_LOOP_METADATA_FIELDS = {
  roles: {
    required: true,
    type: "list",
    values: SKILL_AGENT_LOOP_ROLE_VALUES,
  },
  artifactKinds: {
    required: true,
    type: "list",
    values: SKILL_AGENT_LOOP_ARTIFACT_KIND_VALUES,
  },
  sourceKinds: {
    required: false,
    type: "list",
    values: SKILL_AGENT_LOOP_SOURCE_KIND_VALUES,
  },
  qaKinds: {
    required: false,
    type: "list",
    values: SKILL_AGENT_LOOP_QA_KIND_VALUES,
  },
  executionProfiles: {
    required: false,
    type: "list",
    values: SKILL_AGENT_LOOP_EXECUTION_PROFILE_VALUES,
  },
  semanticTags: {
    required: false,
    type: "list",
  },
  intentExamples: {
    required: false,
    type: "list",
  },
  producesEvidenceKinds: {
    required: false,
    type: "list",
    values: SKILL_AGENT_LOOP_PRODUCED_EVIDENCE_KIND_VALUES,
  },
  requiredSkillNames: {
    required: false,
    type: "list",
  },
  requiredToolCapabilities: { required: false, type: "list" },
  optionalToolCapabilities: { required: false, type: "list" },
} as const;
