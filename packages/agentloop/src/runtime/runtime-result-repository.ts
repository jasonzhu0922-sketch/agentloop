import { readRunEvents } from "../storage/run-event-store.ts";
import { ascending, runtimePersistence, type RuntimePersistence, type RuntimePersistenceInput } from "../storage/runtime-records.ts";
import { parseRuntimeResult, parseRuntimeResultBinding, parseRuntimeResultJson, parseRuntimeResultRef, type RuntimeResultRecord } from "./runtime-result.ts";
import type { RuntimeDeliveryReceipt } from "./contracts.ts";

interface ReadMethod {
  readonly toolName: string;
  readonly operationToolName: string;
  readonly toolSourceId?: string;
}

interface ActionResultRow {
  readonly id: string;
  readonly metadata_json: string;
}

interface StepResultRow {
  readonly step_id: string;
  readonly evidence_json: string | null;
}

/**
 * Reads Runtime-owned results from their canonical producer records.
 *
 * Tool results live on the closed Runtime Action that committed them. A failed
 * operation is an observation, never an accepted Step or a successful effect;
 * Step results live on the completed Plan step that published them. This keeps
 * one result protocol without creating a second result database beside the
 * existing Action/Plan authorities.
 */
export class RuntimeResultRepository {
  private readonly database: RuntimePersistence;

  private readonly authorizeRead?: (owner: string, runId: string, binding: ReadMethod) => Promise<boolean>;

  constructor(database: RuntimePersistenceInput, authorizeRead?: RuntimeResultRepository["authorizeRead"]) {
    this.authorizeRead = authorizeRead;
    this.database = runtimePersistence(database);
  }

  private recoveryToolFailure(state: string, metadataJson: string): string | undefined {
    if (state !== "succeeded") return "source_action_not_successful";
    const { toolOperationOutcome } = JSON.parse(metadataJson);
    return toolOperationOutcome && toolOperationOutcome.status !== "succeeded" ? "source_operation_not_successful" : undefined;
  }

  /** Enumerate canonical producer records, without granting any leaf a read. */
  async listPlanResults(input: { recoveryInputsOnly?: boolean; runId: string; planId: string; actorUserId?: string; resultId?: string }): Promise<readonly RuntimeResultRecord[]> {
    const plan = (await this.database.records.find("plans", { id: input.planId, run_id: input.runId }))[0];
    const run = (await this.database.records.find("runs", { id: input.runId }))[0];
    if (!plan || !run || (input.actorUserId !== undefined && run.owner_user_id !== input.actorUserId)) return [];
    const actions = (await this.database.records.find("runtime_actions", { run_id: input.runId, plan_id: input.planId }))
      .filter(row => (row.state === "succeeded" || row.state === "failed") && row.result_ref !== null && (input.resultId === undefined || row.result_ref === input.resultId))
      .sort(ascending("created_at", "id"));
    const results: RuntimeResultRecord[] = [];
    for (const action of actions) {
      if (input.recoveryInputsOnly && (action.step_id == null || this.recoveryToolFailure(action.state, action.metadata_json))) continue;
      const result = resultFromMetadata(action.metadata_json);
      if (result?.kind === "tool" && result.ref.resultId === action.result_ref && result.producer.actionId === action.id
        && result.producer.runId === input.runId && result.producer.planId === input.planId && result.producer.stepId === action.step_id) results.push(result);
    }
    if (input.resultId !== undefined && results.length > 0) return results;
    const steps = (await this.database.records.find("plan_steps", { plan_id: input.planId, status: "completed" })).sort(ascending("position"));
    for (const step of steps) {
      const result = resultFromEvidence(step.evidence_json);
      if (input.recoveryInputsOnly && result?.publication.status !== "published") continue;
      if (result?.kind === "step" && (input.resultId === undefined || result.ref.resultId === input.resultId)
        && result.producer.runId === input.runId && result.producer.planId === input.planId
        && result.producer.stepId === step.step_id) results.push(result);
    }
    return results;
  }

  /** Read a completed Run's delivery receipt through its canonical Result refs. */
  async readDeliveryReceiptForRun(runId: string): Promise<RuntimeDeliveryReceipt | undefined> {
    const outcome = (await this.database.records.find("run_outcomes", { run_id: runId, status: "completed" }))[0];
    const runResult = outcome?.result_json === null || outcome?.result_json === undefined
      ? undefined
      : parseRuntimeResultJson(outcome.result_json);
    if (
      runResult?.kind !== "run"
      || runResult.publication.status !== "published"
      || runResult.producer.runId !== runId
    ) return undefined;

    const inputResultIds = new Set(runResult.inputs.map((input) => input.resultId));
    const plans = await this.database.records.find("plans", { run_id: runId });
    const steps = (await Promise.all(plans.map(plan => this.database.records.find("plan_steps", { plan_id: plan.id, status: "completed" })))).flat().sort(ascending("position"));
    let receipt: RuntimeDeliveryReceipt | undefined;
    for (const step of steps) {
      const evidence = parseRecord(step.evidence_json);
      const publishedResult = parseRuntimeResult(evidence?.publishedResult);
      if (
        publishedResult?.kind !== "step"
        || !inputResultIds.has(publishedResult.ref.resultId)
        || publishedResult.producer.runId !== runId
      ) continue;
      const candidate = parseRecord(evidence?.deliveryCandidate);
      const parsedReceipt = parseDeliveryReceipt(candidate?.deliveryReceipt);
      if (parsedReceipt !== undefined) receipt = parsedReceipt;
    }
    return receipt;
  }

