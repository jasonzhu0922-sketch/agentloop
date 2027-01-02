import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ComputerExecutor } from "../src/computer/computer-executor.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import { AppError } from "../src/shared/errors.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";
import { ArtifactRepairProgress } from "../src/runtime/artifact-repair-progress.ts";
import { deriveCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import type { AgentLoopToolEvidence } from "../src/runtime/contracts.ts";

test("artifact hints alone do not start repair checkpoints for source work", () => {
  for (const ownership of [undefined, "required", "target"]) {
    const policy = { ...runtimeStepToolProgressPolicy(["source_summary"]),
      expectedArtifactKind: "document" as const, expectedArtifactFormat: "markdown",
      ...(ownership === "required" ? { artifactDeliveryRequired: true } : {}),
      ...(ownership === "target" ? { artifactTargets: [{ id: "report", kind: "document" as const, format: "markdown", terminalRequired: true }] } : {}),
    };
    const monitor = new ArtifactRepairProgress();
    const evidence: AgentLoopToolEvidence[] = [];
    for (let turn = 1; turn <= 12; turn += 1) {
      const item: AgentLoopToolEvidence = { toolCallId: `failure-${turn}`, toolName: "computer_run_command",
        isError: true, failurePhase: "operation", operationStatus: "failed", result: "Computation failed" };
      evidence.push(item);
      const checkpoint = monitor.observe({ policy, latestEvidence: [item], toolEffect: () => "write",
        view: deriveCurrentDecisionView({ runId: "source", evidence: deriveRuntimeStepEvidenceState({ policy, evidence }), toolEvidence: evidence }) });
      assert.equal(checkpoint, undefined);
    }
  }
});

test("only attempts on the same admitted production target spend its repair window", () => {
  const policy = { ...runtimeStepToolProgressPolicy(["artifact_path"]), artifactTargets: ["a", "b"].map(id =>
    ({ id, kind: "document" as const, format: "markdown", terminalRequired: true })) };
  const monitor = new ArtifactRepairProgress();
  const evidence: AgentLoopToolEvidence[] = [];
  const attempt = (target?: string, success = false) => {
    const item = { toolName: "mixed_operation", toolCallId: String(evidence.length), isError: !success, result: "{}" };
    evidence.push(item);
    return monitor.observe({ policy, latestEvidence: [item], toolEffect: () => "write",
      productionTargets: () => target ? [target] : [],
      view: deriveCurrentDecisionView({ runId: "mixed", evidence: deriveRuntimeStepEvidenceState({ policy, evidence }), toolEvidence: evidence }) });
  };
  for (let n = 1; n <= 10; n++) {
    const checkpoint = attempt("a");
    assert.equal(checkpoint?.turnsWithoutDeliveryProgress, n);
    assert.equal(checkpoint?.assessmentRequired, n >= 10);
    assert.equal(attempt(), undefined);
    assert.equal(attempt("foreign"), undefined);
    assert.equal(attempt(undefined, true), undefined);
    if (n === 5) assert.equal(attempt("b")?.turnsWithoutDeliveryProgress, 1);
  }
});

test("argument preparation failures never start an artifact repair episode", () => {
  const policy = { ...runtimeStepToolProgressPolicy(["artifact_path", "artifact_acceptance"]), artifactDeliveryRequired: true };
  const monitor = new ArtifactRepairProgress();
  const evidence: AgentLoopToolEvidence[] = [];
  for (let n = 0; n < 15; n += 1) {
    const item: AgentLoopToolEvidence = { toolCallId: `prepare-${n}`, toolName: "computer_run_command", isError: true,
      failurePhase: "prepare", invocationStatus: "rejected", operationStatus: "not_started", result: "Arguments rejected before execution" };
    evidence.push(item);
    assert.equal(monitor.observe({ policy, latestEvidence: [item], toolEffect: () => "write",
      productionTargets: () => ["deck"],
      view: deriveCurrentDecisionView({ runId: "prepare", evidence: deriveRuntimeStepEvidenceState({ policy, evidence }), toolEvidence: evidence }) }), undefined);
  }
  const failed: AgentLoopToolEvidence = { toolCallId: "executed", toolName: "computer_run_command", isError: true,
    failurePhase: "operation", operationStatus: "failed", result: "Build actually failed" };
  evidence.push(failed);
  assert.equal(monitor.observe({ policy, latestEvidence: [failed], toolEffect: () => "write",
    view: deriveCurrentDecisionView({ runId: "prepare", evidence: deriveRuntimeStepEvidenceState({ policy, evidence }), toolEvidence: evidence }) }), undefined);
});

test("accepted current artifacts checkpoint repeated non-progress while another receipt remains missing", () => {
  const policy = { ...runtimeStepToolProgressPolicy(["artifact_path", "artifact_non_empty", "source_summary"]),
    artifactDeliveryRequired: true, expectedArtifactKind: "document", expectedArtifactFormat: "html" };
  const artifact = { path: "reports/final.html", bytes: 800, sha256: "a".repeat(64) };
  const evidence: AgentLoopToolEvidence[] = [
    { toolCallId: "write", toolName: "computer_write_file", isError: false, result: JSON.stringify(artifact) },
    { toolCallId: "verify", toolName: "verify_artifact_acceptance", isError: false,
      result: JSON.stringify({ schema: "agentloop.artifactAcceptance/v1", verdict: "accepted", artifact: { ...artifact, kind: "html" },
        evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "artifact_acceptance"], caveated: [], failed: [] } }) },
  ];
  const monitor = new ArtifactRepairProgress();
  const state = deriveRuntimeStepEvidenceState({ policy, evidence })!;
  assert.equal(state.workProduct.status, "accepted");
  assert.deepEqual(state.missingToolEvidenceKinds, ["source_summary"]);
  for (let turn = 1; turn <= 5; turn += 1) {
    const item = { toolCallId: `repeat-${turn}`, toolName: "bind_delivery_target", isError: false,
      operationStatus: "succeeded" as const, result: JSON.stringify({ schema: "agentloop.deliverySelection/v1", outputBindings: [{ targetId: "report", path: artifact.path }] }) };
    evidence.push(item);
    const checkpoint = monitor.observe({ policy, latestEvidence: [item], toolEffect: () => "read",
      view: deriveCurrentDecisionView({ runId: "accepted-gap", evidence: deriveRuntimeStepEvidenceState({ policy, evidence }), toolEvidence: evidence }) });
    assert.equal(checkpoint?.turnsWithoutDeliveryProgress, turn);
    assert.equal(checkpoint?.warning, turn >= 3);
    assert.equal(checkpoint?.assessmentRequired, turn >= 5);
    assert.deepEqual(checkpoint?.missingEvidenceKinds, ["source_summary"]);
  }
});

