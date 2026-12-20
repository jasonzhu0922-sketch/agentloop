import { renderPromptBlocks, type PromptBlock } from "./prompt-sections.ts";
import { contextValueSource } from "./context-presentation.ts";
import { INTERNAL_INFORMATION_POLICY, INTERNAL_INFORMATION_SECTION } from "./internal-information-policy.ts";
import { practiceGuidanceForPrompt, type PracticeProfileSelection } from "./practice-profiles.ts";

export type DynamicPromptPhase = "planning" | "execution" | "assessment" | "compaction";
export type TaskIntent = "reply" | "execute" | "continue" | "recover" | "clarify";
export type EvidenceProfile = "deterministic" | "evidence_gate" | "lookup_lite" | "source_grounded" | "result_judged" | "risk_sensitive";
export type RiskProfile =
  | "no_tool"
  | "read_only"
  | "workspace_write"
  | "external_network"
  | "external_side_effect"
  | "dangerous_or_irreversible";
export type PlanShape = "single_leaf" | "fact_then_produce" | "multi_deliverable" | "pipeline" | "recovery_patch" | "human_blocked";
export type ArtifactKind = import("../skills/agentloop-metadata.ts").SkillAgentLoopArtifactKind;
export type ArtifactAction = "none" | "create" | "modify" | "transform";
export type SourceNeed = "none" | "lookup_lite" | "source_grounded" | "strict_user_source";
export type DeliverySurface = "conversation" | "workspace_artifact";
export type PlanTopologyLeafRole = "fact_acquisition" | "produce" | "deliver" | "repair";
export type ResearchDepth = "opportunistic" | "bounded" | "strict";
export type ResearchAuthorityNeed = "none" | "quality_weighted" | "official_required";
export type ResearchFreshnessNeed = "none" | "current";

export interface ResearchPolicy {
  readonly schema: "agentloop.researchPolicy/v1";
  readonly depth: ResearchDepth;
  readonly maxSearches: number;
  readonly maxFetches: number;
  readonly authorityNeed: ResearchAuthorityNeed;
  readonly freshnessNeed: ResearchFreshnessNeed;
  readonly sourcePreference: readonly string[];
  readonly lowValueSourceSignals: readonly string[];
  readonly stopWhen: readonly string[];
}

/**
 * Server-owned structural obligations for an OutcomePlan. They express only
 * role/dependency topology, never domain, Skill, Tool, or source semantics.
 */
export interface PlanTopologyRequirement {
  readonly schema: "agentloop.planTopology/v1";
  readonly shape: PlanShape;
  readonly requiredLeafRoles: readonly PlanTopologyLeafRole[];
  readonly requiredDependencies: readonly {
    readonly predecessorRole: PlanTopologyLeafRole;
    readonly successorRole: PlanTopologyLeafRole;
  }[];
}

export interface DynamicPromptProfile {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  /**
   * A compact, phase-independent operating principle that belongs in the
   * system prompt.  Detailed planning/execution rules remain in runtime
   * context; this is reserved for the one rule that must survive that
   * projection boundary.
   */
  readonly topLevelPrompt?: string;
  readonly planningRules?: readonly string[];
  readonly executionRules?: readonly string[];
  readonly successEvidence?: readonly string[];
}

export interface TaskProfile {
  readonly schema: "agentloop.taskProfile/v2";
  readonly phase: DynamicPromptPhase;
  readonly intent: TaskIntent;
  readonly operations: readonly DynamicPromptProfile[];
  /** Deployment-selected professional guidance; never an authority grant. */
  readonly practices?: readonly PracticeProfileSelection[];
  readonly evidenceProfile?: EvidenceProfile;
  readonly riskProfile?: RiskProfile;
  readonly planShape?: PlanShape;
  readonly planTopology?: PlanTopologyRequirement;
  readonly artifactKind?: ArtifactKind;
  readonly artifactAction?: ArtifactAction;
  readonly sourceNeed?: SourceNeed;
  readonly researchPolicy?: ResearchPolicy;
  readonly deliverySurface?: DeliverySurface;
  readonly skillBound: boolean;
  readonly responseOnly?: boolean;
}

