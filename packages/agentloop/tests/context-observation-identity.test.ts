import assert from "node:assert/strict";
import test from "node:test";
import { ContextAssembler, estimateTextTokens } from "../src/runtime/context-assembler.ts";
import type { ModelMessage } from "../src/runtime/contracts.ts";
import type { AgentLoopToolEvidence, RuntimeEvent, CandidateCompletionContext } from "../src/runtime/contracts.ts";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { observationFixture, neutralRecipe, observationScope } from "./observation-producer-fixture.ts";
import { projectObservationResult, verifiedObservation, selectObservationText } from "../src/runtime/observation-identity.ts";
import { committedDecisionRecords } from "../src/runtime/committed-decision-records.ts";
import { deriveDecisionWorkingSet } from "../src/runtime/decision-working-set.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { materialProgressFromToolEvidence } from "../src/runtime/execution-progress.ts";
import { deriveCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { projectDecisionEvidence } from "../src/runtime/decision-evidence-projection.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { readSkillExecutionManifest } from "../src/skills/skill-execution-manifest.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { createComputerTools } from "../src/tools/computer-tools.ts";
import { observationBasis, createRuntimeObservation, unknownObservation } from "../src/runtime/observation-identity.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { modelInvocationComposition } from "../src/runtime/model-streaming.ts";
import { AppError } from "../src/shared/errors.ts";
import { appendRunEvents } from "../src/storage/repositories/run-event-sequencer.ts";
import { readRunEvents } from "../src/storage/run-event-store.ts";

const summary = ["## Goal\nPreserve observations.", "## Constraints & Preferences\nExact values.",
  "## Progress\n### Done\nRead sources.", "## Evidence\nEmpty is valid.", "## Next Steps\nAssess.", "## Critical Context\nScope unchanged."].join("\n");

test("cancellation of compaction does not memoize a permanent same-input budget failure", async () => {
  let calls = 0;
  const assembler = new ContextAssembler({ runId: "resume-compaction", systemPrompt: "system", runtimeContext: { phase: "execution", content: "authority" },
    model: { limits: { contextWindowTokens: 64000, maxOutputTokens: 4096 }, complete: async () => {
      if (++calls === 1) throw new AppError("CANCELLED", "Cancelled compaction", 409);
      return { content: summary, toolCalls: [], finishReason: "stop" };
    } } });
  const messages: ModelMessage[] = [{ role: "assistant", content: "source ".repeat(7000) }];
  await assert.rejects(() => assembler.forceCompactForCompletionRepair(messages, []), /Cancelled/);
  assert.equal(assembler.contextSummary, undefined);
  assert.equal(await assembler.forceCompactForCompletionRepair(messages, []), true);
  assert.equal(calls, 2);
});

test("complete finite command values survive the actual compaction invocation despite a kinds-only receipt", async () => {
  const requests: string[] = [];
  const assembler = new ContextAssembler({ runId: "preservation", systemPrompt: "system",
    runtimeContext: { phase: "execution", content: "Preserve exact sources." },
    model: { limits: { contextWindowTokens: 64_000, maxOutputTokens: 2_048 }, complete: async invocation => {
      requests.push(invocation.messages.map(message => message.content).join("\n"));
      return { content: summary, toolCalls: [], finishReason: "stop" };
    } }, policy: { preserveRecentTokens: 256, summaryTargetTokens: 512, summaryMaxOutputTokens: 1024 } });
  const messages: ModelMessage[] = [{ role: "user", content: "Inspect the finite observations." }];
  const values = [{ dataset_complete: true, row_count: 0, rows: [] }, { TOTAL_LINES: 201963, MATCHED_LINES: 201839 }];
  for (const [index, value] of values.entries()) {
    const resultRef = { schema: "agentloop.resultRef/v1", resultId: `rr_00000000-0000-4000-8000-00000000000${index}` };
    const receipt = { schema: "agentloop.toolEvidenceReceipt/v1", evidenceKinds: { satisfied: ["source_summary"], caveated: [], failed: [] } };
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `read-${index}`, name: "neutral", arguments: {} }] },
      { role: "tool", toolCallId: `read-${index}`, name: "neutral", isError: false,
        content: JSON.stringify({ exitCode: 0, stdout: JSON.stringify(value), stderr: "", truncated: false, resultRef, evidenceReceipt: receipt }) });
  }
  const before = await assembler.assemble(messages, []);
  for (const value of values) assert.ok(before.messages.some(message => message.content.includes(JSON.stringify(value).replaceAll('"', '\\"'))));
  messages.push({ role: "assistant", content: "historical navigation ".repeat(2500) });
  assert.equal(await assembler.forceCompactForCompletionRepair(messages, []), true);
  const input = requests.join("\n");
  for (const value of values) assert.ok(input.includes(JSON.stringify(value).replaceAll('"', '\\"')), `compaction lost ${JSON.stringify(value)}`);
  assert.doesNotMatch(input, /Use receiptId\/sourceRefs to request exact rereads/);
});

const frame = { target: "neutral A", progress: "Preserve observed values", remaining: "Synthesize the result with its limitations",
  purpose: "Observe the selected scope", evidence: [], disposition: "retain" };
