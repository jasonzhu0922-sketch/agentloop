import { readFile,writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { ModelRecoveryPlanner as BaselinePlanner } from './build-before/dist/runtime/recovery-planning.js';
import { ModelRecoveryPlanner as CandidatePlanner } from './candidate-expression-only/package/dist/runtime/recovery-planning.js';
import { proposeTemporalScopeRevision } from './candidate-expression-only/package/dist/runtime/canonical-run-state.js';
const records=JSON.parse(await readFile('/Users/zhujun/coding/data-agent/outputs/plan-reproduction-20261215/evidence.json','utf8'));
const record=records.find(x=>x.run.id==='eb98c2f6-1ba9-4225-a719-569c18f17a3b');
const archive=JSON.parse(await readFile(record.archive,'utf8'));
const persisted=JSON.parse(archive.tables.canonical_run_states[0].state_json);
const state={...persisted,phase:'executing',terminal:undefined};
const row=archive.tables.plans[0];
const current={id:row.id,runId:row.run_id,version:row.version,goal:row.goal,selectedSkillIds:JSON.parse(row.selected_skill_ids_json),steps:record.events.find(e=>e.type==='plan.admitted').data.steps};
const saved=JSON.parse(record.recoveryDecisions.at(-1).plan_revision_json);
// This is a public projection of the recorded plan, not a recovered raw model response.
const plan={goal:saved.goal,selectedSkillIds:saved.selectedSkillIds,selectedSkillRoles:saved.selectedSkillRoles,steps:saved.steps.map(s=>({...s,successCriteria:s.successCriteria.map(c=>({...c,...(c.basis?{basis:{kind:c.basis.kind,targetIds:c.basis.targetIds,rationale:c.basis.rationale}}:{})}))}))};
const revision={expectedVersion:1,scope:{expression:state.intent.turnResolution.temporalScope.expression},reason:'Restore the complete fixed civil date quoted by the authorized user',evidenceRefs:[]};
let baselineSchema,candidateSchema;
const capture=async(Planner,corrected)=>{
 let schema,systemPrompt;
 const action={id:'historical-offline-replay',revision:1,kind:'recovery_review',state:'recovery_required',replayPolicy:'safe',metadata:{}};
 const planner=new Planner({limits:{contextWindowTokens:1000000,maxOutputTokens:4096},complete:async request=>{
  schema=request.tools.find(t=>t.name==='submit_recovery_replan').inputSchema;systemPrompt=request.systemPrompt;
  const args={actionId:action.id,expectedActionRevision:1,rationale:'Rebuild the work graph from recorded progress',evidenceRefs:[],plan:{...plan,...(corrected?{temporalScopeRevision:revision}:{})}};
  assert.equal(z.fromJSONSchema(schema).safeParse(args).success,true);
  return {content:'',finishReason:'tool_calls',toolCalls:[{id:'replay',name:'submit_recovery_replan',arguments:args}]};
 }});
 const decision=await planner.decide({runId:state.runId,userInput:state.intent.userInput,action,plan:current,canonicalState:state,events:[],userResponses:[]});
 return {schema,systemPrompt,decision};
};
const baseline=await capture(BaselinePlanner,false), candidate=await capture(CandidatePlanner,true);
const proposed=proposeTemporalScopeRevision(state,candidate.decision.planRevision.temporalScopeRevision);
assert.deepEqual(candidate.decision.planRevision.temporalScopeRevision,revision);
assert.equal(proposed.intent.turnResolution.temporalScope.startInclusive,'2025-01-01T16:00:00.000Z');
assert.equal(proposed.intent.runtimeClock.anchorDateTimeIso,state.intent.runtimeClock.anchorDateTimeIso);
assert.equal(state.intent.turnResolution.temporalScope.alignment,'rolling_year');
for(let i=0;i<plan.steps.length;i++)assert.deepEqual(candidate.decision.planRevision.steps[i].successCriteria.map(c=>c.description),plan.steps[i].successCriteria.map(c=>c.description));
const result={sourceRun:record.run.id,evidenceArchive:record.archive,source:'recorded last planRevision projected to current model-owned fields; original complete model response unavailable',originalPersistedProposalHasRevision:saved.temporalScopeRevision!==undefined,baselineAllowsRevision:!!baseline.schema.properties.plan.properties.temporalScopeRevision,candidateAllowsRevision:!!candidate.schema.properties.plan.properties.temporalScopeRevision,parserPreservesRevision:true,candidateScope:proposed.intent.turnResolution.temporalScope,oldCanonicalUnchanged:state.intent.turnResolution.temporalScope.startInclusive,oldCriteriaNotImplicitlyInherited:true,scope:'schema/parser/candidate-state replay only; no historical commit, real assessor or external tool replay',characters:{baselineSchema:JSON.stringify(baseline.schema).length,candidateSchema:JSON.stringify(candidate.schema).length,baselineSystem:baseline.systemPrompt.length,candidateSystem:candidate.systemPrompt.length}};
await writeFile(new URL('./historical-replay.json',import.meta.url),JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
