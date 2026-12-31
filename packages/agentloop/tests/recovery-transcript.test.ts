import assert from "node:assert/strict";
import test from "node:test";
import { reconstructRecoveryTranscript, selectRecoveryExchanges } from "../src/runtime/recovery-transcript.ts";
import type { RecoveryEvent } from "../src/runtime/recovery-transcript.ts";
import { createDecisionCommit } from "../src/runtime/decision-ledger.ts";
import { ExecutionFailureGuard } from "../src/runtime/execution-failure-guard.ts";

const legacyReadReceipt = { schema: "agentloop.toolReceipt/v1", protocolStatus: "legacy",
  invocation: { toolCallId: "call-1", toolName: "read_file", status: "completed" }, operation: { status: "unknown" } };

function events(...items: Array<[string, Record<string, unknown>]>): RecoveryEvent[] {
  return items.map(([type, data], index) => ({ seq: index + 1, type, data }));
}

test("recovered evidence requires a matching commit, content and result reference", async () => {
  const {createHash} = await import("node:crypto");
  const resultRef = { schema:"agentloop.resultRef/v1", resultId:"rr_11111111-1111-4111-8111-111111111111" };
  const result = JSON.stringify({value:0});
  const resultSha256 = createHash("sha256").update(result).digest("hex");
  for (const variant of ["matching","missing","other","changed"]) {
    const common = {toolCallId:"read",toolName:"query",resultRef,resultSha256};
    const history = events(["plan.step.started",{stepId:"work"}],
      ["assistant.committed",{content:"",toolCalls:[{id:"read",name:"query",arguments:{}}]}],
      ["tool.result_committed",common],
      ["tool.completed",{...common,result:variant==="changed"?"{}":result}],
      ["runtime.evidence_facts_committed",{...common,schema:"agentloop.runtimeEvidenceFacts/v1",
        evidenceKinds:["source_summary"],resultSha256:variant==="other"?"x":resultSha256}]);
    const transcript = reconstructRecoveryTranscript({userInput:"Observe",stepId:"work",events:variant==="missing"?history.slice(0,-1):history});
    assert.deepEqual(transcript.toolEvidence[0]!.admittedEvidenceKinds,variant==="matching"?["source_summary"]:undefined);
  }
});

test("a replacement leaf receives only selected native exchanges from a mixed prior batch", () => {
  const transcript = reconstructRecoveryTranscript({ userInput: "Compare totals", stepId: "original", events: events(
    ["plan.step.started", { stepId: "original" }],
    ["assistant.committed", { content: "Narration includes excluded data", privateReasoningContent: "Reasoning includes excluded data", toolCalls: [
      { id: "keep", name: "query", arguments: { source: "total" } },
      { id: "exclude", name: "query", arguments: { source: "unrelated" } },
    ] }],
    ["tool.completed", { toolCallId: "keep", result: '{"total":42}' }],
    ["tool.completed", { toolCallId: "exclude", result: '{"unrelated":"private source"}' }],
    ["candidate.rejected", { output: "Rejected draft", feedback: "Do all downstream work" }],
  ) });
  const selected = selectRecoveryExchanges({ transcripts: [transcript, transcript], toolCallIds: new Set(["keep"]), userInput: "Compare totals" });
  assert.deepEqual(selected.toolEvidence.map(item => item.toolCallId), ["keep"]);
  assert.deepEqual(selected.messages.map(message => message.role), ["user", "assistant", "tool"]);
  assert.doesNotMatch(JSON.stringify(selected), /unrelated|excluded data|Rejected draft|downstream/);
  assert.match(JSON.stringify(selected), /42/);
});

test("repair ancestry replays disjoint Step exchanges with the exact committed Result identity", () => {
  const resultRef = { schema: "agentloop.resultRef/v1", resultId: "rr_11111111-1111-4111-8111-111111111111" };
  const history = events(
    ["plan.step.started", { stepId: "original" }],
    ["assistant.committed", { content: "", toolCalls: [{ id: "fetch", name: "webfetch", arguments: { url: "https://example.test" } }] }],
    ["tool.result_committed", { toolCallId: "fetch", resultRef }],
    ["tool.completed", { toolCallId: "fetch", result: '{"content":"actual source"}' }],
    ["assistant.committed", { content: "REJECTED_NAME", toolCalls: [] }],
    ["plan.step.started", { stepId: "repair" }],
    ["assistant.committed", { content: "", toolCalls: [{ id: "read", name: "read_result", arguments: { resultId: resultRef.resultId } }] }],
    ["tool.completed", { toolCallId: "read", result: '{"content":"continued source"}' }],
    ["plan.step.started", { stepId: "original", recovered: true }],
    ["assistant.committed", { content: "", toolCalls: [{ id: "resumed-read", name: "read_result", arguments: {} }] }],
    ["tool.completed", { toolCallId: "resumed-read", result: '{"content":"resumed original"}' }],
  );
  const original = reconstructRecoveryTranscript({ userInput: "verify", stepId: "original", events: history });
  const repair = reconstructRecoveryTranscript({ userInput: "verify", stepId: "repair", events: history });
  assert.deepEqual(original.toolEvidence.map((item) => item.toolCallId), ["fetch", "resumed-read"]);
  assert.deepEqual(repair.toolEvidence.map((item) => item.toolCallId), ["read"]);
  assert.deepEqual(original.toolEvidence[0]?.resultRef, resultRef);
  assert.deepEqual(JSON.parse(original.toolEvidence[0]!.result).resultRef, resultRef);
  assert.doesNotMatch(JSON.stringify(original.messages), /REJECTED_NAME|continued source/);
  assert.deepEqual(original.facts.candidateOutputs, ["REJECTED_NAME"]);
});