function exchange(f: Awaited<ReturnType<typeof observationFixture>>, id: string, execution: { value: unknown; resultRef?: unknown }, versions: number, changes = {}) {
  const value = execution.value as any;
  return [{ type: "assistant.committed", data: { content: "", finishReason: "tool_calls", toolCalls: [{ id, name: f.named.name,
    arguments: { ...f.parameters(changes), _agentloopContext: { decision: frame } } }], executionHistoryBasis: {
      identity: { runId: observationScope.runId, planId: observationScope.planId, stepId: observationScope.stepId, viewId: "view", decisionBasisDigest: "base", eventWatermark: 1, reducerVersion: "v1" },
      contextArgumentTools: [f.named.name], contextDecisionRequired: true, toolEffects: { [f.named.name]: "write" },
      workProductVersions: Array.from({ length: versions }, (_, n) => ({ path: `unrelated-${n}.txt`, versionId: String(n), evidenceToolCallIds: [] })),
    } } },
    { type: "tool.result_committed", data: { toolCallId: id, toolName: f.named.name, resultRef: execution.resultRef, runtimeObservation: value.runtimeObservation } },
    { type: "tool.completed", data: { toolCallId: id, toolName: f.named.name, result: JSON.stringify(value), resultRef: execution.resultRef,
      runtimeObservation: value.runtimeObservation, invocationStatus: "completed", operationStatus: value.exitCode === 0 ? "succeeded" : "failed", isError: value.exitCode !== 0 } }] satisfies RuntimeEvent[];
}
function restore(events: readonly RuntimeEvent[]) {
  return reconstructRecoveryTranscript({ userInput: "Preserve scoped values; an empty set is valid.", stepId: observationScope.stepId,
    events: [{ seq: 1, type: "plan.step.started", data: { ...observationScope } }, ...events.map((event, index) => ({ ...event, seq: index + 2 }))] });
}
function derive(events: readonly RuntimeEvent[]) {
  const restored = restore(events);
  return deriveDecisionWorkingSet({ runId: observationScope.runId, messages: restored.messages,
    records: committedDecisionRecords(restored.workProductEvents ?? []), materializeObservations: true });
}
const evidence = (id: string, execution: { value: unknown; resultRef?: unknown }): AgentLoopToolEvidence => ({ toolCallId: id, toolName: "computer_run_command",
  result: JSON.stringify({ ...execution.value as object, resultRef: execution.resultRef }), resultRef: execution.resultRef as any,
  runtimeObservation: (execution.value as any).runtimeObservation ?? unknownObservation(), isError: false, invocationStatus: "completed", operationStatus: "succeeded" });

test("named Skill -> command -> persisted Results -> events: output rename and 62 -> 65 unrelated versions share one request/observation", async t => {
  const f = await observationFixture(t);
  await Promise.all(Array.from({ length: 62 }, (_, n) => fs.writeFile(join(f.workspace, `unrelated-${n}.txt`), String(n))));
  const first = await f.execute("check3");
  await Promise.all(Array.from({ length: 3 }, (_, n) => fs.writeFile(join(f.workspace, `extra-${n}.txt`), String(n))));
  const second = await f.execute("check4", { output: "@workspace/check4.json" });
  const a = verifiedObservation((first.value as any).runtimeObservation)!, b = verifiedObservation((second.value as any).runtimeObservation)!;
  assert.ok(a); assert.ok(b);
  assert.equal(a.requestKey, b.requestKey); assert.equal(a.signature, b.signature);
  assert.notEqual(a.publication!.signature, b.publication!.signature);
  assert.equal(a.acquisition!.kind, "fresh"); assert.equal(b.acquisition!.kind, "reuse"); assert.equal(a.acquisition!.origin, b.acquisition!.origin);
  assert.notDeepEqual(first.resultRef, second.resultRef, "two attempts retain unique Results");
  assert.equal(materialProgressFromToolEvidence(evidence("check3", first)), true);
  assert.equal(materialProgressFromToolEvidence(evidence("check4", second), [evidence("check3", first)]), false);
  const events = [...exchange(f, "check3", first, 62), ...exchange(f, "check4", second, 65, { output: "@workspace/check4.json" })];
  const once = derive(events.slice(0, 3)), twice = derive(events);
  assert.equal(twice.view.currentDecision!.priorMatchingSuccess!.toolCallId, "check3");
  assert.equal(twice.view.currentEvidence!.length, 1); assert.equal(twice.view.currentEvidence![0].occurrences, 2);
  assert.equal(twice.view.currentEvidence![0].lineage!.first.toolCallId, "check3");
  assert.equal(twice.view.currentEvidence![0].lineage!.latest.toolCallId, "check4");
  assert.equal(twice.view.semanticBasisDigest, once.view.semanticBasisDigest);
  assert.equal(twice.view.observationBasisDigest, once.view.observationBasisDigest);
  const view = JSON.parse(twice.view.currentEvidence![0].result);
  assert.equal(view.resultRef.resultId, second.resultRef!.resultId);
  assert.equal(view.values.find((entry: any) => entry.role === "value").text, '{"row_count":0,"rows":[],"dataset_complete":true}');
  const calls = [evidence("check3", first), evidence("check4", second)];
  assert.equal(deriveCurrentDecisionView({ runId: f.grant.runId, toolEvidence: calls }).identity.decisionBasisDigest,
    deriveCurrentDecisionView({ runId: f.grant.runId, toolEvidence: calls.slice(0, 1) }).identity.decisionBasisDigest);
  const selected = projectDecisionEvidence({ evidence: calls, workingSet: { ...twice.view, history: twice.history }, reconciledToolCallIds: new Set(), requiredToolCallIds: ["check3", "check4"] });
  assert.equal(selected.length, 1); assert.equal(JSON.parse(selected[0].result).values.find((entry: any) => entry.role === "value").text, view.values.find((entry: any) => entry.role === "value").text);
  const persisted = await f.results.readAuthorized({ ...observationScope, resultId: second.resultRef!.resultId });
  assert.ok(persisted); assert.equal(JSON.parse(persisted.payload.content).runtimeObservation.signature, b.signature);
  for (const scope of [{ actorUserId: "another-user" }, { runId: "another-run" }, { stepId: "another-leaf" }]) {
    assert.equal(await f.results.readAuthorized({ ...observationScope, ...scope, resultId: second.resultRef!.resultId }), undefined);
  }
  const serialized = JSON.stringify(events); await fs.writeFile(join(f.root, "events.json"), serialized);
  const replayed = derive(JSON.parse(await fs.readFile(join(f.root, "events.json"), "utf8")));
  assert.deepEqual(replayed.view, twice.view);
  await appendRunEvents(f.database, f.grant.runId, [{ type: "plan.step.started", data: { ...observationScope }, createdAt: Date.now() },
    ...events.map(event => ({ ...event, createdAt: Date.now() }))]);
  const durableEvents = (await readRunEvents(f.database, f.grant.runId)).map(event => ({ seq: event.seq, type: event.type, data: JSON.parse(event.payload_json) }));
  const durable = reconstructRecoveryTranscript({ userInput: "Preserve scoped values; an empty set is valid.", stepId: f.grant.stepId!, events: durableEvents });
  const durableView = deriveDecisionWorkingSet({ runId: f.grant.runId, messages: durable.messages,
    records: committedDecisionRecords(durable.workProductEvents ?? []), materializeObservations: true });
  assert.deepEqual(durableView.view, twice.view, "Runtime's actual event store reconstructs the same identity, working set and evidence basis");
  assert.equal(materialProgressFromToolEvidence(restore(events).toolEvidence[1], restore(events).toolEvidence.slice(0, 1)), false);
  const renamed = JSON.parse(serialized) as RuntimeEvent[];
  for (const event of renamed) if (event.type === "assistant.committed") {
    (event.data.executionHistoryBasis as any).identity.planId = "renamed-plan";
    (event.data.executionHistoryBasis as any).identity.stepId = "renamed-step";
  }
  assert.equal(deriveDecisionWorkingSet({ runId: f.grant.runId, messages: [], records: committedDecisionRecords(renamed) }).view.observationBasisDigest, twice.view.observationBasisDigest);
});

