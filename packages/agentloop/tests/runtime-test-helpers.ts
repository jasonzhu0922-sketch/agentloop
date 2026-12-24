import { planningCapabilitiesFromTools } from "../src/planning/step-execution-binding.ts";
import { createRuntimeObservation, type ObservationDependency } from "../src/runtime/observation-identity.ts";
import { randomUUID } from "node:crypto";
import type { ArtifactTarget, PlanningDriver, StepAssessor, StepAssessmentInput } from "../src/planning/contracts.ts";
import { bindCanonicalPlan, startCanonicalStep } from "../src/runtime/canonical-run-state.ts";
import type { ModelInvocation, ModelMessage, RuntimeEvent } from "../src/runtime/contracts.ts";
import { runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import { ModelRecoveryPlanner, type RecoveryPlannerInput } from "../src/runtime/recovery-planning.ts";
import type { PlanDraftV2Input } from "../src/planning/plan-draft.ts";

/** Model fixtures submit the control of the current phase. Both first
 * decision and independent turn resolution remain current contracts. */
export function conversationDecisionToolName(request: Pick<ModelInvocation, "tools">): string {
  return request.tools.some(tool => tool.name === "submit_first_decision")
    ? "submit_first_decision" : "resolve_conversation_turn";
}

export { conversationDecisionArguments, conversationDecisionResponse } from "./fixtures/conversation-decision.ts";

/** Exercise the same model replan parser/compiler boundary as production. */
export async function replanTestRecovery(input: RecoveryPlannerInput, plan: PlanDraftV2Input, evidenceRefs: string[] = []) {
  return new ModelRecoveryPlanner({ limits: TEST_MODEL_LIMITS, complete: async () => ({
    content: "", finishReason: "tool_calls", toolCalls: [{ id: "reconstruct", name: "submit_recovery_replan", arguments: {
      rationale: "Reconstruct the remaining work from the current goal and selected existing Results.", evidenceRefs, plan,
    } }],
  }) }).decide(input);
}

/** Low-level loop fixtures declare the same structured targets as an admitted Step.
 * No default kind/format inference or target-free artifact compatibility path.
 */
export function artifactProgressPolicyForTest(requiredKinds: readonly string[], targets: readonly ArtifactTarget[]) {
  if (targets.length === 0) throw new TypeError("Artifact fixtures require an explicit Step target");
  return runtimeStepToolProgressPolicy(requiredKinds, {
    scope: "artifact", targetIds: targets.map(target => target.id), artifactTargets: targets,
  });
}

export function committedEventsForMessages(messages: readonly ModelMessage[]): RuntimeEvent[] {
  return messages.flatMap((message): RuntimeEvent[] => {
    if (message.role === "assistant" && message.toolCalls?.length) {
      return [{ type: "assistant.committed", data: { ...message, finishReason: "tool_calls" } }];
    }
    if (message.role !== "tool") return [];
    const invocationStatus = message.executionOutcome?.invocationStatus;
    const eventType = invocationStatus === "rejected" ? "tool.rejected"
      : invocationStatus === "failed" || invocationStatus === undefined && message.isError ? "tool.failed"
      : "tool.completed";
    return [
      ...(message.resultRef === undefined ? [] : [{ type: "tool.result_committed", data: {
        toolCallId: message.toolCallId, toolName: message.name, resultRef: message.resultRef,
      } } as RuntimeEvent]),
      { type: eventType, data: {
        toolCallId: message.toolCallId, toolName: message.name,
        ...(eventType === "tool.completed" ? { result: message.content } : { error: message.content }),
        ...message.executionOutcome,
        ...(message.runtimeObservation ? { runtimeObservation: message.runtimeObservation } : {}),
      } },
    ];
  });
}

export const TEST_MODEL_LIMITS = {
  contextWindowTokens: 1_000_000,
  maxOutputTokens: 8_192,
} as const;

/** Low-level assessor fixtures already supply a frozen Step contract. Bind that
 * exact contract through the canonical lifecycle; do not bypass its basis guard.
 * Runtime integration tests must obtain their state through RunService instead. */
export function activeTestAssessmentInput(input: StepAssessmentInput): StepAssessmentInput {
  const plan = { id: input.planId, runId: input.runId, version: input.canonicalState.plan?.version ?? 1, steps: [input.step] };
  return { ...input, canonicalState: startCanonicalStep(bindCanonicalPlan(input.canonicalState, plan), input.step.id) };
}

/**
 * Opaque owner identity for kernel tests. The kernel treats userId as an
 * opaque string and no longer enforces a users-table foreign key, so tests do
 * not need the application-level AuthService to mint one.
 */
export function testOwner(): { user: { id: string } } {
  return { user: { id: randomUUID() } };
}

export function singleStepTestPlanner(): PlanningDriver {
  return {
    plan: async (task) => ({
      goal: task.canonicalState.intent.userInput,
      schema: "agentloop.outcomePlan/v2",
      shape: "single_leaf",
      selectedSkillRoles: task.availableSkills.map((skill) => ({
        skillId: skill.id,
        role: "primary_builder",
        reason: "Focused test Skill selection",
      })),
      selectedSkillIds: task.availableSkills.map((skill) => skill.id),
      steps: [{
        id: "test-step",
        objective: task.canonicalState.intent.userInput,
        dependencies: [],
        role: "deliver",
        skillIds: task.availableSkills.map((skill) => skill.id),
        requiredCapabilities: planningCapabilitiesFromTools(task.availableTools ?? []).map((capability) => capability.id),
        targetIds: (task.canonicalState.intent.understanding.deliverables ?? []).map((target) => target.targetId),
        evidenceContract: { requiredKinds: ["delivery_receipt"], caveatPolicy: "none" },
        successCriteria: [{
          id: "test-output",
          description: "Produce a non-empty result for the focused test",
          source: "task",
        }],
      }],
    }),
  };
}

export function approvingTestAssessor(): StepAssessor {
  return {
    assess: async (input) => ({
      id: randomUUID(),
      planId: input.planId,
      stepId: input.step.id,
      attempt: input.attempt,
      approved: true,
      criteria: input.step.successCriteria.map((criterion) => ({
        criterionId: criterion.id,
        ...(criterion.targetId === undefined ? {} : { targetId: criterion.targetId }),
        blocking: criterion.blocking ?? true,
        satisfied: true,
        rationale: "Approved by the explicit focused-test assessor",
        evidenceRefs: ["candidateOutput"],
      })),
      skills: input.skills.map((skill) => ({
        skillId: skill.id,
        followed: true,
        rationale: "Approved by the explicit focused-test assessor",
        evidenceRefs: [`skill:${skill.id}:${skill.contentHash}`],
      })),
      evidenceDigest: "focused-test-evidence",
      feedback: "",
      createdAt: Date.now(),
    }),
  };
}

/** Explicit neutral producer contract for synthetic event fixtures. Unknown
 * tools do not receive this implicitly; real execution coverage uses Registry. */
export function fixtureObservation(value: Record<string, unknown>, args: unknown = {}, capability = "fixture.read",
  dependencies: readonly ObservationDependency[] = []) {
  const { _agentloopContext: _, ...effective } = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
  return createRuntimeObservation({ capability, recipeVersion: "fixture/v1", implementationVersion: "fixture/v1",
    arguments: effective, dependencies, sourceScope: { fixtureSource: capability } }, value,
    Object.keys(value).filter(key => key !== "resultRef").map(key => ({ role: "value" as const, pointer: `/${key.replace(/~/g, "~0").replace(/\//g, "~1")}` })));
}

/** Mock Resolver selection of the exact native user request, never a Runtime default. */
export function userRequestQuote(request: { messages: readonly { role: string; content: string }[] }): string {
  const text = request.messages.filter(message => {
    if (message.role !== "user") return false;
    try { return JSON.parse(message.content)?.schema !== "agentloop.resolverRejection/v1"; } catch { return true; }
  }).at(-1)?.content ?? "";
  try { const value = JSON.parse(text); if (Array.isArray(value.currentUserAttachments) && typeof value.userText === "string") return value.userText; } catch {}
  return text;
}
