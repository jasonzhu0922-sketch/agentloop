import { dateRangeFields } from "../shared/human-loop-input.ts";
import type { CanonicalRunState } from "./canonical-run-state.ts";
import type { HumanLoopRequirement } from "./human-loop.ts";
import type { RuntimeResultRecord } from "./runtime-result.ts";
import { compileResolverTemporalScope, resolveTemporalScope } from "./runtime-clock.ts";
import { classifyToolOperationOutcome } from "./tool-operation-outcome.ts";
import { AppError } from "../shared/errors.ts";

export function outstandingPeriod(state: CanonicalRunState) {
  const turn = state.intent.turnResolution;
  return turn?.pendingTemporalRequirements?.[0]?.expression ??
    turn?.decisionObligations?.find(item => item.kind === "temporal_scope" && item.status === "pending")?.sourceQuote;
}

// Only an explicit calendar producer can supply business boundaries. A successful
// observation or its coverage dates say nothing about the user's intended period.
export function calendarDefinition(state: CanonicalRunState, record: RuntimeResultRecord) {
  const expression = state.intent.turnResolution?.pendingTemporalRequirements?.[0]?.expression;
  if (!expression || !state.intent.runtimeClock || record.kind !== "tool" || record.payload.contentFormat !== "json"
    || record.temporalContext?.canonicalStateId !== state.stateId
    || record.temporalContext.pendingTemporalRequirements[0]?.expression !== expression) return;
  try {
    const result = JSON.parse(record.payload.content);
    if (result?.definition?.expression !== expression || classifyToolOperationOutcome(result).status !== "succeeded") return;
    const { startInclusive, endExclusive, timeZone } = result.definition;
    if (typeof startInclusive !== "string" || typeof endExclusive !== "string") return;
    const scope = { expression, basis: "user_explicit", startInclusive, endExclusive, ...(timeZone !== undefined && { timeZone }) };
    resolveTemporalScope(scope, state.intent.runtimeClock, [expression]);
    return scope;
  } catch { return undefined; }
}

export function requestPeriod(state: CanonicalRunState): never {
  const expression = outstandingPeriod(state);
  const requirement: HumanLoopRequirement = {
    kind: "input", title: "请确认时间范围",
    prompt: `请确定“${expression}”的起止日期（${state.intent.runtimeClock!.timeZone}）。首尾两天均包含在内，单日请填写相同日期。`,
    rationale: "现有依据无法确定该期间，确认后将继续当前任务。", evidenceRefs: [],
    responseSchema: { type: "form", fields: dateRangeFields }, resume: { mode: "continue_step" },
  };
  throw new AppError("HUMAN_LOOP_REQUIRED", "User confirmation of the time range is required", 409,
    { requirement, temporalRevision: state.revision });
}

export function confirmedPeriod(state: CanonicalRunState, revision: number, answers: Record<string, unknown>) {
  const expression = outstandingPeriod(state), clock = state.intent.runtimeClock;
  if (state.revision !== revision || !expression || !clock)
    throw new AppError("CONFLICT", "The time decision has changed since this request", 409);
  try {
    const day = (period: unknown) => {
      if (typeof period !== "string") throw new RangeError();
      return compileResolverTemporalScope({ expression, period }, clock);
    };
    const startInclusive = day(answers.startDate).startInclusive;
    const endExclusive = day(answers.endDate).endExclusive;
    if (Date.parse(startInclusive) >= Date.parse(endExclusive)) throw new RangeError();
    return { expression, basis: "user_explicit", startInclusive, endExclusive };
  } catch {
    throw new AppError("BAD_REQUEST", "请填写有效日期，结束日期不能早于开始日期。", 400);
  }
}