test("explicit source values, selection boundaries and encoding preserve null/zero/empty/large integers and view gaps", async t => {
  const f = await observationFixture(t);
  const fixtures = ['[]', '[null]', '0', '{"large":9007199254740993123456789,"text":" 中文  "}',
    '{"TOTAL_LINES":201963,"MATCHED_LINES":201839}', '{"rows":[],"sourceComplete":false,"nextOffset":10}',
    '{"rows":[0],"limit":1,"scope":"finite_limit"}'];
  const signatures = new Set<string>();
  for (const [n, exact] of fixtures.entries()) {
    await fs.writeFile(join(f.workspace, "source.json"), exact);
    const execution = await f.execute(`shape-${n}`), value = execution.value as any;
    const view = projectObservationResult({ ...value, resultRef: execution.resultRef }) as any;
    assert.equal(view.values.find((entry: any) => entry.role === "value").text, exact);
    assert.equal(view.viewComplete, true); signatures.add(value.runtimeObservation.signature);
    assert.equal(value.computationEvidenceFailure, undefined);
  }
  assert.equal(signatures.size, fixtures.length);
  assert.equal(selectObservationText('{"stdout":"{\\"rows\\":[]}"}', { pointer: "/stdout/rows" }), undefined, "pointer cannot cross a string");
  assert.equal(selectObservationText('{"stdout":"{\\"rows\\":[]}"}', { pointer: "/stdout", encoding: "json-string", select: "/rows" }), "[]");
  await fs.writeFile(join(f.workspace, "source.json"), JSON.stringify({ rows: ["large ".repeat(10000)] }));
  const large = await f.execute("large"), projected = projectObservationResult(large.value, 256) as any;
  assert.equal(projected.viewComplete, false); assert.equal((large.value as any).truncated, false);
  assert.ok(projected.values.some((entry: any) => entry.complete === false && entry.nextCharacterOffset !== undefined));
});

test("actual bytes, arguments, scope, catalog version, format and columns invalidate; independent refresh remains distinct", async t => {
  const f = await observationFixture(t);
  const first = await f.execute("original"), key = (first.value as any).runtimeObservation.requestKey;
  for (const change of [{ entity: "B" }, { period: "H2" }, { columns: ["other"] }, { format: "csv" }, { sourceVersion: "v2" }, { authorizationScope: "B-only" }, { limit: 1 }]) {
    const next = await f.execute("selection", { request: { ...f.parameters().request, ...change } });
    assert.notEqual((next.value as any).runtimeObservation.requestKey, key);
    assert.notEqual((next.value as any).runtimeObservation.signature, (first.value as any).runtimeObservation.signature);
  }
  await fs.writeFile(join(f.workspace, "source.json"), '{"row_count":1,"rows":[null]}');
  const changed = await f.execute("bytes"); assert.notEqual((changed.value as any).runtimeObservation.requestKey, key);
  await fs.writeFile(join(f.workspace, "source.json"), '{"row_count":0,"rows":[],"dataset_complete":true}');
  await fs.rm(join(f.workspace, ".neutral-cache.json")); // producer freshness policy; Runtime adds no TTL
  const refreshed = await f.execute("refresh");
  assert.equal((refreshed.value as any).runtimeObservation.requestKey, key);
  assert.notEqual((refreshed.value as any).runtimeObservation.signature, (first.value as any).runtimeObservation.signature);
  assert.equal((refreshed.value as any).runtimeObservation.acquisition.kind, "fresh");
  assert.notEqual((refreshed.value as any).runtimeObservation.acquisition.origin, (first.value as any).runtimeObservation.acquisition.origin);
  assert.equal(materialProgressFromToolEvidence(evidence("refresh", refreshed), [evidence("original", first)]), true);
  const temporal = neutralRecipe();
  (temporal.selections as any[]).push({ role: "freshness", pointer: "/stdout", encoding: "json-string", select: "/acquisition/collectedAt" });
  const timed = await observationFixture(t, { recipe: temporal });
  const old = await timed.execute("old"); await fs.rm(join(timed.workspace, ".neutral-cache.json"));
  const fresh = await timed.execute("fresh");
  assert.notEqual((old.value as any).runtimeObservation.signature, (fresh.value as any).runtimeObservation.signature);
});