export type DynamicPromptClassification = TaskProfile;

export function buildTaskProfile(input: {
  readonly phase: DynamicPromptPhase;
  readonly intent: TaskIntent;
  readonly operations?: readonly DynamicPromptProfile[];
  readonly practices?: readonly PracticeProfileSelection[];
  readonly evidenceProfile?: EvidenceProfile;
  readonly riskProfile?: RiskProfile;
  readonly planShape?: PlanShape;
  readonly planTopology?: PlanTopologyRequirement;
  readonly artifactKind?: ArtifactKind;
  readonly artifactAction?: ArtifactAction;
  readonly sourceNeed?: SourceNeed;
  readonly researchPolicy?: ResearchPolicy;
  readonly deliverySurface?: DeliverySurface;
  readonly skillBound?: boolean;
  readonly responseOnly?: boolean;
}): TaskProfile {
  return {
    schema: "agentloop.taskProfile/v2",
    phase: input.phase,
    intent: input.intent,
    operations: input.operations ?? [],
    ...(input.practices === undefined || input.practices.length === 0 ? {} : { practices: input.practices }),
    ...(input.evidenceProfile === undefined ? {} : { evidenceProfile: input.evidenceProfile }),
    ...(input.riskProfile === undefined ? {} : { riskProfile: input.riskProfile }),
    ...(input.planShape === undefined ? {} : { planShape: input.planShape }),
    ...(input.planTopology === undefined ? {} : { planTopology: input.planTopology }),
    ...(input.artifactKind === undefined ? {} : { artifactKind: input.artifactKind }),
    ...(input.artifactAction === undefined ? {} : { artifactAction: input.artifactAction }),
    ...(input.sourceNeed === undefined ? {} : { sourceNeed: input.sourceNeed }),
    ...(input.researchPolicy === undefined ? {} : { researchPolicy: input.researchPolicy }),
    ...(input.deliverySurface === undefined ? {} : { deliverySurface: input.deliverySurface }),
    skillBound: input.skillBound === true,
    ...(input.responseOnly === undefined ? {} : { responseOnly: input.responseOnly }),
  };
}

type DynamicSystemPromptInput = {
  readonly phase: DynamicPromptPhase;
  readonly baseInstructions: readonly string[];
  readonly contractLines: readonly string[];
  readonly taskProfile?: TaskProfile;
  readonly extraLines?: readonly string[];
  /** Paired Runtime context supplies detailed rules; standalone callers retain the full profile. */
  readonly profileRulesInRuntime?: boolean;
};

export function buildDynamicSystemPrompt(input: DynamicSystemPromptInput): string {
  return buildDynamicSystemPromptRepresentation(input).content;
}

export function buildDynamicSystemPromptRepresentation(input: DynamicSystemPromptInput) {
  const systemProfile = taskProfileSystemSection(input.taskProfile, input.profileRulesInRuntime === true);
  const blocks: PromptBlock[] = [
    { key: INTERNAL_INFORMATION_SECTION, stability: "stable", content: INTERNAL_INFORMATION_POLICY },
    { key: "system.base", stability: "stable", content: input.baseInstructions.join("\n\n") },
    { key: "system.contract", stability: "stable", content: [
      "<runtime_contract>",
      ...input.contractLines,
      "Prompt profiles shape attention only; Runtime owns authorization, evidence, assessment, Plan progression, and terminal completion.",
      "</runtime_contract>",
    ].join("\n") },
    { key: "system.profile", content: systemProfile, contextSources: systemProfile ? [contextValueSource(
      "prompt:system-profile-guidance", systemProfile,
      { phase: input.phase, operationIds: input.taskProfile!.operations.map(profile => profile.id) }),
    ] : [] },
    ...(input.extraLines === undefined || input.extraLines.length === 0
      ? [] : [{ key: "system.extra", content: input.extraLines.join("\n") }]),
  ];
  return renderPromptBlocks(blocks.filter(block => block.content.trim().length > 0), "\n\n");
}

