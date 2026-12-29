import type { AgentLoopMemoryPlugin } from "./memory-plugin.ts";
import type { RuntimePromptAugmentation } from "./contracts.ts";

/** A derived view of this target's read receipt, never a second memory store. */
export interface MemoryReadState {
  readonly status: "available" | "partial" | "unavailable" | "unknown" | "disabled";
  readonly eligibleCount?: number;
  readonly projectedCount?: number;
}
type Diagnostic = Parameters<NonNullable<Parameters<AgentLoopMemoryPlugin["recall"]>[0]["onDiagnostic"]>>[0];

export function memoryReadStateFromDiagnostic(diagnostic: Diagnostic): MemoryReadState {
  const eligibleCount = diagnostic.eligibleRevisionIds.length;
  const projectedCount = diagnostic.projectedRevisionIds.length;
  return {
    status: diagnostic.semanticStatus === "unavailable" || diagnostic.semanticStatus === "invalid_output"
      || diagnostic.budgetExcludedRevisionIds.length > 0 || projectedCount < eligibleCount ? "partial" : "available",
    eligibleCount, projectedCount,
  };
}

export const MEMORY_READ_POLICY = [
  "memoryReadState describes only the current authorized target's retrieval, never the entire memory store.",
  "Use supplied saved preferences and facts only when their applicability holds; current user corrections take precedence.",
  "Unavailable, partial, unknown or disabled reads, and an empty projection, do not prove that the user never saved a memory.",
  "When asked what is remembered, report the supplied saved records and any material read limitation. Do not replace missing coverage with a claim of no saved memories or require the user to repeat them as an internal repair.",
].join(" ");

export function memoryReadStateAugmentation(state: MemoryReadState): RuntimePromptAugmentation {
  return {
    schema: "agentloop.promptAugmentation/v1",
    id: "memory:read-state",
    source: "local_memory",
    content: ["<memory_read_state>", JSON.stringify(state), MEMORY_READ_POLICY, "</memory_read_state>"].join("\n"),
  };
}
