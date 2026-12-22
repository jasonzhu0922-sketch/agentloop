import type { ConversationTurnMode, ConversationTurnResolution } from "../planning/contracts.ts";

/** Skipping method selection requires a self-contained answer. Neither
 * conversation delivery nor absence of a new observation settles how to
 * perform a requested analysis, lookup or composite workflow. */
export function isResponseOnly(turn: ConversationTurnResolution | undefined): boolean {
  return turn?.mode === "clarify" || (turn?.mode === "reply" && turn.taskIntent.operation === "answer"
    && turn.evidenceDemand === "none" && !turn.requiredCapabilityReferences?.length);
}

/** Clarification is tool-free; reply and execute retain the same Run authority. */
export function toolNamesForConversationMode(
  mode: ConversationTurnMode | undefined,
  authorizedNames: readonly string[],
): string[] {
  return mode === "clarify" ? [] : [...authorizedNames];
}
