import { createHash } from "node:crypto";
import { AppError } from "../shared/errors.ts";
import { checksForEvidenceKind, verificationProfileForTarget, type ArtifactVerificationCapability } from "../acceptance/verification-capabilities.ts";
import type { ArtifactTarget, SuccessCriterion, StepEvidence, CriterionAssessment } from "./contracts.ts";
import { runtimeEvidenceRecordsFromToolResult } from "../runtime/tool-result-evidence.ts";
import { artifactMatchesExpectedTarget } from "../runtime/tool-progress-policy.ts";
import type { ComputerExecutor } from "../computer/computer-executor.ts";
import { WORKSPACE_ARTIFACT_DELIVERY_FACTS } from "./artifact-delivery-contract.ts";
import { deliveryClaimMatchesCurrentTargetBinding, type CanonicalRunState } from "../runtime/canonical-run-state.ts";
import { semanticArtifactFamily } from "../shared/artifact-format.ts";

export interface GoalEvaluationContract {
  readonly schema: "agentloop.goalEvaluationContract/v1";
  readonly intentId: string;
  readonly intentRevision: number;
  readonly userInputDigest: string;
  readonly targets: readonly ArtifactTarget[];
  readonly requirements: readonly {
    readonly id: string;
    readonly criterion: SuccessCriterion;
    readonly targetId?: string;
    readonly method: "deterministic" | "model_judged" | "decision_context";
    readonly checks: readonly string[];
    readonly capabilities: readonly Pick<ArtifactVerificationCapability, "id" | "version" | "profiles" | "checks">[];
  }[];
  readonly digest: string;
}
export const ARTIFACT_REQUIREMENT_KINDS = new Set(["artifact_path", "artifact_non_empty", "artifact_acceptance", "artifact_openable", "format_matches_request", "basic_navigation"]);
export const isArtifactRequirement = (criterion: SuccessCriterion) => ARTIFACT_REQUIREMENT_KINDS.has(criterion.id) || (criterion.checks?.length ?? 0) > 0;
/** A frozen planner interpretation is not authority to add a user obligation. */
export function isAdvisoryContractIssue(criterion: SuccessCriterion | undefined, assessment: Pick<CriterionAssessment, "contractIssue">): boolean {
  return assessment.contractIssue !== undefined && criterion !== undefined
    && (criterion.basis === undefined || criterion.basis.kind === "necessary_condition")
    && !ARTIFACT_REQUIREMENT_KINDS.has(criterion.id) && criterion.id !== "delivery_receipt";
}
const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable) : value !== null && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).filter(([, value]) => value !== undefined).sort(([a],[b]) => a.localeCompare(b)).map(([key,value]) => [key,stable(value)])) : value;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(stable(value)) ?? "null").digest("hex");