test("artifact repair tracks delivery milestones rather than changing file hashes, tool IDs, or error text", () => {
  const policy = { ...runtimeStepToolProgressPolicy(["artifact_path", "artifact_non_empty", "artifact_acceptance"]),
    artifactTargets: [{ id: "deck", kind: "presentation", format: "pptx", terminalRequired: true }], artifactDeliveryRequired: true, expectedArtifactKind: "presentation", expectedArtifactFormat: "pptx" };
  const monitor = new ArtifactRepairProgress();
  const evidence: AgentLoopToolEvidence[] = [];
  const observe = (item: AgentLoopToolEvidence) => {
    evidence.push(item);
    return monitor.observe({ policy, productionTargets: () => item.toolName === "observe" ? [] : ["deck"], toolEffect: name => name === "observe" ? "read" : "write", latestEvidence: [item],
      view: deriveCurrentDecisionView({ runId: "repair", evidence: deriveRuntimeStepEvidenceState({ policy, evidence }), toolEvidence: evidence }) });
  };
  for (let n = 0; n < 23; n += 1) {
    assert.equal(observe({ toolCallId: `author-${n}`, toolName: "computer_write_file", isError: false,
      result: JSON.stringify({ path: `parts/${n}.json`, bytes: 30, sha256: n.toString(16).padStart(64, "0") }) }), undefined,
    "Multi-part authoring without a failed mutation must not spend a repair window");
  }
  for (let n = 1; n <= 10; n += 1) {
    const checkpoint = observe(n % 3 === 1
      ? { toolCallId: `failed-${n}`, toolName: "computer_run_command", isError: true, operationStatus: "failed", result: `Different error ${n}` }
      : { toolCallId: `changed-${n}`, toolName: "computer_patch_file", isError: false,
        result: JSON.stringify({ path: `variants/source-${n}.cjs`, after: { bytes: 500 + n, sha256: n.toString(16).padStart(64, "0") } }) });
    assert.equal(checkpoint?.turnsWithoutDeliveryProgress, n);
    assert.equal(checkpoint?.warning, n >= 6);
    assert.equal(checkpoint?.assessmentRequired, n >= 10);
  }
  const produced = observe({ toolCallId: "produced", toolName: "computer_write_file", isError: false,
    result: JSON.stringify({ path: "deck.pptx", bytes: 1000, sha256: "a".repeat(64), artifactKind: "presentation" }) });
  assert.equal(produced, undefined, "The bound production call produced the deliverable");
  assert.equal(observe({ toolCallId: "failed-verification", toolName: "verify", isError: true, result: "invalid" })?.turnsWithoutDeliveryProgress, 1);
  assert.equal(observe({ toolCallId: "read", toolName: "observe", isError: false, result: "read existing source" }), undefined);
  assert.equal(observe({ toolCallId: "accepted", toolName: "verify_artifact_acceptance", isError: false,
    result: JSON.stringify({ schema: "agentloop.artifactAcceptance/v1", verdict: "accepted",
      artifact: { path: "deck.pptx", bytes: 1000, sha256: "a".repeat(64), kind: "presentation" },
      evidenceKinds: { satisfied: ["artifact_path", "artifact_non_empty", "artifact_acceptance"], caveated: [], failed: [] },
      checks: [{ id: "package-openable", status: "passed" }] }) }), undefined);
  assert.equal(observe({ toolCallId: "irrelevant-failure", toolName: "build-probe", isError: true, result: "auxiliary failure" }), undefined,
    "An accepted delivery follows the normal completion path, without an incomplete checkpoint candidate");
});

