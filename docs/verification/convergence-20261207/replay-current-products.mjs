import fs from 'node:fs';
import assert from 'node:assert/strict';
import { selectRecoveryWorkProducts } from '../../../packages/agentloop/dist/runtime/recovery-work-products.js';
import { WorkProductContext } from '../../../packages/agentloop/dist/runtime/work-product-context.js';
import { deriveCurrentDecisionView } from '../../../packages/agentloop/dist/runtime/current-decision-view.js';
const events=JSON.parse(fs.readFileSync('/tmp/ae3077ff-events.json','utf8')).filter(e=>e.seq<=1216);
const workspace=events[0].data.workspaceRoot;
const sourceStepIds=['outcome.2','outcome.2.repair.2'];
const selected=selectRecoveryWorkProducts({runId:events[0].data.runId,workspaceId:workspace,events,sourceStepIds,intermediateStepIds:sourceStepIds,targetIds:[],selectedCallIds:new Set()});
const context=new WorkProductContext(events[0].data.runId,{workspaceId:workspace,goalId:'isolated-current-replay',goal:'Inspect current state',storeSnapshot:async()=>{throw Error('read-only replay');}});
for(const event of selected.events)context.capture(event);
const facts=context.derive();const view=deriveCurrentDecisionView({runId:events[0].data.runId,workProducts:facts});
const part=view.workProducts.objects.find(o=>o.path==='deck/parts/01.json');
const script=view.workProducts.objects.find(o=>o.path==='gen_deck.cjs');
assert.equal(part?.sha256,'63708a131706724f3c64b2b57e747d9324204613f1a0a0e3401d86699289e5e5');
assert.equal(script?.sha256,'1b4a5451428c01d02adb32f8b5e9e132201536e49c7e4bc954c81529b3a75ca5');
assert.ok(selected.toolCallIds.includes(events.find(e=>e.seq===1216).data.toolCallId));
const summary={sourceRun:events[0].data.runId,throughSeq:1216,selectedCalls:selected.toolCallIds.length,paths:selected.paths,
 currentObjects:view.workProducts.objects.map(o=>({path:o.path,sha256:o.sha256,presence:o.presence})),diagnostics:view.workProducts.diagnostics.map(d=>({toolCallId:d.toolCallId,applicability:d.applicability,sourceRefs:d.sourceRefs})),
 boundary:'Committed-event replay only. No original files modified, external actions replayed, or artifact acceptance inferred.'};
fs.writeFileSync('docs/verification/convergence-20261207/current-products-replay.json',JSON.stringify(summary,null,2));console.log(JSON.stringify(summary));
