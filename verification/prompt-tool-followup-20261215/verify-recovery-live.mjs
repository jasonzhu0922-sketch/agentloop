import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
const out=resolve('verification/prompt-tool-followup-20261215'),kernel=join(out,'candidate-phase4/package/dist');
const load=file=>import(pathToFileURL(join(kernel,file+'.js')));
const [{ModelRecoveryPlanner},{createCanonicalRunState},{understandTask},{admitPlan},{goalCriterionBasis},{planningCapabilitiesFromToolNames},{buildUserAuthorityContext},{LlmProviderRegistry},{withPromptLayout}]=await Promise.all([
 load('runtime/recovery-planning'),load('runtime/canonical-run-state'),load('runtime/task-intent'),load('planning/admission'),load('planning/criterion-basis'),load('planning/step-execution-binding'),load('runtime/user-authority'),load('runtime/provider-registry'),load('runtime/prompt-configuration')]);
const config=JSON.parse(await readFile('apps/agentloop-multi-runtime/config/llm-providers.json','utf8')),env={...parseEnv(await readFile('apps/agentloop-multi-runtime/.env','utf8')),...process.env},key='deepseek-v4-flash';
config.providers[config.models[key].providerKey]={...config.providers[config.models[key].providerKey],timeoutMs:60000,maxAttempts:1};
const adapter=withPromptLayout(LlmProviderRegistry.fromConfigObject(config,env).create(key),'history-prefix-v1');
const goal='Compare the supplied totals 80 and 60 and answer their difference.';
const state=createCanonicalRunState({runId:'synthetic-recovery',userInput:goal,executionProtocol:{planningDraft:'v2',stepCandidateControl:true,assessment:'result-context-v1'},
 understanding:{...understandTask({objective:goal,evidenceDemand:'none'}),deliverables:[{targetId:'answer',purpose:goal,surface:'conversation',kind:'none',action:'none',expectedArtifactCount:1}]}});
const plan=admitPlan({runId:state.runId,canonicalState:state,availableSkills:[],availableToolNames:new Set(),proposal:{goal,selectedSkillIds:[],steps:[{id:'old-answer',objective:goal,targetIds:['answer'],dependencies:[],skillIds:[],requiredCapabilities:['conversation_delivery'],successCriteria:[{id:'difference',description:'State the requested difference',source:'task',blocking:true,basis:goalCriterionBasis(state,['answer'],'user_requirement','Explicit request for difference')}]}]}});
const original=JSON.stringify(plan),report={boundary:'Isolated synthetic fixture; real model Recovery Planner and formal Admission, not full failure-to-business acceptance',modelKey:key,calls:0,startedAt:new Date().toISOString()};
const model={limits:adapter.limits,complete:async request=>{report.calls++;const response=await adapter.complete(request);report.usage=response.usage;return response;}};
try{
 const decision=await new ModelRecoveryPlanner(model).decide({runId:state.runId,userInput:goal,canonicalState:state,plan,userAuthority:buildUserAuthorityContext({userInput:goal,intent:state.intent}),
  availableCapabilities:planningCapabilitiesFromToolNames([]),availableTools:[],availableSkills:[],events:[],userResponses:[],
  failedBoundary:{stepId:plan.steps[0].id,missingEvidenceKinds:[],violatedSkillRequirements:[],reusableEvidenceRefs:[],suggestedRepairShape:'repair_leaf',repairPrerequisite:'existing_evidence',unmetCriteria:[{criterionId:'difference',status:'unverified',rationale:'The old result stated the two totals but did not answer their difference.',evidenceRefs:[]}]},
  action:{id:'recover',runId:state.runId,kind:'recovery_review',state:'recovery_required',attempt:1,maxAttempts:3,replayPolicy:'safe',fence:1,revision:1,metadata:{},effectState:'not_started',createdAt:1,updatedAt:1}});
 report.decision=decision.decision;report.replan=decision.planRevision?.replan===true;
 if(!decision.planRevision)throw Error('No reconstructed plan');
 const admitted=admitPlan({runId:state.runId,canonicalState:state,currentPlan:plan,proposal:decision.planRevision,availableSkills:[],availableToolNames:new Set()});
 report.modelCriterionIds=decision.planRevision.steps.flatMap(step=>step.successCriteria.map(c=>c.id));
 report.admittedDeliveryChecks=admitted.steps.flatMap(step=>step.successCriteria.filter(c=>c.id==='delivery_target:answer')).length;
 report.historyUnchanged=JSON.stringify(plan)===original;
 report.passed=report.replan&&!report.modelCriterionIds.some(id=>id.startsWith('delivery_target:'))&&report.admittedDeliveryChecks===1&&report.historyUnchanged;
}catch(error){report.passed=false;report.error={code:error.code??error.name,message:String(error.message).slice(0,400)};}
report.finishedAt=new Date().toISOString();await writeFile(join(out,'recovery-live.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));if(!report.passed)process.exitCode=1;