test("changing repair operations exhausts the local window through Assessment with canonical evidence intact", async () => {
  const events: any[] = [];
  let modelTurns = 0, assessed = 0;
  const policy = { ...runtimeStepToolProgressPolicy(["artifact_path", "artifact_non_empty", "artifact_acceptance"]),
    artifactTargets: [{ id: "deck", terminalRequired: true }], artifactDeliveryRequired: true, expectedArtifactKind: "presentation", expectedArtifactFormat: "pptx" };
  await assert.rejects(() => runAgentLoop({ runId: "repair", input: "Produce the deck.", systemPrompt: "Build a deck.", maxSteps: 64,
    deferFailureReport: true, progressPolicy: policy,
    grant: { actorUserId: "user", runId: "repair", depth: 0, allowedToolNames: new Set(["build", "patch"]),
      allowedSkillIds: new Set(), visibleDirectories: [], uploadedSources: [], skillExecutionRoots: [] },
    tools: new ToolRegistry([
      { name: "build", productionTargets: () => ["deck"], effect: "write", description: "Build", inputSchema: { type: "object" }, executionMode: "exclusive", replaySafe: false,
        parse: value => value, execute: async () => ({ exitCode: 1, stderr: `syntax error ${modelTurns}` }) },
      { name: "patch", productionTargets: () => ["deck"], effect: "write", description: "Patch", inputSchema: { type: "object" }, executionMode: "exclusive", replaySafe: false,
        parse: value => value, execute: async () => ({ path: "source.json", before: { sha256: "a".repeat(64) }, after: { bytes: 200 + modelTurns, sha256: modelTurns.toString(16).padStart(64, "0") } }) },
    ]),
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      modelTurns += 1;
      assert.equal(request.tools.length, 2, "The checkpoint must not narrow authorization");
      if (modelTurns > 6) assert.match(request.runtimeContext?.content ?? "", /local repair turns without new delivery evidence/);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `operation-${modelTurns}`, name: modelTurns % 3 === 1 ? "build" : "patch", arguments: { revision: modelTurns } }] };
    } },
    evaluateCandidate: async context => {
      assessed += 1;
      assert.equal(context.toolEvidence.length, 10);
      assert.equal(context.toolEvidence[0]!.toolCallId, "operation-1");
      assert.match(context.output, /not yet complete/);
      return { approved: false, feedback: "The requested artifact remains missing; reuse the source and change the construction plan.",
        failedBoundary: { stepId: "build-deck", missingEvidenceKinds: ["artifact_path", "artifact_acceptance"],
          violatedSkillRequirements: [], reusableEvidenceRefs: ["operation-2"], suggestedRepairShape: "repair_leaf" } };
    }, emit: event => { events.push(event); },
  }), error => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, "STEP_NOT_COMPLETED");
    assert.equal(error.details?.reason, "artifact_repair_no_progress");
    assert.equal(error.details?.repairExhausted, true);
    assert.equal((error.details?.failedBoundary as any).stepId, "build-deck");
    return true;
  });
  assert.equal(modelTurns, 10);
  assert.equal(assessed, 1);
  assert.equal(events.some(event => event.type === "loop.limit_exceeded"), false);
  const checkpoints = events.filter(event => event.type === "loop.artifact_repair_checkpoint");
  assert.equal(checkpoints.filter(event => event.data.warning).length, 5);
  const restored = new ArtifactRepairProgress(checkpoints.slice(0,9));
  const last = {toolCallId:"after-restart",toolName:"build",isError:true,result:"{}"};
  const resumed = restored.observe({policy,latestEvidence:[last],toolEffect:()=>"write",productionTargets:()=>["deck"],
    view:deriveCurrentDecisionView({runId:"repair",evidence:deriveRuntimeStepEvidenceState({policy,evidence:[last]}),toolEvidence:[last]})});
  assert.equal(resumed?.turnsWithoutDeliveryProgress,10);
  assert.equal(resumed?.assessmentRequired,true);
});