  /** On-demand view of the existing ledger. An anchor never broadens Step/Run access. */
  async readHistoryAuthorized(input: {
    readonly resultId: string; readonly runId: string; readonly planId: string; readonly stepId: string;
    readonly actorUserId?: string; readonly conversationId?: string; readonly toolCallId?: string; readonly assistantEventSeq?: number;
  }): Promise<Readonly<Record<string, unknown>> | undefined> {
    const anchor = await this.readAuthorized(input);
    if (anchor?.kind !== "tool" || anchor.producer.runId !== input.runId
      || anchor.producer.planId !== input.planId || anchor.producer.stepId !== input.stepId) return undefined;
    const events = await readRunEvents(this.database, input.runId);
    const entries: Record<string, unknown>[] = [];
    const exchanges: { id: string; seq: number; value: Record<string, unknown>; effect: unknown; modelStep: unknown }[] = [];
    const pending = new Map<string, (typeof exchanges)[number]>();
    let activePlan: unknown;
    let activeStep: unknown;
    // Streaming dispatch can commit a receipt before the final assistant
    // checkpoint. Only buffer it behind the earlier durable call checkpoint;
    // an unmatched receipt must never attach to a later reused call ID.
    const early = new Map<string, { step: unknown; name: unknown; arguments: unknown; argumentsRef: unknown; execution?: Record<string, unknown>; outcome?: Record<string, unknown> }>();
    const scope = () => activePlan === input.planId && activeStep === input.stepId;
    // These fields are written by the admitted Runtime adapter, not extracted
    // from result text. A model name and an executor name are different roles.
    const matchesReceipt = async (name: unknown, data: Record<string, unknown>) => {
      if (name === data.toolName || name === data.invokedToolName) return true;
      // Older receipts may lack the adapter mapping. Only the exact canonical
      // producer can bridge it; neither payload similarity nor aliases can.
      const ref = parseRuntimeResultRef(data.resultRef);
      if (!ref) return false;
      const result = ref.resultId === anchor.ref.resultId ? anchor
        : (await this.listPlanResults({ ...input, resultId: ref.resultId })).find(record => record.kind === "tool");
      return result?.producer.stepId === input.stepId && result.producer.toolCallId === data.toolCallId
        && result.producer.toolName === name && result.publication.status === "committed";
    };
    const applyOutcome = (entry: (typeof exchanges)[number], outcome: Record<string, unknown>) => {
      entry.value.outcome = outcome;
      const known = outcome.invocationStatus === "completed" && (outcome.operationStatus === "succeeded"
        || entry.effect === "read" && outcome.operationStatus === "failed");
      entry.value.gaps = known ? [] : ["A receipt exists but does not establish completed known effects. Consult the Action ledger before retrying."];
    };
    for (const event of events) {
      const data = parseRecord(event.payload_json);
      if (!data) continue;
      if (event.type === "plan.step.started") {
        activePlan = data.planId; activeStep = data.stepId;
        pending.clear(); early.clear();
      }
      if (event.type === "assistant.tool_call.committed" && typeof data.toolCallId === "string") {
        pending.delete(data.toolCallId); early.delete(data.toolCallId);
        if (scope() && typeof data.step === "number") early.set(data.toolCallId, { step: data.step, name: data.name, arguments: data.arguments, argumentsRef: data.argumentsRef });
      }
      if (event.type === "tool.planned" && scope() && typeof data.toolCallId === "string") {
        const execution = { eventSeq: event.seq, toolName: data.toolName, invokedToolName: data.invokedToolName, arguments: data.arguments, argumentsRef: data.argumentsRef };
        const entry = pending.get(data.toolCallId);
        if (entry && (entry.modelStep === undefined || entry.modelStep === data.step)
          && await matchesReceipt((entry.value.assistant as { toolCall: { name: string } }).toolCall.name, data)) entry.value.execution = execution;
        const staged = early.get(data.toolCallId);
        if (staged && staged.step === data.step && await matchesReceipt(staged.name, data)) staged.execution = execution;
      }
      if (["tool.completed", "tool.failed", "tool.rejected"].includes(event.type)
        && activePlan === input.planId && activeStep === input.stepId && typeof data.toolCallId === "string") {
        const outcome = { eventSeq: event.seq, type: event.type, toolCallId: data.toolCallId,
          toolName: data.toolName, invokedToolName: data.invokedToolName, result: data.result, resultRef: data.resultRef, error: data.error, reason: data.reason,
          isError: data.isError, invocationStatus: data.invocationStatus, operationStatus: data.operationStatus, exitCode: data.exitCode };
        const entry = pending.get(data.toolCallId);
        if (entry && entry.value.outcome === undefined
          && (entry.modelStep === undefined || data.step === undefined || entry.modelStep === data.step)
          && await matchesReceipt((entry.value.assistant as { toolCall: { name: string } }).toolCall.name, data)) applyOutcome(entry, outcome);
        const staged = early.get(data.toolCallId);
        if (staged && staged.outcome === undefined && staged.step === data.step && await matchesReceipt(staged.name, data)) staged.outcome = outcome;
      }
      if (event.type !== "assistant.committed" || !Array.isArray(data.toolCalls)) continue;
      const identity = parseRecord(parseRecord(data.executionHistoryBasis)?.identity);
      activePlan = identity?.planId ?? activePlan;
      activeStep = identity?.stepId ?? activeStep;
      if ((identity?.planId ?? activePlan) !== input.planId || (identity?.stepId ?? activeStep) !== input.stepId) {
        pending.clear(); early.clear(); continue;
      }
      if (identity?.runId !== undefined && identity.runId !== input.runId) { pending.clear(); early.clear(); continue; }
      for (const raw of data.toolCalls) {
        const call = parseRecord(raw);
        if (typeof call?.id !== "string" || typeof call.name !== "string") continue;
        entries.push({ toolCallId: call.id, toolName: call.name, assistantEventSeq: event.seq });
        const entry = { id: call.id, seq: event.seq, modelStep: data.step, effect: parseRecord(parseRecord(data.executionHistoryBasis)?.toolEffects)?.[call.name],
          value: { source: { runId: input.runId, planId: input.planId, stepId: input.stepId, assistantEventSeq: event.seq },
          // Deliberately select public statement + call; never expose reasoning or unrelated fields.
          assistant: { content: typeof data.content === "string" ? data.content : "", toolCall: call },
          gaps: ["No committed outcome located; effects may be unknown. Do not replay on this basis."] } as Record<string, unknown> };
        const staged = early.get(call.id);
        if (staged && staged.step === data.step && staged.name === call.name
          && JSON.stringify(staged.arguments) === JSON.stringify(call.arguments)
          && JSON.stringify(staged.argumentsRef) === JSON.stringify(call.argumentsRef)) {
          if (staged.execution) entry.value.execution = staged.execution;
          if (staged.outcome) applyOutcome(entry, staged.outcome);
        }
        early.delete(call.id);
        exchanges.push(entry);
        pending.set(call.id, entry);
      }
    }
    if (input.toolCallId === undefined) return { schema: "agentloop.stepHistory/v1", entries };
    const candidates = exchanges.filter(entry => entry.id === input.toolCallId && (input.assistantEventSeq === undefined || entry.seq === input.assistantEventSeq));
    if (!candidates.length) return undefined;
    if (candidates.length > 1) return { schema: "agentloop.producerExchange/v1", gaps: ["Ambiguous ToolCall id; use assistantEventSeq from the history index."],
      candidates: candidates.map(entry => ({ toolCallId: entry.id, assistantEventSeq: entry.seq })) };
    return { schema: "agentloop.producerExchange/v1", ...candidates[0].value };
  }

