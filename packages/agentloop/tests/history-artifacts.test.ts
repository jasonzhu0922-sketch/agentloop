import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteConnection } from '../src/storage/sqlite-connection.ts';
import { SqlRuntimeHistoryStore, historyUpdates, type RuntimeHistoryUpdate } from '../src/storage/runtime-history.ts';
import { RuntimeHistoryView } from '../src/storage/runtime-history-view.ts';
import { FileRuntimeArchiveStore } from '../src/storage/runtime-record-maintenance.ts';
import type { SqlConnection } from '../src/storage/connection.ts';

const namespace = 'history-artifacts';
const content = Buffer.from('archived bytes, no workspace');
const hash = createHash('sha256').update(content).digest('hex');
const archived = { runId:'run', id:'image', path:'chart.png', name:'chart.png', sha256:hash, bytes:content.length,
  role:'final', mimeType:'image/png', storageKind:'archive', storageRef:`artifacts/${hash}.bin`, previewable:true,
  verification:{file:'verified',result:'accepted',delivery:'committed',targetIds:[],limitations:[]} };
const receipt = { path:'chart.png', sha256:hash, bytes:content.length, storageRef:'chart.png', kind:'image' };
const update = (kind:string, id:string, payload:Record<string,any>, planId='', runId='run', ownerId='owner'): RuntimeHistoryUpdate =>
  ({kind,objectId:id,version:1,deleted:false,ownerId,conversationId:'chat',runId,planId,updatedAt:1,payload});
const base = [update('runs','run',{id:'run',conversation_id:'chat',status:'completed',input:'chart',created_at:1}),
  update('conversations','chat',{id:'chat',title:'chart',created_at:1}),update('plans','plan',{id:'plan',run_id:'run'},'plan')];