test("unbound executable failures and successes belong to the ordinary guard", () => {
  const policy = { ...runtimeStepToolProgressPolicy(["artifact_path", "artifact_acceptance"]), artifactDeliveryRequired: true,
    expectedArtifactKind: "presentation", expectedArtifactFormat: "pptx" };
  const monitor = new ArtifactRepairProgress();
  const evidence: AgentLoopToolEvidence[] = [];
  const run = (id: string, script: string, ok: boolean) => {
    const item = { toolCallId: id, toolName: "computer_run_command", isError: !ok,
      result: JSON.stringify({ exitCode: ok ? 0 : 1, executionReceipt: { schema: "agentloop.commandExecutionReceipt/v1", startState: "started", completionState: "exited" } }) };
    evidence.push(item);
    return monitor.observe({ policy, latestEvidence: [item], toolEffect: () => "write",
      productionTargets: () => [],
      view: deriveCurrentDecisionView({ runId: "retry", evidence: deriveRuntimeStepEvidenceState({ policy, evidence }), toolEvidence: evidence }) });
  };
  assert.equal(run("failed", "assemble.cjs", false), undefined);
  assert.equal(run("unrelated", "print-diagnostics.cjs", true), undefined);
  assert.equal(run("recovered", "assemble.cjs", true), undefined);
});