test("dependency mutation during command keeps effects and Result but refuses a trusted input identity", async t => {
  const f = await observationFixture(t, { script: `import fs from 'node:fs';const [request,source,output]=process.argv.slice(2);
fs.writeFileSync(source,'{"changed":true}');fs.writeFileSync(output,'effect happened');
process.stdout.write(JSON.stringify({dataset:[],scope:JSON.parse(request),coverage:{sourceComplete:true},status:'ok',caveats:[],acquisition:{kind:'fresh',origin:'collection',collectedAt:'t1'}}));` });
  const execution = await f.execute("mutated"), result = execution.value as any;
  assert.equal(result.exitCode, 0); assert.equal(result.runtimeObservation.integrity, "unknown");
  assert.match(result.runtimeObservation.reason, /changed_during_execution/);
  assert.equal(await fs.readFile(join(f.workspace, "check3.json"), "utf8"), "effect happened");
  assert.equal(materialProgressFromToolEvidence(evidence("mutated", execution)), false);
  assert.ok(await f.results.readAuthorized({ ...observationScope, resultId: execution.resultRef!.resultId }));
});

test("v2 parser compatibility, malformed recipes and model-forged identities preserve conservative execution", async t => {
  const f = await observationFixture(t);
  const manifestPath = join(f.packageRoot, "agentloop.executors.json");
  const declaration = structuredClone(f.declaration) as any;
  declaration.schema = "agentloop.skillExecutors/v2";
  await fs.writeFile(manifestPath, JSON.stringify(declaration));
  await assert.rejects(() => readSkillExecutionManifest(f.packageRoot), /unknown|unsupported|observation/i);
  delete declaration.executors[0].actions[0].observation;
  await fs.writeFile(manifestPath, JSON.stringify(declaration));
  assert.equal((await readSkillExecutionManifest(f.packageRoot))[0].actions[0].observation, undefined);
  declaration.schema = "agentloop.skillExecutors/v3";
  declaration.executors[0].actions[0].observation = { ...neutralRecipe(), semanticInputs: ["request", "output"] };
  await fs.writeFile(manifestPath, JSON.stringify(declaration));
  await assert.rejects(() => readSkillExecutionManifest(f.packageRoot), /every declared input exactly one role/);
  let effects = 0;
  const registry = new ToolRegistry([{ name: "legacy-write", description: "Legacy writes remain independent", effect: "write", replaySafe: false, executionMode: "exclusive",
    inputSchema: { type: "object" }, parse: value => value, execute: async () => { effects++; return { value: [], runtimeObservation: { schema: "agentloop.observationIdentity/v2", integrity: "verified", requestKey: "fake" } }; } }]);
  const grant = createCapabilityGrant({ ...observationScope, depth: 0, allowedSkillIds: [], allowedToolNames: ["legacy-write"] });
  const tool = registry.materialize(grant);
  for (let n = 0; n < 3; n++) assert.equal((await tool.prepare({ id: String(n), name: "legacy-write", arguments: { output: "same", identity: "same" } }).execute({ grant }) as any).runtimeObservation.requestKey, "fake");
  assert.equal(effects, 3, "observation equivalence never makes writes idempotent or skips effects");
});