  /** Resolve the formal producer exposed by an already successful Result read.
   * A history index grants navigation, not evidence for unexecuted calls. */
  async readSourceForViewAuthorized(input: {
    readonly resultId: string; readonly runId: string; readonly planId: string; readonly stepId: string;
    readonly actorUserId?: string; readonly conversationId?: string; readonly view?: string;
    readonly toolCallId?: string; readonly assistantEventSeq?: number;
  }): Promise<RuntimeResultRecord | undefined> {
    if (input.view === undefined || input.view === "result") return this.readAuthorized(input);
    if (input.view !== "producer_exchange") return undefined;
    const anchor = await this.readAuthorized(input);
    if (!anchor) return undefined;
    const history = await this.readHistoryAuthorized({ ...input, toolCallId: input.toolCallId ?? anchor.producer.toolCallId });
    const outcome = history?.outcome as { toolCallId?: string; resultRef?: unknown } | undefined;
    const ref = parseRuntimeResultRef(outcome?.resultRef);
    if (!outcome?.toolCallId || !ref) return undefined;
    return (await this.listPlanResults({ ...input, resultId: ref.resultId })).find(record =>
      record.producer.stepId === input.stepId && record.producer.toolCallId === outcome.toolCallId);
  }

  async readAuthorized(input: {
    /** A delivery condition needs the successful producing Action in this
     * exact scope. Failure observations and inherited inputs are not proofs. */
    readonly successfulProducer?: { readonly intentId: string; readonly intentRevision: number };
    readonly resultId: string;
    readonly runId: string;
    readonly planId: string;
    readonly stepId: string;
    readonly actorUserId?: string;
    readonly conversationId?: string;
  }): Promise<RuntimeResultRecord | undefined> {
    if (input.actorUserId !== undefined) {
      const owner = (await this.database.records.find("runs", { id: input.runId, owner_user_id: input.actorUserId }))[0];
      if (owner === undefined || input.conversationId !== undefined && input.conversationId !== owner.conversation_id) return undefined;
    }
    const action = (await this.database.records.find("runtime_actions", { result_ref: input.resultId, run_id: input.runId, plan_id: input.planId, step_id: input.stepId }))
      .find(row => row.state === "succeeded" || row.state === "failed");
    if (input.successfulProducer) {
      if (!action || this.recoveryToolFailure(action.state, action.metadata_json)) return;
      const binding = JSON.parse(action.metadata_json).methodBinding;
      if (binding?.intentId !== input.successfulProducer.intentId
        || binding.intentRevision !== input.successfulProducer.intentRevision) return;
    }
    const actionResult = resultFromMetadata(action?.metadata_json);
    if (actionResult?.ref.resultId === input.resultId && actionResult.kind === "tool"
      && actionResult.publication.status === "committed" && actionResult.producer.actionId === action?.id
      && actionResult.producer.runId === input.runId && actionResult.producer.planId === input.planId
      && actionResult.producer.stepId === input.stepId) return actionResult;

    if (input.successfulProducer) return;
    const owningPlan = (await this.database.records.find("plans", { id: input.planId, run_id: input.runId }))[0];
    const currentStep = owningPlan ? (await this.database.records.find("plan_steps", { plan_id: input.planId, step_id: input.stepId }))[0] : undefined;
    if (currentStep === undefined) return undefined;
    const binding = parseRecord(currentStep.execution_binding_json);
    const selected = ["agentloop.stepExecutionBinding/v1", "agentloop.stepExecutionBinding/v2"].includes(String(binding?.schema))
      && Array.isArray(binding?.inputResultRefs) && binding.inputResultRefs.some(ref => parseRuntimeResultRef(ref)?.resultId === input.resultId);
    const planBound = selected && boundResult(owningPlan?.input_bindings_json, input.resultId);
    if (selected && !planBound) {
      // Recovery inputs are not implicitly visible just because a revision
      // copied their opaque ref into a replacement leaf.  A durable handoff
      // proves that this exact leaf was admitted to reuse this exact payload.
      const handoff = await this.readRecoveryHandoffAuthorized(input);
      if (handoff !== undefined) return handoff;
      const result = (await this.listPlanResults(input)).find(result => result.ref.resultId === input.resultId);
      // Same-plan direct inputs retain their historic contract. A Result from
      // another plan/revision branch needs the explicit handoff above. A
      // retired producer is a previous branch even though revisions share the
      // stable Plan id, so it is never covered by the same-plan shortcut.
      const retired = result?.producer.planId === input.planId && result.producer.stepId === undefined ? []
        : result?.producer.planId === input.planId ? await this.database.records.find("plan_step_retirements", { plan_id: input.planId, step_id: result.producer.stepId! }) : [];
      if (result !== undefined && result.producer.planId === input.planId && retired.length === 0) return result;
    }
    const dependencies = parseStringArray(currentStep.dependencies_json);
    if (dependencies.length > 0) {
      const candidates = await this.database.records.find("plan_steps", { plan_id: input.planId, status: "completed" });
      for (const candidate of candidates) {
        if (!dependencies.includes(candidate.step_id) ||
            (await this.database.records.find("plan_step_retirements", { plan_id: input.planId, step_id: candidate.step_id })).length) continue;
        const result = resultFromEvidence(candidate.evidence_json);
        if (
          result?.ref.resultId === input.resultId
          && result.kind === "step" && result.publication.status === "published"
          && result.producer.runId === input.runId
          && result.producer.planId === input.planId
          && result.producer.stepId === candidate.step_id
        ) return result;
      }
    }
    if (!planBound) return undefined;
    const retired = await this.database.records.find("plan_step_retirements", { plan_id: input.planId });
    const archived: StepResultRow[] = [];
    for (const retirement of retired) {
      if (!retirement.action_id || !(await this.database.records.find("runtime_actions", { id: retirement.action_id, run_id: input.runId })).length) continue;
      archived.push(...await this.database.records.find("plan_steps", { plan_id: input.planId, step_id: retirement.step_id, status: "completed" }));
    }
    for (const step of archived) {
      const result = resultFromEvidence(step.evidence_json);
      if (result?.kind === "step" && result.publication.status === "published" && result.publication.assessmentRef !== undefined
        && result.ref.resultId === input.resultId && result.producer.runId === input.runId
        && result.producer.planId === input.planId && result.producer.stepId === step.step_id) return result;
    }
    // A Round can consume an explicitly bound, assessed result from an earlier
    // Round of this very Run, even when the Run is not attached to a conversation.
    // The Round Result is the durable publication boundary, not merely the
    // presence of a completed step in an unrelated or unfinished Plan.
    const rounds = await this.database.records.find("run_rounds", { run_id: input.runId });
    const currentRound = rounds.find(row => row.plan_id === input.planId);
    const previousRounds: Array<{ plan_id: string; result_json: string; step_id: string; evidence_json: string | null }> = [];
    for (const round of rounds) {
      if (!currentRound || round.round_number >= currentRound.round_number || round.status !== "completed" || round.plan_id === null) continue;
      const result = (await this.database.records.find("run_round_results", { run_id: input.runId, round_number: round.round_number, plan_id: round.plan_id }))[0];
      if (!result) continue;
      for (const step of await this.database.records.find("plan_steps", { plan_id: round.plan_id, status: "completed" })) {
        previousRounds.push({ plan_id: round.plan_id, result_json: result.result_json, step_id: step.step_id, evidence_json: step.evidence_json });
      }
    }
    for (const candidate of previousRounds) {
      const round = parseRecord(candidate.result_json);
      const result = resultFromEvidence(candidate.evidence_json);
      if (
        round?.schema !== "agentloop.roundResult/v1" || round.runId !== input.runId || round.planId !== candidate.plan_id
        || !Array.isArray(round.steps)
        || !round.steps.some((entry: unknown) => {
          const item = parseRecord(entry);
          const ref = parseRecord(item?.result);
          return item?.stepId === candidate.step_id && ref?.resultId === input.resultId
            && typeof item.assessmentId === "string" && item.assessmentId === result?.publication.assessmentRef;
        })
        || result?.ref.resultId !== input.resultId || result.kind !== "step"
        || result.publication.status !== "published"
        || result.producer.runId !== input.runId || result.producer.planId !== candidate.plan_id
        || result.producer.stepId !== candidate.step_id
      ) continue;
      return result;
    }
    if (input.actorUserId === undefined || input.conversationId === undefined) return undefined;
    const published = await this.findPublishedConversationResult({ ...input, actorUserId: input.actorUserId, conversationId: input.conversationId });
    if (published) return planBound.payloadSha256 && published.payload.sha256 !== planBound.payloadSha256 ? undefined : published;
    if (!planBound.payloadSha256 || !this.authorizeRead) return;
    const [actionRow] = await this.database.records.find("runtime_actions", { result_ref: input.resultId });
    if (!actionRow || actionRow.run_id === input.runId) return;
    const [entry] = await this.intermediateReads(input.actorUserId, input.conversationId, actionRow.run_id, input.resultId);
    if (!entry || entry.result.payload.sha256 !== planBound.payloadSha256) return;
    if (await this.authorizeRead(input.actorUserId, input.runId, entry.binding)) return entry.result;
  }

