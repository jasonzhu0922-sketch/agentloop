import assert from "node:assert/strict";
import test from "node:test";
import { conversationDecisionArguments, conversationDecisionToolName, approvingTestAssessor } from "./runtime-test-helpers.ts";
import { testDecisions } from "./fixtures/in-memory-decisions.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { AppDatabase } from "../src/storage/database.ts";
import { RuntimeResultRepository } from "../src/runtime/runtime-result-repository.ts";
import { parseRuntimeResultJson } from "../src/runtime/runtime-result.ts";
import { SkillService } from "../src/skills/skill-service.ts";
import { RunService } from "../src/runtime/run-service.ts";
import { CanonicalRunStateRepository } from "../src/runtime/canonical-run-state-repository.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import type { RuntimeTool } from "../src/tools/tool-registry.ts";
import type { ModelInvocation } from "../src/runtime/contracts.ts";
import { createHash } from "node:crypto";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { deriveCurrentDecisionView } from "../src/runtime/current-decision-view.ts";
import { createRuntimeObservation } from "../src/runtime/observation-identity.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { createToolReceipt, defineToolOutput } from "../src/runtime/tool-output-protocol.ts";
import { reconstructRecoveryTranscript } from "../src/runtime/recovery-transcript.ts";
import { validateDomainContextProjection, type DomainContextProjection, type DomainContextScope } from "../src/runtime/domain-context.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { validResultAssessment, type ResultAssessmentDefinition } from "../src/runtime/result-assessment.ts";
import type { RuntimeEvent } from "../src/runtime/contracts.ts";

const runId = "literature";
const scope = { runId, stepId: "collect", planId: "plan", planVersion: 3, intentId: "intent", canonicalRevision: 4 };
const initial = deriveCurrentDecisionView({runId});
const identity = {...initial.identity, ...scope, canonicalState: {runId,stateId:"canonical",intentId:"intent",revision:4}};
const view = {...initial,identity};
const reader = createResultTool({} as never);
const tools = [{name:reader.name,description:reader.description,inputSchema:reader.inputSchema}];
const limits = {contextWindowTokens:128000,maxOutputTokens:16384};
type Source = {resultId:string; version:string};
const processUses = (...ids:string[]):ResultAssessmentDefinition => ({
  kind:"context", decisionUses:ids.map(id=>({id,targetId:"answer"})),
});
const output = (replaces: (Source & {useId:string})[]):ResultAssessmentDefinition => ({
  kind:"result", selections:[{role:"value",pointer:"/value"},{role:"scope",pointer:"/unit"},{role:"scope",pointer:"/period"}], replaces,
});
const measure = (i:number) => ({value:i*11, unit:"pages", period:"edition-"+i});
function payload(id:string, i?:number, pending=false) {
  const completeness = i !== undefined ? "complete" : id.startsWith("prep") ? "unknown" : "partial";
  return { ...(i === undefined ? {} : measure(i)), label:id, digest:"index", raw:("RAW_"+id+" ").repeat(800),
    toolOutput:defineToolOutput({operation:{status:"succeeded"}, content:{completeness,scope:{id}},
      ...(pending ? {continuation:{state:"pending",actions:[]}} : completeness==="complete" ? {} :
        {continuation:completeness==="partial" ? {state:"ready",actions:[{name:"search",arguments:{cursor:id}}]} :
          {state:"blocked",actions:[]}}) }) };
}

function project(scope:DomainContextScope, history:Map<string,Source>, outputs:Map<string,ReturnType<typeof measure>>):DomainContextProjection {
  const sources:DomainContextProjection["sources"][number][]=[];
  const coveredResultPointers: Record<string,string> = {};
  const replacedContextSourceIds:string[]=[];
  const content:Record<string,unknown> = {};
  for (const [name,{resultId,version}] of history) {
    if(name==="other") continue;
    const source={scope:JSON.stringify({runId:scope.runId,intentId:scope.intentId}),kind:"result_body" as const,sourceId:resultId,version};
    const row=outputs.get(name);
    if(row===undefined) {
      sources.push({...source,id:name,precision:"provenance",selection:"/label"});
      replacedContextSourceIds.push(name);
    } else {
      content[name]=row;
      for(const key of Object.keys(row)) {
        const id=name+"."+key;
        sources.push({...source,id,precision:"exact",selection:"/"+key});
        coveredResultPointers[id]="/"+name+"/"+key;
      }
    }
  }
  return {schema:"agentloop.domainContextProjection/v1",extensionId:"library",revision:"1",scope,content:JSON.stringify(content),
    sources,needs:[],coveredResultSourceIds:Object.keys(coveredResultPointers),coveredResultPointers,replacedContextSourceIds};
}

