import type { CapabilityGrant, RuntimeEvent } from "./contracts.ts";
import { createHash } from "node:crypto";

export interface SkillIdentity {
  readonly id: string;
  readonly name: string;
  readonly ownerUserId?: string;
  readonly contentHash: string;
  readonly package?: { readonly packageHash: string };
}

/** Acknowledged load fact, scoped exactly like the action's execution binding. */
export interface SkillActivation {
  /** Unique acknowledged load instance, not just the installed version. */
  readonly activationId?: string;
  readonly skillId: string;
  readonly contentHash: string;
  readonly packageHash?: string;
  readonly actorUserId: string;
  readonly runId: string;
  readonly planId?: string;
  readonly stepId?: string;
}

export interface ActiveSkillInstructions {
  readonly activation: SkillActivation;
  readonly name: string;
  readonly sourceToolCallId: string;
  readonly bodySha256: string;
  readonly body: string;
}

export interface SkillReloadRequirement {
  readonly activation: SkillActivation;
  readonly name: string;
  readonly reason: "acknowledged_body_unavailable" | "installation_changed" | "activation_expired";
  readonly reload: { readonly name: "load_skill"; readonly arguments: { readonly name: string } };
}

export const isSkillLifecycleEvent = (event: RuntimeEvent): boolean =>
  event.type === "skill.activated" || event.type === "skill.activation.expired";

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
  readonly instructions: ActiveSkillInstructions[];
  readonly reloadRequired: SkillReloadRequirement[];
} {
  const skillsById = new Map(skills.map(skill => [skill.id, skill]));
  const resultCommits = new Map<string, RuntimeEvent>();
  const resultCommitCounts = new Map<string, number>();
  const terminalCounts = new Map<string, number>();
  for (const event of events) {
    const id = event.data.toolCallId;
    if (typeof id !== "string") continue;
    if (event.type === "tool.result_committed" && event.data.toolName === "load_skill"
      && event.data.invocationStatus === "completed" && event.data.operationStatus === "succeeded"
      && event.data.isError !== true) {
      resultCommits.set(id, event);
      resultCommitCounts.set(id, (resultCommitCounts.get(id) ?? 0) + 1);
    }
    if (["tool.completed", "tool.failed", "tool.rejected"].includes(event.type)) terminalCounts.set(id, (terminalCounts.get(id) ?? 0) + 1);
  }
  let active = new Map<string, SkillActivation>();
  const loaded = new Map<string, SkillActivation>();
  const bodies = new Map<string, { body: string; bodySha256: string }>();
  const expired = new Map<string, SkillActivation>();
  const changedInstallations = new Set<string>();
  for (const event of events) {
    if (event.type === "skill.activation.expired") {
      const expiration = event.data;
      // Old name/epoch-only notifications described transcript eviction. They
      // cannot identify an activation and never revoke a later same-name load.
      if (expiration.schema === "agentloop.skillExpiration/v1" && installation(expiration)
        && sameScope(expiration as unknown as SkillActivation, grant)
        && typeof expiration.activationId === "string") {
        const selected = active.get(expiration.skillId);
        if (sameInstallation(selected, expiration) && selected?.activationId === expiration.activationId) {
          active.delete(expiration.skillId);
          expired.set(expiration.skillId, selected);
          if (expiration.reason === "installation_changed") changedInstallations.add(expiration.skillId);
        }
      }
      continue;
    }
    if (event.type !== "tool.completed" || event.data.toolName !== "load_skill"
      || event.data.isError === true || event.data.invocationStatus !== "completed" || event.data.operationStatus !== "succeeded") continue;
    const data = event.data.skillActivation as Record<string, unknown> | undefined;
    if (!data || data.schema !== "agentloop.skillActivation/v1" || !installation(data)
      || !sameScope(data as unknown as SkillActivation, grant) || !Array.isArray(data.retainedSkills)
      || !data.retainedSkills.every(installation)) continue;
    if (typeof event.data.toolCallId !== "string" || terminalCounts.get(event.data.toolCallId) !== 1
      || resultCommitCounts.get(event.data.toolCallId) !== 1) continue;
    const retained = data.retainedSkills as Installation[];
    if (new Set(retained.map(skill => skill.skillId)).size !== retained.length
      || retained.some(skill => !sameInstallation(active.get(skill.skillId), skill))) continue;
    const activation: SkillActivation = {
      activationId: event.data.toolCallId,
      skillId: data.skillId as string, contentHash: data.contentHash as string,
      ...(data.packageHash === undefined ? {} : { packageHash: data.packageHash as string }),
      actorUserId: grant.actorUserId, runId: grant.runId, planId: grant.planId, stepId: grant.stepId,
    };
    const body = event.data.result;
    const commit = resultCommits.get(event.data.toolCallId)!;
    const bodySha256 = typeof body === "string" && body.length > 0 ? createHash("sha256").update(body).digest("hex") : undefined;
    const bodyVerified = bodySha256 !== undefined && commit.data.resultSha256 === bodySha256 && commit.data.resultCharacters === (body as string).length;
    // New loaders ensure the requested composition. Historical events retain
    // their original switch semantics. Compare exact acknowledged bytes too:
    // same installation alone cannot preserve unavailable/changed instructions.
    const previous = active.get(activation.skillId);
    const unchanged = data.transitionMode === "ensure" && previous !== undefined
      && sameInstallation(previous, activation) && active.size === new Set([...retained.map(skill => skill.skillId), activation.skillId]).size
      && bodyVerified && bodies.get(previous.activationId!)?.bodySha256 === bodySha256;
    if (unchanged) { loaded.set(activation.skillId, previous); continue; }
    // Apply the historical switch before checking CURRENT authorization/package
    // identity. A revoked or replaced successor must not resurrect its predecessor.
    active = new Map(retained.map(skill => [skill.skillId, active.get(skill.skillId)!]));
    expired.clear();
    changedInstallations.clear();
    active.set(activation.skillId, activation);
    loaded.set(activation.skillId, activation);
    if (bodyVerified) bodies.set(activation.activationId!, { body: body as string, bodySha256: bodySha256! });
  }
  const current = (activation: SkillActivation): boolean => {
    const skill = skillsById.get(activation.skillId);
    return activationMatchesGrant(activation, grant) && skill !== undefined
      && (skill.ownerUserId === undefined || skill.ownerUserId === grant.actorUserId)
      && skill.contentHash === activation.contentHash && skill.package?.packageHash === activation.packageHash;
  };
  // A historical successful load without its exact acknowledged body is not
  // callable. Never reconstruct instructions from today's mutable Skill file.
  const selected = [...active.values()].filter(activation => current(activation) && bodies.has(activation.activationId!));
  const reloadRequired: SkillReloadRequirement[] = [...active.values(), ...expired.values()].flatMap(activation => {
    const skill = skillsById.get(activation.skillId);
    if (!skill || !activationMatchesGrant(activation, grant) || skill.ownerUserId !== undefined && skill.ownerUserId !== grant.actorUserId) return [];
    const reason = changedInstallations.has(activation.skillId) ? "installation_changed" : expired.has(activation.skillId) ? "activation_expired" : !current(activation) ? "installation_changed"
      : !bodies.has(activation.activationId!) ? "acknowledged_body_unavailable" : undefined;
    return reason ? [{ activation, name: skill.name, reason, reload: { name: "load_skill", arguments: { name: skill.id } } }] : [];
  });
  return { active: selected, loaded: [...loaded.values()].filter(current), reloadRequired, instructions: selected.map(activation => ({
    activation, name: skillsById.get(activation.skillId)!.name,
    sourceToolCallId: activation.activationId!, ...bodies.get(activation.activationId!)!,
  })) };
}