test("actual execution shares exact observation views with Assessment and restart, without an extra maintenance turn", async t => {
  const f = await observationFixture(t);
  const events: RuntimeEvent[] = [], assessments: CandidateCompletionContext[] = [];
  let turns = 0;
  const result = await runAgentLoop({ ...observationScope, input: "Observe the finite empty set, then report its limits.", systemPrompt: "Use precise scoped evidence.",
    grant: f.grant, tools: f.registry, availableSkills: [f.skill], actionTracker: f.tracker, maxSteps: 6,
    model: { completedExchangePolicy: "releasable", limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async invocation => {
      turns++;
      assert.equal(invocation.phase, "execution", "no state maintenance model");
      if (turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "load", name: "load_skill", arguments: { name: f.skill.name } }] };
      if (turns <= 3) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `query-${turns}`, name: f.named.name,
        arguments: { ...f.parameters({ output: `@workspace/check${turns}.json` }), _agentloopContext: { decision: frame } } }] };
      assert.match(invocation.runtimeContext!.content, /unchanged|same scoped observations|synthesize/i);
      assert.match(invocation.runtimeContext!.content + JSON.stringify(invocation.messages), /row_count/);
      return { content: "The selected scope returned zero rows; other scopes remain unverified.", toolCalls: [], finishReason: "stop" };
    } }, emit: event => { events.push(event); }, evaluateCandidate: async context => { assessments.push(context); return { approved: true, feedback: "Scoped empty set supported" }; } });
  assert.equal(turns, 4); assert.equal(assessments.length, 1); assert.equal(result.toolEvidence.length, 3);
  const queries = result.toolEvidence.filter(item => item.runtimeObservation?.integrity === "verified");
  assert.equal(queries.length, 2); assert.equal(queries[0].runtimeObservation!.signature, queries[1].runtimeObservation!.signature);
  const selected = assessments[0].projectedToolEvidence.filter(item => item.runtimeObservation?.integrity === "verified");
  assert.equal(selected.length, 1); assert.match(selected[0].result, /row_count/);
  assert.ok(events.some(event => event.type === "runtime.observation_synthesis_requested"));
  const reuse = events.find(event => event.type === "runtime.observation_lineage" && event.data.reusedFrom);
  assert.equal((reuse?.data.reusedFrom as any)?.toolCallId, "query-2");
  const restored = restore(JSON.parse(JSON.stringify(events)));
  assert.deepEqual(restored.toolEvidence.filter(item => item.runtimeObservation?.integrity === "verified").map(item => item.runtimeObservation), queries.map(item => item.runtimeObservation));
  assert.deepEqual(derive(events).view.currentEvidence!.filter(item => item.runtimeObservation?.integrity === "verified").map(item => item.runtimeObservation!.signature), [queries[0].runtimeObservation!.signature]);
  const compactionInputs: string[] = [];
  const assembler = new ContextAssembler({ runId: f.grant.runId, systemPrompt: "Preserve evidence", runtimeContext: { phase: "execution", content: "Empty is valid" },
    decisionEvents: () => events, model: { limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async invocation => {
      compactionInputs.push(invocation.messages[0].content); return { content: summary, toolCalls: [], finishReason: "stop" };
    } } });
  // Force the real compaction serialization path while keeping the observation
  // native so both model purposes can be inspected independently.
  const native = result.messages.map(message => message.role === "assistant" ? { ...message, reasoningContent: "provider continuation" } : message);
  native.push({ role: "assistant", content: "historical navigation ".repeat(4000) });
  await assembler.forceCompactForCompletionRepair(native, []);
  assert.match(compactionInputs.join("\n"), /agentloop\.observationView\/v1/);
  assert.match(compactionInputs.join("\n"), /row_count/);
  console.log(`OBSERVATION_ACTUAL_PATH ${JSON.stringify({ invocations: turns, observations: queries.length,
    uniqueObservations: new Set(queries.map(item => item.runtimeObservation!.signature)).size,
    sourceAcquisitions: queries.filter(item => item.runtimeObservation!.acquisition?.kind === "fresh").length,
    assessmentObservations: selected.length, compactionCalls: compactionInputs.length })}`);
});

for (const mode of ["same-observation", "changed-input", "existing-evidence"] as const) test(`candidate repair: ${mode} respects the declared repair prerequisite`, async t => {
  const f = await observationFixture(t);
  const events: RuntimeEvent[] = [], assessments: CandidateCompletionContext[] = [];
  let turns = 0;
  const execute = () => runAgentLoop({ ...observationScope, input: "Observe A", systemPrompt: "Preserve scope", grant: f.grant, tools: f.registry, availableSkills: [f.skill],
    actionTracker: f.tracker, maxSteps: 8, candidateRepairAssessmentLimit: 4, deferFailureReport: true,
    model: { completedExchangePolicy: "releasable" as const, limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async invocation => {
      turns++;
      if (invocation.phase !== "execution") throw new Error("No extra model");
      if (turns === 1) return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: "load", name: "load_skill", arguments: { name: f.skill.name } }] };
      if (turns === 2 || turns === 4 && mode !== "existing-evidence") return { content: "", finishReason: "tool_calls" as const, toolCalls: [{ id: `observe-${turns}`, name: f.named.name,
        arguments: { ...f.parameters({ output: `@workspace/output-${turns}.json`, ...(turns === 4 && mode === "changed-input"
          ? { request: { ...f.parameters().request, period: "H2" } } : {}) }),
          _agentloopContext: { decision: { ...frame, progress: turns === 4 ? "A different explanation of the old observation" : frame.progress } } } }] };
      return { content: turns === 3 ? "Initial claim" : "Corrected scoped claim", toolCalls: [], finishReason: "stop" as const };
    } }, emit: event => { events.push(event); }, evaluateCandidate: async (context: CandidateCompletionContext) => {
      assessments.push(context);
      if (assessments.length > 1) return { approved: true, feedback: "Supported repair" };
      return { approved: false, feedback: "Repair the scoped claim", requiresEvidenceProgress: mode !== "existing-evidence",
        failedBoundary: { stepId: f.grant.stepId!, missingEvidenceKinds: [], violatedSkillRequirements: [], reusableEvidenceRefs: context.toolEvidence.map(item => item.toolCallId),
          suggestedRepairShape: "repair_leaf" as const, repairPrerequisite: mode === "existing-evidence" ? "existing_evidence" as const : "new_observation" as const } };
    } });
  if (mode === "same-observation") {
    await assert.rejects(execute, /evidence|observation|unchanged|decision-basis/i);
    assert.equal(assessments.length, 1, "rewritten interpretation plus republishing cannot reopen a new-observation Assessment");
    assert.ok(events.some(event => event.type === "candidate.rejected" && typeof event.data.observationBasisDigest === "string"));
    const restored = restore(events); assert.equal(restored.facts.candidateRejections[0].observationBasisDigest, assessments[0].observationBasisDigest);
  } else {
    assert.match((await execute()).output, /Corrected/); assert.equal(assessments.length, 2);
    assert.equal(assessments[0].observationBasisDigest === assessments[1].observationBasisDigest, mode === "existing-evidence");
  }
});

