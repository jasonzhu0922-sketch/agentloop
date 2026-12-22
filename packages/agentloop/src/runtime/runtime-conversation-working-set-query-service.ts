import { resultCatalogVersion } from "./conversation-goals.ts";
import { activeLeafSteps } from "../planning/plan-utils.ts";
import type {
  ConversationFailedBoundary,
  ConversationOutcomeRelation,
  ConversationResolvedIntent,
  ConversationReusableArtifact,
  ConversationSourceSummary,
  ConversationStepContext,
  ConversationTurnResolution,
  ConversationWorkingSet,
  ExecutionPlan,
} from "../planning/contracts.ts";
import { createRuntimeResultCard, type RuntimeResultCard, type RuntimeResultRecord } from "./runtime-result.ts";
import type { RuntimeHumanLoopAnswer } from "./user-authority.ts";

const RUN_LIMIT = 8;
const ARTIFACT_LIMIT = 24;
const RESULT_LIMIT = 8;
const SOURCE_SUMMARY_LIMIT = 8;
const STEP_CONTEXT_LIMIT = 12;

export interface ConversationWorkingSetRun {
  readonly id: string;
  readonly status: "running" | "completed" | "failed" | "cancelled";
  readonly input: string;
  readonly ownerUserId: string;
  readonly conversationId?: string;
  readonly createdAt: number;
  readonly errorCode?: string;
}

export interface ConversationWorkingSetEvent {
  readonly seq: number;
  readonly type: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export interface ConversationWorkingSetOutcome {
  readonly status: string;
  readonly reasonCode: string;
  readonly planId?: string;
  readonly result?: RuntimeResultRecord;
}

/**
 * Rebuilds bounded conversation context solely from durable Run evidence.
 * It has no authority to start Runs, mutate Plans, assess Steps, or commit an Outcome.
 */
export class RuntimeConversationWorkingSetQueryService {
  private readonly input: {
    readonly runs: (conversationId: string) => Promise<readonly ConversationWorkingSetRun[]>;
    readonly events: (runId: string) => Promise<readonly ConversationWorkingSetEvent[]>;
    readonly answers?: (runId: string) => Promise<readonly RuntimeHumanLoopAnswer[]>;
    readonly outcome: (runId: string) => Promise<ConversationWorkingSetOutcome | undefined>;
    readonly publications: (run: ConversationWorkingSetRun) =>
      ReturnType<import("./runtime-result-repository.ts").RuntimeResultRepository["publishedResults"]>;
    readonly plan: (runId: string) => Promise<ExecutionPlan | undefined>;
    readonly reusableArtifacts: (run: ConversationWorkingSetRun, events: readonly ConversationWorkingSetEvent[], plan: ExecutionPlan | undefined) => Promise<readonly ConversationReusableArtifact[]>;
    readonly artifactDirectories?: (run: ConversationWorkingSetRun) => Promise<NonNullable<ConversationWorkingSet["artifactDirectories"]>>;
    readonly turnResolution: (events: readonly ConversationWorkingSetEvent[]) => ConversationTurnResolution | undefined;
    readonly canonicalTurnResolution?: (runId: string) => Promise<ConversationTurnResolution | undefined>;
    readonly failedBoundary: (run: ConversationWorkingSetRun, outcome: ConversationWorkingSetOutcome | undefined, events: readonly ConversationWorkingSetEvent[]) => ConversationFailedBoundary | undefined;
    readonly sourceSummary: (runId: string, planId: string, step: ExecutionPlan["steps"][number]) => ConversationSourceSummary | undefined;
    readonly stepContext: (runId: string, planId: string, step: ExecutionPlan["steps"][number]) => ConversationStepContext | undefined;
    readonly resumeSuggestion: (activeGoal: ConversationWorkingSet["activeGoal"] | undefined, planCursors: ConversationWorkingSet["planCursors"], artifacts: readonly ConversationReusableArtifact[], failures: readonly ConversationFailedBoundary[]) => string | undefined;
  };

  constructor(input: RuntimeConversationWorkingSetQueryService["input"]) {
    this.input = input;
  }