function library(Model=OpenAICompatibleModel, mcp=false) {
  const events:RuntimeEvent[]=[{type:"plan.step.started",data:{stepId:scope.stepId}}];
  const history=new Map<string,Source>(), outputs=new Map<string,ReturnType<typeof measure>>(), proofs=new Map<string,ResultAssessmentDefinition>();
  const model=new Model({...limits,model:"fixture",apiKey:"test",baseUrl:"https://fixture.invalid/v1",promptLayout:"history-prefix-v1"});
  function batch(...items:[string,ResultAssessmentDefinition,number?,boolean?][]) {
    const calls=items.map(([id])=>({id,name:"search",arguments:{id}}));
    events.push({type:"assistant.committed",data:{toolCalls:calls,content:"",finishReason:"tool_calls",
      executionHistoryBasis:{identity,toolEffects:{search:"read"}}}});
    for(const [id,assessment,i,pending] of items) {
      const value={...payload(id,i,pending), ...(mcp && id==="first" ? {
        schema:"agentloop.mcpToolResult/v1",text:"Display label only",raw:{structuredContent:{qualification:"EXACT_ONLY_IN_RAW"}},
      } : {})};
      const runtimeObservation=createRuntimeObservation({capability:"search",recipeVersion:"1",implementationVersion:"1",
        arguments:{id},dependencies:[],sourceScope:scope},value,[{role:"value",pointer:"/digest"}]);
      const record=createRuntimeResult({kind:"tool",producer:{runId,planId:scope.planId,stepId:scope.stepId,
        actionId:id,toolCallId:id,toolName:"search"},value:{...value,runtimeObservation},publication:{status:"committed"},assessment});
      const result={ref:record.ref,sha256:record.payload.sha256,characters:record.payload.content.length};
      const toolReceipt=createToolReceipt({toolCallId:id,toolName:"search",invocationStatus:"completed",operation:{status:"succeeded"},
        execution:{actionId:id,attempt:1,fence:1},value,result});
      const data={toolCallId:id,toolName:"search",resultRef:record.ref,toolReceipt,runtimeObservation,
        operationStatus:"succeeded",invocationStatus:"completed",isError:false,resultSha256:result.sha256};
      events.push({type:"tool.result_committed",data},{type:"tool.completed",data:{...data,result:record.payload.content}});
      history.set(id,{resultId:record.ref.resultId,version:result.sha256});
      proofs.set(id,assessment);
      if(i!==undefined) outputs.set(id,measure(i));
    }
  }
  const assembler=new ContextAssembler({runId,model,systemPrompt:"Fixed rules",runtimeContext:{phase:"execution",content:"goal"},
    decisionEvents:()=>events, verifyDomainResultRead:async ({toolCallId})=>proofs.get(toolCallId)??false});
  assembler.setCurrentDecisionView(view);
  const projection=()=>project(scope,history,outputs);
  const messages=()=>reconstructRecoveryTranscript({userInput:"Compare editions",stepId:scope.stepId,events:events.map((e,i)=>({...e,seq:i+1}))}).messages;
  const assemble=(p=projection(),visible=tools)=>{
    assembler.setDomainContextProjection(validateDomainContextProjection(p,{extensionId:"library",scope:p.scope}),{status:"current"});
    return assembler.assemble(messages(),visible);
  };
  batch(["page",processUses("x","y")],["other",{kind:"context"}]);
  batch(["prep1",processUses("b1")]);
  const link=(id:string,useId:string)=>({...history.get(id)!,useId});
  batch(["first",output([link("page","x"),link("prep1","b1")]),1]);
  function finish(pending=false) {
    batch(["prep2",processUses("b1")]);
    batch(["second",output([link("page","y"),link("prep2","b1")]),2,pending]);
  }
  return {events,history,proofs,model,batch,finish,link,assembler,assemble,projection,messages};
}