test("recovery preserves Step-scoped rejection decisions without replaying drafts as answers", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "Answer the requested facts", stepId: "lookup",
    events: events(
      ["plan.step.started", { stepId: "lookup" }],
      ["candidate.rejected", { output: "Raw source table", feedback: "Synthesize the requested answer." }],
      ["plan.step.started", { stepId: "other" }],
      ["candidate.rejected", { output: "Other draft", feedback: "Other gap" }],
      ["plan.step.started", { stepId: "lookup", recovered: true }],
      ["candidate.rejected", { output: "Second draft", feedback: "Keep exact fields.", noProgressBasis: "a".repeat(64) }],
    ),
  });
  assert.deepEqual(transcript.facts.candidateRejections, [
    { output: "Raw source table", feedback: "Synthesize the requested answer." },
    { output: "Second draft", feedback: "Keep exact fields." },
  ]);
  assert.doesNotMatch(JSON.stringify(transcript.messages), /Raw source table|Second draft|Other draft/);
});

test("recovery reconstructs early-dispatched tool calls whose turn never committed", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "do the thing",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["assistant.tool_call.committed", { step: 1, toolCallId: "call-1", name: "read_file", arguments: { path: "a.txt" } }],
      ["tool.completed", { step: 1, toolCallId: "call-1", toolName: "read_file", result: "hello" }],
    ),
  });

  assert.deepEqual(transcript.messages, [
    { role: "user", content: "do the thing" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: "a.txt" } }],
    },
    { role: "tool", toolCallId: "call-1", name: "read_file", content: "hello", isError: false, toolReceipt: legacyReadReceipt },
  ]);
  assert.deepEqual(transcript.toolEvidence, [
    { toolCallId: "call-1", toolName: "read_file", result: "hello", isError: false, toolReceipt: legacyReadReceipt,
      invocationStatus: "completed", operationStatus: "unknown" },
  ]);
  assert.deepEqual(transcript.facts.unfinishedToolCalls, []);
});

test("recovery preserves execution failure budgets and progress markers", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "Build the artifact",
    stepId: "build",
    events: events(
      ["plan.step.started", { stepId: "build" }],
      ["assistant.committed", { content: "", toolCalls: [
        { id: "build-1", name: "computer_run_command", arguments: { command: "python3 build.py" } },
        { id: "fix", name: "computer_write_file", arguments: { path: "build.py" } },
      ] }],
      ["tool.completed", { toolCallId: "build-1", toolName: "computer_run_command", result: '{"exitCode":1}', exitCode: 1, isError: true, operationStatus: "failed", failurePhase: "operation" }],
      ["execution.failure_observed", { toolCallId: "build-1", operationFingerprint: "fp-build", failureFamilyFingerprint: "fp-exit-1", failureClass: "nonzero_exit", gapId: "gap-1", state: "closed", decision: "continue", materialProgress: false }],
      ["tool.completed", { toolCallId: "fix", toolName: "computer_write_file", result: '{"fileChanges":[{"path":"build.py"}]}', isError: false, operationStatus: "succeeded" }],
      ["execution.failure_circuit_recovered", { toolCallId: "fix", operationFingerprint: "fp-fix", failureFamilyFingerprint: "fp-fix", failureClass: "unknown", gapId: "gap-1", state: "closed", decision: "continue", materialProgress: true }],
    ),
  });
  assert.equal(transcript.toolEvidence.find(item => item.toolCallId === "build-1")?.executionFailure?.failureClass, "nonzero_exit");
  assert.equal(transcript.toolEvidence.find(item => item.toolCallId === "fix")?.executionFailure?.materialProgress, true);
  const guard = new ExecutionFailureGuard();
  for (const evidence of transcript.toolEvidence) guard.restoreEvidence(evidence, "repair");
  assert.equal(guard.summary("gap-1").totalFailures, 0);
  assert.equal(guard.summary("gap-1").state, "closed");
});

