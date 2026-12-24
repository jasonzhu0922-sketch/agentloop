import {createCanonicalRunState} from "../src/runtime/canonical-run-state.ts";
import {understandTask} from "../src/runtime/task-intent.ts";
import {createCapabilityGrant} from "../src/runtime/capability-grant.ts";
import {ToolRegistry} from "../src/tools/tool-registry.ts";
import type {AgentLoopOptions} from "../src/runtime/agent-loop.ts";
import type {PlanStep} from "../src/planning/contracts.ts";

export function fixture(model:AgentLoopOptions["model"], onExecute=(name:string)=>{}) {
  const names=["visible","hidden","request_human_loop"];
  const grant=createCapabilityGrant({runId:"filter",actorUserId:"actor",depth:0,allowedToolNames:names,allowedSkillIds:[]});
  const tools=new ToolRegistry(names.map(name=>({name,description:"fixture "+name,scopeRole:"base" as const,
    inputSchema:{type:"object",properties:{}},executionMode:"exclusive" as const,replaySafe:true,effect:"read" as const,
    parse:(v:unknown)=>v,execute:async()=>{onExecute(name);return "ok";}})));
  const canonicalState=createCanonicalRunState({runId:"filter",userInput:"test",now:1,understanding:understandTask({objective:"test"})});
  const step={id:"work",skillIds:[],executionBinding:{schema:"agentloop.stepExecutionBinding/v1",targetIds:[],
    requiredCapabilities:[],resolvedToolNames:[],evidenceProducers:[]}} as unknown as PlanStep;
  const opts:AgentLoopOptions={model,grant,tools,runId:"filter",systemPrompt:"Use fixture",input:"test",maxSteps:4,
    currentDecisionContext:()=>({canonicalState,stepId:step.id,step}),
    modelToolFilter:{id:"example",version:"v1",select:()=>({mode:"exclude",excluded:[{name:"hidden",reason:"fixture"}]})}};
  return opts;
}
export const done={content:"done",toolCalls:[],finishReason:"stop" as const};
export const limits={contextWindowTokens:128000,maxOutputTokens:2048};