test("all declared uses must bind independently, including same branch on a different version",async()=>{
  const f=library();
  const first=await f.assemble();
  assert.match(JSON.stringify(first.messages),/RAW_page/);
  assert.doesNotMatch(JSON.stringify(first),/RAW_prep1/);
  f.finish();
  const done=await f.assemble();
  assert.doesNotMatch(JSON.stringify(done),/RAW_page|RAW_prep|RAW_first|RAW_second/);
  assert.deepEqual(f.assembler.decisionWorkingSet?.evidenceInventory.find(e=>e.toolCallId==="page")?.replacedBy,["first","second"]);
  const p=f.projection();
  const needs=[p.sources.find(s=>s.id==="page")!];
  assert.match(JSON.stringify((await f.assemble({...p,needs})).messages),/RAW_page/);
  assert.doesNotMatch(JSON.stringify((await f.assemble(p,[])).messages),/RAW_page/);
  const original=f.proofs.get("second")!;
  f.proofs.delete("second");
  assert.match(JSON.stringify((await f.assemble()).messages),/RAW_page/);
  f.proofs.set("second",output([f.link("page","y"),f.link("prep1","b1")]));
  assert.match(JSON.stringify((await f.assemble()).messages),/RAW_prep1/);
  assert.match(JSON.stringify((await f.assemble()).messages),/RAW_prep2/);
  f.proofs.set("second",output([{...f.link("page","y"),version:"f".repeat(64)}]));
  assert.match(JSON.stringify((await f.assemble()).messages),/RAW_page/);
  f.proofs.set("second",original);
  f.assembler.setCurrentDecisionView({...view,contract:{...view.contract,resultBindings:[{schema:"agentloop.resultBinding/v1",
    result:{schema:"agentloop.resultRef/v1",resultId:f.history.get("page")!.resultId},relation:"dependency"}]}});
  assert.match(JSON.stringify((await f.assemble()).messages),/RAW_page/);
  f.assembler.setCurrentDecisionView(view);
  f.batch(["conflict",output([f.link("page","x")]),3]);
  assert.match(JSON.stringify((await f.assemble(p)).messages),/RAW_page/,"omitting a competing adoption cannot erase it");
});

test("exact handoff cannot hide a second need or a producer-selected qualifier",async()=>{
  const f=library();
  f.finish();
  const p=f.projection();
  const extra={...p.sources.find(s=>s.id==="first.value")!,id:"more",selection:"/label"};
  for(const key of ["first.unit","first.period"]) {
    const pointers={...p.coveredResultPointers};
    delete pointers[key];
    const content=JSON.parse(p.content);
    delete content.first[key.split(".")[1]];
    const q={...p,content:JSON.stringify(content),coveredResultSourceIds:Object.keys(pointers),coveredResultPointers:pointers};
    for(const sources of [p.sources,p.sources.filter(s=>s.id!==key)]) {
      const out=await f.assemble({...q,sources});
      assert.match(JSON.stringify(out.messages),/RAW_first/);
      assert.match(JSON.stringify(out.messages),/RAW_page/);
    }
  }
  for(const invalid of [{sources:[...p.sources,extra]}, {needs:[extra]}, {content:p.content.replace("edition-1","edition-2")},
    {scope:{...scope,canonicalRevision:5}}, {sources:p.sources.map(s=>s.id==="first.unit"?{...s,scope:"other"}:s)}]) {
    assert.match(JSON.stringify((await f.assemble({...p,...invalid})).messages),/RAW_page/);
  }
  f.proofs.set("page",{kind:"context"});
  assert.match(JSON.stringify((await f.assemble()).messages),/RAW_page/);
  assert.equal(validResultAssessment(processUses("x","x")),false);
});

test("the projector cannot drop open uses by swapping declaration types, or by hiding a competing commit",async()=>{
  const f=library();
  f.finish();
  const p=f.projection();
  const q={...p,sources:p.sources.map(s=>s.id==="page"?{...s,precision:"exact" as const}:s),
    coveredResultSourceIds:[...p.coveredResultSourceIds!,"page"],coveredResultPointers:{...p.coveredResultPointers,page:"/page"},
    content:JSON.stringify({...JSON.parse(p.content),page:"page"}),replacedContextSourceIds:["prep1","prep2"]};
  assert.match(JSON.stringify((await f.assemble(q)).messages),/RAW_page/);
  const duplicate=f.link("page","x");
  assert.equal(validResultAssessment(output([duplicate,duplicate])),false);
  const saved=f.proofs.get("first")!;
  f.proofs.set("first",output([duplicate,f.link("prep1","b1"),f.link("page","invented")]));
  assert.match(JSON.stringify((await f.assemble()).messages),/RAW_page/);
  f.proofs.set("first",saved);
  const commit=f.events.find(e=>e.type==="tool.result_committed"&&e.data.toolCallId==="first")!;
  f.events.push(commit);
  assert.match(JSON.stringify((await f.assemble()).messages),/RAW_page/);
  f.events.pop();
  assert.doesNotMatch(JSON.stringify((await f.assemble()).messages),/RAW_page/);
  const changed=f.messages().map(m=>m.role==="assistant" && m.toolCalls?.[0].id==="page"
    ? {...m,toolCalls:m.toolCalls.slice().reverse()} : m);
  assert.match(JSON.stringify((await f.assembler.assemble(changed,tools)).messages),/RAW_page/);
});

