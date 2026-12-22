import fs from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const base=import.meta.dirname;
const root=(await fs.readFile(join(base,'candidate-path.txt'),'utf8')).trim();
const load=p=>import(join(root,'packages',p,'dist/index.js'));
const {RunService, AppDatabase, SkillService,OPEN_WORK_POLICY}=await load('agentloop');
const {createDefaultResolver}=await load('agentloop-resolver-default');
const {createDefaultPlanner}=await load('agentloop-planner-default');
for(const dir of process.argv.slice(2)){
 const folder=resolve(dir);
 const result=JSON.parse(await fs.readFile(join(folder,'result.json'),'utf8'));
 const db=new AppDatabase(join(folder,'runtime.sqlite'));
 const skills=new SkillService(db,{packageStoreRoot:join(folder,'skills'),skillDirectories:[]});
 const runs=new RunService({database:db,skills,workspaceRoot:join(folder,'workspace'),decisions:{
  resolver:createDefaultResolver(),planner:createDefaultPlanner(),workPolicy:OPEN_WORK_POLICY},
  modelFactory:()=>{throw Error('Reopen must not invoke a model')}});
 try{
  const reopened=await runs.get('verification',result.runId);
  assert.equal(reopened.status,result.status);
  assert.ok((reopened.output??'')===result.output);
  const pending=await runs.currentHumanLoop('verification',result.runId);
  assert.equal(!!pending,!!result.question);
  if(pending){
   assert.equal(pending.kind,result.question.kind);
   assert.ok(pending.prompt===result.question.prompt);
   assert.deepEqual(pending.responseSchema,result.question.responseSchema);
  }
  const events=await runs.events('verification',result.runId);
  const final=(await runs.processArtifacts('verification',result.runId)).filter(a=>a.role==='final');
  assert.equal(final.length,result.files.length);
  for(const a of final){
   assert.ok(a.registration);
   const {content}=await runs.readProcessArtifact('verification',result.runId,a.id);
   const sha=createHash('sha256').update(content).digest('hex');
   assert.equal(sha,result.files.find(f=>f.id===a.id)?.sha256);
  }
  const steps=events.filter(e=>e.type==='plan.step.started').map(e=>e.data);
  const decisions=events.filter(e=>e.type==='run.input.decided').map(e=>e.data.message);
  const summary={case:result.case,runId:result.runId,status:reopened.status,downloadCount:final.length,pending:!!pending,
    terminalCommits:events.filter(e=>e.type==='terminal.delivery_committed').length,steps:steps.length,
    distinctSteps:new Set(steps.map(s=>s.stepId)).size,distinctTargets:new Set(steps.map(s=>JSON.stringify(s.executionBinding.targetIds))).size,
    applied:decisions.filter(m=>m.status==='applied').length};
  console.log(JSON.stringify(summary));
 }finally{await runs.closeRunEvents();await db.close()}
}