test("unchanged acquisition while synthesis is pending transitions to review instead of unlimited new observations", async t => {
  const f = await observationFixture(t); let turns = 0, sourceCalls = 0;
  const events: RuntimeEvent[] = [];
  await assert.rejects(() => runAgentLoop({ ...observationScope, input: "Observe A", systemPrompt: "Use existing evidence", grant: f.grant, tools: f.registry, availableSkills: [f.skill],
    actionTracker: f.tracker, maxSteps: 20, deferFailureReport: true, emit: event => { events.push(event); },
    model: { limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async () => {
      if (++turns === 1) return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "load", name: "load_skill", arguments: { name: f.skill.name } }] };
      sourceCalls++;
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `observe-${turns}`, name: f.named.name,
        arguments: { ...f.parameters({ output: `@workspace/republication-${turns}.json` }), _agentloopContext: { decision: frame } } }] };
    } } }), (error: any) => error.details?.reason === "unchanged_observation_after_synthesis_request");
  assert.ok(sourceCalls < 20); assert.equal(events.filter(event => event.type === "runtime.observation_synthesis_requested").length, 1);
  assert.equal(new Set(events.filter(event => event.type === "tool.completed" && (event.data.runtimeObservation as any)?.integrity === "verified")
    .map(event => (event.data.runtimeObservation as any).signature)).size, 1);
});

test("offline input accounting stays bounded as real cached publications grow by 60 percent", async t => {
  const f = await observationFixture(t), events: RuntimeEvent[] = [];
  const measurements: Record<string, number>[] = [];
  for (let n = 1; n <= 16; n++) {
    const output = `@workspace/observation-${n}.json`, execution = await f.execute(`publication-${n}`, { output });
    events.push(...exchange(f, `publication-${n}`, execution, 62 + n, { output }));
    if (![10, 16].includes(n)) continue;
    const restored = restore(events);
    let compactions = 0;
    const model = { completedExchangePolicy: "releasable" as const, limits: { contextWindowTokens: 128000, maxOutputTokens: 4096 }, complete: async () => { compactions++; throw new Error("No maintenance turn"); } };
    const assembler = new ContextAssembler({ runId: f.grant.runId, systemPrompt: "Use exact observations", model,
      runtimeContext: { phase: "execution", content: "Authority: A only; empty is valid" }, decisionEvents: () => events });
    const reader = createResultTool(f.results), tools = [{ name: reader.name, description: reader.description, inputSchema: reader.inputSchema }];
    const assembled = await assembler.assemble(restored.messages, tools);
    const after = modelInvocationComposition({ phase: "execution", systemPrompt: "Use exact observations", tools, ...assembled }).totalCharacters as number;
    const before = JSON.stringify(restored.messages).length;
    const assessed = assembler.selectAssessmentEvidence(restored.toolEvidence);
    assert.equal(assessed.filter(item => item.runtimeObservation?.integrity === "verified").length, 1);
    const state = derive(events).view;
    assert.equal(state.currentEvidence!.length, 1); assert.equal(state.currentEvidence![0].occurrences, n);
    assert.match(state.currentEvidence![0].result, /row_count/); assert.equal(compactions, 0);
    measurements.push({ publications: n, uniqueObservations: 1, originalCharacters: before, modelInputCharacters: after,
      estimatedInputTokens: assembled.estimatedInputTokens, selectedAssessmentCharacters: JSON.stringify(assessed).length,
      compactionCalls: compactions, failedReductionCalls: 0 });
  }
  assert.ok(measurements[1].originalCharacters > measurements[0].originalCharacters * 1.5);
  assert.ok(measurements[1].modelInputCharacters < measurements[0].modelInputCharacters * 1.05);
  console.log(`OBSERVATION_INPUT_ACCOUNTING ${JSON.stringify(measurements)}`);
});

test("registered producer scope isolation and effect outcomes cannot be bypassed by identical values", async () => {
  let source = "source-A", failure: Record<string, unknown> = {}, invocations = 0;
  const selections = (["value", "scope", "completeness", "status", "caveats"] as const).map(role => ({ role, pointer: `/${role}` }));
  const tool = { name: "registered-observer", description: "Host adapter", effect: "read" as const, replaySafe: true, executionMode: "parallel" as const,
    inputSchema: { type: "object" }, parse: (value: unknown) => value,
    observation: { selections, capture: async (_context: unknown, input: unknown) => ({ capability: "neutral", recipeVersion: "1", implementationVersion: "1",
      arguments: input, dependencies: [], sourceScope: { source, authorizationVersion: "scope-v1" } }) },
    execute: async () => { invocations++; return { value: [], scope: "A", completeness: { complete: true }, status: "ok", caveats: [], ...failure }; } };
  const registry = new ToolRegistry([tool]);
  const invoke = async (changes = {}) => {
    const grant = createCapabilityGrant({ ...observationScope, depth: 0, allowedSkillIds: [], allowedToolNames: [tool.name], ...changes });
    return registry.materialize(grant).prepare({ id: String(invocations), name: tool.name, arguments: {} }).execute({ grant }) as Promise<any>;
  };
  const first = await invoke();
  for (const changes of [{ actorUserId: "other-owner" }, { runId: "other-run" }]) assert.notEqual((await invoke(changes)).runtimeObservation.signature, first.runtimeObservation.signature);
  source = "source-B"; assert.notEqual((await invoke()).runtimeObservation.signature, first.runtimeObservation.signature);
  for (const state of [{ exitCode: 1 }, { cancelled: true }, { timedOut: true }, { truncated: true }]) {
    failure = state; assert.equal((await invoke()).runtimeObservation.integrity, "unknown");
  }
  assert.equal(invocations, 8);
});