test("a text alias cannot hide a second need after a structured handoff is denied",async()=>{
  const f=library(OpenAICompatibleModel,true);
  f.finish();
  const p=f.projection();
  const extra={...p.sources.find(s=>s.id==="first.value")!,id:"qualifier",selection:"/raw/structuredContent/qualification"};
  await f.assemble({...p,coveredResultSourceIds:undefined,coveredResultPointers:undefined,replacedContextSourceIds:undefined});
  const retained=await f.assemble({...p,sources:[...p.sources,extra]});
  assert.match(JSON.stringify(retained.messages),/EXACT_ONLY_IN_RAW/);
  assert.match(JSON.stringify(retained.messages),/RAW_page/);
});

test("one request cannot carry a replacement across revocation during budget reassembly",async()=>{
  const f=library();
  f.finish();
  await f.assemble();
  const costly=[...tools,{name:"optional",description:"catalog",inputSchema:{}}];
  Object.defineProperty(f.model,"estimateInputTokens",{value:({tools,messages}:ModelInvocation)=>
    tools.length>1 && messages.length?120000:5000});
  let narrowed=0;
  const candidate={targetIds:["answer"],narrow:async()=>{
    narrowed++;
    f.proofs.delete("first");
    return tools;
  }};
  await assert.rejects(f.assembler.assemble(f.messages(),costly,undefined,candidate),/Candidate evidence changed/);
  assert.equal(narrowed,1);
  assert.match(JSON.stringify((await f.assemble()).messages),/RAW_page/);
});

test("pending result, absent declarations and native reasoning cannot authorize a split",async()=>{
  const f=library();
  f.finish(true);
  assert.match(JSON.stringify((await f.assemble()).messages),/RAW_page/);
  const g=library();
  g.finish();
  const p=g.projection();
  assert.match(JSON.stringify((await g.assemble({...p,replacedContextSourceIds:undefined})).messages),/RAW_page/);
  const messages=g.messages().map(m=>m.role==="assistant" && m.toolCalls?.length===2?{...m,reasoningContent:"required"}:m);
  Object.defineProperty(g.model,"reasoningHistoryPolicy",{value:"required"});
  await g.assemble();
  assert.match(JSON.stringify((await g.assembler.assemble(messages,tools)).messages),/RAW_page/);
});

