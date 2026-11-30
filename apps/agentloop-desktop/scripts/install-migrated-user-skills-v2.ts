/** Trusted local maintenance: claims the real device lock and uses the normal host import/lifecycle APIs. */
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, dirname, basename, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { DesktopAccountManagers as SourceAccountManagers } from '../src/accounts/account-managers.ts';
import { claimInstance as sourceClaimInstance } from '../src/platform/instance-lock.ts';
import { developmentToolEnvironment } from '../src/platform/development-tools.ts';
import { builtinConnectorModules } from '../src/connectors/builtin-connector-modules.ts';
const [channel]=process.argv.slice(2);assert.ok(['development','production'].includes(channel),'explicit_channel_required');
const output=resolve('outputs/desktop-manifest-v2-20261127');const plan=JSON.parse(await readFile(join(output,'staged-user-skills.json'),'utf8')).filter((item:any)=>item.channel===channel);assert.ok(plan.length);
const account=plan[0].accountDirectory,owner=basename(account),root=dirname(dirname(account));
const resources='/Applications/玄武.app/Contents/Resources';
const DesktopAccountManagers=channel==='production'?(await import(resources+'/dist/accounts/account-managers.js')).DesktopAccountManagers:SourceAccountManagers;
const claimInstance=channel==='production'?(await import(resources+'/dist/platform/instance-lock.js')).claimInstance:sourceClaimInstance;
if(channel==='production'){
 const path='/Applications/玄武.app/Contents/Resources/node_modules/@zhujun/agentloop/dist/skills/skill-execution-manifest.js';
 assert.ok((await readFile(path,'utf8')).includes('agentloop.skillExecutors/v2'),'installed_desktop_v2_kernel_required');
}
const packagedConfig=channel==='production'?JSON.parse(await readFile(resources+'/desktop-config.json','utf8')):undefined;
const environment=channel==='production'?await(await import(resources+'/packaged-tools.mjs')).packagedToolEnvironment(resources,packagedConfig):await developmentToolEnvironment();
const connectors=channel==='production'?[
 ['@zhujun/connector-feishu','feishuConnector'],['@zhujun/connector-126-mail','createConfigured126MailConnector'],['@zhujun/connector-wps','createConfiguredWpsConnector'],
].map(([name,exportName])=>({modulePath:createRequire(resources+'/package.json').resolve(name),exportName})):builtinConnectorModules();
const claimed=await claimInstance(root,channel==='development'?'development':'packaged');
if(claimed.existing)throw Error('desktop_must_be_stopped_for_maintenance');
const managers=new DesktopAccountManagers({dataDirectory:root,defaultRuntimeId:'desktop-default',identity:{installationId:async()=>claimed.lock.installationId},connectorModules:connectors,computerCommandEnvironment:environment,
 ...(packagedConfig?{bundledSkillDirectories:[resources+'/node_modules/@zhujun/agentloop-skills/skills'],runtimeTurnDefaults:packagedConfig.turnDefaults}:{})});
const report:any={channel,startedAt:new Date().toISOString(),packages:[]};
async function files(root:string,prefix=''):Promise<any[]>{const out=[];for(const entry of await readdir(join(root,prefix),{withFileTypes:true})){const path=join(prefix,entry.name);if(entry.isDirectory())out.push(...await files(root,path));else if(entry.isFile())out.push({path:path.replaceAll('\\','/'),content:await readFile(join(root,path))});else throw Error('unsupported_entry');}return out;}
try{
 await managers.ready();const manager=await managers.forOwner(owner);await manager.assertIdle();
 const before=await manager.runtimes(),beforeSettings=new Map<string,any>();report.before=before;
 for(const runtime of before){beforeSettings.set(runtime.id,await manager.configuration(runtime.id));await manager.stopRuntime(runtime.id);}
 for(const item of plan){const imported=(await manager.importSkills({files:await files(resolve(item.target))}))[0]!;const metadata=await manager.skillMetadata(imported.packageId);assert.equal(metadata.packageHash,item.newHash);report.packages.push({name:item.name,packageId:imported.packageId,newHash:item.newHash,status:'installed'});}
 for(const runtime of before){const after=await manager.configuration(runtime.id),previous=beforeSettings.get(runtime.id);assert.deepEqual(after.skills.map((s:any)=>s.packageId),previous.skills.map((s:any)=>s.packageId),'runtime_skill_selection_must_be_preserved');assert.deepEqual(after.mcpServerIds,previous.mcpServerIds);if(runtime.status!=='stopped')await manager.startRuntime(runtime.id);}
 report.after=await manager.runtimes();report.status='passed';
}finally{report.finishedAt=new Date().toISOString();await writeFile(join(output,`user-skill-install-${channel}.json`),JSON.stringify(report,null,2)+'\n');await managers.close();await claimed.lock.release();}
console.log(JSON.stringify({channel,status:report.status,packages:report.packages.length}));