  async build(conversationId: string, selection?: {
    readonly runIds: readonly string[];
    /** The caller pages the returned cards; default working sets remain bounded. */
    readonly allResultCards?: boolean;
    readonly allArtifacts?: boolean;
  }): Promise<ConversationWorkingSet | undefined> {
    const allRuns = await this.input.runs(conversationId);
    if (allRuns.length === 0) return undefined;
    const recentRuns = selection ? allRuns.filter(run => selection.runIds.includes(run.id)) : allRuns.slice(-RUN_LIMIT);
    if (!recentRuns.length) return undefined;
    const planCursors: Array<ConversationWorkingSet["planCursors"][number]> = [];
    const reusableArtifacts: ConversationReusableArtifact[] = [];
    const directories: import("../planning/contracts.ts").ConversationArtifactDirectory[] = [];
    const resultCards: RuntimeResultCard[] = [];
    const positions = new Map(allRuns.map((run, i) => [run.id, i + 1]));
    const versions = new Map<string, string | undefined>();
    const completedStepContexts: ConversationStepContext[] = [];
    const failedBoundaries: ConversationFailedBoundary[] = [];
    const requiredSkillIds = new Set<string>();
    const recommendedCapabilityIds = new Set<string>();
    const sourceSummaries: ConversationSourceSummary[] = [];
    const outcomeRelations: ConversationOutcomeRelation[] = [];
    const resolvedIntents: ConversationResolvedIntent[] = [];
    const unresolvedRequests = new Set<string>();
    const userDecisions: NonNullable<ConversationWorkingSet["userDecisions"]>[number][] = [];
    let activeGoal: ConversationWorkingSet["activeGoal"] | undefined;

    for (const run of recentRuns) {
      const events = await this.input.events(run.id);
      for (const answer of await this.input.answers?.(run.id) ?? []) {
        // Do not copy free text/form fields (which can contain credentials).
        if (!answer.selectedOptions?.length && typeof answer.value !== "boolean") continue;
        userDecisions.push({ runId: run.id, requestId: answer.requestId, eventSeq: answer.eventSeq,
          priorGoal: truncate(run.input, 600), question: truncate(answer.question.prompt, 600), requiresConfirmation: true,
          ...(answer.selectedOptions?.length ? { selectedOptions: answer.selectedOptions.slice(0, 12).map(option => ({
            id: option.id, label: truncate(option.label, 200), ...(option.identityRefs ? { identityRefs: option.identityRefs } : {}),
          })) } : { confirmed: answer.value as boolean }),
        });
      }
      const initialResolution = this.input.turnResolution(events);
      const resolution = await this.input.canonicalTurnResolution?.(run.id) ?? initialResolution;
      // Keep archived outcomes, user decisions and receipts available independently
      // of whether the old binding can still be interpreted by this Runtime.
      if (resolution?.schema === "agentloop.conversationTurnResolution/v3") resolvedIntents.push({ runId: run.id, resolution, initialTemporalInterpretation: {
        temporalRoles: initialResolution?.temporalRoles, temporalScope: initialResolution?.temporalScope, recurringTime: initialResolution?.recurringTime,
        pendingTemporalRequirements: initialResolution?.pendingTemporalRequirements,
      } });
      for (const event of events) {
        if (event.type !== "conversation.outcome.disputed" && event.type !== "conversation.outcome.superseded") continue;
        const targetRunId = stringField(event.data, "targetRunId");
        const relation = stringField(event.data, "relation");
        if (targetRunId !== undefined && (relation === "correct_prior" || relation === "refine_prior" || relation === "challenge_prior")) {
          outcomeRelations.push({ runId: run.id, targetRunId, relation, state: event.type === "conversation.outcome.superseded" ? "superseded" : "disputed" });
        }
      }
      const outcome = await this.input.outcome(run.id);
      const failure = this.input.failedBoundary(run, outcome, events);
      if (failure !== undefined) failedBoundaries.push(failure);
      const plan = await this.input.plan(run.id);
      if (run.status === "failed" && !resolution && !plan
        && events.some(event => event.type === "conversation.turn.attempt_started")
        && !events.some(event => event.type === "conversation.turn.resolved")) {
        unresolvedRequests.add(run.id);
      }
      if (plan !== undefined) {
        for (const step of plan.steps) {
          const sourceSummary = this.input.sourceSummary(run.id, plan.id, step);
          if (sourceSummary !== undefined) sourceSummaries.push(sourceSummary);
          const stepContext = this.input.stepContext(run.id, plan.id, step);
          if (stepContext !== undefined) completedStepContexts.push(stepContext);
        }
        const cursor: ConversationWorkingSet["planCursors"][number] = {
          runId: run.id, planId: plan.id, input: run.input, goal: plan.goal, status: plan.status, selectedSkillIds: plan.selectedSkillIds,
          steps: plan.steps.filter((step) => step.retiredAt === undefined).map((step) => ({
            id: step.id, kind: step.kind, position: step.position, status: step.status, objective: step.objective,
            dependencies: step.dependencies, skillIds: step.skillIds, requiredCapabilities: step.requiredCapabilities,
            executionBinding: step.executionBinding, ...(step.error === undefined ? {} : { error: truncate(step.error, 600) }),
          })),
        };
        planCursors.push(cursor);
        const unfinishedSteps = activeLeafSteps(plan).filter((step) => step.status !== "completed");
        if (unfinishedSteps.length > 0 || run.status !== "completed") {
          activeGoal = { runId: run.id, planId: plan.id, goal: plan.goal, status: plan.status, unfinished: true,
            ...(outcome?.reasonCode === undefined ? {} : { reasonCode: outcome.reasonCode }) };
          for (const step of unfinishedSteps) {
            for (const skillId of step.skillIds) requiredSkillIds.add(skillId);
            for (const capability of step.requiredCapabilities) recommendedCapabilityIds.add(capability);
          }
        }
      } else if (run.status !== "completed") {
        activeGoal = { runId: run.id, goal: run.input, status: run.status, unfinished: true,
          ...(outcome?.reasonCode === undefined ? {} : { reasonCode: outcome.reasonCode }) };
      }

      const artifacts = await this.input.reusableArtifacts(run, events, plan);
      if (this.input.artifactDirectories) directories.push(...await this.input.artifactDirectories(run));
      reusableArtifacts.push(...artifacts);
      const { entries, complete } = await this.input.publications(run);
      const members = entries.map(({ result, title }) => {
        const { planId, stepId } = result.producer;
        const content = result.payload.content;
        const summary = truncate(content, 1_200);
        return createRuntimeResultCard({
          result, goal: truncate(result.kind === "run" ? plan?.goal ?? title : title, 600), summary,
          summaryTruncated: summary.length < content.replace(/\s+/g, " ").trim().length,
          artifactPaths: artifacts.filter(item => !stepId || item.sourcePlanStepId === stepId).map(item => item.path),
          evidenceRefs: [`run:${run.id}`, ...(planId ? [`plan:${planId}`] : []), ...(stepId ? [`step:${stepId}`] : []),
            ...(result.publication.assessmentRef ? [`assessment:${result.publication.assessmentRef}`] : [])],
        });
      });
      if (complete) versions.set(run.id, resultCatalogVersion(members));
      const hasReply = members.some(card => card.kind === "run");
      resultCards.push(...members.filter(card => selection?.allResultCards || !hasReply || card.kind === "run"));
    }

    const boundedArtifacts = selection?.allArtifacts ? reusableArtifacts : [...reusableArtifacts].sort((a, b) =>
      Number(a.deliveryRole === "final") - Number(b.deliveryRole === "final")).slice(-ARTIFACT_LIMIT);
    const boundedResultCards = selection?.allResultCards ? resultCards : resultCards.slice(-RESULT_LIMIT);
    const boundedSourceSummaries = sourceSummaries.slice(-SOURCE_SUMMARY_LIMIT);
    const boundedStepContexts = completedStepContexts.slice(-STEP_CONTEXT_LIMIT);
    for (const stepContext of boundedStepContexts) {
      for (const skillId of stepContext.skillIds) requiredSkillIds.add(skillId);
      for (const capability of stepContext.requiredCapabilities) recommendedCapabilityIds.add(capability);
    }
    for (const artifact of boundedArtifacts) {
      for (const skillId of artifact.sourceSkillIds ?? []) requiredSkillIds.add(skillId);
      for (const capability of artifact.sourceCapabilities ?? []) recommendedCapabilityIds.add(capability);
    }
    const resumeSuggestion = this.input.resumeSuggestion(activeGoal, planCursors, boundedArtifacts, failedBoundaries);
    return {
      schema: "conversation.workset/v1", conversationId, runCount: allRuns.length,
      priorRuns: recentRuns.map((run) => ({ runId: run.id, input: run.input, status: run.status,
        ...(unresolvedRequests.has(run.id) && { unresolvedRequest: true as const }),
        position: positions.get(run.id), resultCatalogVersion: versions.get(run.id) })),
      ...(activeGoal === undefined ? {} : { activeGoal }), planCursors,
      ...(resolvedIntents.length === 0 ? {} : { resolvedIntents }), resultCards: boundedResultCards,
      ...(userDecisions.length === 0 ? {} : { userDecisions: userDecisions
        .filter(decision => !outcomeRelations.some(relation => relation.targetRunId === decision.runId)).slice(-8) }),
      reusableArtifacts: boundedArtifacts, failedBoundaries,
      directoryCounts: Object.fromEntries(recentRuns.map(run => [run.id, directories.filter(d => d.runId === run.id).length])),
      artifactCounts: Object.fromEntries(recentRuns.map(run => [run.id,
        reusableArtifacts.filter(item => item.runId === run.id && item.deliveryRole === "final").length])),
      ...(directories.length ? { artifactDirectories: selection?.allArtifacts ? directories : directories.slice(-ARTIFACT_LIMIT) } : {}),
      ...(outcomeRelations.length === 0 ? {} : { outcomeRelations }),
      recommendedCapabilities: { skillIds: [...requiredSkillIds], capabilityIds: [...recommendedCapabilityIds] },
      ...(boundedSourceSummaries.length === 0 ? {} : { evidenceLedger: { schema: "conversation.evidenceLedger/v1", sourceSummaries: boundedSourceSummaries } }),
      ...(boundedStepContexts.length === 0 ? {} : { completedStepContexts: boundedStepContexts }),
      ...(resumeSuggestion === undefined ? {} : { resumeSuggestion }),
    };
  }
}

function stringField(value: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const candidate = value[key];
  return typeof candidate === "string" && candidate.trim().length > 0 ? candidate : undefined;
}

function truncate(value: string, maximum: number): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= maximum ? compact : `${compact.slice(0, maximum - 1)}...`;
}
