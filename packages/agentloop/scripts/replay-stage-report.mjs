
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
const [archive, moduleRoot, output] = process.argv.slice(2);
if (!archive || !moduleRoot || !output) throw Error('Usage: node replay-stage-report.mjs <archive-directory> <kernel-src-or-dist> <output.json>');
const hash = value => createHash('sha256').update(value).digest('hex');
const load = name => readdirSync(archive+'/'+name).filter(f=>f.endsWith('.json')).sort((a,b)=>parseInt(a)-parseInt(b)).map(file=>{
 const bytes=readFileSync(archive+'/'+name+'/'+file);
 if(!file.endsWith(hash(bytes)+'.json'))throw Error('Archive checksum mismatch');
 return JSON.parse(bytes);
});
const snapshot=load('snapshots').at(-1), tables=snapshot.tables;
const all=load('events').flat().map((e,i)=>{if(e.seq!==i+1)throw Error('Event sequence mismatch');return {seq:e.seq,type:e.type,createdAt:e.created_at,data:JSON.parse(e.payload_json)};});
const initialEventsHash=hash(JSON.stringify(all));
const start=all.findLast(e=>e.type==='failure_report.started');
if(!start)throw Error('Archive has no report boundary');
const events=all.filter(e=>e.seq<start.seq);
const run=tables.runs[0];
const revisions=tables.canonical_run_state_revisions;
const stateRow=revisions.filter(row=>row.created_at<=start.createdAt).sort((a,b)=>b.revision-a.revision)[0];
if (!stateRow) throw Error('The report boundary has no durable canonical revision');
const state=JSON.parse(stateRow.state_json);
const source=moduleRoot.endsWith('/src')?'ts':'js';
const imp=path=>import(pathToFileURL(moduleRoot+'/'+path+'.'+source).href);
const {PlanRepository}=await imp('planning/plan-repository');
const {RunService}=await imp('runtime/run-service');
const db={transaction:async fn=>fn(),records:{find:async (table,where={})=>(tables[table]??[]).filter(row=>Object.entries(where).every(([key,value])=>row[key]===value))}};
const plans=new PlanRepository(db);
const service={canonicalStates:{get:async()=>state},plans,runtimeEvents:async()=>events,
 get:async(actor,id)=>{if(actor!==run.owner_user_id||id!==run.id)throw Error('Wrong owner');return run;}};
const facts=await RunService.prototype.latestFailureReportContext.call(service,run.id,run.owner_user_id);
if(hash(JSON.stringify(all))!==initialEventsHash)throw Error("Event mutation");
writeFileSync(output,JSON.stringify({runId:run.id,throughSeq:events.at(-1).seq,canonicalRevision:state.revision,
  modelRequests:0,obtained:facts.obtained,unknown:facts.unknown,remaining:facts.remaining.length,
  accepted:facts.accepted.length,published:facts.published.length},null,2));