  /** A failed leaf can own successful reads. A navigation card grants neither
   * publication nor access. Revalidate the Action and producer on every use. */
  async intermediateReads(actorUserId: string, conversationId: string, runId: string, onlyResultId?: string) {
    const entries: { result: RuntimeResultRecord; title: string; binding: ReadMethod }[] = [];
    const [run] = await this.database.records.find("runs", { id: runId, owner_user_id: actorUserId, conversation_id: conversationId, status: "failed" });
    if (!run || run.parent_run_id !== null) return entries;
    for (const plan of await this.database.records.find("plans", { run_id: runId })) {
      const retired = new Set((await this.database.records.find("plan_step_retirements", { plan_id: plan.id })).map(s => s.step_id));
      const steps = await this.database.records.find("plan_steps", { plan_id: plan.id, status: "failed" });
      for (const step of steps) {
        if (retired.has(step.step_id)) continue;
        for (const action of await this.database.records.find("runtime_actions", { run_id: runId, plan_id: plan.id,
          step_id: step.step_id, state: "succeeded", ...(onlyResultId && { result_ref: onlyResultId }) })) {
          const metadata = parseRecord(action.metadata_json);
          const method = parseRecord(metadata?.methodBinding);
          const result = resultFromMetadata(action.metadata_json);
          if (!result || result.kind !== "tool" || result.publication.status !== "committed" || result.inputs.length
            || result.ref.resultId !== action.result_ref || result.producer.actionId !== action.id
            || result.producer.runId !== runId || result.producer.planId !== plan.id || result.producer.stepId !== step.step_id
            || !result.producer.toolCallId || result.producer.toolCallId !== metadata?.toolCallId
            || parseRecord(metadata?.toolOperationOutcome)?.status !== "succeeded"
            || method?.schema !== "agentloop.actionMethodBinding/v1" || method.effect !== "read"
            || !result.producer.toolName || method.toolName !== result.producer.toolName || method.toolName !== metadata.toolName
            || typeof method.operationToolName !== "string" || typeof method.toolSourceId !== "string"
            || !method.toolSourceId.trim() || method.operationToolName !== method.toolName) continue;
          entries.push({ result, title: step.objective, binding: { toolName: method.toolName,
            operationToolName: method.operationToolName, toolSourceId: method.toolSourceId } });
        }
      }
    }
    return entries;
  }

