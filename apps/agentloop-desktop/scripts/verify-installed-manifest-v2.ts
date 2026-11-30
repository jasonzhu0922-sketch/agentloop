/** Actual installed Desktop host + current user credentials; synthetic local data only. */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
const resources='/Applications/玄武.app/Contents/Resources';
const {DesktopAccountManagers}=await import(resources+'/dist/accounts/account-managers.js');
const {claimInstance}=await import(resources+'/dist/platform/instance-lock.js');
const {packagedToolEnvironment}=await import(resources+'/packaged-tools.mjs');
const config=JSON.parse(await readFile(resources+'/desktop-config.json','utf8'));assert.equal(config.update.sequence,24);
const output=resolve('outputs/desktop-manifest-v2-20261127');
const plan=JSON.parse(await readFile(join(output,'staged-user-skills.json'),'utf8')).find((item:any)=>item.channel==='production');
const root=resolve(plan.accountDirectory,'../..'),owner=basename(plan.accountDirectory),claimed=await claimInstance(root,'packaged');
if(claimed.existing)throw Error('desktop_must_be_closed_for_host_verification');
const env=await packagedToolEnvironment(resources,config);
const managerHost=new DesktopAccountManagers({dataDirectory:root,defaultRuntimeId:'desktop-default',identity:{installationId:async()=>claimed.lock.installationId},computerCommandEnvironment:env,bundledSkillDirectories:[resources+'/node_modules/@zhujun/agentloop-skills/skills'],
 connectorModules:[['@zhujun/connector-feishu','feishuConnector'],['@zhujun/connector-126-mail','createConfigured126MailConnector'],['@zhujun/connector-wps','createConfiguredWpsConnector']].map(([name,exportName])=>({modulePath:createRequire(resources+'/package.json').resolve(name),exportName}))});
const name='kernel-v2-upgrade-check';
const declaration={schema:'agentloop.skillDeclaration/v1',identity:{name,description:'本地自造记录的内核升级验收'},activation:{semanticTags:['acceptance-record'],intentExamples:['验证内核升级']},workflow:{roles:['support'],artifactKinds:['none'],sourceKinds:['dataset'],qaKinds:[],requiredSkills:[]},requirements:{commands:['python3']},execution:{manifest:'agentloop.executors.json'}};
const manifest={schema:'agentloop.skillExecutors/v2',executors:[{id:'records',description:'Summarize synthetic local acceptance records',command:'python3',script:'scripts/run.py',actions:[{id:'summarize',description:'Return rows and multiplied total for synthetic records',effect:'write',replayPolicy:'never',inputs:[{name:'request',description:'Computation request',required:true,serialization:'json',schema:{type:'object',additionalProperties:false,required:['multiplier'],properties:{multiplier:{type:'integer',minimum:1,maximum:10}}}}],args:['{{request}}'],result:'JSON with rows, total and request'}]}]};
const files:Record<string,string>={'SKILL.md':`---\nname: ${name}\ndescription: 本地自造记录的内核升级验收\n---\n加载后使用原生 summarize 动作，request.multiplier=2，直接回复 rows 和 total。使用已有成功结果，不要重复执行。\n`,'agentloop.skill.json':JSON.stringify(declaration),'agentloop.executors.json':JSON.stringify(manifest),'data.csv':'amount\n311\n427\n659\n','scripts/run.py':`import csv,json,sys\nfrom pathlib import Path\nrows=list(csv.DictReader((Path(__file__).parent.parent/'data.csv').open()))\nrequest=json.loads(sys.argv[1])\nprint(json.dumps({'rows':len(rows),'total':sum(int(row['amount']) for row in rows)*request['multiplier'],'request':request}))\n`};
const report:any={scope:'actual /Applications installed Desktop modules, current user saved model and packaged Python; synthetic local records, no business query',startedAt:new Date().toISOString(),sequence:config.update.sequence};
try{
 await managerHost.ready();const manager=await managerHost.forOwner(owner);await manager.assertIdle();
 const imported=(await manager.importSkills({files:Object.entries(files).map(([path,content])=>({path:`${name}/${path}`,content:Buffer.from(content)}))}))[0];
 const previous=JSON.parse(await readFile(join(output,'installed-v2-verification.json'),'utf8').catch(()=>'{}'));
 const runtime=(await manager.runtimes()).find((item:any)=>item.id===previous.runtimeId)
   ?? await manager.createRuntime('内核 v2 升级验证',{skillPackageIds:[imported.packageId],mcpServerIds:[]});
 const settings=await manager.modelConfiguration();const models=settings.configuration.providers.flatMap((p:any)=>p.models.map((m:any)=>m.key));const key=process.env.AGENTLOOP_ACCEPTANCE_MODEL??(models.includes('model-1')?'model-1':models[0]);assert.ok(models.includes(key));
 // Match DesktopApi's trusted host admission; manifests themselves grant no commands.
 const control=manager.runtime(runtime.id);const started=await control.startRun({ownerUserId:owner},{requestId:randomUUID(),input:`请使用 ${name} 的原生 summarize 动作，传入 request.multiplier=2，实际执行本地验收数据统计，直接回复记录行数和倍乘后的总额。`,modelKey:`local:${key}`,allowDangerousTools:true});
 report.runtimeId=runtime.id;report.runId=started.id;report.modelKey=key;console.log(JSON.stringify({runtimeId:runtime.id,runId:started.id,modelKey:key}));
 let run=started;const deadline=Date.now()+15*60_000;
 while(!['completed','failed','cancelled','waiting_user'].includes(run.status)&&Date.now()<deadline){await new Promise(done=>setTimeout(done,1000));run=await control.getRun({ownerUserId:owner},started.id);}
 const events=await control.events({ownerUserId:owner},started.id);await writeFile(join(output,'installed-v2-verification-events.json'),JSON.stringify(events,null,2)+'\n');
 report.run=run;report.actionCount=events.filter((e:any)=>e.type==='tool.completed'&&e.data.invokedToolName?.startsWith('skill_')&&!e.data.isError).length;
 assert.equal(run.status,'completed',run.errorCode);assert.ok(run.output.replaceAll(',','').includes('2794'));assert.equal(report.actionCount,1);
 const action=events.find((e:any)=>e.type==='tool.planned'&&e.data.invokedToolName?.startsWith('skill_'));assert.deepEqual(action.data.invocationArguments.request,{multiplier:2});
 report.status='passed';
}finally{report.finishedAt=new Date().toISOString();await writeFile(join(output,'installed-v2-verification.json'),JSON.stringify(report,null,2)+'\n');await managerHost.close();await claimed.lock.release();}
console.log(JSON.stringify({status:report.status,runId:report.runId,actionCount:report.actionCount,output:report.run.output}));
