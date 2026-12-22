import fs from 'node:fs';import path from 'node:path';import {openRuntimeState}from'@zhujun/agentloop';
const out=path.dirname(new URL(import.meta.url).pathname), conversationId='c1f722f1-b610-475d-958a-873e64d14fdb';
const state=await openRuntimeState({backend:'redis',url:'redis://127.0.0.1:6379',namespace:'agentloop-runtime-state'});
const runs=(await state.records.find('runs',{conversation_id:conversationId})).sort((a,b)=>a.created_at-b.created_at);
const summaries=[];
for(const [i,run]of runs.entries()){
 let events=(await state.records.find('run_events',{run_id:run.id})).sort((a,b)=>a.seq-b.seq), actions=await state.records.find('runtime_actions',{run_id:run.id}),canonical=await state.records.find('canonical_run_states',{run_id:run.id});
 fs.writeFileSync(path.join(out,`${String(i+1).padStart(2,'0')}-${run.id}.json`),JSON.stringify({run,events,actions,canonical},null,2));
 let parsed=events.map(e=>({type:e.type,...JSON.parse(e.payload_json??'{}')}));let requests=parsed.filter(e=>e.type==='model.request.completed');
 summaries.push({turn:i+1,id:run.id,status:run.status,input:run.input.slice(0,110),output:run.output,durationMs:run.finished_at?run.finished_at-run.created_at:null,requests:requests.length,repairs:parsed.filter(e=>/reject|repair|waiting_user|failed/.test(e.type)).map(e=>({type:e.type,payload:e})),calls:parsed.filter(e=>e.type==='assistant.committed').flatMap(e=>(e.toolCalls??[]).map(c=>c.name)),usage:requests.map(e=>({inputTokens:e.usage?.inputTokens,outputTokens:e.usage?.outputTokens,cacheReadInputTokens:e.usage?.cacheReadInputTokens}))});
}
await state.close();fs.writeFileSync(path.join(out,'replay-results.json'),JSON.stringify({conversationId,summaries},null,2));for(let x of summaries)console.log(JSON.stringify({...x,output:x.output?.slice(0,1300),repairs:x.repairs.slice(-4).map(y=>({type:y.type,diagnostics:y.payload.fieldDiagnostics})),calls:x.calls}));
