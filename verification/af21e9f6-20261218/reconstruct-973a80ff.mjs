// Rebuild decision projections without resuming Actions, publishing results or reading credentials.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const archive = 'apps/agentloop-multi-runtime/data/runtime-archives/8c73d14c8ba7b021356699af84c16b429ae277088fd7612d162fefcd2f241f5e/d0d8ff7e1e3b96a3d0fc5e33a800795321d14afcb0dac2e5abfcaee66f0541c4';
const read = path => JSON.parse(readFileSync(archive+'/'+path, 'utf8'));
const snapshot = read('snapshots/398-f3686e8a65c31a349c2b69c5cac19ef3f4c60febd7d5ba9cfcac4f42f30b312d.json');
const events = readdirSync(archive+'/events').flatMap(file=>read('events/'+file)).sort((a,b)=>a.seq-b.seq)
  .map(row=>({seq:row.seq,type:row.type,data:JSON.parse(row.payload_json)}));
const p = n=>events[n-1].data;
assert.equal(events.length,398);
const runId=snapshot.summary.run.id;
assert.equal(runId,"973a80ff-901a-48f9-a505-8fa58e25880f");
const results = [];
for (const root of process.argv.slice(2)) {
  const module = name => import(resolve(root, 'runtime', name+'.js'));
  const {committedDecisionRecords} = await module('committed-decision-records');
  const {deriveDecisionWorkingSet} = await module('decision-working-set');
  const {deriveCurrentDecisionView} = await module('current-decision-view');
  const {prepareBoundResults} = await module('bound-result-preparation');
  const {createRuntimeResult,runtimeResultBindingsForStep} = await module('runtime-result');
  const saved = p(264), scope = saved.scope;
  const step = {id:scope.stepId,dependencies:[],executionBinding:p(257).executionBinding};
  const plan = {id:scope.planId,runId,version:scope.planVersion,steps:[step]};
  const resultBindings = runtimeResultBindingsForStep(plan,step);
  const payloads = saved.entries.map((entry,i)=>{
    const event = p(258).events[i].data;
    assert.equal(event.resultRef.resultId,entry.result.resultId);
    const record = createRuntimeResult({kind:'tool',producer:entry.producer,value:JSON.parse(event.result),publication:{status:'committed'}});
    assert.equal(record.payload.sha256,entry.version);
    return {...record,ref:entry.result};
  });
  const boundResults = await prepareBoundResults({step,plan,origin:saved.origin,actorUserId:scope.actorUserId,
    conversationId:scope.conversationId,budgetCharacters:saved.budgetCharacters,
    repository:{readAuthorized:async ({resultId})=>payloads.find(r=>r.ref.resultId===resultId)}});
  assert.equal(boundResults.bindingDigest,saved.bindingDigest);
  const checkpoints = [];
  for (const [seq,policy] of [[110,108],[144,142],[171,169],[199,197],[216,215],[270,268],[287,286],[327,326]]) {
    const current=p(policy).currentDecision, carry=seq>=270;
    const canonicalState=JSON.parse(snapshot.tables.canonical_run_state_revisions.find(r=>r.revision===current.canonicalState.revision).state_json);
    const records=committedDecisionRecords([...(carry?p(258).events:[]),...events.filter(e=>e.seq>(carry?258:37)&&e.seq<seq)]);
    // Isolate progress using the recorded next action, not an invented model answer or a new assessment.
    const currentView=deriveCurrentDecisionView({runId,context:{canonicalState,stepId:current.stepId,...(carry?{boundResults}:{})},
      resultBindings:carry?resultBindings:[],evidence:{nextAction:current.nextAction,missingToolEvidenceKinds:[]}});
    assert.equal(currentView.nextAction,current.nextAction);
    assert.deepEqual(currentView.currentGap.assessmentGaps.map(g=>g.id),current.assessmentGapIds);
    const d=deriveDecisionWorkingSet({runId,records,currentView,messages:[],materializeObservations:true});
    checkpoints.push({seq,state:d.view.progress.state,retained:d.unsafeEffectToolCallIds.size,
      repairInProgress:currentView.currentGap.repairInProgressGapIds.length});
  }
  const complete = boundResults.entries.flatMap((e,i)=>e.complete?[i+1]:[]);
  assert.ok(JSON.stringify(boundResults).length<=saved.budgetCharacters);
  results.push({root,checkpoints,complete,distinctComplete:new Set(complete.map(i=>saved.entries[i-1].version)).size});
}


