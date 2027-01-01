import type { ModelAdapter, ModelInvocation, PromptLayout } from "./contracts.ts";
import { estimateModelInputTokens } from "./context-compression/index.ts";

import { assertPromptLayout } from "./prompt-layout.ts";
export { assertPromptLayout, isHistoryPromptLayout } from "./prompt-layout.ts";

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
    ...(model.previewInput && { previewInput: (input: ModelInvocation, signal?: AbortSignal) => model.previewInput!(invocation(input), signal) }),
    ...(model.requestLogContext === undefined ? {} : { requestLogContext: (input: ModelInvocation, stream: boolean) => model.requestLogContext!(invocation(input), stream) }),
    complete: (input, signal) => model.complete(invocation(input), signal),
    ...(model.streamComplete === undefined ? {} : { streamComplete: (input, sink, signal) => model.streamComplete!(invocation(input), sink, signal) } satisfies Pick<ModelAdapter, "streamComplete">),
  };
}