export function compileGoalEvaluationContract(input: {
  state: CanonicalRunState; criteria: readonly SuccessCriterion[]; targets: readonly ArtifactTarget[];
  capabilities: readonly ArtifactVerificationCapability[];
}): GoalEvaluationContract {
  const requirements = input.criteria.flatMap(criterion => {
    // Optional planner check names cannot create a physical target for a
    // conversation. Keep the original criterion for semantic assessment.
    const conversationJudgment = criterion.targetId !== undefined
      && input.state.targets[criterion.targetId]?.surface === "conversation"
      && criterion.verification === "model_judged" && criterion.checksRequired !== true
      && !ARTIFACT_REQUIREMENT_KINDS.has(criterion.id);
    const observable = !conversationJudgment && isArtifactRequirement(criterion);
    const targets = observable ? input.targets.filter(target => criterion.targetId === undefined
      || target.id === criterion.targetId || target.deliveryTargetId === criterion.targetId) : [];
    return (targets.length === 0 ? [undefined] : targets).map(target => {
      const checks = observable ? [...new Set(criterion.checks ?? checksForEvidenceKind(criterion.id))].sort() : [];
      const profile = target === undefined ? undefined : verificationProfileForTarget(target);
      const capable = input.capabilities.filter(capability => capability.readiness === "ready"
        && profile !== undefined && (capability.profiles.includes("generic_file")
          && checks.every(check => ["artifact_path", "artifact_non_empty", "artifact_integrity", "artifact_readable"].includes(check))
          || (target !== undefined && target.kind !== undefined && semanticArtifactFamily(target.format ?? target.kind) !== undefined
          ? capability.profiles.some(candidate => artifactMatchesExpectedTarget({
            path: `artifact.${candidate === "word" ? "docx" : candidate === "markdown" ? "md" : candidate}`, artifactKind: candidate,
          }, target.kind, target.format)) : capability.profiles.includes(profile))));
      const missing = checks.filter(check => !capable.some(capability => capability.checks.includes(check)));
      if (observable && (criterion.verification !== "model_judged" || criterion.checksRequired === true)
        && criterion.blocking !== false && (target === undefined || missing.length > 0)) {
        throw new AppError("PLAN_NOT_ADMITTED", `Evaluation capability unavailable for ${target?.id ?? criterion.id}: ${missing.join(", ") || "missing target"}. Preserve the requirement and select a capable verifier or prerequisite.`, 422, {
          reason: "verifier_unavailable", criterionId: criterion.id, targetId: target?.id, profile, missingChecks: missing,
        });
      }
      return { id: `${input.state.intent.id}:${target?.id ?? criterion.targetId ?? "step"}:${criterion.id}`, criterion,
        ...(target === undefined ? {} : { targetId: target.id }),
        method: criterion.verification ?? (observable ? "deterministic" as const : "model_judged" as const),
        checks, capabilities: capable.filter(capability => capability.checks.some(check => checks.includes(check)))
          .map(({ id, version, profiles, checks }) => ({ id, version, profiles: [...profiles].sort(), checks: [...checks].sort() })).sort((a,b) => a.id.localeCompare(b.id)),
      };
    });
  });
  const contract = { schema: "agentloop.goalEvaluationContract/v1" as const, intentId: input.state.intent.id,
    intentRevision: input.state.intent.revision, userInputDigest: digest(input.state.intent.userInput),
    targets: input.targets, requirements };
  return JSON.parse(JSON.stringify({ ...contract, digest: digest(contract) })) as GoalEvaluationContract;
}

export function inheritTargetRequirements(criteria: readonly SuccessCriterion[], targetIds: readonly string[], state: CanonicalRunState): SuccessCriterion[] {
  const result = [...criteria];
  for (const targetId of targetIds) for (const previous of state.targets[targetId]?.requirements ?? []) {
    if (previous.blocking === false || previous.id.startsWith("delivery_target:")) continue;
    const scoped = { ...previous, targetId,
      ...(previous.basis === undefined ? {} : { basis: { ...previous.basis, targetIds: [targetId] } }) };
    if (result.some(criterion => criterion.id === scoped.id && criterion.description === scoped.description
      && criterion.verification === scoped.verification && digest(criterion.checks) === digest(scoped.checks)
      && criterion.checksRequired === scoped.checksRequired
      && criterion.blocking !== false && (criterion.targetId === undefined || criterion.targetId === targetId))) continue;
    const inherited = result.some(criterion => criterion.id === scoped.id)
      ? { ...scoped, id: `requirement:${targetId}:${digest(scoped).slice(0,16)}`,
        ...(ARTIFACT_REQUIREMENT_KINDS.has(previous.id) ? { checks: previous.checks ?? checksForEvidenceKind(previous.id) } : {}) } : scoped;
    if (!result.some(criterion => criterion.id === inherited.id)) result.push(inherited);
  }
  return result;
}

export function assertGoalEvaluationContract(contract: GoalEvaluationContract, criteria: readonly SuccessCriterion[], targets: readonly ArtifactTarget[], state?: CanonicalRunState, stepId?: string): void {
  const { digest: expected, ...body } = contract;
  // Canonical Step binding is the existing owner of a retained contract. An
  // amendment clears this binding only for invalidated consumers; an unrelated
  // user message does not invalidate every goal's requirements or receipts.
  const retained = state !== undefined && state.intent.revision > contract.intentRevision
    && stepId !== undefined && state.steps[stepId]?.evaluationContractDigest === expected;
  if (contract.schema !== "agentloop.goalEvaluationContract/v1" || digest(body) !== expected
    || digest(contract.targets) !== digest(targets)
    || criteria.some(criterion => !contract.requirements.some(requirement => digest(requirement.criterion) === digest(criterion)))
    || contract.requirements.some(requirement => !criteria.some(criterion => digest(requirement.criterion) === digest(criterion)))
    || (state !== undefined && (contract.intentId !== state.intent.id || !retained && (contract.intentRevision !== state.intent.revision
      || contract.userInputDigest !== digest(state.intent.userInput))))) {
    throw new AppError("ASSESSMENT_ERROR", "Goal evaluation contract changed; re-admission and assessment required", 409);
  }
}

