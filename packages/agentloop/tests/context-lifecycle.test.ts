import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import { deriveCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { createRuntimeObservation } from "../src/runtime/observation-identity.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { createToolReceipt, defineToolOutput } from "../src/runtime/tool-output-protocol.ts";
import { failureReportEvidence } from "./historical-report-fixture.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { validateDomainContextProjection, type DomainContextProjection } from "../src/runtime/domain-context.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { ExecutionFailureGuard, reconstructExecutionFailureGuardState } from "../src/runtime/execution-failure-guard.ts";
import type { RuntimeEvent, ModelMessage } from "../src/runtime/contracts.ts";

const runId = "pages";
const scope = { runId, stepId: "collect", planId: "plan", planVersion: 3, intentId: "intent", canonicalRevision: 4 };
const initial = deriveCurrentDecisionView({ runId });
const identity = { ...initial.identity, ...scope, canonicalState: { runId, stateId: "canonical", intentId: "intent", revision: 4 } };
const view = { ...initial, identity };
const reader = createResultTool({} as never);
const tools = [{ name: reader.name, description: reader.description, inputSchema: reader.inputSchema }];
const limits = { contextWindowTokens: 128000, maxOutputTokens: 4096 };

function fixture() {
  const calls = ["a","b","c"].map((id,index) => ({ id, name: "lookup", arguments: { index } }));
  const events: RuntimeEvent[] = [{ type: "plan.step.started", data: { stepId: scope.stepId } },
    { type: "assistant.committed", data: { toolCalls: calls, content: "", finishReason: "tool_calls",
      executionHistoryBasis: { identity, toolEffects: { lookup: "read" } } } }];
  const results = calls.map(({ id, name, arguments: args }) => {
    const value = { selected: [null,0,false], digest: "not-content", remaining: ("RAW_" + id + " ").repeat(1200),
      toolOutput: defineToolOutput({operation:{status:"succeeded"},content:{completeness:"partial",scope:args},
        continuation:{state:"ready",actions:[{name,arguments:{ cursor:"next-" + id }}]} }) };
    const runtimeObservation = createRuntimeObservation({ capability:name,recipeVersion:"1",implementationVersion:"1",
      arguments:args,dependencies:[],sourceScope:scope },value,[{role:"value",pointer:"/digest"}]);
    const record = createRuntimeResult({ kind:"tool", producer:{runId,planId:scope.planId,stepId:scope.stepId,
      actionId:id,toolName:name,toolCallId:id}, value:{...value,runtimeObservation},publication:{status:"committed"},
      assessment:id==="b"?{kind:"result",selections:[{role:"value",pointer:"/selected"}]}:{kind:"context"} });
    const receipt = createToolReceipt({ toolCallId:id, toolName:name, invocationStatus:"completed",operation:{status:"succeeded"},
      execution:{ actionId:id,attempt:1,fence:1 },value,result:{ref:record.ref,sha256:record.payload.sha256,characters:record.payload.content.length} });
    const data = { toolCallId:id,toolName:name,resultRef:record.ref,toolReceipt:receipt,runtimeObservation,
      operationStatus:"succeeded",invocationStatus:"completed",isError:false,resultSha256:record.payload.sha256 };
    events.push({type:"tool.result_committed",data},{type:"tool.completed",data:{...data,result:record.payload.content}});
    return record;
  });
  const restore = () => reconstructRecoveryTranscript({ userInput:"Analyze pages",stepId:scope.stepId,events:events.map((e,i)=>({...e,seq:i+1})) });
  const source = {id:"chosen",sourceId:results[0].ref.resultId,kind:"result_body" as const,precision:"exact" as const,
    selection:"/selected",scope:JSON.stringify({runId,intentId:"intent"}),version:results[0].payload.sha256};
  const projection: DomainContextProjection = {schema:"agentloop.domainContextProjection/v1",extensionId:"test",revision:"1",
    content:'{"decision":[null,0,false]}',needs:[],scope,sources:[source],coveredResultSourceIds:["chosen"],
    coveredResultPointers:{chosen:"/decision"}};
  return { events, results, restore, source, projection };
}

for (const Model of [OpenAICompatibleModel,ResponsesModel]) test(Model.name+" splits only authenticated read pairs on the wire", async t=>{
  const {events,restore,source,projection}=fixture();
  const original=JSON.stringify(events);
  const responses=Model===ResponsesModel;
  const model=new Model({ ...limits,model:"fixture",apiKey:"test",baseUrl:"https://fixture.invalid/v1",promptLayout:"history-prefix-v1"});
  const wire:any[]=[];
  t.mock.method(globalThis,"fetch",async (_url:unknown, init:RequestInit)=>{
    wire.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(responses?{status:"completed",output_text:"OK"}:{choices:[{finish_reason:"stop",message:{role:"assistant",content:"OK"}}]}),
      {headers:{"content-type":"application/json"}});
  });
  let allowed=true;
  const assembler=new ContextAssembler({runId,model,systemPrompt:"Fixed rules",runtimeContext:{phase:"execution",content:"goal"},
    decisionEvents:()=>events,verifyDomainResultRead:async input=>allowed&&input.version===source.version});
  assembler.setCurrentDecisionView(view);
  async function assemble(p=projection, messages=restore().messages,status:"current"|"stale"="current") {
    assembler.setDomainContextProjection(validateDomainContextProjection(p,{extensionId:"test",scope:p.scope}),{status});
    return assembler.assemble(messages,tools);
  }
  const out=await assemble();
  assert.equal(out.messages.length,4);
  assert.match(out.runtimeContext.content,/next-a/);
  assert.match(out.runtimeContext.content,/"exactSelectionCarrier":"runtime_domain_context"/);
  assert.deepEqual(assembler.decisionWorkingSet?.progress?.evidence.projectedResultRefs,[source.sourceId]);
  assert.match(out.runtimeContext.content,/partial/);
  assert.doesNotMatch(JSON.stringify(out),/RAW_a/);
  await model.complete({runId,phase:"execution",systemPrompt:"Fixed rules",messages:out.messages,runtimeContext:out.runtimeContext,tools});
  const items=wire[0].input??wire[0].messages;
  const names=responses?items.filter(x=>x.type==="function_call").map(x=>x.call_id):items.flatMap(x=>x.tool_calls??[]).map(c=>c.id);
  const outputs=responses?items.filter(x=>x.type==="function_call_output").map(x=>x.call_id):items.filter(x=>x.role==="tool").map(x=>x.tool_call_id);
  assert.deepEqual(names,["b","c"]);
  assert.deepEqual(outputs,names);
  assert.match(JSON.stringify(items),/RAW_b/);
  assert.match(JSON.stringify(items),/RAW_c/);
  assert.doesNotMatch(JSON.stringify(items),/RAW_a/);
  assert.match(JSON.stringify(items.at(-1).content),/decision/);
  for(const invalid of [{content:'{"decision":[null,0,true]}'},{content:'{"decision":0,"decision":[null,0,false]}'},
    {coveredResultPointers:undefined},{coveredResultPointers:{chosen:"/missing"}},{needs:[source]},
    {scope:{...scope,canonicalRevision:5}},{scope:{...scope,stepId:"other"}},{sources:[{...source,version:"f".repeat(64)}]},
    {sources:[{...source,scope:"other"}]},{sources:[{...source,selection:"/absent"}]}]){
    assert.match(JSON.stringify(await assemble({...projection,...invalid})),/RAW_a/);
  }
  assert.match(JSON.stringify(await assemble(projection,restore().messages,"stale")),/RAW_a/);
  assembler.setCurrentDecisionView({...view,contract:{...view.contract,resultBindings:[{
    schema:"agentloop.resultBinding/v1",result:{schema:"agentloop.resultRef/v1",resultId:source.sourceId},relation:"dependency"}]}});
  assert.match(JSON.stringify(await assemble()),/RAW_a/);
  assembler.setCurrentDecisionView(view);
  allowed=false;
  assert.match(JSON.stringify(await assemble()),/RAW_a/);
  assert.equal(JSON.stringify(events),original);
});

