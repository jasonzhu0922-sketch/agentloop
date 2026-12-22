import assert from "node:assert/strict";
import { decideConversationWork } from "../../src/runtime/conversation-resolution.ts";
import type { ConversationIntentExternalContext } from "../../src/runtime/resolver-binding.ts";
import type { ModelInvocation, ModelMessage } from "../../src/runtime/contracts.ts";
import { OPEN_WORK_POLICY } from "../../src/runtime/work-policy.ts";
import { testDecisions } from "./in-memory-decisions.ts";

export function catalogContext(): { -readonly [K in keyof ConversationIntentExternalContext]: ConversationIntentExternalContext[K] } {
  const description = "Preserve source identity, exact values, scope and coverage for the selected synthetic records. ".repeat(8);
  return {
    runId: "catalog-run", openingPolicy: OPEN_WORK_POLICY, submissionRunIds: {}, sources: [], visibleDirectories: [],
    availableTools: [{ name: "internal_archive_lookup", description: "Read the synthetic archive.", effect: "read",
      capabilities: [{ id: "archive.lookup", category: "read", description }],
      source: { id: "archive", displayName: "Synthetic archive", transport: "mcp" } },
      { name: "skill_runner", description: "Run the selected Skill action.", effect: "read",
        capabilities: [{ id: "skill_local_script_execution", category: "execution", description: "Run a bound Skill action." }] }],
    availableSkills: [0, 1].map(i => ({ id: `fixture:skill-${i}`, name: `fixture-${i}`, description,
      version: 1, contentHash: "package-v1", sourceKind: "inline", updatedAt: 1, ownerUserId: "fixture",
      instructions: "PRIVATE_SKILL_BODY", executionEntrypoints: [{ schemaVersion: "agentloop.skillExecutors/v3", id: "prepare", description: "Prepare synthetic evidence", command: "node", script: "fixture.mjs", actions: [{ id: "summarize", description,
        effect: "read", replayPolicy: "safe", args: [], result: "json", inputs: [{ name: "topic", description: "Topic", required: true, schema: { type: "string" }, serialization: "text" }], producesEvidenceKinds: ["source_summary"], sourceKinds: ["web"] }] }] })),
    runtimeClock: { schema: "agentloop.runtimeClock/v1", source: "runtime", anchorDateTimeIso: "2026-12-22T01:00:00.000Z",
      timeZone: "UTC", timeZoneSource: "runtime_host", localDate: "2026-12-22" },
    runtimeCapabilitySnapshots: [{ schema: "agentloop.runtimeCapabilitySnapshot/v1", scope: "run_authorized", capturedAt: 1,
      sources: [{ label: "Synthetic archive", transport: "mcp", state: "selected_for_run", capabilities: [], operations: [] }] }],
  };
}

/** Capture the real producer at its model boundary, before any decision/action. */
export async function captureCatalogRequest(context = catalogContext(), userText = "一周有几天？", history: readonly ModelMessage[] = [], resolverKnowledge?: { source: string; content: string }) {
  let request: ModelInvocation | undefined, facts: Readonly<Record<string, unknown>> | undefined;
  const captured = new Error("captured model boundary");
  await assert.rejects(decideConversationWork({ ...testDecisions, resolverKnowledge, resolver: { ...testDecisions.resolver,
    prepare(view) { facts = view.facts; return testDecisions.resolver.prepare(view); },
  } }, { completeWithRequestTelemetry: async invocation => { request = invocation; throw captured; } },
  async () => undefined, userText, history, context), error => error === captured);
  assert.ok(request); assert.ok(facts);
  return { request, facts };
}
