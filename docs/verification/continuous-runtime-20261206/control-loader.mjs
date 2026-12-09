import { registerHooks } from 'node:module';
const live='file:///Users/zhujun/coding/agentloop/packages/agentloop/';
const before='file:///private/tmp/kernel-continuous-path-20261206-before/';
const files=new Set(["file:///Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/agent-loop.ts", "file:///Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/context-assembler.ts", "file:///Users/zhujun/coding/agentloop/packages/agentloop/src/tools/computer-tools.ts", "file:///Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/json-read-state.ts", "file:///Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/runtime-clock.ts", "file:///Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/resolver-repair.ts", "file:///Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/run-service.ts", "file:///Users/zhujun/coding/agentloop/packages/agentloop/src/runtime/recovery-planning.ts", "file:///Users/zhujun/coding/agentloop/packages/agentloop/src/planning/recovery-revision.ts", "file:///Users/zhujun/coding/agentloop/packages/agentloop/src/planning/contracts.ts"]);
registerHooks({resolve(specifier,context,nextResolve){
 const parentURL=context.parentURL?.startsWith(before)?live+context.parentURL.slice(before.length):context.parentURL;
 const result=nextResolve(specifier,{...context,parentURL});
 if(files.has(result.url)) return {...result,url:before+result.url.slice(live.length)};
 return result;
}});
