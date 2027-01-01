import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  defaultEngine, identityEngine, evaluateCompression, encodeDomainProjection, verifyDomainEncoding,
  measureDomainProjection, estimateProviderInputTokens, type CompressionInput, type ContextCompressionEngine,
} from "../src/runtime/context-compression/index.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import type { DomainContextProjection } from "../src/runtime/domain-context.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { ModelRequestInvalidated } from "../src/runtime/model-request-guard.ts";
import { appendDynamicPromptSection, renderPromptBlocks } from "../src/runtime/prompt-sections.ts";

const option = (id:string, delta=0, requires:string[]=[], conflicts:string[]=[]) =>
  ({ id, requires, conflicts, estimatedDeltaTokens:delta });
const input: CompressionInput = {
  phase:"execution", budget:{baselineInputTokens:100,usableInputTokens:90,targetInputTokens:75},
  groups:[{id:"a",options:[option("0"),option("1",-40,["3"]),option("cycle",-50,["loop"])]},
    {id:"b",options:[option("2"),option("3",5),option("loop",-1,["cycle"]),option("conflict",0,[],["0"])]}],
};
const run = (engine:ContextCompressionEngine, extra:Partial<Parameters<typeof evaluateCompression<string>>[0]>={}) =>
  evaluateCompression({engine,input,baseline:"full",render:ids=>({value:[...ids].join(),tokens:70}),...extra});
const custom = (propose:ContextCompressionEngine["propose"]):ContextCompressionEngine=>({id:"fixture",version:"1",propose});

test("internal strategy replacement, independent joint estimate and deterministic selection",async()=>{
  assert.equal((await run(identityEngine)).value,"full");
  for(let i=0;i<3;i++) assert.equal((await run(defaultEngine)).value,"1,3");
  assert.equal((await run(defaultEngine,{render:()=>({value:"bad",tokens:101})})).value,"full");
  assert.equal((await run(defaultEngine,{render:()=>{throw Error("unsupported");}})).value,"full");
  const result=await run(custom(async view=>{
    assert.ok(Object.isFrozen(view.groups[0].options[0].requires));
    return [["0","conflict"],["1","2"],["cycle","loop"],["0","alien"],["3","3"],["1"]].map(optionIds=>({optionIds}));
  }));
  assert.deepEqual(result.diagnostics.rejected,{conflict:1,dependency:1,cycle:1,unknown_or_wrong_group:1,duplicate:1,shape:1});
  assert.equal(result.diagnostics.evaluated,1);
  assert.equal(result.diagnostics.capacity,"requires_capacity_action");
});

test("search bounds, thrown strategy, deadline, cancellation and invalidation never manufacture admission",async()=>{
  const tooMany=await run(custom(async()=>Array(7).fill({optionIds:["1","3"]})));
  assert.equal(tooMany.diagnostics.capacity,"search_exhausted");
  const pending=custom(()=>new Promise(()=>{}));
  const timeout=await run(pending,{timeoutMs:5});
  assert.equal(timeout.diagnostics.rejected.timeout,1);
  assert.equal((await run(custom(async()=>{throw Error("secret fixture");}))).diagnostics.rejected.engine_error,1);
  const controller=new AbortController();
  const result=run(pending,{signal:controller.signal});
  controller.abort();
  await assert.rejects(result,{name:"AbortError"});
  let current=true;
  await assert.rejects(run(custom(async()=>{current=false;return [];}),{current:()=>current}),ModelRequestInvalidated);
});

test("prefix preservation is secondary to admission and headroom",async()=>{
  const trial=(targetInputTokens:number)=>run(defaultEngine,{
    input:{...input,prefix:{matchingSections:4},budget:{...input.budget,usableInputTokens:105,targetInputTokens}},
    render:()=>({value:"rebuild",tokens:70,firstChangedSection:1})});
  assert.equal((await trial(105)).value,"full");
  assert.equal((await trial(80)).value,"rebuild");
});

