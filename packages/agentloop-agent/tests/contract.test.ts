import {test} from "node:test";
import assert from "node:assert/strict";
import {partitionProviders, mergeAgentTools, bindingKey} from "@zhujun/agentloop-agent";

test("providers see only bound connections, including a fixed semantic source", async () => {
  const seen: string[][] = [];
  const source = (name:string) => ({owns:(id:string) => id===name,provider:{async resolve({connectionIds}:any){
    seen.push(connectionIds); return [{name}] as any;
  }}});
  const providers = partitionProviders([source("semantic"),source("connector")]);
  const input = {actorUserId:"u",runId:"r",connectionIds:["connector","semantic"]};
  await providers.resolve(input);
  assert.deepEqual(seen,[["semantic"],["connector"]]);
  await assert.rejects(providers.resolve({...input,connectionIds:["missing"]}));
  await assert.rejects(partitionProviders([source("connector"),source("connector")]).resolve(input));
  assert.equal(seen.length,2);
});
test("same tool in independent instances, duplicate within one rejected", () => {
  const tool = (value:string) => ({name:"render",execute:()=>value}) as any;
  const [a]=mergeAgentTools([tool("A")]), [b]=mergeAgentTools([tool("B")]);
  assert.equal((a as any).execute(),"A"); assert.equal((b as any).execute(),"B");
  assert.throws(()=>mergeAgentTools([a],[b]),/duplicate_agent_tool/);
  const binding = {agentId:"a",runtimeId:"r",storageDomainId:"s",releaseId:"v",protocolVersion:2 as const};
  assert.notEqual(bindingKey(binding),bindingKey({...binding,runtimeId:"r2"}));
});