for(const Model of [OpenAICompatibleModel,ResponsesModel]) test(Model.name+" sends only surviving pairs and all exact edition facts",async t=>{
  const f=library(Model);
  f.finish();
  const original=JSON.stringify(f.events);
  const wire:any[]=[];
  const responses=Model===ResponsesModel;
  t.mock.method(globalThis,"fetch",async (_url:unknown,init:RequestInit)=>{
    wire.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(responses?{status:"completed",output_text:"OK"}:{choices:[{finish_reason:"stop",message:{role:"assistant",content:"OK"}}]}),
      {headers:{"content-type":"application/json"}});
  });
  const projection=f.projection();
  const before=await f.assemble({...projection,replacedContextSourceIds:undefined,coveredResultSourceIds:undefined,coveredResultPointers:undefined});
  await f.model.complete({runId,phase:"execution",systemPrompt:"Fixed rules",messages:before.messages,runtimeContext:before.runtimeContext,tools});
  const baseline=JSON.stringify(wire.shift());
  assert.match(baseline,/RAW_page/);
  assert.match(baseline,/RAW_prep1/);
  const out=await f.assemble();
  await f.model.complete({runId,phase:"execution",systemPrompt:"Fixed rules",messages:out.messages,runtimeContext:out.runtimeContext,tools});
  const body=JSON.stringify(wire[0]),items=wire[0].input??wire[0].messages;
  const calls=responses?items.filter(x=>x.type==="function_call").map(x=>x.call_id):items.flatMap(x=>x.tool_calls??[]).map(c=>c.id);
  const results=responses?items.filter(x=>x.type==="function_call_output").map(x=>x.call_id):items.filter(x=>x.role==="tool").map(x=>x.tool_call_id);
  assert.deepEqual(calls,["other"]);
  assert.deepEqual(results,calls);
  assert.doesNotMatch(body,/RAW_page|RAW_prep|RAW_first|RAW_second/);
  for(const marker of ["RAW_other","edition-1","edition-2","pages","replacedBy"]) assert.ok(body.includes(marker));
  assert.equal(JSON.stringify(f.events),original);
  assert.ok(Buffer.byteLength(body)<Buffer.byteLength(baseline));
  assert.deepEqual(wire[0].tools,JSON.parse(baseline).tools);
  t.diagnostic(JSON.stringify({baselineBytes:Buffer.byteLength(baseline),baselineHistoryBytes:Buffer.byteLength(JSON.stringify(before.messages)),
    baselineRuntimeBytes:Buffer.byteLength(before.runtimeContext.content),beforeEstimate:before.estimatedInputTokens,afterEstimate:out.estimatedInputTokens,
    bytes:Buffer.byteLength(body),sha256:createHash("sha256").update(body).digest("hex"),
    historyBytes:Buffer.byteLength(JSON.stringify(out.messages)),runtimeBytes:Buffer.byteLength(out.runtimeContext.content)}));
});