function fixture(): DomainContextProjection {
  const results=Array.from({length:7},(_,i)=>({data:{columns:["n","flag","v"],rows:[[i,false,null]]},
    "scope~/":{order:[0,false,null,"0",""],restriction:"SCOPE_FIXTURE".repeat(350)},
    complete:true, outcome:{unset:null,confidence:"pending".repeat(220)}}));
  const sources=results.flatMap((row,i)=>Object.keys(row).map((name,j)=>({id:"s"+i+j,sourceId:"r"+i,
    version:"v"+i,scope:"owner",kind:"result_body" as const,precision:"exact" as const,
    selection:"/results/"+i+"/"+name.replaceAll("~","~0").replaceAll("/","~1")})));
  return {schema:"agentloop.domainContextProjection/v1",extensionId:"fixture",revision:"1",scope:{runId:"test"},
    content:JSON.stringify({goal:"literal constraint",results}),sources,needs:[],
    coveredResultSourceIds:sources.map(s=>s.id),coveredResultPointers:Object.fromEntries(sources.map(s=>[s.id,s.selection])),
    shareableValuePointers:sources.filter(s=>s.selection.endsWith("scope~0~1")||s.selection.endsWith("outcome")).map(s=>s.selection)};
}

test("host preflight admits 7 complete groups, 28 typed values, preserves direct rows and logical paths",()=>{
  const projection=fixture(), original=structuredClone(projection);
  assert.ok(projection.content.length>40000);
  const cost=measureDomainProjection(projection);
  assert.ok(cost.contentCharacters<=40000 && cost.serializedCharacters<=64000);
  const encoded=encodeDomainProjection(projection)!;
  const result=verifyDomainEncoding(projection,encoded.content);
  assert.equal(result.locations.size,28);
  assert.equal(result.locations.get("s61"),"/results/0/scope~0~1");
  assert.deepEqual(result.decoded,JSON.parse(projection.content));
  assert.deepEqual(projection,original);
  for(const [i,row] of JSON.parse(encoded.content).results.entries()) assert.deepEqual(row.data.rows,[[i,false,null]]);
  assert.equal(JSON.parse(encoded.content).goal,"literal constraint");
  for(const path of ["/1/scope~0~1","/2/scope~0~1","/0/scope~","/0/data","/7/outcome","/0/missing","/length","/0/outcome"]){
    const changed=JSON.parse(encoded.content);
    changed.results[1]["scope~/"]={$:path};
    assert.throws(()=>verifyDomainEncoding(projection,JSON.stringify(changed)));
  }
  for(const content of ['{"a":1,"a":1}'," "+projection.content,projection.content.replace("false","9007199254740993"),
    projection.content.replace("false","9007199254740992"),projection.content.replace("false",'{"$":"/0/outcome"}'),
    projection.content.replace("false",'{"$localValues":{}}')]) assert.equal(encodeDomainProjection({...projection,content}),undefined);
});