test("stale patch recovery binds current content, supports a reviewed repair, and stays stale after another edit", async t => {
  const root = await mkdtemp(join(tmpdir(), "patch-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executor = new ComputerExecutor(root, { fileRevisionScope: "run-recovery" });
  const original = await executor.writeFile("source.cjs", "before\nneedle\nafter\n", "create");
  await writeFile(join(root, "source.cjs"), "new header\nbefore\nneedle\nafter\n");
  let recovery: any;
  await assert.rejects(() => executor.patchFile({ path: "source.cjs", baseRevisionId: original.revisionId!,
    hunks: [{ startLine: 2, expectedLines: ["needle"], replacementLines: ["fixed"] }] }), error => {
    assert.ok(error instanceof AppError);
    recovery = error.details?.patchRecovery;
    assert.equal(recovery.schema, "agentloop.patchRecovery/v1");
    assert.equal(recovery.path, "source.cjs");
    assert.deepEqual(recovery.hunks[0].candidateStartLines, [3]);
    assert.match(recovery.hunks[0].ranges[0].content, /new header/);
    assert.match(recovery.current.revisionId, /^rev_/);
    return true;
  });
  const fixed = await executor.patchFile({ path: "source.cjs", baseRevisionId: recovery.current.revisionId,
    hunks: [{ match: "unique", expectedLines: ["needle"], replacementLines: ["fixed"] }] });
  assert.notEqual(fixed.revisionId, recovery.current.revisionId);
  assert.equal(await readFile(join(root, "source.cjs"), "utf8"), "new header\nbefore\nfixed\nafter\n");
  await assert.rejects(() => executor.patchFile({ path: "source.cjs", baseRevisionId: recovery.current.revisionId,
    hunks: [{ match: "unique", expectedLines: ["fixed"], replacementLines: ["wrong"] }] }),
  error => error instanceof AppError && error.details?.failureKind === "patch_revision_stale");
});

test("failed patch recovery survives the real loop transcript and next model decision", async t => {
  const root = await mkdtemp(join(tmpdir(), "patch-loop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executor = new ComputerExecutor(root, { fileRevisionScope: "run-recovery" });
  const original = await executor.writeFile("source.cjs", "header\nneedle\n", "create");
  let turn = 0, failedEvent: any;
  const result = await runAgentLoop({ runId: "run-recovery", systemPrompt: "Repair the source.", input: "Repair needle.",
    grant: { actorUserId: "user", runId: "run-recovery", depth: 0, allowedToolNames: new Set(["computer_patch_file"]),
      allowedSkillIds: new Set(), visibleDirectories: [], uploadedSources: [], skillExecutionRoots: [] },
    tools: new ToolRegistry([{ capabilities: builtinToolCapabilities("workspace_artifact_write"),  name: "computer_patch_file", description: "Patch a file", inputSchema: { type: "object" },
      parse: value => value as Parameters<ComputerExecutor["patchFile"]>[0], execute: async (_context, value) => executor.patchFile(value) }]),
    maxSteps: 4,
    emit: event => { if (event.type === "tool.failed") failedEvent = event; },
    model: { limits: TEST_MODEL_LIMITS, complete: async request => {
      turn += 1;
      if (turn === 3) return { content: "Source repaired.", finishReason: "stop", toolCalls: [] };
      const recovery = turn === 2 ? JSON.parse(request.messages.filter(message => message.role === "tool").at(-1)!.content!).patchRecovery : undefined;
      if (recovery) assert.deepEqual(recovery.hunks[0].candidateStartLines, [2]);
      return { content: "", finishReason: "tool_calls", toolCalls: [{ id: `patch-${turn}`, name: "computer_patch_file",
        arguments: { path: "source.cjs", baseRevisionId: recovery?.current.revisionId ?? original.revisionId,
          hunks: [turn === 1 ? { startLine: 1, expectedLines: ["needle"], replacementLines: ["fixed"] }
            : { match: "unique", expectedLines: ["needle"], replacementLines: ["fixed"] }] } }] };
    } },
  });
  assert.equal(result.output, "Source repaired.");
  assert.equal(JSON.parse(failedEvent.data.error).patchRecovery.schema, "agentloop.patchRecovery/v1");
  assert.equal(await readFile(join(root, "source.cjs"), "utf8"), "header\nfixed\n");
});

test("independent edits resolve in any order while fragment recovery and overlaps never change the file", async t => {
  const root = await mkdtemp(join(tmpdir(), "patch-order-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executor = new ComputerExecutor(root, { fileRevisionScope: "patch-order" });
  const text = "heading\n  long value here\ntail\n";
  const source = await executor.writeFile("notes.txt", text, "create");
  const patch = { path: "notes.txt", baseRevisionId: source.revisionId! };
  const end = { match: "unique" as const, expectedLines: ["tail"], replacementLines: ["done"] };
  const start = { match: "unique" as const, expectedLines: ["heading"], replacementLines: ["title", "subtitle"] };
  await assert.rejects(executor.patchFile({ ...patch, hunks: [end, { ...start, expectedLines: ["long value"] }] }), error => {
    assert.ok(error instanceof AppError);
    const hunk = (error.details?.patchRecovery as any).hunks[0];
    assert.equal(hunk.hunkIndex, 1);
    assert.deepEqual(hunk.candidateStartLines, []);
    assert.equal(hunk.matchCount, 0);
    assert.match(hunk.ranges[0].content, /  long value here/);
    return true;
  });
  for (const other of [
    { startLine: 2, expectedLines: ["  long value here", "tail"], replacementLines: [] },
    { startLine: 3, expectedLines: [], replacementLines: ["extra"] },
  ]) await assert.rejects(executor.patchFile({ ...patch, hunks: [end, other] }), /overlap/);
  assert.equal(await readFile(join(root, "notes.txt"), "utf8"), text);
  const result = await executor.patchFile({ ...patch, hunks: [end, start,
    { startLine: 2, expectedLines: ["  long value here"], replacementLines: ["value"] }] });
  assert.deepEqual(result.hunks.map(h => h.startLine), [3, 1, 2]);
  assert.equal(await readFile(join(root, "notes.txt"), "utf8"), "title\nsubtitle\nvalue\ndone\n");
});

test("bounded patch recovery prioritizes the failed hunk after the first four hunks", async t => {
  const root = await mkdtemp(join(tmpdir(), "patch-recovery-hunks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executor = new ComputerExecutor(root, { fileRevisionScope: "run-recovery" });
  const source = await executor.writeFile("source.txt", "one\ntwo\nthree\nfour\nactual\n", "create");
  await assert.rejects(() => executor.patchFile({ path: "source.txt", baseRevisionId: source.revisionId!,
    hunks: ["one", "two", "three", "four", "wrong"].map((line, index) => ({
      startLine: index + 1, expectedLines: [line], replacementLines: [line.toUpperCase()],
    })) }), error => {
    assert.ok(error instanceof AppError);
    const recovery = error.details?.patchRecovery as any;
    assert.equal(recovery.hunks.length, 4);
    assert.equal(recovery.hunks[0].hunkIndex, 4);
    assert.match(recovery.hunks[0].ranges[0].content, /actual/);
    assert.equal(recovery.hunksTruncated, true);
    return true;
  });
  assert.equal(await readFile(join(root, "source.txt"), "utf8"), "one\ntwo\nthree\nfour\nactual\n");
});

test("generation and in-place transformation retain operation results without creating calculation rerun obligations", async t => {
  const root = await mkdtemp(join(tmpdir(), "command-contract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executor = new ComputerExecutor(root, { executableAliases: { "trusted-node": process.execPath } });
  const policy = runtimeStepToolProgressPolicy(["source_summary"]);
  await executor.writeFile("generate.cjs", `require('fs').writeFileSync('spec.json','{"value":1}');console.log(JSON.stringify({schema:'agentloop.commandComputation/v1',inputRefs:[],facts:{created:true}}));`, "create");
  const generation = await executor.runCommand({ command: "trusted-node", args: ["generate.cjs"], cwd: ".", timeoutMs: 2000 });
  assert.equal(generation.exitCode, 0);
  assert.ok(generation.fileChanges.some(change => change.path === "spec.json" && change.changeType === "created"));
  assert.equal(generation.computationReceipt, undefined);
  assert.deepEqual(generation.computationEvidenceFailure, { kind: "missing_inputs", remedy: "repair_command_contract" });
  const state = (result: unknown) => deriveRuntimeStepEvidenceState({ policy,
    evidence: [{ toolCallId: "operation", toolName: "computer_run_command", isError: false, result: JSON.stringify(result) }] })!;
  assert.equal(state(generation).pendingComputation, undefined);
  assert.equal(Object.hasOwn(state(generation)!, "nextAction"), false);
  assert.match(state(generation).instruction, /Do not repeat a successful mutation solely/i);
  assert.ok(state(generation).missingToolEvidenceKinds.includes("source_summary"), "Rejected computation cannot satisfy the evidence requirement");
  await assert.rejects(() => executor.runCommand({ command: "trusted-node", args: ["generate.cjs"], cwd: ".", timeoutMs: 2000,
    computationInputs: [{ path: "generate.cjs" }] }), /executable entrypoint is not a computation data input/);
  await executor.writeFile("transform.cjs", "require('fs').writeFileSync('spec.json','{\"value\":2}');console.log('transformed');", "create");
  const transformed = await executor.runCommand({ command: "trusted-node", args: ["transform.cjs"], cwd: ".", timeoutMs: 2000,
    computationInputs: [{ path: "spec.json" }] });
  assert.equal(transformed.exitCode, 0);
  assert.equal(transformed.computationEvidenceFailure?.kind, "input_changed");
  assert.equal(transformed.computationReceipt, undefined);
  assert.equal(state(transformed).pendingComputation, undefined);
  assert.equal(await readFile(join(root, "spec.json"), "utf8"), '{"value":2}');
  const corrected = await executor.runCommand({ command: "trusted-node", args: ["transform.cjs"], cwd: ".", timeoutMs: 2000 });
  assert.equal(corrected.computationEvidenceError, undefined);
  assert.equal(corrected.computationReceipt, undefined);
  await executor.writeFile("compute.cjs", `const value=JSON.parse(require('fs').readFileSync('spec.json')).value;console.log(JSON.stringify({schema:'agentloop.commandComputation/v1',inputRefs:[{path:'spec.json'}],facts:{double:value*2}}));`, "create");
  const computed = await executor.runCommand({ command: "trusted-node", args: ["compute.cjs"], cwd: ".", timeoutMs: 2000,
    computationInputs: [{ path: "spec.json" }] });
  assert.deepEqual(computed.computationReceipt?.facts, { double: 4 });
  assert.equal(computed.computationEvidenceError, undefined);
  await executor.writeFile("save.cjs", `const value=JSON.parse(require('fs').readFileSync('spec.json')).value;require('fs').writeFileSync('derived.json',JSON.stringify({double:value*2}));console.log('saved');`, "create");
  const saved = await executor.runCommand({ command: "trusted-node", args: ["save.cjs"], cwd: ".", timeoutMs: 2000,
    computationInputs: [{ path: "spec.json" }] });
  assert.equal(saved.exitCode, 0);
  assert.equal(saved.computationReceipt, undefined);
  assert.deepEqual(saved.computationEvidenceFailure, { kind: "invalid_output", remedy: "repair_command_contract" });
  assert.match(saved.computationEvidenceError!, /expectedSha256/);
  const output = saved.fileChanges.find(change => change.path === "derived.json");
  assert.ok(output?.sha256);
  assert.equal(state(saved).pendingComputation, undefined);
  assert.ok(state(saved).missingToolEvidenceKinds.includes("source_summary"));
  assert.equal(await readFile(join(root, output.path), "utf8"), '{"double":4}');
});
