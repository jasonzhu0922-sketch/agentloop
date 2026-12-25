import { inspectSkillPackage } from "../skills/skill-package.ts";
import type { PrivateSkill } from "../skills/skill-service.ts";
import type { SkillActionContinuation } from "../tools/skill-action-tools.ts";
import type { ToolRegistry } from "../tools/tool-registry.ts";
import type { CanonicalDeliveryTarget, CanonicalRunState } from "./canonical-run-state.ts";
import type { AgentLoopToolEvidence, CapabilityGrant } from "./contracts.ts";
import type { RuntimeResultRepository } from "./runtime-result-repository.ts";
import { parseJsonRecord } from "./tool-result-evidence.ts";

type Proof = NonNullable<CanonicalDeliveryTarget["noMatch"]>;

/** Only a named, admitted action can establish a condition. Read the actual
 * committed payloads, never the model-visible excerpts or proposed claims. */
export async function verifyDeliveryCondition(input: {
  check: NonNullable<SkillActionContinuation["noMatch"]>;
  state: CanonicalRunState;
  target: CanonicalDeliveryTarget;
  evidence: readonly AgentLoopToolEvidence[];
  registry: ToolRegistry;
  grant: CapabilityGrant;
  skills: readonly PrivateSkill[];
  results: RuntimeResultRepository;
  planId: string;
  stepId: string;
}): Promise<Proof | undefined> {
  const { state, evidence, grant, registry, target, planId, stepId } = input;
  const nameOf = (item: AgentLoopToolEvidence) => item.invokedToolName ?? item.toolName;
  const method = evidence.findLast(item => registry.getTool(nameOf(item))?.skillActionIdentity);
  if (!method?.resultRef) return;
  const identity = registry.getTool(nameOf(method))!.skillActionIdentity!;
  const skill = input.skills.find(skill => skill.id === identity.skillId);
  if (!skill || !grant.allowedSkillIds.has(skill.id) || skill.package?.packageHash !== identity.packageHash) return;
  const results: Proof["results"][number][] = [];
  const read = async (item: AgentLoopToolEvidence) => {
    if (!item.resultRef || item.isError || item.operationStatus !== "succeeded" || item.invocationStatus !== "completed"
      || !grant.allowedToolNames.has(nameOf(item))) return;
    const resultId = item.resultRef.resultId;
    const record = await input.results.readAuthorized({ runId: state.runId, planId, stepId, resultId,
      actorUserId: grant.actorUserId, conversationId: grant.conversationId,
      successfulProducer: { intentId: state.intent.id, intentRevision: state.intent.revision } });
    if (!record || record.producer.toolCallId !== item.toolCallId || record.producer.toolName !== nameOf(item)) return;
    results.push({ resultId, sha256: record.payload.sha256, toolName: nameOf(item) });
    return record.payload.content;
  };
  const receipt = parseJsonRecord(await read(method) ?? "");
  const invocation = receipt?.skillAction as Record<string, unknown> | undefined;
  if (receipt?.exitCode !== 0 || receipt.signal || receipt.timedOut || receipt.cancelled || receipt.workflowEvidenceError
    || typeof receipt.stdout !== "string" || invocation?.schema !== "agentloop.skillActionInvocation/v1"
    || invocation.tool !== nameOf(method) || Object.entries(identity).some(([key, value]) => invocation[key] !== value)) return;
  const operationOf = (source: AgentLoopToolEvidence) => registry.getTool(nameOf(source))?.source?.toolName;
  const decision = await input.check({ ...identity, skillName: skill.name, target, stdout: receipt.stdout,
    userText: state.intent.turnResolution?.effectiveGoal ?? state.intent.userInput,
    temporalScope: state.intent.turnResolution?.temporalScope, localDate: state.intent.runtimeClock?.localDate,
    sourceIds: operation => evidence.flatMap(item => item.resultRef && operationOf(item) === operation
      && grant.allowedToolNames.has(nameOf(item)) ? [item.resultRef.resultId] : []),
    readSource: async resultId => {
      const source = evidence.find(item => item.resultRef?.resultId === resultId);
      if (!source) return;
      const operation = operationOf(source);
      if (!operation) return;
      const content = await read(source);
      return content ? { operation, content } : undefined;
    } });
  if (!decision || results.length < 2 || new Set(results.map(item => item.resultId)).size !== results.length
    || (await inspectSkillPackage(decision.packageRoot)).packageHash !== identity.packageHash) return;
  return { planId, stepId, intentRevision: state.intent.revision, skillId: skill.id, packageHash: identity.packageHash, results };
}
