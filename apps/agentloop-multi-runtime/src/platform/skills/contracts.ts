import { PlatformError } from "../contracts.ts";
import type { SkillDeclaration } from "@zhujun/agentloop";
export interface SkillAsset { skillId: string; namespace: string; key: string; displayName: string; origin: "kernel" | "agent" | "host"; createdAt: number }
export interface SkillDraft { draftId: string; skillId: string; sourceHash: string; declaration: SkillDeclaration; revision: number; createdAt: number; actor: string; publishedVersionId?: string }
export interface SkillVersion { versionId: string; skillId: string; version: string; packageHash: string; declaration: SkillDeclaration; files: readonly string[]; publishedAt: number; publishedBy: string; sourceHash: string }
export interface SkillVersionPolicy { versionId: string; status: "available" | "retired" | "revoked"; revision: number; reason: string }
export interface AgentSkillBinding { versionId: string }
export interface PreparedAgentSkill { versionId: string; skillId: string; name: string; packageHash: string; packageRoot: string; declaration: SkillDeclaration; origin: SkillAsset["origin"] }
export interface SkillBindingDraft { agentId: string; baseReleaseId: string; bindings: AgentSkillBinding[]; revision: number }
export interface SkillDiagnostic { path: string; code: string; message: string }
export interface SkillDeploymentOperation { operationId: string; agentId: string; releaseId: string; baseReleaseId: string; actor: string; status: "preparing" | "succeeded" | "failed"; phase: string; createdAt: number; updatedAt: number; error?: string }

/** A missing or unrecognized policy never restores an old permission. */
export function parseSkillVersionPolicy(value: unknown, versionId: string): SkillVersionPolicy {
  const policy = value as SkillVersionPolicy | undefined;
  if (!policy || policy.versionId !== versionId || !["available", "retired", "revoked"].includes(policy.status) || !Number.isSafeInteger(policy.revision) || policy.revision < 0 || typeof policy.reason !== "string") throw new PlatformError("skill_version_policy_unavailable", 503);
  return policy;
}