for(const Model of [OpenAICompatibleModel,ResponsesModel]) for(const promptLayout of ["legacy","stable-prefix-v1","history-prefix-v1","history-prefix-v2"] as const)
test(Model.name+" "+promptLayout+" SDK preview is inert, selected wire is exact and first send is initial",async t=>{
  const responses=Model===ResponsesModel, wires:any[]=[], events:any[]=[];
  t.mock.method(globalThis,"fetch",async(_url:unknown,init:RequestInit)=>{
    wires.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(responses?{status:"completed",output_text:"OK"}:
      {choices:[{finish_reason:"stop",message:{content:"OK"}}]}),{headers:{"content-type":"application/json"}});
  });
  const model=new Model({baseUrl:"https://fixture.invalid",apiKey:"fixture-only",model:"test",promptLayout,
    contextWindowTokens:128000,maxOutputTokens:4096,maxAttempts:1});
  const system=renderPromptBlocks([{key:"rules",stability:"stable",content:"Keep every restriction"}]);
  const assembler=new ContextAssembler({runId:"test",systemPrompt:system.content,systemPromptSections:system.promptSections,
    runtimeContext:{phase:"execution",content:"current"},model,emit:event=>{events.push(event);}});
  const projection=fixture();
  assembler.setDomainContextProjection(projection);
  const tools=[{name:"read",description:"read data",inputSchema:{type:"object",properties:{}}}];
  const messages=[{role:"user" as const,content:"task"},
    {role:"assistant" as const,content:"",toolCalls:[{name:"read",id:"read-id",arguments:{}}]},
    {role:"tool" as const,toolCallId:"read-id",name:"read",content:"exact",isError:false}];
  const request=await assembler.assemble(messages,tools);
  const compression=events.find(e=>e.type==="context.assembled").data.compression;
  assert.equal(compression.mappedSelections,28,JSON.stringify(compression));
  assert.equal(wires.length,0);
  assert.ok(request.runtimeContext.content.includes(encodeDomainProjection(projection)!.content));
  const invocation={runId:"test",systemPrompt:system.content,systemPromptSections:system.promptSections,phase:"execution" as const,
    messages:request.messages,runtimeContext:request.runtimeContext,tools};
  const response=await model.complete(invocation);
  assert.equal(wires.length,1);
  const attempt:any=response.promptDiagnostics!.attempts[0];
  assert.equal(attempt.comparisonAvailable,false);
  assert.equal(attempt.contextPresentation.wireVerified,true);
  assert.equal(estimateProviderInputTokens(wires[0],responses?"responses":"chat-completions"),compression.selectedInputTokens);
  assert.doesNotMatch(JSON.stringify(compression),/SCOPE_FIXTURE|literal constraint/);
  assert.equal(wires[0].compression,undefined);
  assembler.setDomainContextProjection(undefined,{status:"unavailable"});
  const next=await assembler.assemble(messages,[]);
  assert.doesNotMatch(next.runtimeContext.content,/SCOPE_FIXTURE|\$localValues/);
});

test("phase producers only import the compression entry point",()=>{
  const root=join(import.meta.dirname,"../src");
  for(const file of readdirSync(root,{recursive:true,encoding:"utf8"})){
    if(!file.endsWith(".ts")||file.startsWith("runtime/context-compression/"))continue;
    assert.doesNotMatch(readFileSync(join(root,file),"utf8"),/context-compression\/(?!index\.ts)|(?:selected-context-encoding|stage-context-sharing|evidence-context-projection|execution-history-projection|model-input-budget)\.ts/,file);
  }
});

test("stage selection compares complete requests and reuses the original source when compact encoding costs more",async()=>{
  const {renderSelection,prepareStageRequest,encodeSelectedContext}=await import("../src/runtime/context-compression/index.ts");
  const text="current requirement ".repeat(120);
  const original={current:{text},previous:{text},copies:[{id:"a",text},{id:"a",text}]};
  const selected=renderSelection(original,["current"]);
  assert.ok(selected.directContent);
  const runtimeContext={id:"planning",phase:"planning" as const,...renderPromptBlocks([{key:"runtime.base",...selected}])};
  const request={phase:"planning" as const,runId:"run",systemPrompt:"fixed",runtimeContext,messages:[],tools:[]};
  const model={limits:{contextWindowTokens:32000,maxOutputTokens:1024},complete:async()=>{throw Error("no model")}};
  const identity=await prepareStageRequest(model,request,undefined,identityEngine);
  assert.equal(identity.runtimeContext!.content,JSON.stringify(original));
  assert.equal(await prepareStageRequest(model,request),request);
  const costly=await prepareStageRequest({...model,estimateInputTokens:r=>r===request?9000:2000},request);
  assert.equal(costly.runtimeContext!.content,identity.runtimeContext!.content);
  let retained: readonly { optionIds: string[] }[] | undefined;
  const stale = custom(async input => retained ??= [{optionIds:[input.groups[0].options[1].id]}]);
  assert.equal(await prepareStageRequest(model,request,undefined,stale),request);
  assert.equal((await prepareStageRequest(model,request,undefined,stale)).runtimeContext!.content,JSON.stringify(original));
  const appended = appendDynamicPromptSection(runtimeContext.content,runtimeContext.promptSections,"runtime.correction","new fact");
  const corrected = {...request,runtimeContext:{...runtimeContext,...appended}};
  assert.equal((await prepareStageRequest(model,corrected,undefined,identityEngine)).runtimeContext!.content,
    JSON.stringify(original)+"\nnew fact");
  const collision={...original,extra:{schema:"agentloop.assessmentEvidenceReference/v1",ref:"#/current"}};
  assert.equal(encodeSelectedContext(collision).view,collision);
  const nested=encodeSelectedContext(original,["current"]).view as any;
  for (const item of nested.copies) assert.equal(item.text.ref,"#/current/text");
});

