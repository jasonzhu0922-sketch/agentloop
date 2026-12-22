import type { PromptLayout } from "./contracts.ts";

export function isHistoryPromptLayout(value: unknown): value is "history-prefix-v1" | "history-prefix-v2" {
  return value === "history-prefix-v1" || value === "history-prefix-v2";
}

export function assertPromptLayout(value: unknown): asserts value is PromptLayout {
  if (value !== "legacy" && value !== "stable-prefix-v1" && !isHistoryPromptLayout(value)) {
    throw new TypeError("Invalid AgentLoop promptLayout");
  }
}

