import fs from 'node:fs';
import assert from 'node:assert/strict';
import {WorkProductContext} from '../../../packages/agentloop/dist/runtime/work-product-context.js';
import {resolveCandidateDeliveries} from '../../../packages/agentloop/dist/runtime/candidate-deliveries.js';
import {buildRuntimeDeliveryCandidate} from '../../../packages/agentloop/dist/runtime/delivery-candidate.js';
import {recordCanonicalAssessment,acceptedCanonicalDelivery} from '../../../packages/agentloop/dist/runtime/canonical-run-state.js';
import {decideRoundProgress} from '../../../packages/agentloop/dist/runtime/round-progress.js';
const tables=JSON.parse(fs.readFileSync('/tmp/agentloop-c5249921/4a080140-records.json','utf8')).tables;
const events=tables.run_events.map(e=>({...e,data:JSON.parse(e.payload_json)}));
const state=JSON.parse(tables.canonical_run_state_revisions.find(s=>s.revision===3).state_json);
const admitted=events.find(e=>e.type==='plan.admitted').data;
const step=admitted.steps[0];
const targets=step.executionBinding.artifactTargets.map(t=>({targetId:t.id,deliveryTargetId:t.deliveryTargetId??t.id,purpose:t.purpose,kind:t.kind,format:t.format}));
const workspace=events[0].data.workspaceRoot;
const products=new WorkProductContext(state.runId,{workspaceId:workspace,goalId:`${admitted.planId}:v1:${step.id}`,goal:step.objective,deliveryTargets:targets,storeSnapshot:async()=>{throw Error('read-only');}});
for(const event of events.filter(e=>e.seq<=389))products.capture(event);
const evidence=JSON.parse(tables.plan_steps.find(s=>s.plan_id===admitted.planId).evidence_json);
const receipt=JSON.parse(events.find(e=>e.seq===367).data.result);
// Explicit semantic selection for this read-only causal replay; no filename heuristic in kernel.
const paths=['split_part_1.pdf','split_part_2.pdf','split_part_3.pdf'];
const selection=targets.map((t,i)=>({targetId:t.targetId,artifactRefs:[receipt.artifacts.find(a=>a.path===paths[i]).artifactRef]}));
const bindings=resolveCandidateDeliveries(products.derive().observations,targets,selection);
const candidate={...buildRuntimeDeliveryCandidate({output:evidence.candidateOutput,toolEvidence:evidence.toolCalls,
 deliveryTargets:Object.values(state.targets),artifactBindings:bindings,artifactTargets:targets,artifactObservations:products.derive().observations}),deliveryBindings:bindings};
assert.equal(evidence.deliveryCandidate.deliveryClaims.length,0);
assert.equal(candidate.deliveryClaims.length,3);
const assessment={...events.find(e=>e.seq===387).data,id:'read-only-original-assessment'};
const next=recordCanonicalAssessment(state,assessment,{...evidence,deliveryCandidate:candidate},state.updatedAt+1);
assert.equal(next.revision,state.revision+1);
assert.ok(Object.values(next.targets).every(t=>acceptedCanonicalDelivery(t)));
const plan={id:admitted.planId,runId:state.runId,version:admitted.version,steps:admitted.steps.map(s=>({...s,status:'completed'}))};
assert.equal(decideRoundProgress(plan,next).kind,'complete_goal');
const summary={sourceRun:state.runId,registrationSeq:367,assessmentSeq:387,originalClaimCount:0,replayedClaimCount:3,
 targets:Object.values(next.targets).map(t=>({id:t.targetId,status:t.status,path:t.artifactBinding.path})),
 decision:decideRoundProgress(plan,next),boundary:'Read-only event/state replay with an explicit candidate mapping; no original Run, files or service changed. Uses original auto_approve assessment; does not validate original answer quality.'};
fs.writeFileSync(new URL('./original-run-replay.json',import.meta.url),JSON.stringify(summary,null,2));console.log(JSON.stringify(summary));