function store(reverse=false, filename=':memory:') {
  const db = new SqliteConnection(filename);
  // Reverse actual SELECT results to exercise query order, not just INSERT order.
  const connection: SqlConnection = {...db, dialect:db.dialect,exec:sql=>db.exec(sql),close:()=>db.close(),transaction:fn=>db.transaction(fn),
    prepare(sql) { const stmt=db.prepare(sql); return {...stmt,run:(...args)=>stmt.run(...args),get:(...args)=>stmt.get(...args),
      all:async(...args)=>{const rows=await stmt.all(...args);return reverse?rows.reverse():rows;}}; }};
  return new SqlRuntimeHistoryStore({namespace,connect:async()=>connection});
}
for (const reverse of [false,true]) test(`SQL/history view preserves archives with query order reversed=${reverse}`,async t=>{
  const root=await mkdtemp(join(tmpdir(),'history-artifacts-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const archive=new FileRuntimeArchiveStore(join(root,'archive'));await archive.put(archived.storageRef,content,hash);
  const filename=join(root,'history.sqlite');let sql=store(reverse,filename);
  t.after(()=>sql.close());
  const second={...archived,id:'second',path:'other/chart.png'};
  const previous={...archived,id:'previous',sha256:'b'.repeat(64),storageRef:'artifacts/previous.bin',role:'process',verification:{...archived.verification,delivery:'uncommitted'}};
  const rows=[...base,update('artifacts','archive',archived),update('artifacts','receipt',receipt,'plan','',''),
    update('artifacts','second',second),update('artifacts','previous',previous),
    update('artifacts','foreign',{...archived,id:'foreign'},'plan','','intruder'),
    update('plans','foreign-plan',{id:'foreign-plan',run_id:'run'},'foreign-plan','run','intruder'),
    update('artifacts','foreign-plan-artifact',{...archived,id:'foreign-plan-artifact'},'foreign-plan','','')];
  await sql.writeBatch(namespace,reverse?rows.reverse():rows);
  const before=await sql.getRun('owner','run');
  assert.equal(before!.artifacts!.length,3);assert.deepEqual(before!.artifacts!.find(a=>a.id==='image'),archived);
  assert.deepEqual(before!.artifactConflicts,[]);assert.deepEqual(before!.artifactReferences,[receipt]);
  assert.equal(await sql.getRun('intruder','run'),undefined);
  assert.deepEqual(await sql.getRun('owner','run'),before);
  await sql.writeBatch(namespace,[{...update('artifacts','receipt',receipt,'plan','',''),version:2,updatedAt:100}]);
  assert.deepEqual(await sql.getRun('owner','run'),before);
  await sql.close();sql=store(!reverse,filename);
  // No execution records, live service, or workspace files are available.
  const emptyState={records:{find:async()=>[]}} as any;
  const view=new RuntimeHistoryView(emptyState,sql,{} as any,archive);
  assert.deepEqual((await view.getRun('owner','run')).artifacts,before!.artifacts);
  assert.equal((await view.getConversation('owner','chat')).runs[0].artifacts!.length,3);
  assert.equal((await view.processArtifacts('owner','run')).filter(a=>a.role==='final').length,2);
  assert.deepEqual((await view.readProcessArtifact('owner','run','image')).content,content);
  assert.equal((await view.previewProcessArtifact('owner','run','image')).mimeType,'image/png');
  await assert.rejects(view.readProcessArtifact('intruder','run','image'));
  const broken=new RuntimeHistoryView(emptyState,sql,{} as any,{put:async()=>{},get:async()=>Buffer.from('corrupt')});
  await assert.rejects(broken.readProcessArtifact('owner','run','image'),/checksum mismatch/);
});

test('references cannot upgrade or mutate archives; archive contradictions are explicit and deterministic',async()=>{
  const variants=[['id','different'],['bytes',123],['role','process'],['storageRef','other.bin'],['sha256','c'.repeat(64)]] as const;
  for(const [field,value] of variants){
    const results=[];
    for(const reverse of [false,true]){
      const sql=store(reverse);try{
        await sql.writeBatch(namespace,[...base,update('artifacts','archive',archived),update('artifacts','conflicting',{...archived,[field]:value,...(field==='role'?{verification:{...archived.verification,delivery:'uncommitted'}}:{})})]);
        const run=(await sql.getRun('owner','run'))!;
        if(field==='sha256'){
          assert.equal(run.artifacts!.length,2);assert.equal(run.artifactConflicts![0].code,'ambiguous_id');
          await assert.rejects(new RuntimeHistoryView({records:{find:async()=>[]}} as any,sql,{} as any).readProcessArtifact('owner','run','image'),/multiple versions/);
        }else{assert.equal(run.artifacts!.length,0);assert.equal(run.artifactConflicts![0].code,'archive_conflict');}
        results.push(run);
      }finally{await sql.close();}
    }
    assert.deepEqual(results[0],results[1]);
  }
  const sql=store();try{
    const process={...archived,role:'process',verification:{...archived.verification,delivery:'uncommitted'}};
    await sql.writeBatch(namespace,[...base,update('artifacts','archive',process),update('artifacts','receipt',{...receipt,id:'wrong',bytes:999,role:'final'},'plan','')]);
    const run=(await sql.getRun('owner','run'))!;
    assert.deepEqual(run.artifacts,[process]);assert.equal(run.artifactConflicts![0].code,'reference_conflict');
    assert.deepEqual(run.artifactConflicts![0].fields,['bytes','id','role']);
  }finally{await sql.close();}
});

test('new step history emits references with separate identities for hash versions',()=>{
  const row={plan_id:'plan',step_id:'s',evidence_json:JSON.stringify({deliveryCandidate:{artifacts:[receipt,{...receipt,sha256:'d'.repeat(64)}]}})};
  const updates=historyUpdates('plan_steps','step',undefined,row).filter(u=>u.kind==='artifact_references');
  assert.equal(updates.length,2);assert.notEqual(updates[0].objectId,updates[1].objectId);
});

test('invalid archive delivery state is diagnosed, and archive-looking step references never become deliveries',async()=>{
 const sql=store();try{
  await sql.writeBatch(namespace,[...base,update('artifacts','invalid',{...archived,verification:{...archived.verification,delivery:'uncommitted'}}),
    update('artifacts','step',{...archived,id:'step'},'plan','')]);
  const run=(await sql.getRun('owner','run'))!;
  assert.deepEqual(run.artifacts,[]);assert.equal(run.artifactConflicts![0].code,'invalid_archive');
  assert.equal(run.artifactReferences!.length,1);
 }finally{await sql.close();}
});


test('same SQL object ID in reference and archive kinds cannot select a winner by query concatenation',async()=>{
 for(const reverse of [false,true]){
  const sql=store(reverse);try{
   await sql.writeBatch(namespace,[...base,update('artifacts','shared-object',archived),
    update('artifact_references','shared-object',{...receipt,id:archived.id,sha256:'e'.repeat(64)},'plan','')]);
   const run=(await sql.getRun('owner','run'))!;
   assert.deepEqual(run.artifacts,[archived]);
   assert.equal(run.artifactReferences!.length,1);
   assert.equal(run.artifactConflicts![0].code,'reference_conflict');
   assert.deepEqual(run.artifactConflicts![0].fields,['sha256']);
  }finally{await sql.close();}
 }
});