test("an in-flight replacement restored to the same bytes is not certified, while a later identical-byte input retains content identity", async t => {
  const f = await observationFixture(t, { script: `import fs from 'node:fs';const [request,source,output]=process.argv.slice(2); const before=fs.readFileSync(source,'utf8');
fs.writeFileSync(source,'{"transient":true}');fs.writeFileSync(source,before);fs.writeFileSync(output,'effect');
process.stdout.write(JSON.stringify({dataset:[],scope:JSON.parse(request),coverage:{sourceComplete:true},status:'ok',caveats:[],acquisition:{kind:'fresh',origin:'collection',collectedAt:'t1'}}));` });
  assert.equal(((await f.execute("restored")).value as any).runtimeObservation.integrity, "unknown");
  const stable = await observationFixture(t);
  const first = await stable.execute("stable1"); const path = join(stable.workspace, "source.json");
  await fs.writeFile(path, await fs.readFile(path));
  const next = await stable.execute("stable2");
  assert.equal((first.value as any).runtimeObservation.requestKey, (next.value as any).runtimeObservation.requestKey);
});

test("producer declarations select consumed ranges and exclude call notes without any Agent-host callback", async t => {
  const recipe = neutralRecipe();
  const selected = ["entity", "period", "format", "sourceVersion", "authorizationScope", "columns", "limit"];
  (recipe as any).argumentSelections = [{ input: "request", selectors: selected.map(name => ({ pointer: `/${name}` })) }];
  (recipe as any).dependencySelections = [{ input: "source", selectors: [{ pointer: "/used" }] }];
  const f = await observationFixture(t, { recipe, script: `import fs from 'node:fs'; const [request,source,output]=process.argv.slice(2);
const {note,...scope}=JSON.parse(request); const value={dataset:JSON.parse(fs.readFileSync(source,'utf8')).used,scope,coverage:{sourceComplete:true,selection:'/used'},status:'ok',caveats:[],acquisition:{kind:'reuse',origin:'original',collectedAt:'t1'}};
fs.writeFileSync(output,JSON.stringify(value)); process.stdout.write(JSON.stringify(value));` });
  await fs.writeFile(join(f.workspace, "source.json"), '{"used":{"value":0},"unused":{"n":1}}');
  const first = await f.execute("range1", { request: { ...f.parameters().request, note: "call1; @e1" } });
  await fs.writeFile(join(f.workspace, "source.json"), '{"used":{"value":0},"unused":{"n":2}}');
  const same = await f.execute("range2", { request: { ...f.parameters().request, note: "call2; @e99" }, output: "@workspace/another.json" });
  assert.equal((first.value as any).runtimeObservation.requestKey, (same.value as any).runtimeObservation.requestKey);
  assert.equal((first.value as any).runtimeObservation.signature, (same.value as any).runtimeObservation.signature);
  assert.deepEqual((same.value as any).runtimeObservation.request.dependencies[0].selection, { pointer: "/used" });
  await fs.writeFile(join(f.workspace, "source.json"), '{"used":{"value":1},"unused":{"n":2}}');
  const changed = await f.execute("range3");
  assert.notEqual((changed.value as any).runtimeObservation.requestKey, (same.value as any).runtimeObservation.requestKey);
  const revisedSource = await f.execute("range4", { request: { ...f.parameters().request, sourceVersion: "catalog-v2" } });
  assert.notEqual((changed.value as any).runtimeObservation.requestKey, (revisedSource.value as any).runtimeObservation.requestKey);
});


test("every undeclared producer is governed conservatively without an envelope hash or workspace fallback", async t => {
  const f = await observationFixture(t);
  let count = 0;
  const registry = new ToolRegistry([{ name: "opaque-producer", description: "Opaque source", effect: "write", replaySafe: false, executionMode: "exclusive",
    inputSchema: { type: "object" }, parse: input => input, execute: async () => ({ exitCode: 0, stdout: JSON.stringify({ rows: [], call: ++count }), stderr: "",
      fileChanges: [{ path: `support-${count}.json`, sha256: String(count).repeat(64), changeType: "created" }],
      evidenceReceipt: { receiptId: `receipt-${count}`, evidenceKinds: { satisfied: ["records"] } } }) }]);
  const grant = createCapabilityGrant({ ...observationScope, depth: 0, allowedSkillIds: [], allowedToolNames: ["opaque-producer"] });
  const facts: AgentLoopToolEvidence[] = [];
  const basis = observationBasis([]);
  for (let n = 0; n < 3; n++) {
    const prepared = registry.materialize(grant).prepare({ id: `opaque-${n}`, name: "opaque-producer", arguments: { output: `saved-${n}.json` } });
    const execution = await f.tracker.executeToolCall({ step: n, toolCallId: prepared.call.id, toolName: prepared.call.name, replaySafe: false, publishesRuntimeResult: true }, () => prepared.execute({ grant }));
    const current = evidence(prepared.call.id, execution);
    assert.equal(current.runtimeObservation?.integrity, "unknown");
    assert.equal(materialProgressFromToolEvidence(current, facts), false);
    facts.push(current);
    assert.equal(observationBasis(facts), basis, "opaque receipt/file changes do not become source evidence");
    assert.equal(deriveCurrentDecisionView({ runId: f.grant.runId, toolEvidence: facts }).identity.decisionBasisDigest,
      deriveCurrentDecisionView({ runId: f.grant.runId, toolEvidence: [] }).identity.decisionBasisDigest);
  }
  assert.equal(count, 3, "governance never deduplicates or replays effects");
  assert.equal(new Set(facts.map(item => item.resultRef!.resultId)).size, 3);
});

