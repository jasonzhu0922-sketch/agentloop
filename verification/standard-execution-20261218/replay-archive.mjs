// Local read-only projection audit. No model calls, Run restoration or effect replay.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { summarizeContextArchive } from '../../packages/agentloop/scripts/context-archive-summary.mjs';
import { committedDecisionRecords } from './candidate-package/dist/runtime/committed-decision-records.js';
import { deriveDecisionWorkingSet } from './candidate-package/dist/runtime/decision-working-set.js';
import { recoveryRejectionProgressKey } from './candidate-package/dist/runtime/recovery-planning.js';
const archiveRoot=resolve('apps/agentloop-multi-runtime/data/runtime-archives');
const base='8c73d14c8ba7b021356699af84c16b429ae277088fd7612d162fefcd2f241f5e/03da26722e5dceabdc80b220add49447869944ba5fb9c86fb4dd3a936d3355ed';
const key=base+'/snapshots/921-9e094a9561292f0d2043308424ec737dc3443bcf693b2aae66f386379bb15511.json';
const sha256='9e094a9561292f0d2043308424ec737dc3443bcf693b2aae66f386379bb15511';
const checked=await summarizeContextArchive({root:archiveRoot,key,sha256});
const snapshot=JSON.parse(await readFile(join(archiveRoot,key),'utf8'));
const events=(await Promise.all(snapshot.segments.map(async segment=>JSON.parse(await readFile(join(archiveRoot,segment.key),'utf8')))))
  .flat().sort((a,b)=>a.seq-b.seq).map(row=>({seq:row.seq,type:row.type,data:JSON.parse(row.payload_json)}));
let argumentReferences=0;
for(const event of events)if(event.type==='assistant.committed')for(const call of event.data.toolCalls??[])if(call.argumentsRef){
  const path=resolve('apps/agentloop-multi-runtime/data/local/workspace',call.argumentsRef.path);
  assert.ok(path.startsWith(resolve('apps/agentloop-multi-runtime/data/local/workspace/.agentloop')+'/'));
  const content=await readFile(path);
  assert.equal(createHash('sha256').update(content).digest('hex'),call.argumentsRef.sha256);
  call.arguments=JSON.parse(content.toString());argumentReferences++;
}
const samples=[];
for(const before of [472,585,631,678,725,773,819]){
  const selected=events.filter(event=>event.seq<before),records=committedDecisionRecords(selected);
  const messages=[];
  for(const event of selected){
    if(event.type==='assistant.committed'&&event.data.toolCalls?.length)messages.push({role:'assistant',content:event.data.content,
      toolCalls:event.data.toolCalls,executionHistoryBasis:event.data.executionHistoryBasis});
    else if(['tool.completed','tool.failed','tool.rejected'].includes(event.type)){
      const item=records.observations.find(item=>item.toolCallId===event.data.toolCallId);
      if(item)messages.push({role:'tool',name:item.name,toolCallId:item.toolCallId,content:item.content,isError:item.isError,
        resultRef:item.resultRef,executionOutcome:item.executionOutcome});
    }
  }
  const derived=deriveDecisionWorkingSet({runId:snapshot.summary.run.id,messages,records,
    retainUnconsumedEffects:true,releaseNativeExchanges:true,materializeObservations:true,evidenceBudgetCharacters:200000,evidenceEntryCharacters:50000});
  const frontier=derived.view.latestCommittedAction;
  samples.push({beforeSeq:before,frontier,priorMatchingSuccess:derived.view.currentDecision?.priorMatchingSuccess??null,
    pendingObservationCount:derived.view.pendingToolCallIds.length});
}
assert.equal(samples.find(sample=>sample.beforeSeq===631).frontier.toolCalls[0].priorMatchingInvocation.count,1);
assert.equal(samples.at(-1).frontier.toolCalls[0].priorMatchingInvocation.count,5);
assert.equal(samples.at(-1).frontier.toolCalls[0].priorMatchingInvocation.sourceEquivalence,'not_established');
const rejected=events.filter(event=>event.type==='recovery.proposal_rejected').map(event=>event.data);
const keys=rejected.map(recoveryRejectionProgressKey);
assert.equal(keys[0],keys[1],'Changing unrelated Result inputs does not correct the rejected method');
const report={runId:snapshot.summary.run.id,archive:checked.archive,argumentReferencesResolved:argumentReferences,samples,
  recovery:{rejections:rejected.length,firstTwoHaveSameRejectedField:keys[0]===keys[1]},
  boundary:'New candidate reconstructs navigation and rejection fields from verified historical commits. Not the original provider request, a model rerun, a result-equivalence proof or business acceptance.'};
await writeFile(resolve(import.meta.dirname,'archive-replay.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify({eventCount:checked.archive.eventCount,argumentReferences,sampleCount:samples.length,
  lastPriorInvocationCount:samples.at(-1).frontier.toolCalls[0].priorMatchingInvocation.count,recoveryUnchangedField:keys[0]===keys[1]}));
