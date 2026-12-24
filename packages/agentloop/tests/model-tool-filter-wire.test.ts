import test from "node:test";
import assert from "node:assert/strict";
import {fixture} from "./model-tool-filter-fixture.ts";
import {runAgentLoop} from "../src/runtime/agent-loop.ts";
import {OpenAICompatibleModel,ResponsesModel} from "../src/runtime/models.ts";
for(const Model of [OpenAICompatibleModel,ResponsesModel]) for(const promptLayout of ["legacy","stable-prefix-v1","history-prefix-v1"] as const)
test(Model.name+" "+promptLayout+" filtered wire and inert inheritance",async t=>{
  const bodies:any[]=[];
  t.mock.method(globalThis,"fetch",async(_url:unknown,init:RequestInit)=>{
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(Model===ResponsesModel?{status:"completed",output_text:"done"}:{choices:[{finish_reason:"stop",message:{content:"done"}}]});
  });
  const sdk=new Model({baseUrl:"https://example.test/v1",apiKey:"fixture",model:"fixture",contextWindowTokens:128000,maxOutputTokens:2048,promptLayout});
  const opts=fixture({limits:sdk.limits,complete:(i,s)=>sdk.complete(i,s),estimateInputTokens:i=>sdk.estimateInputTokens(i)});
  for(const filter of [undefined,{id:"example",version:"v1",select:()=>({mode:"inherit" as const,reason:"shadow"})},opts.modelToolFilter]){
    await runAgentLoop({...opts,promptLayout,modelToolFilter:filter,domainContextMode:"focused",domainContextProvider:{
      extensionId:"test",async project({scope},capture){
        capture?.({status:"current",revision:"r1",value:"NEVER_SEND_FACTS",isCurrent:()=>true});
        return {schema:"agentloop.domainContextProjection/v1",scope,extensionId:"test",revision:"r1",content:"current",sources:[],needs:[]};
      },
    }});
  }
  assert.equal(bodies.length,3);
  assert.deepEqual(bodies[0].tools,bodies[1].tools);
  assert.deepEqual(bodies[2].tools.map((v:any)=>v.function?.name??v.name),["visible","request_human_loop"]);
  assert.doesNotMatch(JSON.stringify(bodies),/NEVER_SEND_FACTS|modelToolFilter|isCurrent/);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) {
  test(Model.name+" reassembles stale tool facts across adapter wrappers before retry",async t=>{
    let current=true;
    const catalogs:string[][]=[];
    t.mock.method(globalThis,"fetch",async (_url:unknown,init:RequestInit)=>{
      catalogs.push(JSON.parse(String(init.body)).tools.map((tool:any)=>tool.function?.name??tool.name));
      if (catalogs.length===1) {
        current=false;
        return Response.json({error:{message:"retry"}},{status:503});
      }
      return Response.json(Model===ResponsesModel?{status:"completed",output_text:"done"}:{choices:[{finish_reason:"stop",message:{content:"done"}}]});
    });
    const sdk=new Model({baseUrl:"https://example.test/v1",apiKey:"fixture",model:"fixture",contextWindowTokens:128000,
      maxOutputTokens:2048,maxAttempts:2,retryDelayMs:0});
    const opts=fixture({limits:sdk.limits,complete:(i,s)=>sdk.complete({...i},s),estimateInputTokens:i=>sdk.estimateInputTokens(i)});
    await runAgentLoop({...opts,promptLayout:"stable-prefix-v1",domainContextMode:"focused",domainContextProvider:{
      extensionId:"test",async project({scope},capture){
        capture?.({status:"current",revision:"r1",value:{},isCurrent:()=>current});
        return {schema:"agentloop.domainContextProjection/v1",scope,extensionId:"test",revision:"r1",content:"current",sources:[],needs:[]};
      },
    }});
    assert.deepEqual(catalogs,[["visible","request_human_loop"],["visible","hidden","request_human_loop"]]);
  });
}