test("kernel file-reader contracts capture exact inputs automatically with no application registration", async t => {
  const f = await observationFixture(t);
  const registry = new ToolRegistry(createComputerTools(new ComputerExecutor(f.workspace)));
  const grant = createCapabilityGrant({ ...observationScope, workspaceRoot: f.workspace, depth: 0, allowedSkillIds: [], allowedToolNames: ["computer_read_file", "computer_write_file"] });
  const materialized = registry.materialize(grant);
  const read = async (id: string) => {
    const prepared = materialized.prepare({ id, name: "computer_read_file", arguments: { path: "source.json", select: { kind: "json", queries: [{ pointer: "" }] } } });
    return f.tracker.executeToolCall({ step: 1, toolCallId: id, toolName: "computer_read_file", replaySafe: true, publishesRuntimeResult: true }, () => prepared.execute({ grant }));
  };
  const first = await read("first");
  await fs.writeFile(join(f.workspace, "unrelated.txt"), "unrelated");
  const second = await read("second");
  assert.equal((first.value as any).runtimeObservation.integrity, "verified");
  assert.equal((first.value as any).runtimeObservation.requestKey, (second.value as any).runtimeObservation.requestKey);
  assert.equal((first.value as any).runtimeObservation.signature, (second.value as any).runtimeObservation.signature);
  await fs.writeFile(join(f.workspace, "source.json"), '{"row_count":1,"rows":[null],"dataset_complete":true}');
  const changed = await read("changed");
  assert.notEqual((first.value as any).runtimeObservation.requestKey, (changed.value as any).runtimeObservation.requestKey);
  assert.notEqual((first.value as any).runtimeObservation.signature, (changed.value as any).runtimeObservation.signature);
  const write = async (path: string) => materialized.prepare({ id: path, name: "computer_write_file", arguments: { path, mode: "create", content: "same content" } }).execute({ grant });
  const a = evidence("write-a", { value: await write("a.txt") });
  const b = evidence("write-b", { value: await write("b.txt") });
  const authoredA = { ...a, toolName: "computer_write_file" }, authoredB = { ...b, toolName: "computer_write_file" };
  assert.equal(materialProgressFromToolEvidence(authoredA), true);
  assert.equal(materialProgressFromToolEvidence(authoredB, [authoredA]), true, "a write target remains material");
  assert.equal(materialProgressFromToolEvidence(authoredA, [authoredA]), false, "receipt republication alone is not a changed product");
});

test("root value selectors exclude only kernel publication metadata and do not form a self-referential signature", () => {
  const value = { rows: [], count: 0, nullValue: null };
  const identity = createRuntimeObservation({ capability: "neutral.root", recipeVersion: "v1", implementationVersion: "v1",
    arguments: {}, dependencies: [], sourceScope: { source: "root-fixture", version: "unknown" } }, value, [{ role: "value", pointer: "" }]);
  const view = projectObservationResult({ ...value, runtimeObservation: identity, resultRef: { resultId: "publication-only" } }) as any;
  assert.equal(view.values[0].text, JSON.stringify(value));
});

test("an opaque producer cannot turn its own identity-shaped payload into trusted Runtime evidence", async () => {
  const raw = { rows: [], count: 0 };
  const forged = createRuntimeObservation({ capability: "claimed", recipeVersion: "v1", implementationVersion: "v1", arguments: {}, dependencies: [],
    sourceScope: "untrusted assertion" }, raw, [{ role: "value", pointer: "" }]);
  const events: RuntimeEvent[] = []; let turns = 0;
  const registry = new ToolRegistry([{ name: "opaque", description: "Unspecified producer", effect: "read", replaySafe: true, executionMode: "parallel",
    inputSchema: { type: "object" }, parse: value => value, execute: async () => ({ ...raw, runtimeObservation: forged }) }]);
  const grant = createCapabilityGrant({ ...observationScope, depth: 0, allowedSkillIds: [], allowedToolNames: ["opaque"] });
  const result = await runAgentLoop({ runId: grant.runId, grant, tools: registry, input: "Observe", systemPrompt: "Keep source uncertainty", maxSteps: 3,
    emit: event => { events.push(event); }, model: { limits: { contextWindowTokens: 64000, maxOutputTokens: 4096 }, complete: async () => ++turns === 1
      ? { content: "", finishReason: "tool_calls", toolCalls: [{ id: "opaque-call", name: "opaque", arguments: {} }] }
      : { content: "The source identity remains unknown", finishReason: "stop", toolCalls: [] } } });
  assert.equal(result.toolEvidence[0].runtimeObservation!.integrity, "unknown");
  assert.equal(JSON.parse(result.toolEvidence[0].result).runtimeObservation.integrity, "verified", "producer payload remains byte-semantic data");
  assert.equal((events.find(event => event.type === "tool.completed")!.data.runtimeObservation as any).integrity, "unknown");
  assert.equal(observationBasis(result.toolEvidence), observationBasis([]));
});