// Recheck the supplemental model-assessment case from its own isolated database.
import { DatabaseSync } from 'node:sqlite';
const local = new DatabaseSync(resolve(import.meta.dirname,'handoff-973a80ff-verified/live-model/runtime.sqlite'),{readOnly:true});
const get = n=>JSON.parse(local.prepare('select payload_json from run_events where seq=?').get(n).payload_json);
const state = rev=>JSON.parse(local.prepare('select state_json from canonical_run_state_revisions where revision=?').get(rev).state_json);
const root = process.argv.at(-1);
const {createResultTool} = await import(resolve(root,'tools/result-tool.js'));
const {compileGoalEvaluationContract,evaluateArtifactRequirement}=await import(resolve(root,'planning/evaluation-contract.js'));
const {deriveCurrentDecisionView}=await import(resolve(root,'runtime/current-decision-view.js'));
const {deriveDecisionWorkingSet}=await import(resolve(root,'runtime/decision-working-set.js'));
const {committedDecisionRecords}=await import(resolve(root,'runtime/committed-decision-records.js'));
const {createRuntimeResult}=await import(resolve(root,'runtime/runtime-result.js'));
const saved = get(45), request = get(65).toolCalls[0].arguments;
const record = {...createRuntimeResult({kind:"tool",producer:{runId:state(3).runId},value:JSON.parse(saved.result),publication:{status:"committed"}}),ref:saved.resultRef};
assert.equal(record.payload.sha256,get(73).resultReadDiagnostic.version);
const tool = createResultTool({readAuthorized:async ({resultId})=>resultId===saved.resultRef.resultId?record:undefined});
const grant = {runId:state(3).runId,planId:get(20).planId,stepId:get(20).stepId};
const rows=[], windows=[];
for(let args=request;args;) {
  const page=await tool.execute({grant},tool.parse(args));
  assert.equal(rows.length,page.offset);
  assert.ok(page.returnedItems>0);
  rows.push(...page.value);
  windows.push(page.returnedItems);
  args=page.nextRead?.arguments;
}
assert.equal(JSON.stringify(rows),JSON.stringify(JSON.parse(saved.result).files[0].sheets[0].records));
const progressAt = end=>{
  const records=committedDecisionRecords(local.prepare('select type,payload_json from run_events where seq>? and seq<? order by seq').all(20,end).map(row=>({type:row.type,data:JSON.parse(row.payload_json)})));
  const currentView=deriveCurrentDecisionView({runId:grant.runId,context:{canonicalState:state(3),stepId:grant.stepId},evidence:{nextAction:'submit_completion_candidate',missingToolEvidenceKinds:[]}});
  return deriveDecisionWorkingSet({runId:grant.runId,records,messages:[],currentView}).view.progress.state;
};
assert.equal(progressAt(78),'ready_for_assessment');
assert.equal(progressAt(387),'synthesis_required');
const old=get(430).executionBinding.evaluationContract;
const criteria=old.requirements.map(r=>r.criterion);
const contract=compileGoalEvaluationContract({state:state(6),criteria,targets:old.targets,capabilities:[]});
const id=get(571).failedBoundary.unmetCriteria[0].criterionId;
assert.equal(evaluateArtifactRequirement(old,id,{},state(6)).reason,'verifier_unavailable');
assert.equal(evaluateArtifactRequirement(contract,id,{},state(6)),undefined);
assert.deepEqual(contract.requirements.find(r=>r.criterion.id===id).criterion,criteria.find(c=>c.id===id));
const afterReadError=progressAt(78);local.close();
console.log(JSON.stringify({results, supplemental:{windows,progressAfterReadError:afterReadError,assessment:'semantic_criterion_retained_without_phantom_artifact_check'}},null,2));