/** Keep the existing projection API; it now returns only currently selected tools. */
export function collectSkillActivations(events: readonly RuntimeEvent[], skills: readonly SkillIdentity[], grant: CapabilityGrant): SkillActivation[] {
  return deriveSkillLifecycle(events, skills, grant).active;
}

/** Historical acknowledged loads are selected by resolved identity and installation,
 * never by load_skill's spelling. A new leaf still must load in its own scope. */
export function recoverySkillLoads(events: readonly RuntimeEvent[], skills: readonly SkillIdentity[], grant: CapabilityGrant,
  sourceStepIds: ReadonlySet<string>): readonly { skillId: string; sourceToolCallId: string; reload: { name: "load_skill"; arguments: { name: string } } }[] {
  const scopes = new Map<string, { planId: string; stepId: string }>();
  for (const event of events) {
    const activation = event.data.skillActivation as SkillActivation | undefined;
    if (event.type !== "tool.completed" || !activation?.planId || !activation.stepId || !sourceStepIds.has(activation.stepId)
      || activation.actorUserId !== grant.actorUserId || activation.runId !== grant.runId) continue;
    scopes.set(`${activation.planId}/${activation.stepId}`, { planId: activation.planId, stepId: activation.stepId });
  }
  const loads = [...scopes.values()].flatMap(scope => deriveSkillLifecycle(events, skills, { ...grant, ...scope }).active);
  return [...new Map(loads.filter(load => load.activationId).map(load => [load.skillId, {
    skillId: load.skillId, sourceToolCallId: load.activationId!, reload: { name: "load_skill" as const, arguments: { name: load.skillId } },
  }])).values()];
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
