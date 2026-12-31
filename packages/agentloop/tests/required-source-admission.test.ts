import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { GraphDecisionRuntime, compilePlanDraft } from "../src/planning/planner.ts";
import { admitPlan } from "../src/planning/admission.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { planningCapabilitiesFromTools } from "../src/planning/step-execution-binding.ts";
import { TEST_MODEL_LIMITS } from "./runtime-test-helpers.ts";

const tools = ["requested", "unrelated"].map(id => ({ name: `mcp_${id}_lookup`, description: "Read source values",
  capabilities: builtinToolCapabilities("external_api_call"), source: { id, transport: "mcp",  } }));
test("sharing a capability ID never transfers a producer declaration to an undeclared operation", () => {
  const unbound = { name:"opaque", description:"opaque", source:{ id:"foreign" },
    capabilities:[{ id:"external_api_call", category:"query" }] };
  const catalog = planningCapabilitiesFromTools([unbound]);
  assert.deepEqual(catalog.find(item => item.id === "external_api_call")?.produces, []);
  assert.deepEqual(catalog.find(item => item.id === "authorized_tool_use")?.produces, []);
});

const goal = "Use requested to look up the supplied coordinates unchanged and report the returned result.";
function state(required = "requested") {
  return createCanonicalRunState({ runId: "source-boundary", userInput: goal, requiredToolSourceIds: [required],
    understanding: understandTask({ objective: goal, evidenceDemand: "strict_user_source", resolvedTaskIntent: {
      schema: "agentloop.conversationTaskIntent/v1", operation: "analysis", requiresExecution: true,
      deliverables: [{ targetId: "answer", purpose: goal, expectedArtifactCount: 1, action: "none", kind: "none", surface: "conversation" }],
    } }) });
}

test("original generic API first draft admits once and binds only the canonical user source", async () => {
  const canonicalState = state(); let calls = 0;
  const task = { runId: canonicalState.runId, canonicalState, availableSkills: [], availableTools: tools,
    availableToolNames: tools.map(tool => tool.name), availableCapabilities: planningCapabilitiesFromTools(tools) };
  const planner = new GraphDecisionRuntime(testPlanner, { limits: TEST_MODEL_LIMITS, async complete() {
    calls++;
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "first", name: "submit_outcome_plan", arguments: {
      schema: "agentloop.planDraft/v2", shape: "single_leaf", leaves: [{ key: "lookup", objective: goal,
        targetIds: ["answer"], role: "produce", execution: { kind: "capabilities", capabilityIds: ["external_api_call", "conversation_delivery"] } }],
    } }] };
  } }, { maxPlanningTurns: 1 });
  const proposal = await planner.plan(task);
  const plan = admitPlan({ ...task, proposal, availableToolNames: new Set(task.availableToolNames) });
  const step = plan.steps[0]!;
  assert.equal(calls, 1);
  assert.deepEqual(step.executionBinding.requiredToolSourceIds, ["requested"]);
  assert.deepEqual(step.executionBinding.resolvedToolNames, ["mcp_requested_lookup"]);
  assert.ok(step.executionBinding.evidenceProducers.some(p => p.evidenceKind === "source_summary"
    && p.resolvedToolNames.includes("mcp_requested_lookup")));
  assert.equal(step.evidence, undefined, "binding a source is not an observation or acceptance");
  assert.equal(canonicalState.targets.answer!.status, "open");
  for (const required of ["missing", "unrelated"]) {
    const available = required === "unrelated" ? tools.slice(0, 1) : tools;
    assert.throws(() => admitPlan({ ...task, canonicalState: { ...canonicalState, intent: { ...canonicalState.intent, requiredToolSourceIds: [required] } }, proposal,
      availableTools: available, availableToolNames: new Set(available.map(tool => tool.name)),
      availableCapabilities: planningCapabilitiesFromTools(available) }), /ToolSource|source-grounding|unavailable/);
  }
  assert.throws(() => admitPlan({ ...task, proposal: { ...proposal,
    steps: proposal.steps.map(s => ({ ...s, requiredCapabilities: ["conversation_delivery"] })) },
    availableToolNames: new Set(task.availableToolNames) }), /ToolSource|source-grounding/,
    "user text cannot turn a conversation-only method into source acquisition");
});