test("terminal report prepares exact producer-selected results and preserves failures",()=>{
  const {results,restore}=fixture();
  const source=restore().messages;
  const report=failureReportEvidence(source,results);
  assert.equal(report.observations.length,3);
  assert.doesNotMatch(JSON.stringify(report),/RAW_a|RAW_b|RAW_c/);
  assert.match(JSON.stringify(report.observations),/null,0,false/);
  assert.match(JSON.stringify(report.observations),/next-a/);
  const failed=source.map(m=>m.role==="tool"?{...m,isError:true}:m);
  assert.deepEqual(failureReportEvidence(failed,results).messages,failed);
  assert.deepEqual(failureReportEvidence(source,[]).messages,source);
  const changed=results.map(r=>({...r,payload:{...r.payload,sha256:"0".repeat(64)}}));
  assert.deepEqual(failureReportEvidence(source,changed).messages,source);
  const tampered=results.map(r=>({...r,payload:{...r.payload,content:r.payload.content+" "}}));
  assert.deepEqual(failureReportEvidence(source,tampered).messages,source);
  assert.match(JSON.stringify(source),/RAW_a/);
});

test("usage calibration preserves the output reserve, counts cache reads and never compounds",async()=>{
  const events:RuntimeEvent[]=[];
  const assembler=new ContextAssembler({runId,systemPrompt:"fixed",runtimeContext:{phase:"execution",content:"state"},
    emit:event=>{events.push(event);},model:{limits,estimateInputTokens:()=>90000,complete:async()=>{throw Error("unexpected")}}});
  const messages:ModelMessage[]=[{role:"user",content:"task"}];
  const first=await assembler.assemble(messages,[]);
  assembler.observeInputUsage(first.estimatedInputTokens,99000);
  const second=await assembler.assemble(messages,[]);
  assert.equal(second.usableInputTokens,107520);
  assert.ok(Math.abs(second.estimatedInputTokens-99000)<=1);
  assembler.observeInputUsage(second.estimatedInputTokens,99000);
  assembler.observeInputUsage(second.estimatedInputTokens,undefined);
  assert.ok(Math.abs((await assembler.assemble(messages,[])).estimatedInputTokens-99000)<=1);
  assert.equal(events.at(-1)?.data.recoveryHeadroomAtRisk,true);
});

