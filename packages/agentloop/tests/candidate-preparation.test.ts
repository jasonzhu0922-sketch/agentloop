import { activeTestAssessmentInput } from "./runtime-test-helpers.ts";
import { readDecisionWorkingSet } from "./fixtures/prompt-context.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { DefaultStepExecutionStrategy, projectLoopStepFrameForPrompt } from "../src/runtime/step-execution-strategy.ts";
import { WorkProductContext } from "../src/runtime/work-product-context.ts";
import { deriveCurrentDecisionView, projectCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { deriveRuntimeStepEvidenceState, runtimeStepToolProgressPolicy } from "../src/runtime/tool-progress-policy.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { committedDecisionRecords } from "../src/runtime/committed-decision-records.ts";
import { deriveDecisionWorkingSet } from "../src/runtime/decision-working-set.ts";
import type { RuntimeEvent } from "../src/runtime/contracts.ts";
import { runAgentLoop } from "../src/runtime/agent-loop.ts";
import { ToolRegistry } from "../src/tools/tool-registry.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";
import { createCanonicalRunState } from "../src/runtime/canonical-run-state.ts";
import { understandTask } from "../src/runtime/task-intent.ts";
import { createHash } from "node:crypto";
import { assessmentView } from "../src/planning/assessor.ts";
import { ModelRecoveryPlanner } from "../src/runtime/recovery-planning.ts";
const fixture = JSON.parse(readFileSync(new URL("./fixtures/runtime-evidence/chart-candidate-boundary.json", import.meta.url), "utf8"));
const tools = ["computer_run_command", "computer_write_file", "verify_artifact_acceptance", "read_result"].map(name => ({name, description: name, inputSchema: {type: "object"}}));
function replay(through = 159) {
  const events: RuntimeEvent[] = fixture.events.filter((e: any) => e.seq <= through);
  const transcript = reconstructRecoveryTranscript({userInput: fixture.step.objective, stepId: fixture.step.id, events: events as any});
  const products = new WorkProductContext(fixture.runId, {goalId: "goal", goal: fixture.step.objective, workspaceId: fixture.workspaceId,
    deliveryTargets: fixture.step.executionBinding.artifactTargets.map((t: any) => ({targetId: t.id, purpose: t.purpose, kind: t.kind, format: t.format})),
    storeSnapshot: async () => {throw Error("not needed");}});
  for (const event of transcript.workProductEvents ?? []) products.capture(event);
  const binding = fixture.step.executionBinding;
  const policy = runtimeStepToolProgressPolicy(binding.evidenceKinds, {scope: "artifact", targetIds: binding.targetIds, artifactTargets: binding.artifactTargets, artifactDeliveryRequired: true, evidenceProducers: binding.evidenceProducers});
  const evidence = deriveRuntimeStepEvidenceState({policy, evidence: transcript.toolEvidence})!;
  const raw = deriveCurrentDecisionView({runId: fixture.runId, evidence, toolEvidence: transcript.toolEvidence, workProducts: products.derive()});
  const identity = (events.filter(e => e.type === "assistant.committed").at(-1)!.data.executionHistoryBasis as any).identity;
  const view = {...raw, identity};
  return {events, transcript, evidence, view};
}

test("production accepted boundary permits candidate submission before budget end without hiding tools", () => {
  const {evidence, view, transcript} = replay();
  assert.equal(view.candidateReadiness.readyForAssessment, true);
  const decision = new DefaultStepExecutionStrategy().prepareModelStep({modelStep: 5, maxSteps: 20, hardLimit: 20,
    convergenceOnly: false, availableTools: tools, priorToolEvidence: transcript.toolEvidence, stepEvidenceState: evidence, currentDecisionView: projectCurrentDecisionView(view)});
  assert.equal((decision.loopStepFrame.currentStage as any).phase, "execution");
  assert.equal(decision.loopStepFrame.currentDecisionView?.candidateReadiness.readyForAssessment, true);
  assert.deepEqual(decision.toolCatalog.availableToolNames, tools.map(t => t.name));
  assert.equal(decision.loopStepFrame.mode, "current_to_next", "legacy mode and budget strategy remain compatible");
});

test("current missing receipts and canonical blockers stay in execution while accepted ready candidates do not", () => {
  const {evidence, view, transcript} = replay();
  for (const nextAction of ["verify_existing_artifact", "read_bound_results", "resolve_evidence_gap", "request_input", "bind_delivery_target"]) {
    const current = {...projectCurrentDecisionView(view), nextAction, candidateReadiness: {readyForAssessment: false, blockedBy: ["missing_tool_evidence" as const]}};
    const d = new DefaultStepExecutionStrategy().prepareModelStep({modelStep: 5,maxSteps:20,hardLimit:20,convergenceOnly:false,availableTools:tools,priorToolEvidence:transcript.toolEvidence,stepEvidenceState:evidence,currentDecisionView:current});
    assert.equal((d.loopStepFrame.currentStage as any).phase, "execution");
  }
});

test("actual execution prompt separates pre-execution remaining from committed acceptance without rewriting history", async () => {
  const {events, transcript, view, evidence} = replay(), before = structuredClone(events);
  const assembler = new ContextAssembler({runId: fixture.runId, systemPrompt: "Preserve sources", runtimeContext: {phase:"execution",content:"Exact user authority"},
    model: {completedExchangePolicy:"releasable",limits:{contextWindowTokens:1000000,maxOutputTokens:16000},complete:async()=>{throw Error("no model needed");}},decisionEvents:()=>events});
  assembler.setCurrentDecisionView(view);
  assembler.setRuntimeStepFrame(JSON.stringify(projectLoopStepFrameForPrompt(new DefaultStepExecutionStrategy().prepareModelStep({
    modelStep:5,maxSteps:20,hardLimit:20,convergenceOnly:false,availableTools:tools,priorToolEvidence:transcript.toolEvidence,
    stepEvidenceState:evidence,currentDecisionView:projectCurrentDecisionView(view),
  }))));
  const assembly = await assembler.assemble(transcript.messages, tools);
  const ws = readDecisionWorkingSet(assembly.runtimeContext.content) ?? {};
  assert.equal(ws.currentDecision, undefined, "pre-action text is not presented as current task state");
  assert.equal(ws.actionHistory[0].beforeExecution.remaining, "完成产物验收");
  assert.equal(ws.actionHistory[0].afterExecution.outcome.operationStatus, "succeeded");
  assert.equal(ws.actionHistory[0].afterExecution.toolName, "verify_artifact_acceptance");
  assert.match(assembly.runtimeContext.content, /missing_inputs/);
  assert.deepEqual(events, before);
  assert.equal(assembler.decisionWorkingSet!.currentDecision!.remaining, "完成产物验收", "full compatibility view retains exact audit text");
});

test("trusted cross-Run input citations have their own scope and never become local Tool observations", () => {
  const {events, view} = replay();
  const source = fixture.boundResultPreparation.entries[0];
  const checkpoints = structuredClone(committedDecisionRecords(events));
  const checkpoint = checkpoints.checkpoints[1] as any;
  const call = checkpoint.toolCalls[0];
  assert.equal(call.arguments._agentloopContext.decision.evidence[0], source.result.resultId);
  checkpoint.basis.contextInputResults = [{result:source.result, version:source.version, scope:fixture.boundResultPreparation.scope}];
  const derive = () => deriveDecisionWorkingSet({runId:fixture.runId,messages:[],records:checkpoints,currentView:{...view,contract:{...view.contract,resultBindings:[{schema:"agentloop.resultBinding/v1",relation:"dependency",result:source.result}]}}});
  // Isolate the write decision; later acceptance does not mask citation rejection.
  (checkpoints as any).checkpoints = checkpoints.checkpoints.slice(0,2);
  const valid = derive();
  assert.equal(valid.view.currentDecision?.source.toolCallId, call.id);
  assert.deepEqual((valid.view.currentDecision as any).inputResults.map((entry:any)=>entry.result),[source.result]);
  assert.deepEqual(valid.view.currentDecision!.evidence, []);
  checkpoint.basis.contextInputResults[0].scope = {...fixture.boundResultPreparation.scope,stepId:"foreign"};
  assert.ok(derive().rejections.some(r=>r.reason==="invalid_action_decision"));
});

test("assessment receives results while Recovery preserves recorded strategy and unknown effects", async () => {
  const { events, view } = replay();
  const working = deriveDecisionWorkingSet({ runId: fixture.runId, messages: [], records: committedDecisionRecords(events), currentView: view }).view;
  const canonicalState = createCanonicalRunState({ runId: fixture.runId, userInput: fixture.step.objective,
    understanding: understandTask({ objective: fixture.step.objective, resolvedTaskIntent: { schema: "agentloop.conversationTaskIntent/v1", operation: "create_artifact", requiresExecution: true,
      deliverables: fixture.step.executionBinding.targetIds.map((targetId: string) => ({ targetId, purpose: fixture.step.objective, expectedArtifactCount: 1, action: "create", kind: "image", format: "png", surface: "workspace_artifact" })) } }) });
  const input = activeTestAssessmentInput({ runId: fixture.runId, planId: view.identity.planId, canonicalState, step: fixture.step,
    skills: [], evidence: { candidateOutput: "Orders=7200", toolCalls: [] }, decisionWorkingSet: working } as any);
  const assessed = assessmentView(input) as any;
  assert.equal(assessed.decisionWorkingSet, undefined);
  assert.equal(assessed.evidenceTimeline, undefined);
  assert.equal(assessed.resultContext.result.output, "Orders=7200");
  const unknown = { actionId: "interrupted", stepId: fixture.step.id, kind: "tool_call", toolName: "publish_archive", };
  await new ModelRecoveryPlanner({ limits: { contextWindowTokens: 1000000, maxOutputTokens: 8192 }, complete: async request => {
    const context = JSON.parse(request.runtimeContext!.content);
    assert.equal(context.currentPlan, undefined);
    assert.equal(context.recoveryAction.stepId, fixture.step.id);
    assert.equal(context.unresolvedActionEffects, undefined);
    assert.equal(context.decisionWorkingSet, undefined, "the bounded replan view is not a second copy of execution history");
    return { content: "", finishReason: "tool_calls", toolCalls: [{ id: "recover", name: "submit_recovery_decision", arguments: {
      decision: "fail", rationale: "Preserve the unknown effect without replay.", evidenceRefs: [],
    } }] };
  } }).decide({ runId: fixture.runId, userInput: fixture.step.objective, canonicalState: input.canonicalState, events,
    plan: { id: view.identity.planId!, runId: fixture.runId, version: view.identity.planVersion!, steps: [fixture.step] } as any,
    action: { id: "interrupted", revision: 1, stepId: fixture.step.id, kind: "tool_call", state: "failed", } as any,
    userResponses: [] });
});

test("live loop prepares candidates early, permits a new read and independently rejects wrong values", async () => {
  let turns=0, assessments=0, reads=0;
  const events: RuntimeEvent[]=[];
  const names=["collect_source","inspect_scope"];
  const result=await runAgentLoop({runId:"candidate-loop",systemPrompt:"Answer from source",input:"Return value for scope A",
    grant:createCapabilityGrant({runId:"candidate-loop",actorUserId:"owner",depth:0,allowedToolNames:names,allowedSkillIds:[]}),
    tools:new ToolRegistry(names.map(name=>({name,description:name,inputSchema:{type:"object"},effect:"read" as const,
      parse:value=>value,execute:async()=>{reads++;return {value:42,scope:"A",evidenceReceipt:{schema:"agentloop.toolEvidenceReceipt/v1",evidenceKinds:{satisfied:["source_summary"],failed:[],caveated:[]}}};}}))),
    maxSteps:12,progressPolicy:{...runtimeStepToolProgressPolicy(["source_summary"]),autoCompleteFromEvidence:false},
    model:{limits:{contextWindowTokens:1000000,maxOutputTokens:8192},complete:async request=>{
      turns++;
      if(turns>1){
        assert.match(request.runtimeContext!.content,/"phase":"execution"/);
        assert.equal(request.maxOutputTokens,8192);
        assert.deepEqual(request.tools.map(t=>t.name),names);
      }
      if(turns<=2)return {content:"",finishReason:"tool_calls",toolCalls:[{id:`read-${turns}`,name:names[turns-1]!,arguments:{}}]};
      return {content:turns===3?"A=99":"A=42",finishReason:"stop",toolCalls:[]};
    }},
    evaluateCandidate:async candidate=>{assessments++;return {approved:candidate.output==="A=42",feedback:"Compare A against source value 42"};},
    emit:event=>{events.push(event);},
  });
  assert.equal(result.output,"A=42");assert.equal(reads,2);assert.equal(assessments,2);assert.equal(turns,4);
  assert.ok(events.some(e=>e.type==="candidate.rejected"));
});

for(const invalid of [undefined,"actor","step","version","bindings","integrity","empty"] as const)
test(`ordinary loop checkpoints only authorized frozen bound input provenance (${invalid??"valid"})`,async()=>{
  const source=fixture.boundResultPreparation.entries[0];
  const runId="frozen-input",planId="plan",stepId="step";
  const bindings=[{schema:"agentloop.resultBinding/v1" as const,relation:"dependency" as const,result:source.result}];
  const state={...createCanonicalRunState({runId,userInput:"Use bound source",understanding:understandTask({objective:"Use bound source",toolNames:["inspect"]})}),
    plan:{id:planId,version:1}};
  const prepared={...fixture.boundResultPreparation,origin:"runtime_input",scope:{runId,planId,planVersion:1,stepId,actorUserId:"owner"},
    bindingDigest:createHash("sha256").update(JSON.stringify(bindings)).digest("hex"),
    entries:[{...source,integrity:"verified",characters:2,windows:[{offset:0,end:2,content:"42"}]}]};
  if(invalid==="actor")prepared.scope.actorUserId="foreign";
  if(invalid==="step")prepared.scope.stepId="foreign";
  if(invalid==="version")prepared.scope.planVersion=2;
  if(invalid==="bindings")prepared.bindingDigest="foreign";
  if(invalid==="integrity")prepared.entries[0].integrity="unavailable";
  if(invalid==="empty")prepared.entries[0].windows=[];
  const events:RuntimeEvent[]=[];let turn=0;
  await runAgentLoop({runId,input:"Use bound source",systemPrompt:"Preserve provenance",maxSteps:5,
    runtimeContext:{phase:"execution",content:"Bound input 42",resultBindings:bindings,boundResults:prepared},
    currentDecisionContext:()=>({canonicalState:state,stepId,boundResults:prepared}),
    grant:createCapabilityGrant({runId,planId,stepId,actorUserId:"owner",depth:0,allowedToolNames:["inspect"],allowedSkillIds:[]}),
    tools:new ToolRegistry([{name:"inspect",description:"Inspect",inputSchema:{type:"object"},parse:v=>v,execute:async()=>({value:42})}]),
    model:{limits:{contextWindowTokens:1000000,maxOutputTokens:8192},complete:async()=>++turn===1
      ?{content:"",finishReason:"tool_calls",toolCalls:[{id:"inspect",name:"inspect",arguments:{_agentloopContext:{decision:{target:"A",progress:"Bound source available",remaining:"Inspect scope",purpose:"Check current scope",evidence:[source.result.resultId],disposition:"retain"}}}}]}
      :{content:"A=42",finishReason:"stop",toolCalls:[]}},emit:event=>{events.push(event);},
  });
  const checkpoint=events.find(e=>e.type==="assistant.committed"&&Array.isArray(e.data.toolCalls)&&e.data.toolCalls.length)!;
  const basis=checkpoint.data.executionHistoryBasis as any;
  assert.equal(basis.contextInputResults?.length??0,invalid?0:1);
  assert.deepEqual(basis.contextEvidenceToolCallIds,[]);
});