test("source coverage follows each actual resolved method, never all authorized sources", () => {
  const catalog = planningCapabilitiesFromTools([...tools,
    { capabilities: builtinToolCapabilities("workspace_file_read", "workspace_structured_artifact_read"),  name: "computer_read_file", description: "Read workspace" }]);
  assert.deepEqual(catalog.find(c => c.id === "external_api_call")!.sourceIds, ["requested", "unrelated"]);
  assert.equal(catalog.find(c => c.id === "conversation_delivery")!.sourceIds, undefined);
  assert.deepEqual(catalog.find(c => c.id === "workspace_file_read")!.sourceIds ?? [], []);
});


for (const receipts of [false,true]) test(`selected Result receipts satisfy acquisition once, independent of leaf role (explicit receipt=${receipts})`,()=>{
  const sourceRef={schema:'agentloop.resultRef/v1',resultId:'rr_11111111-1111-4111-8111-111111111111'} as const;
  const otherRef={schema:'agentloop.resultRef/v1',resultId:'rr_22222222-2222-4222-8222-222222222222'} as const;
  const canonicalState=state();
  const availableCapabilities=planningCapabilitiesFromTools(tools);
  const task:any={runId:canonicalState.runId,canonicalState,availableSkills:[],availableTools:tools,availableCapabilities,
    availableToolNames:tools.map(tool=>tool.name),availableResults:[{result:sourceRef,kind:'tool',producer:{runId:canonicalState.runId,planId:'prior',stepId:'prior-source',toolName:'mcp_requested_lookup'},
      summary:'Committed source result',summaryTruncated:true,characters:100,goal,artifactPaths:[],evidenceRefs:[]}]};
  const proposal=compilePlanDraft({schema:'agentloop.planDraft/v2',shape:'pipeline',leaves:[
    {key:'compute',objective:'Compute using the selected existing source result.',role:'fact_acquisition',targetIds:[],inputs:[{kind:'result',id:sourceRef.resultId}],
      execution:{kind:'capabilities',capabilityIds:['authorized_tool_use']},...(receipts?{receipts:['source_summary']}:{} )},
    {key:'answer',objective:goal,role:'deliver',targetIds:['answer'],dependsOn:['compute'],execution:{kind:'conversation'}},
  ]} as any,task);
  const base={...task,proposal,availableToolNames:new Set(task.availableToolNames),availableResultRefs:[sourceRef,otherRef]};
  const admitted=admitPlan({...base,reusableResultEvidence:[{result:sourceRef,evidenceKinds:['source_summary'],toolSourceIds:['requested']}]});
  assert.equal(admitted.steps[0].evidenceContract?.requiredKinds.includes('source_summary')??false,false);
  assert.equal(admitted.steps[0].executionBinding.evidenceKinds.includes('source_summary'),false);
  assert.deepEqual(admitted.steps[0].executionBinding.inputResultRefs,[sourceRef]);
  assert.deepEqual(canonicalState.intent.requiredToolSourceIds,['requested'],'source authority is retained');
  for(const proof of [{result:otherRef,evidenceKinds:['source_summary'] as const,toolSourceIds:['requested']},
    {result:sourceRef,evidenceKinds:['source_summary'] as const,toolSourceIds:['unrelated']}]){
    const incomplete=admitPlan({...base,reusableResultEvidence:[proof]});
    assert.ok(incomplete.steps[0].evidenceContract?.requiredKinds.includes('source_summary'),
      'an unselected Result or a different source cannot satisfy the selected input need');
  }
});
