import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { RuntimeHistoryView } from '../src/storage/runtime-history-view.ts';
import { SqlRuntimeHistoryStore } from '../src/storage/runtime-history.ts';
import { SqliteConnection } from '../src/storage/sqlite-connection.ts';
import { AppError } from '../src/shared/errors.ts';

export async function fixture(t: test.TestContext) {
  const sql = new SqlRuntimeHistoryStore({namespace:'handoff',connect:async()=>new SqliteConnection(':memory:')});
  t.after(()=>sql.close());
  const content = Buffer.from('# Fresh report\nAvailable before archive projection.');
  const sha256 = createHash('sha256').update(content).digest('hex');
  const artifact = {runId:'run',id:'report',path:'report.md',name:'report.md',mimeType:'text/markdown',role:'final',bytes:content.length,sha256,previewable:true,sourceTool:'computer_write_file',verification:{file:'verified',result:'accepted',delivery:'committed',targetIds:[],limitations:[]}};
  let current = true, status = 'completed', liveReads = 0, corrupt = false;
  const live = {
    processArtifacts:async(owner:string,id:string)=>owner==='owner'&&id==='run'&&current?[artifact]:[],
    readProcessArtifact:async(owner:string,id:string,key:string)=>{assert.equal(owner,'owner');assert.equal(id,'run');assert.equal(key,'report');assert.ok(current);liveReads++;return {artifact,content};},
  };
  const state={records:{find:async(_table:string,filter:any)=>current&&filter.id==='run'&&filter.owner_user_id==='owner'?[{id:'run',status}]:[]}};
  const view=new RuntimeHistoryView(state as any,sql,live as any,{put:async()=>{},get:async()=>corrupt?Buffer.from('corrupt'):content});
  const write=async(kind:string,objectId:string,payload:object)=>sql.writeBatch('handoff',[{kind,objectId,payload,ownerId:'owner',conversationId:'chat',runId:'run',planId:'',version:1,updatedAt:1,deleted:false}]);
  const projectRun=()=>write('runs','run',{id:'run',conversation_id:'chat',status:'completed',input:'report',created_at:1});
  const archive=(patch:object={})=>write('artifacts','archive'+JSON.stringify(patch),{...artifact,storageKind:'archive',storageRef:`artifacts/${sha256}.bin`,...patch});
  return {sql,view,artifact,content,projectRun,archive,write,evict:()=>{current=false;},running:()=>{status='running';},reads:()=>liveReads,corrupt:()=>{corrupt=true;}};
}

test('stream artifact remains readable before terminal SQL projection and before archive projection',async t=>{
  const f=await fixture(t);
  for(const phase of ['before-run-projection','before-archive-projection']){
    if(phase==='before-archive-projection')await f.projectRun();
    assert.deepEqual(await f.view.processArtifacts('owner','run'),[f.artifact],phase);
    assert.deepEqual((await f.view.readProcessArtifact('owner','run','report')).content,f.content,phase);
    const preview=await f.view.previewProcessArtifact('owner','run','report');assert.equal(preview.kind,'text');
    if(preview.kind==='text')assert.match(preview.text,/Fresh report/);
  }
  await f.archive();const reads=f.reads();
  assert.equal((await f.view.processArtifacts('owner','run')).length,1);
  assert.deepEqual((await f.view.readProcessArtifact('owner','run','report')).content,f.content);
  assert.equal(f.reads(),reads,'archive is authoritative as soon as projected');
  f.evict();assert.deepEqual((await f.view.readProcessArtifact('owner','run','report')).content,f.content);
});

test('partial archive projection keeps remaining stream identities usable',async t=>{
  const f=await fixture(t);await f.projectRun();await f.archive({id:'other',path:'other.md'});
  assert.deepEqual((await f.view.processArtifacts('owner','run')).map(a=>a.id),['other','report']);
  assert.deepEqual((await f.view.readProcessArtifact('owner','run','report')).content,f.content);
});

test('archive corruption, version ambiguity and descriptor conflicts never use live content',async t=>{
  for(const failure of ['corruption','ambiguous','descriptor-conflict']){
    const f=await fixture(t);await f.projectRun();await f.archive();
    if(failure==='corruption')f.corrupt();
    if(failure==='ambiguous')await f.archive({sha256:'b'.repeat(64)});
    if(failure==='descriptor-conflict')await f.archive({bytes:999});
    await assert.rejects(f.view.readProcessArtifact('owner','run','report'),failure==='corruption'?/checksum mismatch/:/multiple versions|conflicts/);
    assert.equal(f.reads(),0,failure);
    if(failure==='descriptor-conflict')assert.deepEqual(await f.view.processArtifacts('owner','run'),[]);
  }
});

test('pending artifacts require an owner-scoped Run and exact artifact identity',async t=>{
  const f=await fixture(t);await f.projectRun();
  await assert.rejects(f.view.readProcessArtifact('intruder','run','report'));
  await assert.rejects(f.view.processArtifacts('intruder','run'));
  await assert.rejects(f.view.readProcessArtifact('owner','run','../secret'),(e:unknown)=>e instanceof AppError&&e.status===404);
  assert.equal(f.reads(),0);f.evict();
  await assert.rejects(f.view.readProcessArtifact('owner','run','report'),(e:unknown)=>e instanceof AppError&&e.status===404);
});

test('completed history row without artifact descriptors must not return Artifact 404',async t=>{
  const f=await fixture(t);await f.projectRun();
  assert.deepEqual((await f.view.readProcessArtifact('owner','run','report')).content,f.content);
});