for (const mode of ["replaced","no_declaration","unresolved_failure","stale"] as const)
test("three formal outputs, preparation repair and candidate under pressure: "+mode,async t=>{
  const root=await mkdtemp(join(tmpdir(),"decision-uses-"));
  const database=new AppDatabase(join(root,"runtime.sqlite"));
  t.after(async()=>{await database.close();await rm(root,{recursive:true,force:true});});
  const catalog=new DatabaseSync(":memory:");
  t.after(()=>catalog.close());
  catalog.exec("CREATE TABLE sections(edition INTEGER, pages INTEGER); INSERT INTO sections VALUES(1,7),(1,4),(2,9),(2,13),(3,33)");
  const reads:number[]=[];
  const history=new Map<string,Source>(), outputs=new Map<string,ReturnType<typeof measure>>();
  const goal="Use search, prepare_edition and measure_edition to compare the page counts of three editions. Return JSON.";
  let turns=0,checked=false;
  const expected=[1,2,3].map(measure);
  const answer=expected.map(e=>({edition:e.period,pages:e.value}));
  const operations:RuntimeTool[]=["search","prepare_edition","measure_edition"].map(name=>({
    name,capabilities:builtinToolCapabilities("custom_tool_call"),description:"Library operation "+name,
    effect:"read",executionMode:"parallel",replaySafe:true,inputSchema:{type:"object",properties:{index:{type:"integer"}}},
    parse:v=>v,
    ...(mode==="unresolved_failure" ? {} : {observation:{
      selections:[{role:"value" as const,pointer:"/label"}],
      capture:async (_context:unknown,input:unknown)=>({capability:name,recipeVersion:"1",implementationVersion:"1",
        arguments:input,dependencies:[],sourceScope:{edition:"current"}})
    }}),
    execute:async (_context,input:unknown)=>{
      const i=(input as {index:number}).index;
      if(name==="search") return payload(i===0?"page":"other");
      if(name==="prepare_edition") {
        if(!i) return {label:"refused",toolOutput:defineToolOutput({operation:{status:"failed"},
          error:{code:"INDEX",message:"Missing edition index; supply a positive index",retry:"after_correction"}})};
        return payload("prep"+i);
      }
      assert.ok(history.has("prep"+i));
      reads.push(i);
      const row=catalog.prepare("SELECT sum(pages) AS value, 'pages' AS unit, 'edition-' || edition AS period FROM sections WHERE edition=? GROUP BY edition").get(i);
      assert.ok(row);
      return {...payload("edition"+i,i),...row};
    },
    assessmentResult:(result:unknown)=>{
      const {label}=result as {label:string};
      if(mode==="no_declaration") return label?.startsWith("edition") ? {kind:"result",selections:[
        {role:"value",pointer:"/value"},{role:"scope",pointer:"/period"},{role:"scope",pointer:"/unit"}]} : {kind:"context"};
      if(label==="page") return processUses("1","2","3");
      if(label?.startsWith("prep")) return processUses("b1");
      if(label?.startsWith("edition")) {
        const i=label.slice(-1);
        return output([{...history.get("page")!,useId:i},{...history.get("prep"+i)!,useId:"b1"}]);
      }
      return {kind:"context"};
    }
  }));
  // A deterministic pressure probe, not a tokenizer. Keep the historical
  // ceiling and charge the third result plus the unused schema independently.
  function estimate(request:ModelInvocation) {
    return 8137+(request.runtimeContext?.content.includes("runtime_domain_context")?30724:0)
      +(request.tools.length===0?0:request.tools.some(t=>t.name==="computer_find_files")?16608:8200)
      +(request.messages.length?outputs.size===3?54291:outputs.size*14000:0);
  }
  const turn=(...calls:[string,unknown][])=>({content:"",finishReason:"tool_calls" as const,
    toolCalls:calls.map(([name,args],i)=>({name,arguments:args,id:"t"+turns+"_"+i}))});
  const runs=new RunService({decisions:testDecisions,database,workspaceRoot:root,skills:new SkillService(database),
    stepCandidateControl:true,assessmentMode:"advisory",maxSteps:14,tools:operations,
    contextPolicy:{safetyMarginTokens:4096,outputReserveTokens:16384,proactiveCompactionTokens:107520},
    domainContextMode:"focused",domainContextProvider:{extensionId:"library",project:async (input,capture)=>{
      for(const e of input.committedToolEvidence) {
        if(e.isError || !e.resultRef || !e.toolReceipt?.result) continue;
        const {label,value,unit,period}=JSON.parse(e.result);
        if(!label) continue;
        history.set(label,{resultId:e.resultRef.resultId,version:e.toolReceipt.result.sha256});
        if(label.startsWith("edition")) outputs.set(label,{value,unit,period});
      }
      const p=project(input.scope,history,outputs);
      if(mode==="stale") capture?.({status:"current",revision:"fixture",value:{},isCurrent:()=>outputs.size<3});
      return mode==="no_declaration"?{...p,replacedContextSourceIds:undefined,coveredResultSourceIds:undefined,coveredResultPointers:undefined}:p;
    }},
    assessorFactory:()=>({assess:async input=>{
      const entries=input.resultSet!.entries.filter(e=>e.source?.toolName==="measure_edition");
      assert.equal(entries.length,3);
      assert.deepEqual(entries.map(e=>e.values.map(v=>JSON.parse(v.content))),expected.map(e=>Object.values(e)));
      assert.ok(entries.every(e=>e.availability==="provided"));
      assert.deepEqual(JSON.parse(input.evidence.candidateOutput),answer);
      checked=true;
      return approvingTestAssessor().assess(input);
    }}),
    modelFactory:()=>({limits,completedExchangePolicy:"releasable",estimateInputTokens:estimate,complete:async request=>{
      if(request.runId.startsWith("conversation-turn:")) return turn([conversationDecisionToolName(request),conversationDecisionArguments(request,{
        mode:"execute",relation:"new_goal",inputs:[],effectiveGoal:goal,evidenceStrategy:"none",userConstraints:[],
        memoryAction:"none",memoryIntents:[],requiredCapabilityReferences:operations.slice(0,3).map(({name})=>({
          kind:"tool",reference:name,instructionQuote:"Use search, prepare_edition and measure_edition"})),
        taskIntent:{fileRequests:[],operation:"answer"},
      })]);
      const names=request.tools.map(t=>t.name);
      const runtime=request.runtimeContext?.content??"";
      ++turns;
      t.diagnostic(JSON.stringify({turns,phase:request.phase,tools:names,estimate:estimate(request),
        systemBytes:Buffer.byteLength(request.systemPrompt),schemaBytes:Buffer.byteLength(JSON.stringify(request.tools)),
        historyBytes:Buffer.byteLength(JSON.stringify(request.messages)),
        runtimeBytes:Buffer.byteLength(runtime),outputs:outputs.size,transfers:runtime.match(/replacedBy/g)?.length??0}));
      if(request.phase!=="execution" || !names.length) return {content:"No formal candidate.",finishReason:"stop",toolCalls:[]};
      if(turns===1) return turn(["search",{index:0}],["search",{index:1}]);
      if(turns===2) return turn(["prepare_edition",{index:1}]);
      if(turns===3) return turn(["measure_edition",{index:1}]);
      if(turns===4) return turn(["prepare_edition",{index:0}]);
      if(turns===5) {
        assert.ok(names.includes("prepare_edition"));
        assert.match(JSON.stringify([runtime,request.messages]),/Missing edition index/);
        return turn(["prepare_edition",{index:2}]);
      }
      if(turns===6) return turn(["measure_edition",{index:2}]);
      if(turns===7) {
        assert.ok(names.includes("computer_find_files"));
        assert.match(JSON.stringify(request.messages),/RAW_page/);
        return turn(["prepare_edition",{index:3}]);
      }
      if(turns===8) return turn(["measure_edition",{index:3}]);
      assert.equal(turns,9);
      assert.ok(!names.includes("computer_find_files"));
      for(const name of ["search","prepare_edition","measure_edition","submit_step_candidate","read_result"]) assert.ok(names.includes(name),name);
      assert.doesNotMatch(JSON.stringify(request.messages),/RAW_page|RAW_prep|RAW_edition/);
      for(const e of expected) assert.ok(runtime.includes(JSON.stringify(e)));
      const text=runtime.split("<runtime_domain_context ")[1].split("\n")[1];
      const rows=Object.values(JSON.parse(text)) as ReturnType<typeof measure>[];
      return turn(["submit_step_candidate",{output:JSON.stringify(rows.map(e=>({edition:e.period,[e.unit]:e.value})))}]);
    }}),
  });
  const execute=()=>runs.executeConversation("owner",goal,{allowDangerousTools:true});
  if(mode!=="replaced") {
    let id="";
    await assert.rejects(execute(),asyncError=>{
      const error=asyncError as {details:{runId:string;reason:string;retainedTokens:number}};
      assert.equal(error.details.reason,"no_feasible_retention_boundary");
      assert.equal(error.details.retainedTokens,109760);
      id=error.details.runId;
      return true;
    });
    const events=await runs.events("owner",id);
    assert.equal(events.filter(e=>e.type==="context.candidate_reassembled").length,0);
    assert.equal((await new CanonicalRunStateRepository(database).get(id)).targets.answer.status,"open");
    assert.equal(checked,false);
    assert.deepEqual(reads,[1,2,3]);
    await runs.closeRunEvents();
    return;
  }
  const run=await execute();
  const events=await runs.events("owner",run.id);
  await runs.closeRunEvents();
  const trace=events.filter(e=>e.type==="context.assembled").map(e=>(e.data as any).decisionWorkingSet.transport);
  assert.equal(trace.at(-1).domainTransferred,3);
  assert.equal(trace.at(-1).contextReplaced,4);
  assert.ok(trace.at(-1).domainDecisions.some(d=>d.reason==="all_uses_replaced" && d.useCount===3));
  assert.equal(trace[6].retainedMembers.unbound_use,1);
  t.diagnostic(JSON.stringify(trace.map(({domainDecisions,...counts})=>counts)));
  assert.equal(run.status,"completed",JSON.stringify(events.filter(e=>/failed|rejected|error/.test(e.type)).map(e=>[e.type,JSON.stringify(e.data).slice(0,500)])));
  assert.ok(checked);
  assert.deepEqual(reads,[1,2,3]);
  assert.deepEqual(JSON.parse(run.output!),answer);
  assert.equal((await new CanonicalRunStateRepository(database).get(run.id)).targets.answer.status,"accepted");
  const {plan}=await runs.plan("owner",run.id);
  const step=plan.steps[0];
  const published=step.evidence?.publishedResult;
  assert.equal(published?.publication.status,"published");
  assert.equal(events.filter(e=>e.type==="run.completed").length,1);
  const reopened=new AppDatabase(join(root,"runtime.sqlite"));
  try {
    await reopened.ready();
    const outcome=await reopened.prepare("SELECT result_json FROM run_outcomes WHERE run_id = ? AND status = 'completed'").get(run.id) as {result_json:string};
    const result=parseRuntimeResultJson(outcome.result_json)!;
    assert.equal(result.kind,"run");
    assert.equal(result.publication.status,"published");
    assert.ok(result.inputs.some(ref=>ref.resultId===published!.ref.resultId));
    const repository=new RuntimeResultRepository(reopened);
    const page=history.get("page")!;
    const read={runId:run.id,planId:plan.id,stepId:step.id,actorUserId:"owner",resultId:page.resultId};
    assert.equal(await repository.readAuthorized({...read,actorUserId:"other"}),undefined);
    const original=await repository.readAuthorized(read);
    assert.equal(original?.payload.sha256,page.version);
    assert.match(original!.payload.content,/RAW_page/);
    assert.deepEqual(original?.assessment,processUses("1","2","3"));
    assert.ok(await repository.readHistoryAuthorized({...read,toolCallId:original!.producer.toolCallId}));
  } finally {await reopened.close();}
  assert.equal(events.filter(e=>e.type==="tool.completed" && e.data.toolName==="measure_edition").length,3);
  assert.equal(events.filter(e=>e.type==="tool.completed" && e.data.toolName==="prepare_edition" && e.data.isError).length,1);
  assert.equal(events.filter(e=>e.type.startsWith("failure_report")).length,0);
  const rebuilt=events.filter(e=>e.type==="context.candidate_reassembled");
  assert.equal(rebuilt.length,1);
  assert.equal(rebuilt[0].data.estimated,109760);
  assert.equal(rebuilt[0].data.usable,107520);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(Model.name + " revalidates exact inline handoff after closing the tool catalog", async t => {
  const f = library(Model);
  f.finish();
  const before = await f.assemble();
  const closed = await f.assemble(f.projection(), []);
  assert.doesNotMatch(JSON.stringify(closed.messages), /RAW_page|RAW_prep|RAW_first|RAW_second/);
  assert.match(JSON.stringify(closed.messages), /RAW_other/, "uncovered content stays native without a reader");
  assert.equal(f.assembler.decisionWorkingSet?.evidenceInventory.find(entry => entry.toolCallId === "page")?.replacedBy?.length, 2);
  assert.ok(closed.estimatedInputTokens < before.estimatedInputTokens);
  const wire: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    wire.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(Model === ResponsesModel
      ? { status: "completed", output_text: "Done" }
      : { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Done" } }] }),
      { headers: { "content-type": "application/json" } });
  });
  await f.model.complete({ runId, phase: "execution", systemPrompt: "Fixed rules", runtimeContext: closed.runtimeContext,
    messages: closed.messages, tools: [] });
  const items = wire[0].input ?? wire[0].messages;
  const calls = Model === ResponsesModel ? items.filter(x => x.type === "function_call").map(x => x.call_id)
    : items.flatMap(x => x.tool_calls ?? []).map(x => x.id);
  const outputs = Model === ResponsesModel ? items.filter(x => x.type === "function_call_output").map(x => x.call_id)
    : items.filter(x => x.role === "tool").map(x => x.tool_call_id);
  assert.deepEqual(closed.messages.flatMap(message => message.role === "assistant" ? message.toolCalls?.map(call => call.id) ?? [] : []), ["other"]);
  assert.deepEqual(calls, [], "the no-tool wire uses neutral transcript records");
  assert.deepEqual(outputs, calls);
  assert.match(JSON.stringify(items), /RAW_other/);
  assert.match(JSON.stringify(items), /edition-1|edition-2/);
  assert.doesNotMatch(JSON.stringify(items), /RAW_page|RAW_prep|RAW_first|RAW_second/);
  assert.ok(items.at(-1).role === "system" || items.at(-1).role === "developer");
  f.proofs.delete("second");
  const revoked = await f.assemble(f.projection(), []);
  assert.match(JSON.stringify(revoked.messages), /RAW_page/);
  assert.match(JSON.stringify(revoked.messages), /RAW_second/);
  assert.equal(f.assembler.decisionWorkingSet?.evidenceInventory.find(entry => entry.toolCallId === "page")?.replacedBy, undefined);
});

test("closing tools cannot authorize model-carry or provider-retained history", async () => {
  const f = library();
  f.finish();
  f.assembler.setDomainContextProjection(undefined, { status: "current" });
  const out = await f.assembler.assemble(f.messages(), []);
  assert.match(JSON.stringify(out.messages), /RAW_page/);
  assert.match(JSON.stringify(out.messages), /RAW_first/);
  const g = library();
  g.finish();
  Object.defineProperty(g.model, "completedExchangePolicy", { value: "retain" });
  const retained = await g.assemble(g.projection(), []);
  assert.match(JSON.stringify(retained.messages), /RAW_page/);
  assert.match(JSON.stringify(retained.messages), /RAW_first/);
});