  /** Initial intent has a real consumer Run but no fabricated Plan/Step. Only
   * published same-owner, same-conversation work products are inspectable. */
  /** Metadata-only invocation lineage of an input readable in the current
   * scope. Following immutable inputs never grants a tool or exposes its body. */
  async readInvocationProvenanceAuthorized(input: {
    readonly resultId: string; readonly expectedSha256: string; readonly runId: string;
    readonly planId: string; readonly stepId: string; readonly actorUserId?: string; readonly conversationId?: string;
    readonly toolNames: readonly string[];
  }): Promise<readonly { readonly ref: RuntimeResultRecord["ref"]; readonly producer: RuntimeResultRecord["producer"]; readonly payloadSha256: string }[]> {
    const root = await this.readAuthorized(input);
    if (!root || root.payload.sha256 !== input.expectedSha256) return [];
    const selected = new Set(input.toolNames), visited = new Set<string>();
    const provenance: { ref: RuntimeResultRecord["ref"]; producer: RuntimeResultRecord["producer"]; payloadSha256: string }[] = [];
    const visit = async (record: RuntimeResultRecord): Promise<void> => {
      if (visited.has(record.ref.resultId)) return;
      visited.add(record.ref.resultId);
      if (record.kind === "tool") {
        if (record.producer.toolName && selected.has(record.producer.toolName))
          provenance.push({ ref: record.ref, producer: record.producer, payloadSha256: record.payload.sha256 });
        return;
      }
      for (const ref of record.inputs) {
        const child = await this.findRunResult(record.producer.runId, ref.resultId)
          ?? (input.actorUserId && input.conversationId ? await this.readConversationPublishedResult({
            actorUserId: input.actorUserId, conversationId: input.conversationId, runId: input.runId, resultId: ref.resultId,
          }) : undefined);
        if (child?.ref.resultId === ref.resultId) await visit(child);
      }
    };
    await visit(root);
    return provenance;
  }

