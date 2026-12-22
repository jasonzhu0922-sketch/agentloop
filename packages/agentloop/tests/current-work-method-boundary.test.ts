import { testPlanner } from "./fixtures/in-memory-decisions.ts";
import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import {GraphDecisionRuntime, compilePlanDraft} from '../src/planning/planner.ts';
import {admitPlan} from '../src/planning/admission.ts';
import {createCanonicalRunState} from '../src/runtime/canonical-run-state.ts';
import {understandTask} from '../src/runtime/task-intent.ts';
import {planningCapabilitiesFromTools} from '../src/planning/step-execution-binding.ts';
import {deriveStepSemanticFrame} from '../src/runtime/step-semantic-frame.ts';
import {buildTaskProfile} from '../src/runtime/dynamic-prompt.ts';
import {TEST_MODEL_LIMITS} from './runtime-test-helpers.ts';

test('specific source acquisition and computation retain their methods through Planner and Admission', async () => {
 const goal='Read the finance value then compute the total.';
 const canonicalState=createCanonicalRunState({runId:'current-methods',userInput:goal,requiredToolSourceIds:['finance'],
  understanding:understandTask({objective:goal,evidenceDemand:'source_grounded',resolvedTaskIntent:{
   schema:'agentloop.conversationTaskIntent/v1',operation:'analysis',requiresExecution:true,
   deliverables:[{targetId:'answer',purpose:goal,expectedArtifactCount:1,action:'none',kind:'none',surface:'conversation'}],
  }})});
 const tools=[{name:'mcp_finance_query',description:'Read amount',capabilities:builtinToolCapabilities('external_api_call'), source:{id:'finance',transport:'mcp',}},
  {name:'calculate_sum',description:'Compute total',capabilities:[{id:'custom_tool_call',category:'computation'}],effect:'pure' as const},
  { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), name:'computer_run_command',description:'Workspace command',effect:'write' as const}];
 const task={runId:canonicalState.runId,canonicalState,availableSkills:[],availableTools:tools,
  availableToolNames:tools.map(t=>t.name),availableCapabilities:planningCapabilitiesFromTools(tools)};
 const planner=new GraphDecisionRuntime(testPlanner, {limits:TEST_MODEL_LIMITS,async complete(){return {content:'',finishReason:'tool_calls',toolCalls:[{
  id:'plan',name:'submit_outcome_plan',arguments:{schema:'agentloop.planDraft/v2',shape:'pipeline',leaves:[
   {key:'read',objective:'Read the requested source value.',role:'fact_acquisition',targetIds:[],execution:{kind:'capabilities',capabilityIds:['external_api_call']}},
   {key:'compute',objective:'Compute and report the total using the acquired values.',role:'produce',targetIds:['answer'],dependsOn:['read'],execution:{kind:'capabilities',capabilityIds:['custom_tool_call']}},
  ]},
 }]};}},{maxPlanningTurns:1});
 const proposal=await planner.plan(task);
 assert.ok(proposal.steps.every(s=>!s.requiredCapabilities.includes('authorized_tool_use')),
  'source binding is not a reason to broaden an already selected method to the full Run catalog');
 const plan=admitPlan({...task,proposal,availableToolNames:new Set(task.availableToolNames)});
 assert.deepEqual(plan.steps[0]!.executionBinding.resolvedToolNames,['mcp_finance_query']);
 assert.deepEqual(plan.steps[1]!.executionBinding.resolvedToolNames,['calculate_sum']);
 const frame=deriveStepSemanticFrame({step:plan.steps[1]!,plan,skills:[],visibleDirectories:[],sources:[],
  taskProfile:buildTaskProfile({phase:'execution',intent:'execute',operations:[]}),operationProfileId:'content_generation',requiresFileOutput:false});
 assert.equal(frame.phaseRole,'analysis');
 assert.equal(frame.outcomePolicy.primaryResult,'analysis');
});

for (const explicitlyRequired of [false, true]) for (const sourceKinds of [[], ['email'], ['application_records']]) test(`exact declared source methods survive a non-kernel taxonomy (${sourceKinds.join(',') || 'unspecified'}, required=${explicitlyRequired})`, () => {
 const goal='Read the requested records from the selected service.';
 const canonicalState=createCanonicalRunState({runId:'declared-source',userInput:goal,requiredToolSourceIds:explicitlyRequired?['selected']:[],
  understanding:understandTask({objective:goal,evidenceDemand:'strict_user_source',resolvedTaskIntent:{
   schema:'agentloop.conversationTaskIntent/v1',operation:'lookup',requiresExecution:true,
   deliverables:[{targetId:'answer',purpose:goal,expectedArtifactCount:1,action:'none',kind:'none',surface:'conversation'}],
  }})});
 const tools=['selected','other'].map(id=>({name:`${id}_query`,description:'Read declared records',capabilities:[{id:`${id}.read`,category:'source',sourceKinds,producesEvidenceKinds:['source_summary']} ], source:{id,transport:'mcp',
  }}));
 const availableCapabilities=planningCapabilitiesFromTools(tools);
 const task={runId:canonicalState.runId,canonicalState,availableSkills:[],availableTools:tools,
  availableToolNames:tools.map(tool=>tool.name),availableCapabilities};
 const draft={schema:'agentloop.planDraft/v2' as const,leaves:[{key:'answer',objective:goal,role:'produce' as const,targetIds:['answer'],
  execution:{kind:'capabilities' as const,capabilityIds:['selected.read','conversation_delivery']}}]};
 const proposal=compilePlanDraft(draft,task);
 const plan=admitPlan({...task,proposal,availableToolNames:new Set(task.availableToolNames)});
 assert.deepEqual(plan.steps[0]!.executionBinding.requiredToolSourceIds??[],explicitlyRequired?['selected']:[]);
 assert.deepEqual(plan.steps[0]!.executionBinding.resolvedToolNames,['selected_query']);
 assert.ok(plan.steps[0]!.evidenceContract?.requiredKinds.includes('source_summary'), 'Admission derives the minimum source receipt');
 assert.equal(plan.steps[0]!.requiredCapabilities.includes('authorized_tool_use'),false);
 const unrelated=compilePlanDraft({...draft,leaves:[{...draft.leaves[0]!,execution:{kind:'capabilities',capabilityIds:['other.read','conversation_delivery']}}]},task);
 if(explicitlyRequired) assert.throws(()=>admitPlan({...task,proposal:unrelated,availableToolNames:new Set(task.availableToolNames)}),/user-required ToolSource|source-grounding/);
 if(!explicitlyRequired) {
  const broad=compilePlanDraft({...draft,leaves:[{...draft.leaves[0]!,execution:{kind:'capabilities',capabilityIds:['authorized_tool_use','conversation_delivery']}}]},task);
  assert.throws(()=>admitPlan({...task,proposal:broad,availableToolNames:new Set(task.availableToolNames)}),/source-grounding/,
   'the authorized catalog alone does not select a source-producing method');
 }
 assert.throws(()=>admitPlan({...task,proposal,availableToolNames:new Set(['other_query'])}),/requires capabilities that cannot be satisfied by this Run: selected.read/);
});
