import type { ModelAdapter, ModelInvocation, PromptLayout } from "./contracts.ts";
import { estimateModelInputTokens } from "./model-input-budget.ts";

export function isHistoryPromptLayout(value: unknown): value is "history-prefix-v1" | "history-prefix-v2" {
  return value === "history-prefix-v1" || value === "history-prefix-v2";
}

export function assertPromptLayout(value: unknown): asserts value is PromptLayout {
  if (value !== "legacy" && value !== "stable-prefix-v1" && !isHistoryPromptLayout(value)) {
    throw new TypeError("Invalid AgentLoop promptLayout");
  }
}

/** Runtime-owned policy shared by all model profiles, including proxy adapters. */
export function withPromptLayout(model: ModelAdapter, layout: PromptLayout | undefined): ModelAdapter {
  if (layout === undefined) return model; // Compatibility for hosts not migrated yet.
  assertPromptLayout(layout);
  const invocation = (input: ModelInvocation): ModelInvocation => ({ ...input, promptLayout: layout });
  return {
    limits: model.limits,
    completedExchangePolicy: model.completedExchangePolicy,
    reasoningHistoryPolicy: model.reasoningHistoryPolicy,
    completeTimeoutMs: model.completeTimeoutMs,
    operationTimeoutMs: model.operationTimeoutMs,
    reasoningVisibility: model.reasoningVisibility,
    estimateInputTokens: (input: ModelInvocation) => estimateModelInputTokens(model, invocation(input)),
    ...(model.requestLogContext === undefined ? {} : { requestLogContext: (input: ModelInvocation, stream: boolean) => model.requestLogContext!(invocation(input), stream) }),
    complete: (input, signal) => model.complete(invocation(input), signal),
    ...(model.streamComplete === undefined ? {} : { streamComplete: (input, sink, signal) => model.streamComplete!(invocation(input), sink, signal) } satisfies Pick<ModelAdapter, "streamComplete">),
  };
}
