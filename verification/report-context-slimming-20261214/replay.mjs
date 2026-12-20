import { readFile } from 'node:fs/promises';
import { reconstructRecoveryTranscript } from '../../packages/agentloop/src/runtime/recovery-transcript.ts';
import { committedDecisionRecords } from '../../packages/agentloop/src/runtime/committed-decision-records.ts';
import { deriveDecisionWorkingSet, projectDecisionWorkingSetForPrompt } from '../../packages/agentloop/src/runtime/decision-working-set.ts';
import { projectEvidenceContext } from '../../packages/agentloop/src/runtime/evidence-context-projection.ts';
import { encodeSelectedContext } from '../../packages/agentloop/src/runtime/selected-context-encoding.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
const [archivePath, root] = process.argv.slice(2);
if (!archivePath || !root) throw Error('Usage: node replay.mjs <snapshot.json> <archive-root>');
const archive=JSON.parse(await readFile(archivePath,'utf8'));
const ref={runId:archive.summary.run.id};
const records=(await Promise.all(archive.segments.map(s=>readFile(join(root,s.key),'utf8').then(JSON.parse)))).flat();
const events=records.map(e=>({seq:e.seq,type:e.type,data:JSON.parse(e.payload_json)}));
const start=events.find(e=>e.type==='plan.step.started');
for (const seq of [127,243,310,359,385]) {
 const before=events.filter(e=>e.seq<seq);
 const restored=reconstructRecoveryTranscript({userInput:archive.summary.run.input,stepId:start.data.stepId,events:before});
 const facts=committedDecisionRecords(restored.workProductEvents??[]);
 const derived=deriveDecisionWorkingSet({runId:ref.runId,messages:restored.messages,records:facts,materializeObservations:true,releaseNativeExchanges:true,reasoningHistoryPolicy:'releasable',retainUnconsumedEffects:true});
 const working=derived.workingSet??derived.view??derived;
 const mapped=projectDecisionWorkingSetForPrompt(working);
 const encoded=projectEvidenceContext({decisionWorkingSet:mapped});
 const selected=encodeSelectedContext({decisionWorkingSet:mapped});
 function dereference(value, depth=0) {
  if (depth>100) throw Error('cyclic local reference');
  if (Array.isArray(value)) return value.map(x=>dereference(x,depth+1));
  if (value && typeof value==='object' && value.schema==='agentloop.assessmentEvidenceReference/v1') {
   const target=value.ref.slice(2).split('/').map(x=>x.replaceAll('~1','/').replaceAll('~0','~')).reduce((node,key)=>node[key],encoded.view);
   return dereference(target,depth+1);
  }
  if (value && typeof value==='object') return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,dereference(v,depth+1)]));
  return value;
 }
 const restoredView=dereference(encoded.view);
 for (const item of restoredView.decisionWorkingSet.currentEvidence??[]) if (item.resultEncoding?.format==='json') {
  for (const [key,stream] of Object.entries(item.resultEncoding.streams??{})) item.result[key]=stream.prefix+JSON.stringify(item.result[key])+stream.suffix;
  item.result=JSON.stringify(item.result); delete item.resultEncoding;
 }
 assert.deepEqual(restoredView.decisionWorkingSet,mapped);
 const fields=Object.fromEntries(Object.entries(mapped).map(([k,v])=>[k,JSON.stringify(v)?.length??0]).sort((a,b)=>b[1]-a[1]));
 const evidence=(working.currentEvidence??[]).map(x=>({tool:x.toolName,result:x.result.length,encodedResult:JSON.stringify(x.result).length,arguments:JSON.stringify(x.arguments)?.length??0,receipt:JSON.stringify(x.toolReceipt)?.length??0,entry:JSON.stringify(x).length}));
 console.log(JSON.stringify({seq,returnedKeys:Object.keys(derived),checkpoints:facts.checkpoints.length,observations:facts.observations.length,currentEvidence:working.currentEvidence?.length??null,rawEvidenceChars:(working.currentEvidence??[]).reduce((n,x)=>n+x.result.length,0),roundTripExact:true,fields,evidence,encoding:encoded.diagnostics,selected:{applied:selected.applied,originalCharacters:selected.originalCharacters,encodedCharacters:selected.encodedCharacters}}));
}