test("only a matched failure receipt quarantines an unchanged operation immediately across restart",()=>{
  const call={toolCallId:"one",toolName:"publish",gapId:"gap",args:{inputVersion:"v1"}};
  for(const retry of ["after_correction","never","same_request","unknown"] as const){
    const toolReceipt=createToolReceipt({...call,invocationStatus:"completed",operation:{status:"failed"},value:{
      toolOutput:defineToolOutput({operation:{status:"failed"},error:{code:"bad",message:"check input",retry}})}});
    const guard=new ExecutionFailureGuard();
    const result=guard.observe({...call,toolReceipt,operationStatus:"failed",failurePhase:"operation"});
    const restored=new ExecutionFailureGuard({state:reconstructExecutionFailureGuardState([
      {type:"tool.result_committed",data:{...call,toolReceipt}},
      {type:"execution.failure_observed",data:{...call,...result,schema:"agentloop.executionFailure/v1"}}])});
    for(const instance of [guard,restored]){
      assert.equal(instance.beforeExecute({...call,toolCallId:"two"}).decision,
        retry==="after_correction"||retry==="never"?"block_repeated_operation":"continue");
      assert.equal(instance.beforeExecute({...call,args:{inputVersion:"v2"}}).decision,"continue");
    }
  }
});

test("report selection shares authenticated repeated inputs without merging distinct Results", () => {
  const { results, restore } = fixture();
  const source = restore().messages;
  const repeated = [...source, ...structuredClone(source.slice(1))];
  const report = failureReportEvidence(repeated, results);
  assert.equal(report.observations.length, 3);
  assert.ok(report.observations.every(entry => entry.occurrences === 2));
  assert.equal(new Set(report.observations.map(entry => entry.result.resultId)).size, 3);
  assert.doesNotMatch(JSON.stringify(report), /RAW_a|RAW_b|RAW_c/);
  assert.match(JSON.stringify(report.observations), /null,0,false/);
  assert.match(JSON.stringify(report.observations), /partial/);
  assert.match(JSON.stringify(report.observations), /next-b/);
  const conflict = repeated.map((message, index) => index > source.length && message.role === "tool"
    && message.toolCallId === "b" ? { ...message, content: message.content + " conflicting bytes" } : message);
  assert.match(JSON.stringify(failureReportEvidence(conflict, results).messages), /RAW_b/);
  assert.equal(JSON.stringify(repeated), JSON.stringify([...source, ...structuredClone(source.slice(1))]));
});

