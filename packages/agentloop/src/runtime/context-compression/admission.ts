import { AppError } from "../../shared/errors.ts";
import type { ModelAdapter, ModelInvocation, RuntimeEventSink } from "../contracts.ts";
import { estimateWireTokens } from "../model-provider-policy.ts";
import { encodeOpenAICompatiblePrompt } from "../prompt-protocol.ts";

type Limits = ModelAdapter["limits"];

export const defaultInputSafetyMarginTokens = (contextWindowTokens: number) => Math.min(4_096, Math.floor(contextWindowTokens * 0.1));

/** Reuse execution's safety margin and reserve the bounded output, without imposing execution history
 * projection/compaction on a planner or assessor. Cache reads remain input. */
export function inputBudget(limits: Limits, invocation: ModelInvocation) {
  const outputReserveTokens = Math.min(invocation.maxOutputTokens ?? limits.maxOutputTokens, limits.maxOutputTokens);
  if (!Number.isSafeInteger(outputReserveTokens) || outputReserveTokens < 1) throw new TypeError("Invalid model output-token reserve");
  const safetyMarginTokens = defaultInputSafetyMarginTokens(limits.contextWindowTokens);
  return { contextWindowTokens: limits.contextWindowTokens, outputReserveTokens, safetyMarginTokens,
    usableInputTokens: limits.contextWindowTokens - outputReserveTokens - safetyMarginTokens };
}

export function assertInputTokens(estimatedInputTokens: number, limits: Limits, invocation: ModelInvocation, stage: string) {
  if (!Number.isSafeInteger(estimatedInputTokens) || estimatedInputTokens < 1) throw new TypeError("Invalid model input-token estimate");
  const diagnostics = { schema: "agentloop.modelInputBudget/v1", phase: invocation.phase, stage,
    estimatedInputTokens, ...inputBudget(limits, invocation), accounting: "full_input_including_cache_reads;estimate_not_provider_usage" };
  if (estimatedInputTokens > diagnostics.usableInputTokens) {
    throw new AppError("MODEL_ERROR", "Model input exceeds the context budget; exact evidence was preserved and the request was not sent", 413,
      { ...diagnostics, inputBudgetExceeded: true, limitKind: "input", excessTokens: estimatedInputTokens - diagnostics.usableInputTokens });
  }
  return diagnostics;
}

/** Count the final provider-native input after SDK/transport conversion. */
export function estimateProviderInputTokens(wire: Record<string, any>, protocol: "chat-completions" | "responses"): number {
  const items = protocol === "responses" ? wire.input ?? [] : wire.messages ?? [];
  const input = protocol === "responses" ? { instructions: wire.instructions ?? "", input: items, tools: wire.tools ?? [] }
    : { messages: items, tools: wire.tools ?? [] };
  return estimateWireTokens(JSON.stringify(input)) + (Array.isArray(items) ? items.length : 1) * 4 + (wire.tools?.length ?? 0) * 4;
}

export function estimateModelInputTokens(model: Pick<ModelAdapter, "estimateInputTokens">, invocation: ModelInvocation): number {
  const estimate = model.estimateInputTokens?.(invocation);
  if (estimate !== undefined) return estimate;
  const encoded = encodeOpenAICompatiblePrompt(invocation, "system", invocation.promptLayout ?? "legacy");
  return estimateProviderInputTokens({ messages: encoded.messages, tools: invocation.tools }, "chat-completions");
}

/** Custom/old adapters still receive complete content. Prefer their own
 * estimator (including Runtime layout/clock/proxy wrappers) when available. */
export async function admitModelInput(model: ModelAdapter, invocation: ModelInvocation, emit?: RuntimeEventSink): Promise<void> {
  const estimate = model.estimateInputTokens?.(invocation);
  const tokens = estimate ?? estimateModelInputTokens({}, invocation);
  try {
    const diagnostics = assertInputTokens(tokens, model.limits, invocation, "phase_admission");
    await emit?.({ type: "model.input_budget.checked", data: { ...diagnostics, estimator: estimate === undefined ? "generic_prompt" : "adapter" } });
  } catch (error) {
    if (error instanceof AppError && error.details?.inputBudgetExceeded) await emit?.({ type: "model.input_budget.rejected", data: error.details });
    throw error;
  }
}