  async readConversationPublishedResult(input: {
    readonly actorUserId: string; readonly conversationId: string; readonly runId: string; readonly resultId: string; readonly producerRunId?: string;
  }): Promise<RuntimeResultRecord | undefined> {
    const conversation = (await this.database.records.find("conversations", { id: input.conversationId, owner_user_id: input.actorUserId }))[0];
    const consumer = (await this.database.records.find("runs", { id: input.runId, owner_user_id: input.actorUserId, conversation_id: input.conversationId }))[0];
    if (!conversation || !consumer) return undefined;
    const result = await this.findPublishedConversationResult(input);
    if (!result || result.ref.resultId !== input.resultId || result.publication.status !== "published"
      || !["run", "step"].includes(result.kind) || result.producer.runId === input.runId) return undefined;
    const producer = (await this.database.records.find("runs", { id: result.producer.runId, owner_user_id: input.actorUserId, conversation_id: input.conversationId }))[0];
    return producer ? result : undefined;
  }

  /** Enumerate only publications whose owning record and producer agree.
   * All rounds participate. Missing legacy payloads never certify an empty catalog. */
  async publishedResults(actorUserId: string, conversationId: string, runId: string, onlyResultId?: string) {
    const run = (await this.database.records.find("runs", { id: runId, owner_user_id: actorUserId, conversation_id: conversationId }))[0];
    const entries: { result: RuntimeResultRecord; title: string }[] = [];
    if (!run || run.parent_run_id !== null) return { entries, complete: false };
    const outcome = (await this.database.records.find("run_outcomes", { run_id: runId, status: "completed" }))[0];
    const final = outcome?.result_json ? parseRuntimeResultJson(outcome.result_json) : undefined;
    let complete = run.status !== "running";
    if (final?.kind === "run" && final.publication.status === "published" && final.producer.runId === runId
        && final.ref.resultId === outcome?.result_ref) entries.push({ result: final, title: run.input.slice(0, 1200) });
    else if (outcome || run.status === "completed") complete = false;
    if (onlyResultId && entries[0]?.result.ref.resultId === onlyResultId) return { entries, complete: false };
    for (const plan of await this.database.records.find("plans", { run_id: runId })) {
      for (const step of await this.database.records.find("plan_steps", { plan_id: plan.id, status: "completed" })) {
        const result = resultFromEvidence(step.evidence_json);
        if (result?.kind === "step" && result.publication.status === "published" && result.producer.runId === runId
            && result.producer.planId === plan.id && result.producer.stepId === step.step_id)
          entries.push({ result, title: step.objective.slice(0, 600) });
        else complete = false;
      }
    }
    return { entries, complete: complete && !onlyResultId };
  }

