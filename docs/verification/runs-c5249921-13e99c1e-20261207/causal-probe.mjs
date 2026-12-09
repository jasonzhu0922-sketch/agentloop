// Diagnostic characterization of the observed bugs, not a post-fix acceptance gate.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root=new URL('../../..',import.meta.url).pathname;
const {applyPlanFieldEdits}=await import(root+'/packages/agentloop/dist/planning/plan-diagnostics.js');
const {runtimeStepToolProgressPolicy,initialRuntimeToolProgressState,evaluateRuntimeToolProgress}=await import(root+'/packages/agentloop/dist/runtime/tool-progress-policy.js');
const {ComputerExecutor}=await import(root+'/packages/agentloop/dist/computer/computer-executor.js');
const {expandPlanDraft}=await import(root+'/packages/agentloop/dist/planning/plan-draft.js');
const {parseRecoveryDecision}=await import(root+'/packages/agentloop/dist/runtime/recovery-planning.js');
const a=JSON.parse(readFileSync(new URL('./c5249921-evidence.json',import.meta.url))).tables;
const b=JSON.parse(readFileSync(new URL('./13e99c1e-evidence.json',import.meta.url))).tables;
const events=t=>t.run_events.map(r=>({...r,data:JSON.parse(r.payload_json)}));const ea=events(a), eb=events(b);
const at=(es,seq)=>es.find(r=>r.seq===seq).data;
test('c524: 29 acknowledged research loads keep identical instruction body and require no reload',()=>{
 const loads=ea.filter(r=>r.type==='tool.planned'&&r.data.toolName==='load_skill'&&r.data.arguments.name==='discovered:research');assert.equal(loads.length,29);
 const results=ea.filter(r=>r.type==='tool.result_committed'&&loads.some(l=>l.data.toolCallId===r.data.toolCallId));assert.equal(results.length,29);assert.equal(new Set(results.map(r=>r.data.resultSha256)).size,1);
 const contexts=ea.filter(r=>r.type==='context.assembled'&&r.seq>266&&r.seq<1202);assert.ok(contexts.length>20);assert.ok(contexts.every(r=>r.data.skillReloadRequired.length===0&&r.data.skillInstructions.length===1));
});
test('c524: actual parent-array correction is rejected; exact diagnosed removal preserves other decisions',()=>{
 const d=at(ea,60), delta=ea.filter(r=>r.type==='assistant.streaming'&&r.data.toolCalls?.some(c=>c.id==='call_9336e3877d4744fcbb39d373')).at(-1).data.toolCalls[0].arguments;
 assert.throws(()=>applyPlanFieldEdits(d.privatePlanDraft,1,d.diagnostics,JSON.parse(delta)),/undeclared field/);
 const fixed=applyPlanFieldEdits(d.privatePlanDraft,1,d.diagnostics,{expectedRevision:1,edits:[{pointer:'/leaves/1/inputs/0',remove:true}]});
 assert.deepEqual(fixed.leaves[1].inputs,[]);const expected=structuredClone(d.privatePlanDraft);expected.leaves[1].inputs=[];assert.deepEqual(fixed,expected);
});
test('c524: repeated setup-only load resets exploration counters without requesting completion',()=>{
 const policy=runtimeStepToolProgressPolicy([]);let state={...initialRuntimeToolProgressState(),exploratoryOnlyPrimarySteps:8};
 for(let i=0;i<29;i++){const out=evaluateRuntimeToolProgress({policy,state,inGrace:false,calls:[{id:'load-'+i,name:'load_skill',arguments:{name:'research'}}],priorEvidence:[]});state=out.state;assert.equal(out.progressHint,undefined);assert.equal(state.exploratoryOnlyPrimarySteps,0);}
});
test('13e: closing HTML tag is misclassified as an outside absolute path before execution',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'agentloop-path-probe-'));try{const computer=new ComputerExecutor(dir);const cwd={path:dir,authorizationRoot:dir};
 await computer.assertCommandArgumentsDoNotEscape(['-c',"print('<h1>ok<h1>')"],cwd);
 await assert.rejects(computer.assertCommandArgumentsDoNotEscape(['-c',"print('<h1>ok</h1>')"],cwd),/absolute filesystem paths outside/);
 await assert.rejects(computer.assertCommandArgumentsDoNotEscape(['/etc/passwd'],cwd),/absolute filesystem paths outside/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('13e: draft expansion defaults omitted Skill binding to empty despite objective requiring loading pptx',()=>{
 const draft=at(eb,55).privatePlanDraft;assert.match(draft.leaves[0].objective,/加载 pptx Skill/);assert.equal(draft.leaves[0].skillBindings,undefined);
 const expanded=expandPlanDraft(draft,b.runs[0].input);assert.deepEqual(expanded.leaves[0].skillBindings,[]);assert.deepEqual(at(eb,60).steps[0].skillIds,[]);
});
test('13e: last recovery proposal loses criterion references; valid exact references resolve the parse boundary',()=>{
 const p=at(eb,511).proposal;const admitted=at(eb,60);const current={...admitted,runId:b.runs[0].id,status:'running',createdAt:0,updatedAt:0};
 const canonical=JSON.parse(b.canonical_run_state_revisions.sort((a,b)=>b.revision-a.revision)[0].state_json);
 assert.throws(()=>parseRecoveryDecision({id:'probe',name:'submit_recovery_decision',arguments:p},canonical,current),/successCriteria/);
 const fixed=structuredClone(p);fixed.planRevision.steps[0].retainedCriterionRefs=admitted.steps[0].successCriteria.filter(c=>!c.id.startsWith('delivery_target:')).map(c=>({stepId:'outcome.1',criterionId:c.id}));
 const parsed=parseRecoveryDecision({id:'probe',name:'submit_recovery_decision',arguments:fixed},canonical,current);assert.ok(parsed.planRevision.steps[0].successCriteria.length>=5);
});