test("recovery preserves returned command operation failure separately from invocation completion", () => {
  const result = JSON.stringify({ exitCode: 2, stdout: "", stderr: "syntax error", fileChanges: [] });
  const receipt = { schema: "agentloop.toolReceipt/v1", protocolStatus: "legacy",
    invocation: { toolCallId: "call-1", toolName: "computer_run_command", status: "completed" },
    operation: { status: "failed", exitCode: 2, reason: "nonzero_exit_code" } };
  const transcript = reconstructRecoveryTranscript({
    userInput: "build the artifact",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["assistant.committed", {
        step: 1,
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "call-1", name: "computer_run_command", arguments: { command: "node" } }],
      }],
      ["tool.completed", {
        step: 1,
        toolCallId: "call-1",
        toolName: "computer_run_command",
        result,
        invocationStatus: "completed",
        operationStatus: "failed",
        exitCode: 2,
        isError: true,
        failurePhase: "operation",
      }],
    ),
  });

  assert.deepEqual(transcript.messages.at(-1), {
    role: "tool",
    toolCallId: "call-1",
    name: "computer_run_command",
    content: result,
    isError: true,
    toolReceipt: receipt,
  });
  assert.deepEqual(transcript.toolEvidence, [{
    toolCallId: "call-1",
    toolName: "computer_run_command",
    result,
    invocationStatus: "completed",
    operationStatus: "failed",
    exitCode: 2,
    isError: true,
    failurePhase: "operation",
    toolReceipt: receipt,
  }]);
});

test("recovery marks orphan early-dispatched tool calls without an outcome as unfinished", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "do the thing",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["assistant.tool_call.committed", { step: 1, toolCallId: "call-1", name: "write_file", arguments: { path: "b.txt" } }],
    ),
  });

  assert.deepEqual(transcript.facts.unfinishedToolCalls, [
    { toolCallId: "call-1", toolName: "write_file" },
  ]);
  assert.equal(transcript.messages.length, 1); // only the user turn
});

test("recovery keeps the committed assistant path unchanged when the full checkpoint is present", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "do the thing",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["assistant.committed", { step: 1, content: "", finishReason: "tool_calls", toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: "a.txt" } }] }],
      ["tool.completed", { step: 1, toolCallId: "call-1", toolName: "read_file", result: "hello" }],
    ),
  });

  assert.deepEqual(transcript.messages, [
    { role: "user", content: "do the thing" },
    { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: "a.txt" } }] },
    { role: "tool", toolCallId: "call-1", name: "read_file", content: "hello", isError: false, toolReceipt: legacyReadReceipt },
  ]);
});

test("recovery preserves committed provider reasoning continuation", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "repair the rejected candidate",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["assistant.committed", {
        step: 1,
        content: "",
        finishReason: "tool_calls",
        reasoningContent: "opaque-thinking-state",
        toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: "a.txt" } }],
      }],
      ["tool.completed", { step: 1, toolCallId: "call-1", toolName: "read_file", result: "hello" }],
    ),
  });

  assert.deepEqual(transcript.messages[1], {
    role: "assistant",
    content: "",
    toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: "a.txt" } }],
    reasoningContent: "opaque-thinking-state",
  });
});

test("recovery restores hidden provider reasoning from the private checkpoint field", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "resume the tool call",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["assistant.committed", {
        step: 1,
        content: "",
        finishReason: "tool_calls",
        privateReasoningContent: "opaque-hidden-thinking-state",
        toolCalls: [{ id: "call-1", name: "read_file", arguments: { path: "a.txt" } }],
      }],
      ["tool.completed", { step: 1, toolCallId: "call-1", toolName: "read_file", result: "hello" }],
    ),
  });

  assert.equal(transcript.messages[1]?.role, "assistant");
  assert.equal(
    (transcript.messages[1] as { reasoningContent?: string } | undefined)?.reasoningContent,
    "opaque-hidden-thinking-state",
  );
});