test("report selection keeps pending, unknown, effectful and reasoning exchanges native", () => {
  const { results, restore } = fixture();
  const source = restore().messages;
  for (const mode of ["pending", "unknown", "write", "reasoning", "arguments", "producer"] as const) {
    const originals = mode === "arguments" ? [...structuredClone(source), ...structuredClone(source.slice(1))] : structuredClone(source);
    const records = mode === "producer" ? results.map(record => ({ ...record, producer: { ...record.producer, stepId: "other" } })) : results;
    const owner = mode === "arguments" ? originals.findLast(message => message.role === "assistant" && message.toolCalls?.length)
      : originals.find(message => message.role === "assistant" && message.toolCalls?.length);
    const messages: ModelMessage[] = originals.map(message => {
      if (message.role === "assistant" && message === owner) {
        if (mode === "write") return { ...message, executionHistoryBasis: { ...message.executionHistoryBasis!, toolEffects: { lookup: "write" } } };
        if (mode === "reasoning") return { ...message, reasoningContent: "provider continuation" };
        if (mode === "arguments") return { ...message, toolCalls: message.toolCalls!.map(call => ({ ...call, arguments: { changed: true } })) };
      }
      if (message.role === "tool") {
        if (mode === "unknown") return { ...message, executionOutcome: { ...message.executionOutcome!, operationStatus: "unknown" } };
        if (mode === "pending") return { ...message, toolReceipt: { ...message.toolReceipt!, output: { ...message.toolReceipt!.output!,
          continuation: { state: "pending", actions: [] } } } };
      }
      return message;
    });
    assert.deepEqual(failureReportEvidence(messages, records).messages, messages, mode);
  }
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(Model.name + " renders producer-selected report evidence without native tools", async t => {
  const { results, restore } = fixture();
  const report = failureReportEvidence(restore().messages, results);
  const model = new Model({ ...limits, model: "fixture", apiKey: "test", baseUrl: "https://fixture.invalid/v1",
    promptLayout: "history-prefix-v1" });
  let wire: any;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    wire = JSON.parse(String(init?.body));
    return new Response(JSON.stringify(Model === ResponsesModel
      ? { status: "completed", output_text: "Report" }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Report" } }] }),
      { headers: { "content-type": "application/json" } });
  });
  await model.complete({ runId, phase: "execution", systemPrompt: "Fixed rules", tools: [], messages: report.messages,
    runtimeContext: { id: "report", phase: "execution",
      ...renderPromptBlocks([{ key: "runtime.base", content: JSON.stringify({ observedResults: report.observations }) }]) } });
  assert.equal(wire.tools?.length ?? 0, 0);
  const items = wire.input ?? wire.messages;
  assert.equal(items.some(item => item.role === "tool" || item.type === "function_call_output"), false);
  const encoded = JSON.stringify(items);
  assert.doesNotMatch(encoded, /RAW_a|RAW_b|RAW_c/);
  assert.match(encoded, /null,0,false/);
  assert.match(encoded, /partial/);
  assert.match(encoded, /next-b/);
  assert.ok(items.at(-1).role === "system" || items.at(-1).role === "developer");
});

test("report selections preserve lexical integers and explicitly decoded JSON without reinterpretation", () => {
  const exact = '{"id":9007199254740993,"value":0,"flag":false,"nil":null}';
  const value = { encoded: exact, extra: "UNSELECTED ".repeat(1000),
    toolOutput: defineToolOutput({ operation: { status: "succeeded" }, content: { completeness: "complete", scope: { edition: "edition-A" } } }) };
  const selection = { role: "value" as const, pointer: "/encoded", encoding: "json-string" as const, select: "" };
  const runtimeObservation = createRuntimeObservation({ capability: "lookup", recipeVersion: "1", implementationVersion: "1",
    arguments: {}, dependencies: [], sourceScope: scope }, value, [selection]);
  const result = createRuntimeResult({ kind: "tool", producer: { runId, planId: scope.planId, stepId: scope.stepId,
    actionId: "lexical", toolCallId: "lexical", toolName: "lookup" }, value: { ...value, runtimeObservation },
    publication: { status: "committed" }, assessment: { kind: "result", selections: [selection] } });
  const receipt = createToolReceipt({ toolCallId: "lexical", toolName: "lookup", invocationStatus: "completed",
    operation: { status: "succeeded" }, execution: { actionId: "lexical", attempt: 1, fence: 1 }, value,
    result: { ref: result.ref, sha256: result.payload.sha256, characters: result.payload.content.length } });
  const messages: ModelMessage[] = [{ role: "assistant", content: "", toolCalls: [{ id: "lexical", name: "lookup", arguments: {} }],
    executionHistoryBasis: { identity, toolEffects: { lookup: "read" } } },
    { role: "tool", name: "lookup", toolCallId: "lexical", content: result.payload.content, toolReceipt: receipt, runtimeObservation,
      isError: false, executionOutcome: { invocationStatus: "completed", operationStatus: "succeeded" } }];
  const report = failureReportEvidence(messages, [result]);
  assert.equal(report.observations.length, 1);
  assert.equal(report.observations[0].selectedValues[0].text, exact);
  assert.equal(report.messages.length, 0);
  assert.equal(result.payload.sha256, createHash("sha256").update(result.payload.content).digest("hex"));
});