  private async findPublishedConversationResult(input: {
    readonly actorUserId: string; readonly conversationId: string; readonly runId: string; readonly resultId: string; readonly producerRunId?: string;
  }): Promise<RuntimeResultRecord | undefined> {
    const { actorUserId, conversationId, resultId } = input;
    const outcome = (await this.database.records.find("run_outcomes", { result_ref: resultId, status: "completed" }))[0];
    const producer = input.producerRunId ?? outcome?.run_id;
    const runs = producer ? [{ id: producer }] : await this.database.records.find("runs", {
      owner_user_id: actorUserId, conversation_id: conversationId,
    });
    for (const run of runs) {
      if (run.id === input.runId) continue;
      const { entries } = await this.publishedResults(actorUserId, conversationId, run.id, resultId);
      const match = entries.find(entry => entry.result.ref.resultId === resultId);
      if (match) return match.result;
    }
    return undefined;
  }

  /** Validate a recovery reuse before its replacement branch is admitted.
   * This deliberately returns a diagnostic instead of accepting a summary or
   * an inferred tool call: a handoff can only name a canonical Runtime Result.
   */
  async validateRecoveryHandoff(input: {
    readonly runId: string; readonly ownerUserId: string; readonly resultId: string;
  }): Promise<{ readonly result?: RuntimeResultRecord; readonly reason?: string }> {
    const run = (await this.database.records.find("runs", { id: input.runId }))[0];
    if (!run || run.owner_user_id !== input.ownerUserId) return { reason: "owner_mismatch" };
    const result = await this.findRunResult(input.runId, input.resultId);
    if (!result) return { reason: "result_not_found_in_run" };
    if (result.producer.runId !== input.runId || !result.producer.planId || !result.producer.stepId) return { reason: "result_scope_invalid" };
    const sourcePlan = (await this.database.records.find("plans", { id: result.producer.planId, run_id: input.runId }))[0];
    if (!sourcePlan) return { reason: "source_plan_not_in_run" };
    if (result.kind === "tool") {
      const action = result.producer.actionId === undefined ? undefined
        : (await this.database.records.find("runtime_actions", { id: result.producer.actionId, run_id: input.runId }))[0];
      if (!action || action.plan_id !== result.producer.planId || action.step_id !== result.producer.stepId
        || action.result_ref !== result.ref.resultId) return { reason: "source_action_not_successful" };
      const reason = this.recoveryToolFailure(action.state, action.metadata_json);
      if (reason) return { reason };
    } else if (result.kind === "step") {
      const step = (await this.database.records.find("plan_steps", { plan_id: result.producer.planId, step_id: result.producer.stepId, status: "completed" }))[0];
      if (!step || result.publication.status !== "published") return { reason: "source_step_not_published" };
    } else return { reason: "result_kind_not_reusable" };
    return { result };
  }

  /** Persist branch-local reuse authority after the replacement leaf exists.
   * It preserves the source Result identity and payload; nothing is replayed
   * or materialized as a new business observation. */
  async authorizeRecoveryHandoffs(input: {
    readonly runId: string; readonly planId: string; readonly planVersion: number; readonly ownerUserId: string;
    readonly recoveryActionId: string;
    readonly bindings: readonly { readonly stepId: string; readonly resultId: string }[];
  }): Promise<readonly { readonly stepId: string; readonly resultId: string; readonly payloadSha256: string;
    readonly sourcePlanId: string; readonly sourceStepId: string; readonly sourceActionId?: string }[]> {
    const authorized: { stepId: string; resultId: string; payloadSha256: string;
      sourcePlanId: string; sourceStepId: string; sourceActionId?: string }[] = [];
    for (const binding of input.bindings) {
      const step = (await this.database.records.find("plan_steps", { plan_id: input.planId, step_id: binding.stepId }))[0];
      const declared = parseRecord(step?.execution_binding_json)?.inputResultRefs;
      if (!step || !Array.isArray(declared) || !declared.some(ref => parseRuntimeResultRef(ref)?.resultId === binding.resultId)) {
        throw new Error(`Recovery handoff target ${binding.stepId}/${binding.resultId} is not an admitted input binding`);
      }
      const checked = await this.validateRecoveryHandoff({ runId: input.runId, ownerUserId: input.ownerUserId, resultId: binding.resultId });
      if (!checked.result) throw new Error(`Recovery Result ${binding.resultId} cannot be inherited: ${checked.reason}`);
      const result = checked.result;
      await this.database.records.insert("recovery_result_handoffs", {
        run_id: input.runId, plan_id: input.planId, plan_version: input.planVersion, step_id: binding.stepId,
        result_ref: result.ref.resultId, source_plan_id: result.producer.planId!, source_step_id: result.producer.stepId!,
        source_action_id: result.producer.actionId ?? null, owner_user_id: input.ownerUserId, payload_sha256: result.payload.sha256,
        recovery_action_id: input.recoveryActionId, created_at: Date.now(),
      }, "ignore");
      authorized.push({ stepId: binding.stepId, resultId: result.ref.resultId, payloadSha256: result.payload.sha256,
        sourcePlanId: result.producer.planId!, sourceStepId: result.producer.stepId!,
        ...(result.producer.actionId === undefined ? {} : { sourceActionId: result.producer.actionId }) });
    }
    return authorized;
  }

