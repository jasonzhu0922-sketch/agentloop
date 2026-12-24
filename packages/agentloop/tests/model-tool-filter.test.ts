import {test} from "node:test";
import assert from "node:assert/strict";
import {fixture,done,limits} from "./model-tool-filter-fixture.ts";
import {runAgentLoop} from "../src/runtime/agent-loop.ts";
import {toolFactsReceiver} from "../src/runtime/model-tool-filter.ts";

for (const bad of [undefined,{},Promise.resolve({}),{mode:"exclude",excluded:[{name:"none",reason:"why"}]},
  {mode:"exclude",excluded:[{name:"hidden",reason:"private text"}]},
  {mode:"exclude",excluded:[{name:"hidden",reason:"valid"},{name:"hidden",reason:"duplicate"}]}].entries()) {
  test("reject invalid exclusion "+bad[0],async()=>{
    let seen:string[]=[];
    const opts=fixture({limits,complete:async i=>{seen=i.tools.map(t=>t.name);return done;}});
    await runAgentLoop({...opts,modelToolFilter:{id:"test",version:"1",select:()=>bad[1] as never}});
    assert.deepEqual(seen,["visible","hidden","request_human_loop"]);
  });
}
test("receivers are one shot and reject duplicate or unvalidated facts",()=>{
  for(const count of [0,1,2]) for(const valid of [true,false]){
    const receiver=toolFactsReceiver();
    for(let i=0;i<count;i++)receiver.capture({status:"current",revision:"r",value:1,isCurrent:()=>true});
    const value=receiver.close(valid);
    receiver.capture({status:"stale"});
    assert.equal(value.status,count===1&&valid?"current":"unavailable");
  }
});
test("checkpoint expiry discards stale exclusions, provider reprojects from fresh scope",async()=>{
  let version=0, captured=0, seen:string[]=[];
  const opts=fixture({limits,complete:async i=>{seen=i.tools.map(t=>t.name);return done;}});
  await runAgentLoop({...opts,checkpoint:async()=>{if(captured)version=1;},domainContextMode:"focused",
    domainContextProvider:{extensionId:"test",async project({scope},capture){
      const v=version;captured++;capture!({status:"current",revision:"v"+v,value:v,isCurrent:()=>v===version});
      return {schema:"agentloop.domainContextProjection/v1",extensionId:"test",scope,revision:"v"+v,content:"current",sources:[],needs:[]};
    }},modelToolFilter:{id:"test",version:"1",select:i=>{
      assert.ok(Object.isFrozen(i.work.methodIds));assert.ok(!("isCurrent" in i.facts));
      return i.facts.status==="current"&&i.facts.value===0?opts.modelToolFilter!.select(i):{mode:"inherit",reason:"new"};
    }}});
  assert.equal(captured,2);assert.ok(seen.includes("hidden"));
});

test("restored definitions append after surviving controls even when registry order differs",async()=>{
  const seen:string[][]=[];
  const opts=fixture({limits,complete:async i=>{
    seen.push(i.tools.map(t=>t.name));
    if(seen.length===1)return {content:"",finishReason:"tool_calls",toolCalls:[{name:"visible",id:"read",arguments:{}}]};
    return done;
  }});
  await runAgentLoop({...opts,modelToolFilter:{id:"stable",version:"1",select:i=>seen.length
    ? {mode:"inherit",reason:"restored"}:opts.modelToolFilter!.select(i)}});
  assert.deepEqual(seen,[["visible","request_human_loop"],["visible","request_human_loop","hidden"]]);
});

test("exceptions and attempts to mutate host facts preserve the original catalog",async()=>{
  const seen:string[][]=[];
  const opts=fixture({limits,complete:async i=>{seen.push(i.tools.map(t=>t.name));return done;}});
  await runAgentLoop({...opts,modelToolFilter:{id:"bad",version:"1",select:i=>{
    (i.candidates as any).splice(0,1);
    return opts.modelToolFilter!.select(i);
  }}});
  assert.deepEqual(seen,[["visible","hidden","request_human_loop"]]);
});

test("scope projection does not bind a legal input twice",()=>{
  const opts=fixture({limits,complete:async()=>done});
  const input=opts.tools.getTool("visible")!;
  let bindings=0;
  Object.assign(input,{bindInputs:()=>{bindings++;return {inputSchema:input.inputSchema,parse:input.parse};}});
  const scoped=opts.tools.materialize(opts.grant,{currentWorkScope:tools=>new Set(tools.filter(t=>t.name!=="hidden").map(t=>t.name))});
  assert.equal(bindings,1);
  assert.deepEqual(scoped.definitions.map(t=>t.name),["visible","request_human_loop"]);
  assert.throws(()=>scoped.prepare({id:"work",name:"hidden",arguments:{}}),/outside the current admitted work/);
});
