// Current dist characterization; no provider calls; reconstructed requests are not original wire captures.
import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
const root=new URL('../../..',import.meta.url).pathname;
const {ContextAssembler}=await import(root+'/packages/agentloop/dist/runtime/context-assembler.js');
const {deriveSkillLifecycle}=await import(root+'/packages/agentloop/dist/runtime/skill-activation.js');
const {createCapabilityGrant}=await import(root+'/packages/agentloop/dist/runtime/capability-grant.js');
const {ModelPlanner}=await import(root+'/packages/agentloop/dist/planning/planner.js');
const {inspectSkillPackage}=await import(root+'/packages/agentloop/dist/skills/skill-package.js');
const {planningCapabilitiesFromToolNames,planningCapabilitiesFromSkills}=await import(root+'/packages/agentloop/dist/planning/step-execution-binding.js');
const {runtimeStepToolProgressPolicy,deriveRuntimeStepEvidenceState}=await import(root+'/packages/agentloop/dist/runtime/tool-progress-policy.js');
const {DefaultStepExecutionStrategy}=await import(root+'/packages/agentloop/dist/runtime/step-execution-strategy.js');
const a=JSON.parse(readFileSync(new URL('./c5249921-evidence.json',import.meta.url))).tables;
const b=JSON.parse(readFileSync(new URL('./13e99c1e-evidence.json',import.meta.url))).tables;
const events=x=>x.run_events.map(r=>({...r,data:JSON.parse(r.payload_json)}));const ea=events(a),eb=events(b);
const at=(es,n)=>es.find(r=>r.seq===n).data;
const identity=ea.find(r=>r.type==='skill.directory.resolved'&&r.data.name==='research').data;
const skill={id:identity.skillId,name:'research',contentHash:identity.packageHash,package:{packageHash:identity.packageHash}};
const grant=createCapabilityGrant({actorUserId:a.runs[0].owner_user_id,runId:a.runs[0].id,planId:a.plans[0].id,stepId:'outcome.1',depth:0,allowedSkillIds:[skill.id],allowedToolNames:['load_skill']});
test('same-version second load marks first receipt historical and tells model to reload despite identical Skill remaining active',async()=>{
 const first=ea.find(r=>r.type==='tool.completed'&&r.data.toolName==='load_skill');const second=ea.find(r=>r.seq>first.seq&&r.type==='tool.completed'&&r.data.toolName==='load_skill');
 const subset=ea.filter(r=>r.seq<=second.seq);const state=deriveSkillLifecycle(subset,[skill],grant);assert.equal(state.active.length,1);assert.equal(state.reloadRequired.length,0);
 const messages=[{role:'user',content:'Finish the fact result.'},...[first,second].flatMap(r=>[{role:'assistant',content:'',toolCalls:[{id:r.data.toolCallId,name:'load_skill',arguments:{name:skill.id}}]},{role:'tool',toolCallId:r.data.toolCallId,name:'load_skill',content:r.data.result}])];
 const assembler=new ContextAssembler({runId:grant.runId,systemPrompt:'fixture',runtimeContext:{phase:'execution',content:'fixture'},currentSkillInstructions:()=>state.instructions,
 model:{limits:{contextWindowTokens:128000,maxOutputTokens:8192},complete:async()=>{throw Error('no model');}}});
 const assembled=await assembler.assemble(messages,[]);const receipts=assembled.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
 assert.equal(receipts[0].residency,'historical_result');assert.equal(receipts[0].instruction,'Historical load; reload to select this Skill again.');assert.equal(receipts[1].residency,'active_runtime_context');
 console.log('receipt conflict',JSON.stringify(receipts));
});
test('original DeepSeek draft is accepted by ModelPlanner with pptx available while actual request simultaneously tells omit optional fields, bind actual Skills, and follow fact_then_produce default',async()=>{
 const original=at(eb,55).privatePlanDraft;const canonical=JSON.parse(b.canonical_run_state_revisions.sort((a,b)=>a.revision-b.revision)[0].state_json);
 const id=eb.find(r=>r.type==='skill.directory.resolved'&&r.data.name==='pptx').data;const inspected=await inspectSkillPackage(id.packageRoot);const pptx={...inspected,id:id.skillId,name:'pptx',contentHash:id.packageHash,version:1,sourceKind:'package',ownerUserId:b.runs[0].owner_user_id,package:{root:id.packageRoot,packageHash:id.packageHash}};
 const names=at(eb,61).toolNames;const source=at(eb,1).sources;let captured;
 const task={runId:b.runs[0].id,canonicalState:canonical,availableSkills:[pptx],selectedSkillRoles:eb.find(r=>r.type==='planning.skills.role_selected'&&r.data.skills[0]?.skillId).data.skills,availableToolNames:names,sources:source,availableCapabilities:[...planningCapabilitiesFromToolNames(names,source),...planningCapabilitiesFromSkills([pptx])]};
 const planner=new ModelPlanner({limits:{contextWindowTokens:128000,maxOutputTokens:8192},complete:async req=>{captured=req;return {content:'',finishReason:'tool_calls',toolCalls:[{id:'original',name:'submit_outcome_plan',arguments:original}]};}});
 const plan=await planner.plan(task);assert.deepEqual(plan.steps[0].skillIds,[]);const schema=captured.tools[0].inputSchema;assert.ok(!schema.properties.leaves.items.required.includes('skillBindings'));
 assert.match(captured.systemPrompt,/Omit unused optional fields/);assert.match(captured.systemPrompt,/Bind actual execution Skills/);assert.match(captured.systemPrompt,/先按当前步骤目录中的准确名称加载演示文稿 Skill/);
 const payload=JSON.parse(captured.runtimeContext.content.match(/<planning_context[^>]*>\n([\s\S]*?)\n<\/planning_context>/)[1]);assert.equal(payload.taskProfile.planShape,'fact_then_produce');assert.equal(payload.taskProfile.skillBound,true);assert.equal(payload.candidateSkillRoles[0].skillId,'discovered:pptx');assert.equal(plan.steps.length,1);
 console.log('plan conflict',JSON.stringify({requiredLeafFields:schema.properties.leaves.items.required,profileShape:payload.taskProfile.planShape,profileSkillBound:payload.taskProfile.skillBound,planLeafCount:plan.steps.length,planSkills:plan.steps[0].skillIds}));
});
test('ready source step says candidate preparation while preferring load_skill as first setup option',()=>{
 const policy=runtimeStepToolProgressPolicy([],{scope:'source'});const evidence=deriveRuntimeStepEvidenceState({policy,evidence:[]});assert.equal(evidence.nextAction,'submit_completion_candidate');
 const strategy=new DefaultStepExecutionStrategy();const decision=strategy.prepareModelStep({modelStep:5,maxSteps:50,hardLimit:50,convergenceOnly:false,availableTools:[{name:'load_skill',description:'Load',inputSchema:{}},{name:'read_source',description:'Read',inputSchema:{}}],priorToolEvidence:[{toolCallId:'read',toolName:'read_source',result:'{}',isError:false,invocationStatus:'completed',operationStatus:'succeeded'}],stepEvidenceState:evidence,currentDecisionView:{identity:{runId:'fixture'},candidateReadiness:{readyForAssessment:true,blockedBy:[]},nextAction:'submit_completion_candidate',instruction:'Submit candidate.'}});
 assert.equal(decision.loopStepFrame.currentStage.phase,'candidate_preparation');assert.equal(decision.toolCatalog.mode,'full');assert.equal(decision.toolCatalog.preferredToolNames[0],'load_skill');console.log('completion conflict',JSON.stringify({stage:decision.loopStepFrame.currentStage.phase,catalog:decision.toolCatalog.mode,preferred:decision.toolCatalog.preferredToolNames}));
});
test('all 29 actual research calls remain native while latest successful setup has no priorMatchingSuccess',async()=>{
 const {committedDecisionRecords}=await import(root+'/packages/agentloop/dist/runtime/committed-decision-records.js');
 const {deriveDecisionWorkingSet}=await import(root+'/packages/agentloop/dist/runtime/decision-working-set.js');
 const subset=ea.filter(r=>r.seq<1176);const loaded=subset.filter(r=>r.type==='tool.completed'&&r.data.toolName==='load_skill');assert.equal(loaded.length,29);
 const messages=[{role:'user',content:a.runs[0].input},...loaded.flatMap(r=>{const checkpoint=subset.find(e=>e.type==='assistant.committed'&&e.data.toolCalls?.some(c=>c.id===r.data.toolCallId)).data;
 return [{role:'assistant',content:checkpoint.content,toolCalls:checkpoint.toolCalls,executionHistoryBasis:checkpoint.executionHistoryBasis},{role:'tool',name:'load_skill',toolCallId:r.data.toolCallId,content:r.data.result,isError:false,executionOutcome:{invocationStatus:'completed',operationStatus:'succeeded'}}];})];
 const derived=deriveDecisionWorkingSet({runId:grant.runId,messages,records:committedDecisionRecords(subset),releaseNativeExchanges:true,materializeObservations:true});
 assert.equal(derived.view.currentDecision.source.toolName,'load_skill');assert.equal(derived.view.currentDecision.priorMatchingSuccess,undefined);assert.equal(derived.view.retainedExchangeCount,29);assert.equal(derived.transportDiagnostics.retainedReasons.ineligible_exchange,29);
 const lifecycle=deriveSkillLifecycle(subset,[skill],grant);const assembler=new ContextAssembler({runId:grant.runId,systemPrompt:'fixture',runtimeContext:{phase:'execution',content:'fixture'},currentSkillInstructions:()=>lifecycle.instructions,
 model:{limits:{contextWindowTokens:128000,maxOutputTokens:8192},complete:async()=>{throw Error('no model');}}});
 const assembled=await assembler.assemble(messages,[]);const receipts=assembled.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
 assert.equal(receipts.filter(r=>r.residency==='historical_result').length,28);assert.equal(receipts.filter(r=>r.residency==='active_runtime_context').length,1);
 console.log('history feedback',JSON.stringify({retained:derived.view.retainedExchangeCount,priorMatchingSuccess:derived.view.currentDecision.priorMatchingSuccess??null,historicalReloadInstructions:28,currentSkillBodies:lifecycle.instructions.length}));
});
test('local correction request retains static submit_outcome_plan command while offering only correction tool',async()=>{
 const initial=at(ea,58).privatePlanDraft;const canonical=JSON.parse(a.canonical_run_state_revisions.sort((a,b)=>a.revision-b.revision)[0].state_json);const sources=at(ea,1).sources;
 const task={runId:a.runs[0].id,canonicalState:canonical,availableSkills:[],availableToolNames:at(ea,131).toolNames,sources,availableCapabilities:planningCapabilitiesFromToolNames(at(ea,131).toolNames,sources)};
 let requests=[];const planner=new ModelPlanner({limits:{contextWindowTokens:128000,maxOutputTokens:8192},complete:async req=>{requests.push(req);if(requests.length===1)return {content:'',finishReason:'tool_calls',toolCalls:[{id:'bad',name:'submit_outcome_plan',arguments:initial}]};throw Error('captured');}});
 await assert.rejects(planner.plan(task),/captured/);assert.equal(requests.length,2);assert.equal(requests[1].tools[0].name,'submit_plan_field_correction');assert.match(requests[1].systemPrompt,/Return exactly one submit_outcome_plan call/);assert.equal(requests[1].toolChoice.name,'submit_plan_field_correction');
 console.log('correction conflict',JSON.stringify({staticInstruction:'Return exactly one submit_outcome_plan call',offeredTool:requests[1].tools[0].name,toolChoice:requests[1].toolChoice}));
});
test('format recall says user explicitly selected Skill although original resolver records no required capability',async()=>{
 const {selectPlanningSkillRoles}=await import(root+'/packages/agentloop/dist/runtime/run-service.js');
 const canonical=JSON.parse(b.canonical_run_state_revisions.sort((a,b)=>a.revision-b.revision)[0].state_json);const understanding=canonical.intent.understanding;
 const entry=eb.find(r=>r.type==='skill.directory.resolved'&&r.data.name==='pptx').data;const inspected=await inspectSkillPackage(entry.packageRoot);
 const pptx={...inspected,id:entry.skillId,name:'pptx',contentHash:entry.packageHash};const selection=selectPlanningSkillRoles([pptx],understanding,[],at(eb,1).sources);
 assert.equal(canonical.intent.turnResolution.requiredCapabilityReferences.length,0);assert.equal(selection.length,1);assert.match(selection[0].selection.reason,/user explicitly selected/);
 console.log('authority-label conflict',JSON.stringify({requiredCapabilityReferences:[],selectedRoleReason:selection[0].selection.reason}));
});
test('all presentation practice workflow guidance is also injected into fact-only step system',async()=>{
 const {buildStepSystemPrompt}=await import(root+'/packages/agentloop/dist/runtime/run-service.js');
 const profile=ea.find(r=>r.type==='planning.profile.created').data;const sourceOnly={...profile,phase:'execution',operations:[],planShape:undefined,artifactKind:'none',deliverySurface:'conversation',skillBound:true};
 const prompt=buildStepSystemPrompt('fixture',sourceOnly,false,false);assert.match(prompt,/Work only on the current admitted Plan step/);assert.match(prompt,/先按当前步骤目录中的准确名称加载演示文稿 Skill/);
 console.log('scope conflict',JSON.stringify({phase:'fact-only execution',currentStepOnly:true,presentationWorkflowStillInjected:true}));
});
