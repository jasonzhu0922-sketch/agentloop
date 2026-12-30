import { conversationDecisionArguments, conversationDecisionToolName, approvingTestAssessor } from "./runtime-test-helpers.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { presentedNativeRead } from "../src/runtime/context-presentation.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import type { ModelAdapter, ModelMessage, RuntimeEvent } from "../src/runtime/contracts.ts";
import { deriveCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { createRuntimeObservation } from "../src/runtime/observation-identity.ts";
import { createRuntimeResult, type RuntimeResultRef } from "../src/runtime/runtime-result.ts";
import { createToolReceipt, defineToolOutput, type ToolOutput } from "../src/runtime/tool-output-protocol.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import type { ResultAssessmentDefinition } from "../src/runtime/result-assessment.ts";

const runId = "collection";
const scope = {runId, stepId:"collect", planId:"plan", planVersion:3};
const initial = deriveCurrentDecisionView({runId});
const identity = {...initial.identity, ...scope, canonicalState:{runId,stateId:"canonical",intentId:"intent",revision:4}};
const view = {...initial, identity};
const reader = createResultTool({} as never);
const tools = [{name:reader.name,description:reader.description,inputSchema:reader.inputSchema}];
const summary = "## Goal\nContinue.\n## Constraints & Preferences\n- Preserve.\n## Progress\n- Started.\n## Evidence\n- Result available.\n## Next Steps\n1. Review.\n## Critical Context\n- Preserve identities.";
const digest = (text:string) => createHash("sha256").update(text).digest("hex");
type Proof = ReturnType<typeof presentedNativeRead>;
const blocked = {state:"blocked",actions:[]} as const;
function fixture(options: {
  mcp?:boolean; completeness?:"complete"|"partial"|"unknown"; continuation?:ToolOutput["continuation"];
  failed?:boolean; mixed?:boolean; write?:boolean; strategy?:"legacy"|"headroom-v1";
} = {}) {
  const events:RuntimeEvent[] = [{type:"plan.step.started",data:{stepId:scope.stepId}}];
  const emitted:RuntimeEvent[] = [];
  const summaries:string[] = [];
  const model:ModelAdapter = {limits:{contextWindowTokens:128000,maxOutputTokens:2000},completedExchangePolicy:"releasable",
    complete:async request => {summaries.push(JSON.stringify(request.messages));return {content:summary,toolCalls:[],finishReason:"stop"};}};
  const status = options.failed ? "failed" : "succeeded";
  const value = {rows:[0,false,null,"SECRET_PAYLOAD".repeat(3000)], count:4};
  const source = options.mcp ? {schema:"agentloop.mcpToolResult/v1",text:"short label",raw:{structuredContent:value}} : value;
  const selections = [{role:"value" as const,pointer:options.mcp?"/raw/structuredContent/rows":"/rows"},
    {role:"scope" as const,pointer:options.mcp?"/raw/structuredContent/count":"/count"}];
  const assessment:ResultAssessmentDefinition = {kind:"result",selections};
  let permission:ResultAssessmentDefinition | boolean = assessment;
  const add = (id:string, presentedRead?:Proof) => {
    const ids = options.mixed && id==="read" ? ["sibling",id] : [id];
    events.push({type:"assistant.committed",data:{content:"",finishReason:"tool_calls",
      toolCalls:ids.map(key=>({id:key,name:"scan",arguments:{key}})),
      executionHistoryBasis:{identity,toolEffects:{scan:options.write?"write":"read"},presentedRead}}});
    for(const key of ids) {
      const main = key==="read";
      const operation = {status:main?status:"succeeded"} as const;
      const resultValue = main ? {...source,toolOutput:defineToolOutput({operation,
        content:{completeness:options.completeness??"complete"},continuation:options.continuation??blocked})}
        : {rows:["KEEP_"+key],count:1,toolOutput:defineToolOutput({operation,content:{completeness:"partial"}})};
      const runtimeObservation = createRuntimeObservation({capability:"scan",recipeVersion:"1",implementationVersion:"1",
        arguments:{key},dependencies:[],sourceScope:scope},resultValue,main?selections:[{role:"value",pointer:"/rows"}]);
      const record = createRuntimeResult({kind:"tool",producer:{...scope,actionId:key,toolCallId:key,toolName:"scan"},
        value:{...resultValue,runtimeObservation},publication:{status:"committed"},assessment});
      const result = {ref:record.ref,sha256:record.payload.sha256,characters:record.payload.content.length};
      const toolReceipt = createToolReceipt({toolCallId:key,toolName:"scan",invocationStatus:"completed",operation,
        execution:{actionId:key,attempt:1,fence:1},value:resultValue,result});
      const data = {toolCallId:key,toolName:"scan",resultRef:record.ref,toolReceipt,runtimeObservation,
        operationStatus:operation.status,invocationStatus:"completed",isError:operation.status==="failed",resultSha256:result.sha256};
      events.push({type:"tool.result_committed",data},{type:"tool.completed",data:{...data,result:record.payload.content}});
    }
  };
  add("read");
  const commit = events.find(e=>e.type==="tool.result_committed"&&e.data.toolCallId==="read")!.data as
    {resultRef:RuntimeResultRef;resultSha256:string};
  const create = () => {
    const assembler = new ContextAssembler({runId,model,systemPrompt:"Rules",runtimeContext:{phase:"execution",content:"Goal"},
      policy:{outputReserveTokens:2000,safetyMarginTokens:1000,budgetStrategy:options.strategy,largeToolResultProjectionCharacters:4000},
      emit:event=>{emitted.push(event);},decisionEvents:()=>events,
      verifyDomainResultRead:async input=>{
        if (input.toolCallId!=="read" || input.actionId!=="read" || input.resultId!==commit.resultRef.resultId
          || input.version!==commit.resultSha256) return false;
        return permission;
      }});
    assembler.setCurrentDecisionView(view);
    return assembler;
  };
  const messages = () => reconstructRecoveryTranscript({userInput:"Review the collection",stepId:scope.stepId,
    events:events.map((event,i)=>({...event,seq:i+1}))}).messages;
  const assembler = create();
  return {assembler,create,events,emitted,model,messages,commit,add,summaries,
    authorize:(next:typeof permission)=>{permission=next;},assessment,
    window:(tokens:number)=>{Object.assign(model.limits,{contextWindowTokens:tokens});}};
}
function lastDecision(events:RuntimeEvent[]) {
  return events.findLast(e=>e.type==="assistant.committed")!.data as
    {finishReason:string; executionHistoryBasis:{presentedRead?:Proof}};
}
function checkpoint(messages:readonly ModelMessage[]) {
  const message = messages.findLast(item=>item.role==="tool")!;
  return {toolCallId:message.toolCallId,outputDigest:digest(JSON.stringify([message.toolCallId,message.content]))};
}
const hasBody = (messages: readonly ModelMessage[]) => messages.some(m=>m.role==="tool" && m.content.includes("SECRET_PAYLOAD"));

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(Model.name+" verified frontier, pressure, recovery and revocation",async t=>{
  const responses = Model===ResponsesModel;
  const f = fixture({mcp:responses,strategy:responses?"headroom-v1":"legacy"});
  const wire:any[] = [];
  t.mock.method(globalThis,"fetch",async (_url:unknown,init:RequestInit)=>{
    wire.push(JSON.parse(String(init.body)));
    return Response.json(responses?{status:"completed",output_text:"OK"}:{choices:[{finish_reason:"stop",message:{role:"assistant",content:"OK"}}]});
  });
  const adapter = new Model({contextWindowTokens:128000,maxOutputTokens:2000,model:"fixture",apiKey:"test",
    baseUrl:"https://fixture.invalid/v1",promptLayout:responses?"history-prefix-v1":"legacy"});
  const send = (out:Awaited<ReturnType<ContextAssembler["assemble"]>>) => adapter.complete({runId,phase:"execution",
    systemPrompt:"Rules",messages:out.messages,runtimeContext:out.runtimeContext,tools});
  const first = await f.assembler.assemble(f.messages(),tools);
  assert.ok(hasBody(first.messages));
  const response = await send(first);
  const proof = presentedNativeRead(first.messages,response);
  assert.deepEqual(proof,checkpoint(first.messages));
  assert.equal(presentedNativeRead(first.messages.map(m=>({...m,content:m.content+"!"})),response),undefined);
  assert.equal(presentedNativeRead(first.messages,{...response,promptDiagnostics:undefined}),undefined);
  f.add("next",proof);
  const original = JSON.stringify(f.events);
  const before = await f.assembler.assemble(f.messages(),tools);
  assert.ok(hasBody(before.messages));
  await send(before);
  f.window(14000);
  const out = await f.assembler.assemble(f.messages(),tools);
  await send(out);
  const body = JSON.stringify(wire[2]), items = wire[2].input??wire[2].messages;
  const calls = responses?items.filter(x=>x.type==="function_call").map(x=>x.call_id):items.flatMap(x=>x.tool_calls??[]).map(c=>c.id);
  const results = responses?items.filter(x=>x.type==="function_call_output").map(x=>x.call_id):items.filter(x=>x.role==="tool").map(x=>x.tool_call_id);
  assert.deepEqual(calls,["next"]);
  assert.deepEqual(results,calls);
  assert.doesNotMatch(body,/SECRET_PAYLOAD|presentedRead|nativeResultDigest/);
  for(const marker of ["blocked","KEEP_next",f.commit.resultRef.resultId,"durable_history","producer_exchange"]) assert.ok(body.includes(marker),marker);
  assert.equal(f.summaries.length,0);
  assert.ok(out.estimatedInputTokens < out.usableInputTokens && before.estimatedInputTokens > out.usableInputTokens);
  // With more room the same verified read must not silently reappear.
  f.window(128000);
  const steady = await f.assembler.assemble(f.messages(),tools);
  await send(steady);
  assert.ok(!hasBody(steady.messages));
  const history = (list:any[]) => list.filter(item => item.role !== "system" && item.role !== "developer");
  assert.deepEqual(history(wire[3].input ?? wire[3].messages), history(items));
  f.window(14000);
  assert.ok(!hasBody((await f.create().assemble(f.messages(),tools)).messages));
  f.authorize(false);
  await assert.rejects(f.assembler.assemble(f.messages(),tools),/budget/i);
  f.window(128000);
  assert.ok(hasBody((await f.assembler.assemble(f.messages(),tools)).messages));
  assert.equal(JSON.stringify(f.events),original);
  t.diagnostic(JSON.stringify({beforeBytes:Buffer.byteLength(JSON.stringify(wire[1])),afterBytes:Buffer.byteLength(body),
    beforeEstimate:before.estimatedInputTokens,afterEstimate:out.estimatedInputTokens,usable:out.usableInputTokens}));
});

test("only exact, scoped and currently readable evidence can leave under pressure", async()=>{
  const f = fixture();
  const first = await f.assembler.assemble(f.messages(),tools);
  const proof = checkpoint(first.messages);
  const ref = f.commit.resultRef;
  const check = async (expected:boolean, messages=f.messages(), visible=tools) => {
    await f.assembler.refreshDecisionWorkingSet(messages,visible,true);
    const entry = f.assembler.decisionWorkingSet?.evidenceInventory.find(e=>e.toolCallId==="read");
    assert.equal(entry?.transportResidency==="durable_history",expected);
    if(expected) {
      assert.deepEqual(entry?.toolReceipt?.output?.continuation,blocked);
      assert.equal(entry?.disposition,"current");
    }
  };
  await check(false);
  f.add("next");
  await check(false);
  const data = lastDecision(f.events);
  const basis = data.executionHistoryBasis;
  basis.presentedRead = {...proof,outputDigest:"0".repeat(64)};
  await check(false);
  basis.presentedRead = proof;
  await check(true);
  data.finishReason = "length";
  await check(false);
  data.finishReason = "tool_calls";
  await check(false,f.messages(),[]);
  const original = f.commit.resultSha256;
  f.commit.resultSha256 = "0".repeat(64);
  await check(false);
  f.commit.resultSha256 = original;
  f.events.push({type:"tool.result_committed",data:f.commit});
  await check(false);
  f.events.pop();
  for(const permission of [false,true,{kind:"unavailable"},{kind:"context",decisionUses:[{id:"a",targetId:"b"}]},
    {kind:"result",selections:[...f.assessment.selections,{role:"scope",pointer:"/missing"}]}] as const) {
    f.authorize(permission);
    await check(false);
  }
  f.authorize(f.assessment);
  await check(true);
  const reasoning = f.messages().map(m=>m.role==="assistant" ? {...m,reasoningContent:"continuation"} : m);
  await check(false,reasoning);
  const prose = f.messages().map(m=>m.role==="assistant" ? {...m,content:"A substantive statement"} : m);
  await check(false,prose);
  for(const changed of [
    {...view,identity:{...identity,planVersion:5}},
    {...view,identity:{...identity,canonicalState:{...identity.canonicalState,revision:5}}},
    {...view,currentGap:{...view.currentGap,unreadResultRefs:[ref]}},
    {...view,contract:{...view.contract,resultBindings:[{schema:"agentloop.resultBinding/v1" as const,result:ref,relation:"dependency" as const}]}},
    {...view,currentGap:{...view.currentGap,receipts:{...view.currentGap.receipts,failedEvidenceKinds:["open"]}}},
  ]) {
    f.assembler.setCurrentDecisionView(changed);
    await check(false);
  }
  f.assembler.setCurrentDecisionView(view);
  await check(true);
  Object.assign(f.model,{completedExchangePolicy:"retain"});
  await check(false);
});

for (const [label,options] of Object.entries({
  partial:{completeness:"partial"}, unknown:{completeness:"unknown"}, failed:{failed:true},
  mixed:{mixed:true}, write:{write:true}, pending:{continuation:{state:"pending",actions:[]}},
  ready:{continuation:{state:"ready",actions:[{name:"continue",arguments:{page:2}}]}},
  action:{continuation:{state:"blocked",actions:[{name:"review",arguments:{}}]}},
} as const)) test(label+" keeps its native exchange even with an output fingerprint",async()=>{
  const f = fixture(options);
  const first = await f.assembler.assemble(f.messages(),tools);
  assert.ok(hasBody(first.messages),label);
  f.add("next",checkpoint(first.messages));
  await f.assembler.refreshDecisionWorkingSet(f.messages(),tools,true);
  assert.ok(!f.assembler.decisionWorkingSet?.evidenceInventory.some(e=>e.transportResidency==="durable_history"));
  if(label==="mixed") {
    const messages = (await f.assembler.assemble(f.messages(),tools)).messages;
    assert.deepEqual(messages.filter(m=>m.role==="tool").map(m=>m.toolCallId),["sibling","read","next"]);
    assert.deepEqual(messages.find(m=>m.role==="assistant")?.toolCalls?.map(c=>c.id),["sibling","read"]);
  }
});

test("first input, missing wire proof and active bindings fail closed at the actual budget boundary",async()=>{
  const f = fixture();
  const first = await f.assembler.assemble(f.messages(),tools);
  f.window(14000);
  await assert.rejects(f.assembler.assemble(f.messages(),tools),/budget/i);
  f.add("next");
  await assert.rejects(f.assembler.assemble(f.messages(),tools),/budget/i);
  lastDecision(f.events).executionHistoryBasis.presentedRead = checkpoint(first.messages);
  f.assembler.setCurrentDecisionView({...view,currentGap:{...view.currentGap,unreadResultRefs:[f.commit.resultRef]}});
  await assert.rejects(f.assembler.assemble(f.messages(),tools),/budget/i);
  f.assembler.setCurrentDecisionView(view);
  const out = await f.assembler.assemble(f.messages(),tools);
  assert.ok(!hasBody(out.messages));
  assert.equal(f.summaries.length,0);
});

test("an exact domain need, stale projection or unusable reader vetoes capacity retirement",async()=>{
  const f = fixture();
  const first = await f.assembler.assemble(f.messages(),tools);
  f.add("next",checkpoint(first.messages));
  const source = {id:"items",kind:"result_body" as const,precision:"exact" as const,selection:"/rows",
    sourceId:f.commit.resultRef.resultId,version:f.commit.resultSha256,scope:JSON.stringify({runId,intentId:"intent"})};
  const projection = {schema:"agentloop.domainContextProjection/v1" as const,extensionId:"collection",revision:"1",
    scope:{...scope,intentId:"intent",canonicalRevision:4},content:"{}",sources:[],needs:[]};
  f.window(14000);
  for(const invalid of [{...projection,sources:[source]}, {...projection,needs:[source]},
    {...projection,scope:{...projection.scope,stepId:"other"}}]) {
    f.assembler.setDomainContextProjection(invalid);
    await assert.rejects(f.assembler.assemble(f.messages(),tools),/budget/i);
  }
  f.assembler.setDomainContextProjection(projection,{status:"stale"});
  await assert.rejects(f.assembler.assemble(f.messages(),tools),/budget/i);
  f.assembler.setDomainContextProjection(projection);
  const fake = {...tools[0],inputSchema:{type:"object",description:"producer_exchange step_history"}};
  await assert.rejects(f.assembler.assemble(f.messages(),[fake]),/budget/i);
  assert.ok(!hasBody((await f.assembler.assemble(f.messages(),tools)).messages));
});

test("forced compaction omits a verified pair from summary input and can restore it across the boundary",async()=>{
  const f = fixture();
  const first = await f.assembler.assemble(f.messages(),tools);
  f.add("next",checkpoint(first.messages));
  const messages:ModelMessage[] = [...f.messages(),{role:"assistant",content:"Ordinary notes ".repeat(3000)}];
  assert.ok(await f.assembler.forceCompactForCompletionRepair(messages,tools));
  assert.ok(f.summaries.length>0);
  assert.doesNotMatch(JSON.stringify(f.summaries),/SECRET_PAYLOAD/);
  f.authorize(false);
  const restored = await f.assembler.assemble(messages,tools);
  assert.ok(hasBody(restored.messages));
  const index = restored.messages.findIndex(m=>m.role==="tool" && m.toolCallId==="read");
  assert.equal(restored.messages[index-1]?.role,"assistant");
});

test("RunService without a domain provider rechecks the Result and preserves the original exchange after reopening",async t=>{
  const root = await mkdtemp(join(tmpdir(),"blocked-read-"));
  const path = join(root,"state.sqlite");
  const database = new AppDatabase(path);
  t.after(async()=>{await database.close();await rm(root,{recursive:true,force:true});});
  const goal = "Use scan_collection to list the items and then verify their count. Return the count.";
  const selections = [{role:"value" as const,pointer:"/items"}];
  const receipts:string[] = [];
  let turn = 0;
  const service = new RunService({database,decisions:testDecisions,workspaceRoot:root,skills:new SkillService(database),
    assessmentMode:"advisory",assessorFactory:()=>approvingTestAssessor(),stepCandidateControl:true,maxSteps:6,
    contextPolicy:{largeToolResultProjectionCharacters:4000,outputReserveTokens:16384,safetyMarginTokens:4096},
    tools:[{name:"scan_collection",description:"Read the items or verify their count.",effect:"read",
      capabilities:builtinToolCapabilities("custom_tool_call"),executionMode:"parallel",replaySafe:true,
      inputSchema:{type:"object",properties:{mode:{type:"string"}}},parse:v=>v,
      observation:{selections,capture:async (_context,input)=>({capability:"scan_collection",recipeVersion:"1",
        implementationVersion:"1",arguments:input,dependencies:[],sourceScope:{edition:1}})},
      assessmentResult:{kind:"result",selections},
      execute:async (_context,input)=>{
        const mode = (input as {mode:string}).mode;
        receipts.push(mode);
        return {items:mode==="list"?["ORIGINAL".repeat(1400),0,false]:[3],toolOutput:defineToolOutput({
          operation:{status:"succeeded"},content:{completeness:"complete"},...(mode==="list"?{continuation:blocked}:{})})};
      }}],
    modelFactory:()=>({limits:{contextWindowTokens:128000,maxOutputTokens:16384},completedExchangePolicy:"releasable",
      // Controlled pressure after the second result. This is not a tokenizer.
      estimateInputTokens:request=>turn>=2 && request.messages.some(m=>m.content.includes("ORIGINAL"))?110000:8000,
      complete:async request=>{
        const call = (name:string,args:unknown)=>({content:"",toolCalls:[{id:"call_"+turn,name,arguments:args}],finishReason:"tool_calls" as const});
        if (request.runId.startsWith("conversation-turn:")) return call(conversationDecisionToolName(request),conversationDecisionArguments(request,{
          mode:"execute",relation:"new_goal",inputs:[],effectiveGoal:goal,evidenceStrategy:"none",userConstraints:[],
          memoryAction:"none",memoryIntents:[],requiredCapabilityReferences:[{kind:"tool",reference:"scan_collection",instructionQuote:"Use scan_collection"}],
          taskIntent:{fileRequests:[],operation:"answer"},
        }));
        assert.equal(request.phase,"execution");
        turn++;
        if(turn===1) return call("scan_collection",{mode:"list"});
        if(turn===2) {
          const result = request.messages.findLast(m=>m.role==="tool")!;
          assert.ok(result.content.includes("ORIGINAL"));
          // Exercise the actual encoder + SDK adapter. Fetch is local and mocked.
          const response = await adapter.complete(request);
          return {...call("scan_collection",{mode:"verify"}),promptDiagnostics:response.promptDiagnostics};
        }
        assert.equal(turn,3);
        assert.ok(!JSON.stringify(request.messages).includes("ORIGINAL"));
        assert.match(request.runtimeContext!.content,/durable_history/);
        return call("submit_step_candidate",{output:"3"});
      }})
  });
  const adapter = new OpenAICompatibleModel({contextWindowTokens:128000,maxOutputTokens:16384,model:"fixture",apiKey:"test",
    baseUrl:"https://fixture.invalid/v1"});
  t.mock.method(globalThis,"fetch",async ()=>Response.json({choices:[{finish_reason:"stop",message:{role:"assistant",content:"OK"}}]}));
  t.after(()=>service.closeRunEvents());
  const run = await service.executeConversation("owner",goal,{allowDangerousTools:true});
  assert.equal(run.status,"completed");
  assert.deepEqual(receipts,["list","verify"]);
  const events = await service.events("owner",run.id);
  const result = events.find(e=>e.type==="tool.completed"&&e.data.toolCallId==="call_1")!.data as {resultRef:RuntimeResultRef;result:string};
  assert.ok(events.some(e=>e.type==="context.assembled"&&(e.data.decisionWorkingSet as {transport:{capacityReleasedReads:number}})?.transport.capacityReleasedReads===1));
  const {plan} = await service.plan("owner",run.id);
  const reopened = new AppDatabase(path);
  try {
    await reopened.ready();
    const repo = new RuntimeResultRepository(reopened);
    const input = {runId:run.id,stepId:plan.steps[0].id,planId:plan.id,actorUserId:"owner",resultId:result.resultRef.resultId};
    assert.equal(await repo.readAuthorized({...input,actorUserId:"other"}),undefined);
    assert.equal((await repo.readAuthorized(input))?.payload.content,result.result);
    const exchange = await repo.readHistoryAuthorized({...input,toolCallId:"call_1"});
    assert.deepEqual(exchange?.gaps,[]);
    assert.match(JSON.stringify(exchange),/ORIGINAL/);
  } finally {await reopened.close();}
});
