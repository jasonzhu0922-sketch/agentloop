import test from "node:test";
import assert from "node:assert/strict";
import {fixture,done,limits} from "./model-tool-filter-fixture.ts";
import {runAgentLoop} from "../src/runtime/agent-loop.ts";
import type {ModelInvocation, ModelStreamSink, RuntimeEvent} from "../src/runtime/contracts.ts";

for (const stream of [true,false]) test("frozen visibility and diagnostics, streaming="+stream,async()=>{
  const executed:string[]=[], events:RuntimeEvent[]=[], inputs:boolean[]=[];
  const respond=async (i:ModelInvocation,sink?:ModelStreamSink)=>{
    if(executed.length)return done;
    const calls=["visible","hidden"].map(name=>({name,id:name,arguments:{}}));
    if(sink)for(const [index,c] of calls.entries())await sink({type:"tool_call_ready",index,...c});
    return {content:"",toolCalls:calls,finishReason:"tool_calls" as const};
  };
  const opts=fixture({limits,complete:i=>respond(i),...(stream?{streamComplete:respond}:{})},n=>executed.push(n));
  await runAgentLoop({...opts,emit:async e=>{events.push(e);},modelToolFilter:{id:"test",version:"1",select:i=>{
    inputs.push(i.work.previousVisibilityRejection);
    return {mode:"exclude",excluded:["hidden","request_human_loop"].map(name=>({name,reason:"fixture"}))};
  }}});
  assert.deepEqual(executed,["visible"]);
  assert.deepEqual(inputs,[false,true]);
  assert.match(JSON.stringify(events.find(e=>e.type==="tool.rejected")?.data),/not_exposed_this_turn/);
  assert.equal(events.filter(e=>e.type==="tool.planned" && e.data.toolName==="hidden").length,0);
});

for (const streaming of [true,false]) for (const change of ["revoke","unbind"] as const) {
  test("current "+change+" takes priority over a frozen model exclusion, streaming="+streaming,async()=>{
    const events:RuntimeEvent[]=[];
    const executed:string[]=[];
    let called=false,allowed=true;
    const respond=async (i:ModelInvocation,sink?:ModelStreamSink)=>{
      if(called)return done;
      assert.ok(!i.tools.some(t=>t.name==="hidden"));
      called=true;allowed=false;
      const call={id:"late",name:"hidden",arguments:{}};
      if(sink)await sink({type:"tool_call_ready",index:0,...call});
      return {content:"",toolCalls:[call],finishReason:"tool_calls" as const};
    };
    const opts=fixture({limits,complete:i=>respond(i),...(streaming?{streamComplete:respond}:{})},name=>executed.push(name));
    const hidden=opts.tools.getTool("hidden")!;
    Object.assign(hidden,change==="revoke"?{isAvailableInGrant:()=>allowed}
      :{bindInputs:()=>allowed?{inputSchema:hidden.inputSchema,parse:hidden.parse}:undefined});
    await runAgentLoop({...opts,emit:async e=>{events.push(e);}});
    assert.deepEqual(executed,[]);
    const diagnostic=JSON.stringify(events.find(e=>e.type==="tool.rejected")?.data);
    assert.doesNotMatch(diagnostic,/not_exposed_this_turn/);
    assert.match(diagnostic,change==="revoke"?/skill_binding_unbound/:/missing_bound_input/);
  });
}