/** A receipt proves a requirement only for the claimed and canonically bound current bytes. */
export function evaluateArtifactRequirement(contract: GoalEvaluationContract, criterionId: string, evidence: StepEvidence, state: CanonicalRunState):
  Pick<CriterionAssessment, "satisfied" | "status" | "reason" | "rationale" | "evidenceRefs"> | undefined {
  const requirements = contract.requirements.filter(requirement => requirement.criterion.id === criterionId && requirement.checks.length > 0);
  if (requirements.length === 0) return undefined;
  const refs = new Set<string>();
  const outcomes: { status: "satisfied" | "unverified" | "conflict"; reason?: CriterionAssessment["reason"]; detail: string }[] = [];
  for (const requirement of requirements) {
    const target = contract.targets.find(target => target.id === requirement.targetId);
    if (target === undefined) { outcomes.push({ status: "unverified", reason: "verifier_unavailable", detail: "No applicable artifact target" }); continue; }
    if (requirement.checks.some(check => !requirement.capabilities.some(capability => capability.checks.includes(check)))) {
      outcomes.push({ status: "unverified", reason: "verifier_unavailable", detail: `${target.id}: no admitted verifier covers this requirement` }); continue;
    }
    const canonical = state.targets[target.deliveryTargetId ?? target.id];
    const claim = evidence.deliveryCandidate?.deliveryClaims.find(claim => claim.targetId === canonical?.targetId);
    if (canonical?.noMatch && WORKSPACE_ARTIFACT_DELIVERY_FACTS.some(kind => kind === criterionId)
      && evidence.deliveryCandidate?.output.trim() && deliveryClaimMatchesCurrentTargetBinding(canonical, claim)) {
      for (const item of canonical.noMatch.results) refs.add(item.resultId);
      outcomes.push({ status: "satisfied", detail: target.id + ": verified no matches, physical check inapplicable to inline delivery" });
      continue;
    }
    const artifacts = claim?.artifacts ?? (claim?.artifact === undefined ? [] : [claim.artifact]);
    const bindings = (canonical?.artifactBindings ?? (canonical?.artifactBinding === undefined ? [] : [canonical.artifactBinding]))
      .filter(binding => (binding.targetId === undefined || binding.targetId === target.id)
        && artifactMatchesExpectedTarget({ path: binding.path }, target.kind, target.format));
    if (bindings.length === 0) { outcomes.push({ status: "unverified", reason: "missing_evidence", detail: `${target.id}: no current canonical artifact binding` }); continue; }
    for (const binding of bindings) {
      if (!artifacts.some(artifact => artifact.path === binding.path && artifact.sha256 === binding.sha256
        && artifact.versionId === binding.versionId && artifact.bytes === binding.bytes)) {
        outcomes.push({ status: "unverified", reason: "stale_evidence", detail: `${target.id}: candidate does not claim the current artifact version` }); continue;
      }
      const registration = evidence.toolCalls.find(call => !call.isError && call.toolName === "register_artifacts"
        && runtimeEvidenceRecordsFromToolResult(call.result).some(record => record.schema === "agentloop.artifactRegistration/v1"
          && Array.isArray(record.artifacts) && record.artifacts.some(artifact => artifact.path === binding.path
            && artifact.sha256 === binding.sha256 && artifact.bytes === binding.bytes && artifact.registration?.status === "registered")));
      if (registration && requirement.checks.every(check => ["artifact_path", "artifact_non_empty", "artifact_integrity", "artifact_readable"].includes(check))) {
        refs.add(registration.resultRef?.resultId ?? registration.toolCallId);
        for (const check of requirement.checks) outcomes.push(check === "artifact_non_empty" && binding.bytes === 0
          ? { status: "conflict", reason: "observed_violation", detail: `${target.id}: requested non-empty content is empty` }
          : { status: "satisfied", detail: `${target.id}: ${check} established by immutable file registration` });
        continue;
      }
      const receipts = evidence.toolCalls.flatMap(call => call.isError || call.toolName !== "verify_artifact_acceptance"
        || (!(call.admittedEvidenceKinds?.length) && call.resultRef?.schema !== "agentloop.resultRef/v1") ? [] : runtimeEvidenceRecordsFromToolResult(call.result)
          .filter(record => record.schema === "agentloop.artifactAcceptance/v1" && record.evaluationContractDigest === contract.digest
            && Array.isArray(record.verifierCapabilities) && (record.verifierCapabilities as ArtifactVerificationCapability[]).some(capability => requirement.capabilities.some(bound =>
              bound.id === capability.id && bound.version === capability.version
              && (bound.profiles.includes((record.artifact as any)?.profileId)
                || bound.profiles.includes("generic_file") && requirement.checks.every(check =>
                  ["artifact_path", "artifact_non_empty", "artifact_integrity", "artifact_readable"].includes(check)))))
            && (record.artifact as any)?.path === binding.path && (record.artifact as any)?.sha256 === binding.sha256)
          .map(record => ({ call, record })));
      if (receipts.length === 0) { outcomes.push({ status: "unverified", reason: "missing_evidence", detail: `${target.id}: no contract-bound verification for current bytes` }); continue; }
      for (const receipt of receipts) refs.add(receipt.call.resultRef?.resultId ?? receipt.call.toolCallId);
      const checks = receipts.flatMap(receipt => Array.isArray(receipt.record.checks) ? receipt.record.checks as { id: string; status: string; capabilityRefs?: { id: string; version: string }[]; evidence?: Record<string, unknown> }[] : []);
      for (const id of requirement.checks) {
        const observations = checks.filter(check => check.id === id && requirement.capabilities.some(capability =>
          capability.checks.includes(id) && check.capabilityRefs?.some(actual => actual.id === capability.id && actual.version === capability.version)));
        const violation = observations.find(check => check.status === "failed");
        const passed = observations.some(check => check.status === "passed")
          && (receipts.some(receipt => receipt.call.admittedEvidenceKinds?.includes(criterionId)) || criterionId === "artifact_acceptance"
            || !ARTIFACT_REQUIREMENT_KINDS.has(criterionId));
        const stale = checks.some(check => check.evidence?.reason === "stale_evidence");
        outcomes.push(violation !== undefined ? { status: "conflict", reason: passed || violation.evidence?.reason === "contradictory_evidence"
          ? "contradictory_evidence" : "observed_violation", detail: `${target.id}: ${id} failed` }
          : passed && !stale ? { status: "satisfied", detail: `${target.id}: ${id} passed` }
          : { status: "unverified", reason: stale ? "stale_evidence" : checks.some(check => check.evidence?.reason === "verifier_execution_failed")
            ? "verifier_execution_failed" : observations.length ? "verifier_unavailable" : "missing_evidence", detail: `${target.id}: ${id} not verified` });
      }
    }
  }
  const unresolved = outcomes.find(outcome => outcome.status === "conflict") ?? outcomes.find(outcome => outcome.status !== "satisfied");
  return { satisfied: unresolved === undefined, status: unresolved?.status ?? "satisfied",
    ...(unresolved?.reason === undefined ? {} : { reason: unresolved.reason }),
    rationale: outcomes.map(outcome => outcome.detail).join("; "), evidenceRefs: [...refs] };
}

export async function assertCurrentArtifactBytes(contract: GoalEvaluationContract, evidence: StepEvidence, executor: Pick<ComputerExecutor, "inspectFile">,
  registeredSnapshot?: (artifact: import("../runtime/contracts.ts").RuntimeDeliveryArtifact) => Promise<boolean>): Promise<void> {
  const artifacts = evidence.deliveryCandidate?.deliveryClaims.flatMap(claim => claim.artifacts ?? (claim.artifact === undefined ? [] : [claim.artifact])) ?? [];
  for (const artifact of artifacts) {
    if (artifact.registrationToolCallId && await registeredSnapshot?.(artifact)) continue;
    const inspected = await executor.inspectFile(artifact.path).catch(() => undefined);
    if (inspected === undefined || inspected.sha256 !== artifact.sha256 || inspected.bytes !== artifact.bytes) {
      throw new AppError("ASSESSMENT_ERROR", `Artifact changed after assessment: ${artifact.path}`, 409, { reason: "stale_evidence", evaluationContractDigest: contract.digest });
    }
  }
}