  async assertRecoveryInputsAuthorized(input: { readonly runId: string; readonly planId: string; readonly actorUserId: string; readonly stepIds: readonly string[] }): Promise<void> {
    const plan = (await this.database.records.find("plans", { id: input.planId, run_id: input.runId }))[0];
    if (!plan) throw new Error("Recovery authorization has no current Plan");
    const owner = (await this.database.records.find("runs", { id: input.runId, owner_user_id: input.actorUserId }))[0];
    for (const stepId of input.stepIds) {
      const step = (await this.database.records.find("plan_steps", { plan_id: input.planId, step_id: stepId }))[0];
      const refs = parseRecord(step?.execution_binding_json)?.inputResultRefs;
      if (!step || !Array.isArray(refs)) continue;
      for (const ref of refs) {
        const parsed = parseRuntimeResultRef(ref);
        if (!parsed || !(await this.readAuthorized({ runId: input.runId, planId: input.planId, stepId, actorUserId: input.actorUserId, conversationId: owner?.conversation_id ?? undefined, resultId: parsed.resultId }))) {
          throw new Error(`Recovery leaf ${stepId} has unreadable Runtime Result ${parsed?.resultId ?? "invalid"}`);
        }
      }
    }
  }

  private async readRecoveryHandoffAuthorized(input: {
    readonly resultId: string; readonly runId: string; readonly planId: string; readonly stepId: string; readonly actorUserId?: string;
  }): Promise<RuntimeResultRecord | undefined> {
    const handoff = (await this.database.records.find("recovery_result_handoffs", {
      run_id: input.runId, plan_id: input.planId, step_id: input.stepId, result_ref: input.resultId,
    }))[0];
    if (!handoff || (input.actorUserId !== undefined && handoff.owner_user_id !== input.actorUserId)) return undefined;
    const checked = await this.validateRecoveryHandoff({ runId: input.runId, ownerUserId: handoff.owner_user_id, resultId: input.resultId });
    if (!checked.result || checked.result.producer.planId !== handoff.source_plan_id || checked.result.producer.stepId !== handoff.source_step_id
      || checked.result.producer.actionId !== (handoff.source_action_id ?? undefined) || checked.result.payload.sha256 !== handoff.payload_sha256) return undefined;
    return checked.result;
  }

  private async findRunResult(runId: string, resultId: string): Promise<RuntimeResultRecord | undefined> {
    const plans = await this.database.records.find("plans", { run_id: runId });
    for (const plan of plans) {
      const found = (await this.listPlanResults({ runId, planId: plan.id, resultId })).find(result => result.ref.resultId === resultId);
      if (found) return found;
    }
    return undefined;
  }
}

function resultFromMetadata(value: string | undefined): RuntimeResultRecord | undefined {
  if (value === undefined) return undefined;
  const metadata = parseRecord(value);
  return parseRuntimeResult(metadata?.runtimeResult);
}

function resultFromEvidence(value: string | null): RuntimeResultRecord | undefined {
  if (value === null) return undefined;
  const evidence = parseRecord(value);
  return parseRuntimeResult(evidence?.publishedResult);
}

function parseRecord(value: unknown): Record<string, unknown> | undefined {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) as unknown : value;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function parseDeliveryReceipt(value: unknown): RuntimeDeliveryReceipt | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const artifact = record.artifact;
  if (
    record.schema !== "agentloop.runtimeDeliveryReceipt/v1"
    || (record.verdict !== "accepted" && record.verdict !== "caveated")
    || !Array.isArray(record.caveats)
    || !record.caveats.every((item) => typeof item === "string")
    || typeof record.sourceToolCallId !== "string"
    || artifact === null
    || typeof artifact !== "object"
    || Array.isArray(artifact)
  ) return undefined;
  const artifactRecord = artifact as Record<string, unknown>;
  if (
    typeof artifactRecord.path !== "string"
    || artifactRecord.path.trim().length === 0
    || (artifactRecord.bytes !== undefined && !(typeof artifactRecord.bytes === "number" && Number.isFinite(artifactRecord.bytes)))
    || (artifactRecord.sha256 !== undefined && typeof artifactRecord.sha256 !== "string")
    || (artifactRecord.kind !== undefined && typeof artifactRecord.kind !== "string")
  ) return undefined;
  return record as unknown as RuntimeDeliveryReceipt;
}

function parseStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch {
    return [];
  }
}

function boundResult(value: string | undefined, resultId: string) {
  const parsed = value && parseJson(value);
  return Array.isArray(parsed) ? parsed.map(parseRuntimeResultBinding)
    .find(binding => binding && binding.relation !== "dependency" && binding.result.resultId === resultId) : undefined;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}
