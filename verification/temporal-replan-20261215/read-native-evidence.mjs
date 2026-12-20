import {DatabaseSync} from 'node:sqlite';
const db=new DatabaseSync(process.argv[2],{readOnly:true});
const events=db.prepare("SELECT seq,type,payload_json FROM run_events WHERE type IN ('model.request.completed','conversation.turn.resolution_rejected') ORDER BY seq").all().map(r=>{const d=JSON.parse(r.payload_json);return {seq:r.seq,type:r.type,data:r.type==='model.request.completed'?{usage:d.usage,request:d.request,cacheUsageReporting:d.cacheUsageReporting}:{fieldDiagnostics:d.fieldDiagnostics,feedback:d.feedback,privateResolverDraft:{temporalScope:d.privateResolverDraft?.temporalScope}}}});
const state=JSON.parse(db.prepare('SELECT state_json FROM canonical_run_states LIMIT 1').get().state_json);
console.log(JSON.stringify({events,executionProtocol:state.executionProtocol}));db.close();