test("recovery preserves tool failure phase for prepare and execute failures", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "do the thing",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["assistant.committed", {
        step: 1,
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "call-prepare", name: "write_file", arguments: { path: "a.txt" } },
          { id: "call-execute", name: "run_step", arguments: { action: "build" } },
        ],
      }],
      ["tool.rejected", { step: 1, toolCallId: "call-prepare", toolName: "write_file", reason: "invalid args", failurePhase: "prepare" }],
      ["tool.failed", { step: 1, toolCallId: "call-execute", toolName: "run_step", error: "spawn . EACCES" }],
    ),
  });

  assert.deepEqual(transcript.toolEvidence, [
    {
      toolCallId: "call-prepare",
      toolName: "write_file",
      result: "invalid args",
      invocationStatus: "rejected",
      operationStatus: "unknown",
      isError: true,
      failurePhase: "prepare",
      toolReceipt: { schema: "agentloop.toolReceipt/v1", protocolStatus: "legacy",
        invocation: { toolCallId: "call-prepare", toolName: "write_file", status: "rejected" }, operation: { status: "unknown" } },
    },
    {
      toolCallId: "call-execute",
      toolName: "run_step",
      result: "spawn . EACCES",
      invocationStatus: "failed",
      operationStatus: "unknown",
      isError: true,
      failurePhase: "execute",
      toolReceipt: { schema: "agentloop.toolReceipt/v1", protocolStatus: "legacy",
        invocation: { toolCallId: "call-execute", toolName: "run_step", status: "failed" }, operation: { status: "unknown" } },
    },
  ]);
});

test("recovery keeps truncated or malformed tool calls out of the provider transcript", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "build the deck",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["assistant.committed", {
        step: 1,
        content: "I will write the deck.",
        finishReason: "length",
        toolCalls: [{ id: "call-partial", name: "write_file", arguments: "{\"path\":\"deck.js\"" }],
        providerReplayableToolCallIds: [],
      }],
      ["tool.rejected", {
        step: 1,
        toolCallId: "call-partial",
        toolName: "write_file",
        reason: "Tool call was not executed because the model response hit its output limit",
        failurePhase: "runtime",
      }],
    ),
  });

  assert.deepEqual(transcript.messages, [{ role: "user", content: "build the deck" }]);
  assert.deepEqual(transcript.toolEvidence, [{
    toolCallId: "call-partial",
    toolName: "write_file",
    result: "Tool call was not executed because the model response hit its output limit",
    invocationStatus: "rejected",
    operationStatus: "unknown",
    isError: true,
    failurePhase: "runtime",
    toolReceipt: { schema: "agentloop.toolReceipt/v1", protocolStatus: "legacy",
      invocation: { toolCallId: "call-partial", toolName: "write_file", status: "rejected" }, operation: { status: "unknown" } },
  }]);
  assert.deepEqual(transcript.facts.unfinishedToolCalls, []);
});

test("recovery resolves selected HIL options from the persisted waiting-request snapshot", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "查询企业信息",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["run.waiting_user", {
        requestId: "request-1",
        request: {
          schema: "agentloop.humanLoopRequest/v1",
          kind: "selection",
          title: "请选择企业",
          prompt: "请选择要继续查询的企业主体。",
          responseSchema: {
            type: "select",
            minSelections: 1,
            maxSelections: 1,
            options: [{
              id: "company-1",
              label: "中国平安保险（集团）股份有限公司",
              description: "统一社会信用代码：91440300100012316L",
              evidenceRefs: ["search-result-1"],
            }],
          },
        },
      }],
      ["human_loop.answered", { requestId: "request-1", value: ["company-1"] }],
    ),
  });

  assert.deepEqual(transcript.messages.at(-1), {
    role: "user",
    content: "Human-in-the-Loop resolution: " + JSON.stringify({
      schema: "agentloop.humanLoopResolution/v1",
      request: {
        kind: "selection",
        title: "请选择企业",
        prompt: "请选择要继续查询的企业主体。",
        responseSchema: { type: "select" },
      },
      value: ["company-1"],
      selectedOptions: [{
        id: "company-1",
        label: "中国平安保险（集团）股份有限公司",
        description: "统一社会信用代码：91440300100012316L",
        evidenceRefs: ["search-result-1"],
      }],
    }),
  });
});

test("recovery keeps the legacy raw HIL value when historical events lack a request snapshot", () => {
  const transcript = reconstructRecoveryTranscript({
    userInput: "do the thing",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["human_loop.answered", { requestId: "old-request", value: ["option-1"] }],
    ),
  });

  assert.deepEqual(transcript.messages.at(-1), {
    role: "user",
    content: "Human-in-the-Loop response: [\"option-1\"]",
  });
});

test("recovery restores the durable decision ledger without converting it into a mutable user turn", () => {
  const commit = createDecisionCommit({
    requestId: "request-1", requestRevision: 1, stepId: "step-1",
    selectedOptions: [{ id: "selected", label: "Selected", identityRefs: ["identity-1"] }],
  });
  const transcript = reconstructRecoveryTranscript({
    userInput: "do the thing",
    stepId: "step-1",
    events: events(
      ["plan.step.started", { stepId: "step-1" }],
      ["decision.committed", { commit }],
    ),
  });
  assert.deepEqual(transcript.facts.decisionLedger, [commit]);
});