test("domain projection is only a local option, the identity engine and failed trial leave the source unchanged",async()=>{
  const projection=fixture();
  for(const engine of [identityEngine,defaultEngine,custom(async()=>{throw Error("injected");})]) {
    const assembler=new ContextAssembler({runId:"test",systemPrompt:"rules",runtimeContext:{phase:"execution",content:"base"},
      compressionEngine:engine,model:{...(engine===defaultEngine ? {} : {previewInput:async()=>({verified:true,tokens:300})}),limits:{contextWindowTokens:128000,maxOutputTokens:4096},complete:async()=>{throw Error("unexpected send");}}});
    assembler.setDomainContextProjection(projection);
    const result=await assembler.assemble([{role:"user",content:"request"}],[]);
    assert.ok(result.runtimeContext.content.includes(projection.content));
    assert.equal(result.contextEpoch,0);
  }
});

test("Runtime jointly measures independent roots without summing overlapping savings", async () => {
  const {selectExecutionCarrier} = await import("../src/runtime/context-compression/index.ts");
  const projection = fixture();
  const costs = new Map([["direct/full",10000],["shared/full",9000],["direct/shared",5500],["shared/shared",6800]]);
  const seen = new Set<string>();
  const result = await selectExecutionCarrier({
    projection, typedStage:true, current:()=>true, usableInputTokens:8000, targetInputTokens:6000,
    model:{
      limits:{contextWindowTokens:32000,maxOutputTokens:1024},
      previewInput:async request=>{
        const key = request.runtimeContext!.id;
        seen.add(key);
        return {tokens:costs.get(key)!,verified:true};
      },
      complete:async()=>{throw Error("no network");},
    },
    prepare:(content,direct) => ({
      runId:"test", phase:"execution", systemPrompt:"rules", messages:[], tools:[],
      runtimeContext:{id:(direct?"direct":"shared")+(content===projection.content?"/full":"/shared"),
        phase:"execution",...renderPromptBlocks([
          {key:"runtime.base",content:direct?"original":"short"},
          {key:"runtime.domain",content:content!},
        ])},
    }),
  });
  assert.deepEqual(seen,new Set(costs.keys()));
  assert.equal(result.directStage,true);
  assert.equal(result.content,encodeDomainProjection(projection)!.content);
  assert.equal(result.diagnostics.mappedSelections,28);
});

test("Responses rejects missing, changed and undeclared continuation before HTTP", async () => {
  const {encodeProviderInput} = await import("../src/runtime/model-provider-transport.ts");
  const saved = {type:"reasoning",id:"r1",encrypted_content:"opaque"};
  const preview = (input: unknown[]) => encodeProviderInput({
    parameters:{},protocol:"responses",continuation:[saved],
    invocation:{phase:"execution",runId:"test",systemPrompt:"rules",messages:[],tools:[]},
  },{body:JSON.stringify({input})});
  assert.deepEqual(preview([{type:"item_reference",id:"r1"}]).input,[saved]);
  for (const items of [[],[{...saved,encrypted_content:"different"}],[saved,saved],[{type:"item_reference",id:"other"}]]) {
    assert.throws(()=>preview(items),/continuation/);
  }
});
