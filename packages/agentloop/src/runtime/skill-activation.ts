import type { CapabilityGrant, RuntimeEvent } from "./contracts.ts";

export interface SkillIdentity {
  readonly id: string;
  readonly name: string;
  readonly contentHash: string;
  readonly package?: { readonly packageHash: string };
}

/** Acknowledged load fact, scoped exactly like the action's execution binding. */
export interface SkillActivation {
  readonly skillId: string;
  readonly contentHash: string;
  readonly packageHash?: string;
  readonly actorUserId: string;
  readonly runId: string;
  readonly planId?: string;
  readonly stepId?: string;
}

type Installation = Pick<SkillActivation, "skillId" | "contentHash" | "packageHash">;

export function activationMatchesGrant(activation: SkillActivation, grant: CapabilityGrant): boolean {
  return sameScope(activation, grant) && grant.allowedSkillIds.has(activation.skillId);
}

/** Current tool lifetime and historical loading are distinct projections of
 * the same committed results. Loading switches; explicit retention composes.
 * No action outcome can infer that an entire Skill workflow is complete. */
export function deriveSkillLifecycle(events: readonly RuntimeEvent[], skills: readonly SkillIdentity[], grant: CapabilityGrant): {
  readonly active: SkillActivation[];
  readonly loaded: SkillActivation[];
} {
  const skillsById = new Map(skills.map(skill => [skill.id, skill]));
  const resultCommits = new Set<string>();
  const terminalCounts = new Map<string, number>();
  for (const event of events) {
    const id = event.data.toolCallId;
    if (typeof id !== "string") continue;
    if (event.type === "tool.result_committed" && event.data.toolName === "load_skill"
      && event.data.invocationStatus === "completed" && event.data.operationStatus === "succeeded"
      && event.data.isError !== true) resultCommits.add(id);
    if (["tool.completed", "tool.failed", "tool.rejected"].includes(event.type)) terminalCounts.set(id, (terminalCounts.get(id) ?? 0) + 1);
  }
  let active = new Map<string, SkillActivation>();
  const loaded = new Map<string, SkillActivation>();
  for (const event of events) {
    if (event.type !== "tool.completed" || event.data.toolName !== "load_skill"
      || event.data.isError === true || event.data.invocationStatus !== "completed" || event.data.operationStatus !== "succeeded") continue;
    const data = event.data.skillActivation as Record<string, unknown> | undefined;
    if (!data || data.schema !== "agentloop.skillActivation/v1" || !installation(data)
      || !sameScope(data as unknown as SkillActivation, grant) || !Array.isArray(data.retainedSkills)
      || !data.retainedSkills.every(installation)) continue;
    if (typeof event.data.toolCallId !== "string" || terminalCounts.get(event.data.toolCallId) !== 1
      || !resultCommits.has(event.data.toolCallId)) continue;
    const retained = data.retainedSkills as Installation[];
    if (new Set(retained.map(skill => skill.skillId)).size !== retained.length
      || retained.some(skill => !sameInstallation(active.get(skill.skillId), skill))) continue;
    const activation: SkillActivation = {
      skillId: data.skillId as string, contentHash: data.contentHash as string,
      ...(data.packageHash === undefined ? {} : { packageHash: data.packageHash as string }),
      actorUserId: grant.actorUserId, runId: grant.runId, planId: grant.planId, stepId: grant.stepId,
    };
    // Apply the historical switch before checking CURRENT authorization/package
    // identity. A revoked or replaced successor must not resurrect its predecessor.
    active = new Map(retained.map(skill => [skill.skillId, active.get(skill.skillId)!]));
    active.set(activation.skillId, activation);
    loaded.set(activation.skillId, activation);
  }
  const current = (activation: SkillActivation): boolean => {
    const skill = skillsById.get(activation.skillId);
    return activationMatchesGrant(activation, grant) && skill !== undefined
      && skill.contentHash === activation.contentHash && skill.package?.packageHash === activation.packageHash;
  };
  return { active: [...active.values()].filter(current), loaded: [...loaded.values()].filter(current) };
}

/** Keep the existing projection API; it now returns only currently selected tools. */
export function collectSkillActivations(events: readonly RuntimeEvent[], skills: readonly SkillIdentity[], grant: CapabilityGrant): SkillActivation[] {
  return deriveSkillLifecycle(events, skills, grant).active;
}

function sameScope(activation: SkillActivation, grant: CapabilityGrant): boolean {
  return activation.actorUserId === grant.actorUserId && activation.runId === grant.runId
    && activation.planId === grant.planId && activation.stepId === grant.stepId;
}
function installation(value: unknown): value is Installation & Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.skillId === "string" && item.skillId.length > 0
    && typeof item.contentHash === "string" && item.contentHash.length > 0
    && (item.packageHash === undefined || typeof item.packageHash === "string" && item.packageHash.length > 0);
}
function sameInstallation(left: Installation | undefined, right: Installation): boolean {
  return left !== undefined && left.skillId === right.skillId && left.contentHash === right.contentHash && left.packageHash === right.packageHash;
}
