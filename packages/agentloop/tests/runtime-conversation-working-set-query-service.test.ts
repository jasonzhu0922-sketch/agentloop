import { hasCompleteResultCatalog, resultCatalogVersion } from "../src/runtime/conversation-goals.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { RuntimeConversationWorkingSetQueryService } from "../src/runtime/runtime-conversation-working-set-query-service.ts";
import type { RuntimeHumanLoopAnswer } from "../src/runtime/user-authority.ts";

test("historical choices carry question and provenance, exclude free text and withdrawn outcomes, and require new confirmation", async () => {
  const answer = (id: string): RuntimeHumanLoopAnswer => ({ responseId: id, requestId: id, requestRevision: 1, createdAt: 1, eventSeq: 5,
    question: { kind: "selection", title: "Source", prompt: "Choose the source for this task", responseType: "select" }, value: ["group"], selectedOptions: [{ id: "group", label: "Group data", identityRefs: ["source:group"] }] });
  const workset = await new RuntimeConversationWorkingSetQueryService({
    runs: async () => ["first", "second"].map(id => ({ id, ownerUserId: "alice", conversationId: "chat", status: "completed", input: `Query ${id}`, createdAt: 1 })),
    events: async id => id === "second" ? [{ seq: 10, type: "conversation.outcome.disputed", data: { targetRunId: "first", relation: "challenge_prior" }, createdAt: 1 }] : [],
    answers: async id => [answer(id), { ...answer("free-text"), selectedOptions: undefined, value: { secret: "do not copy" } }],
    outcome: async () => undefined, publications: async () => ({ entries: [], complete: true }), plan: async () => undefined, reusableArtifacts: async () => [], turnResolution: () => undefined,
    failedBoundary: () => undefined, sourceSummary: () => undefined, stepContext: () => undefined, resumeSuggestion: () => undefined,
  }).build("chat");
  assert.deepEqual(workset!.userDecisions, [{ runId: "second", requestId: "second", eventSeq: 5, priorGoal: "Query second", question: "Choose the source for this task", requiresConfirmation: true,
    selectedOptions: [{ id: "group", label: "Group data", identityRefs: ["source:group"] }] }]);
  assert.doesNotMatch(JSON.stringify(workset), /do not copy|free-text|decisionLedger/);
});

test("conversation Working Set is bounded to durable recent Runs and preserves reusable artifact capability evidence", async () => {
  const runs = Array.from({ length: 9 }, (_, index) => ({
    id: `run-${index}`,
    status: "completed" as const,
    input: `prior objective ${index}`,
    ownerUserId: "user",
    conversationId: "conversation",
    createdAt: index,
  }));
  const queries = new RuntimeConversationWorkingSetQueryService({
    runs: async () => runs,
    events: async () => [],
    outcome: async () => undefined,
    publications: async () => ({ entries: [], complete: true }), plan: async () => undefined,
    reusableArtifacts: async (run) => run.id === "run-8" ? [{
      runId: run.id, path: "reports/final.md", name: "final.md", bytes: 12,
      mimeType: "text/markdown", sourceTool: "computer_write_file", reusable: true,
      sourceSkillIds: ["skill-report"], sourceCapabilities: ["workspace_artifact_write"],
    }] : [],
    turnResolution: () => undefined,
    failedBoundary: () => undefined,
    sourceSummary: () => undefined,
    stepContext: () => undefined,
    resumeSuggestion: () => undefined,
  });

  const workset = await queries.build("conversation");
  assert.equal(workset?.runCount, 9);
  assert.deepEqual(workset?.priorRuns, runs.slice(1).map((run, i) => ({ runId: run.id, input: run.input, status: run.status,
    position: i + 2, resultCatalogVersion: resultCatalogVersion([]) })));
  assert.deepEqual(workset?.reusableArtifacts.map((artifact) => artifact.runId), ["run-8"]);
  assert.deepEqual(workset?.recommendedCapabilities.skillIds, ["skill-report"]);
  assert.deepEqual(workset?.recommendedCapabilities.capabilityIds, ["workspace_artifact_write"]);
});

test('selected history catalogs include published Step and Run Results without changing the default recent view', async () => {
  const { createRuntimeResult } = await import('../src/runtime/runtime-result.ts');
  const step = createRuntimeResult({ kind: 'step', producer: { runId: 'old', planId: 'plan', stepId: 'source' }, value: 'detail missing from final', publication: { status: 'published' } });
  const final = createRuntimeResult({ kind: 'run', producer: { runId: 'old' }, value: 'final summary', publication: { status: 'published' } });
  const plan: any = { id: 'plan', goal: 'Old source', status: 'completed', selectedSkillIds: [], steps: [{ id: 'source', kind: 'leaf', status: 'completed', objective: 'Source detail', dependencies: [], skillIds: [], requiredCapabilities: [], executionBinding: {}, evidence: { publishedResult: step } }] };
  const query = new RuntimeConversationWorkingSetQueryService({
    runs: async () => Array.from({ length: 10 }, (_, i) => ({ id: i === 0 ? 'old' : `run-${i}`, ownerUserId: 'owner', conversationId: 'chat', input: 'Old source', status: 'completed' as const, createdAt: i })),
    events: async () => [], outcome: async id => id === 'old' ? { status: 'completed', reasonCode: 'accepted', result: final } : undefined,
    publications: async run => ({ complete: true, entries: run.id === "old"
      ? [step, final].map(result => ({ result, title: "Old source" })) : [] }),
    plan: async id => id === 'old'  ? plan : undefined, reusableArtifacts: async () => [], turnResolution: () => undefined,
    failedBoundary: () => undefined, sourceSummary: () => undefined, stepContext: () => undefined, resumeSuggestion: () => undefined,
  });
  assert.equal((await query.build('chat'))!.resultCards!.length, 0);
  assert.deepEqual((await query.build('chat', { runIds: ['old'] }))!.resultCards!.map(c => c.result), [final.ref]);
  const catalog = await query.build('chat', { runIds: ['old'], allResultCards: true });
  assert.deepEqual(catalog!.resultCards!.map(c => c.result), [step.ref, final.ref]);
  assert.ok(catalog!.resultCards!.every(c => c.payloadSha256));
  assert.ok(hasCompleteResultCatalog(catalog!, "old"));
  assert.equal(catalog!.priorRuns![0].position, 1);
  assert.ok(!hasCompleteResultCatalog((await query.build("chat", { runIds: ["old"] }))!, "old"));
  assert.ok(!hasCompleteResultCatalog({ ...catalog!, resultCards: catalog!.resultCards!.map(c =>
    c.kind === "step" ? { ...c, payloadSha256: "0".repeat(64) } : c) }, "old"));
  assert.equal(await query.build('chat', { runIds: ['foreign'], allResultCards: true }), undefined);
});