/** Shared model projection: practice guidance belongs in the system section. */
export function projectTaskProfileForPrompt(taskProfile: TaskProfile, systemGuidanceProvided = false) {
  return {
    ...taskProfile,
    ...(systemGuidanceProvided ? { operations: taskProfile.operations.map(({ topLevelPrompt: _systemGuidance, ...profile }) => profile) } : {}),
    ...(taskProfile.practices === undefined ? {} : {
      practices: taskProfile.practices.map(({ id, version, contentHash, reason }) => ({ id, version, contentHash, reason })),
    }),
  };
}

export function formatDynamicPromptContext(taskProfile: TaskProfile, systemGuidanceProvided = false): string {
  return [
    `<dynamic_prompt_context source="server" phase="${escapeXmlAttribute(taskProfile.phase)}">`,
    JSON.stringify(projectTaskProfileForPrompt(taskProfile, systemGuidanceProvided)),
    "</dynamic_prompt_context>",
  ].join("\n");
}

/**
 * Server-authored professional guidance discovered after a leaf has begun.
 * This is deliberately context-only: it does not impersonate a user message
 * and cannot change Runtime authority or the available Tool surface.
 */
export function formatPracticePromptAugmentation(profiles: readonly PracticeProfileSelection[]): string {
  return [
    "<professional_prompt_augmentations source=\"server\" semantics=\"guidance-only\">",
    JSON.stringify({ professionalPromptAugmentations: practiceGuidanceForPrompt(profiles) }),
    "</professional_prompt_augmentations>",
  ].join("\n");
}

function taskProfileSystemSection(taskProfile: TaskProfile | undefined, rulesInRuntime = false): string {
  if (taskProfile === undefined) return "";
  const payload = {
    phase: taskProfile.phase,
    intent: taskProfile.intent,
    ops: taskProfile.operations.map((profile) => ({
      id: profile.id,
      ...(profile.name === undefined ? {} : { name: profile.name }),
      ...(profile.description === undefined ? {} : { description: profile.description }),
      ...(profile.topLevelPrompt === undefined ? {} : { topLevelPrompt: profile.topLevelPrompt }),
      ...(rulesInRuntime || profile.executionRules === undefined ? {} : { executionRules: profile.executionRules }),
      ...(rulesInRuntime || profile.successEvidence === undefined ? {} : { successEvidence: profile.successEvidence }),
    })),
    professionalPromptAugmentations: practiceGuidanceForPrompt(taskProfile.practices),
    ...(taskProfile.evidenceProfile === undefined ? {} : { evidence: taskProfile.evidenceProfile }),
    ...(taskProfile.riskProfile === undefined ? {} : { risk: taskProfile.riskProfile }),
    ...(taskProfile.planShape === undefined ? {} : { shape: taskProfile.planShape }),
    ...(taskProfile.artifactKind === undefined ? {} : { artifactKind: taskProfile.artifactKind }),
    ...(taskProfile.artifactAction === undefined ? {} : { artifactAction: taskProfile.artifactAction }),
    ...(taskProfile.sourceNeed === undefined ? {} : { sourceNeed: taskProfile.sourceNeed }),
    ...(taskProfile.researchPolicy === undefined
      ? {}
      : {
        research: {
          appliesTo: "web_research_only_after_source_selection",
          depth: taskProfile.researchPolicy.depth,
          maxSearches: taskProfile.researchPolicy.maxSearches,
          maxFetches: taskProfile.researchPolicy.maxFetches,
          authorityNeed: taskProfile.researchPolicy.authorityNeed,
          freshnessNeed: taskProfile.researchPolicy.freshnessNeed,
        },
      }),
    ...(taskProfile.deliverySurface === undefined ? {} : { deliverySurface: taskProfile.deliverySurface }),
    skillBound: taskProfile.skillBound,
    ...(taskProfile.responseOnly === undefined ? {} : { responseOnly: taskProfile.responseOnly }),
  };
  return [
    "<dynamic_prompt_profile source=\"server\" semantics=\"guidance-only\">",
    JSON.stringify(payload),
    "</dynamic_prompt_profile>",
  ].join("\n");
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("\"", "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&apos;");
}
