/** Import and bind migrated user packages using the actual Desktop host, without business execution. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { startDesktop } from '../src/application.ts';
import { fixtureAuth } from '../tests/fixtures/auth.ts';
const output=resolve(process.argv[2] ?? 'outputs/desktop-manifest-v2-20261127');
const records=JSON.parse(await readFile(join(output,'staged-user-skills.json'),'utf8'));
const unique=[...new Map(records.map((item:any)=>[item.newHash,item])).values()] as any[];
const root=await mkdtemp(join(tmpdir(),'desktop-migrated-skills-')),empty=join(root,'empty');await mkdir(empty);
const app=await startDesktop({mode:'development',dataDirectory:join(root,'device'),bundledSkillDirectories:[empty],cloudAuth:fixtureAuth(),openBrowser:false,port:0});
if(app.existing)throw Error('isolated_instance_required');
let cookie='',csrf='';
const api=async(path:string,body?:unknown)=>{const res=await fetch(app.origin+path,{method:body===undefined?'GET':'POST',headers:{...(cookie?{Cookie:cookie}:{}),...(body===undefined?{}:{Origin:app.origin,'Content-Type':'application/json','X-Desktop-CSRF':csrf})},...(body===undefined?{}:{body:JSON.stringify(body)})});const result=await res.json();assert.equal(res.status,200,`${path}: ${JSON.stringify(result)}`);if(path==='/api/auth/login'){cookie=res.headers.get('set-cookie')!.split(';')[0]!;csrf=result.csrfToken;}return result;};
async function files(root:string,prefix=''):Promise<any[]>{const result=[];for(const entry of await readdir(join(root,prefix),{withFileTypes:true})){const path=join(prefix,entry.name);if(entry.isDirectory())result.push(...await files(root,path));else if(entry.isFile())result.push({path:path.replaceAll('\\','/'),contentBase64:(await readFile(join(root,path))).toString('base64')});else throw Error('unsupported_package_entry');}return result;}
const report:any={scope:'isolated real Desktop import and Runtime binding; no business command, model call or database query',root,packages:[]};
try{
 await api('/api/auth/login',{email:'test@example.test',password:'synthetic-test-password'});
 const ids=[];
 for(const item of unique){const imported=(await api('/api/skills/import',{files:(await files(resolve(item.target))).map(file=>({...file,path:`${item.name}/${file.path}`}))})).skills[0];const metadata=await api(`/api/skills/${imported.packageId}/metadata`);assert.equal(metadata.packageHash,item.newHash);ids.push(imported.packageId);report.packages.push({name:item.name,newHash:item.newHash,packageId:imported.packageId,status:'imported',metadataGenerationMethod:imported.metadataGenerationMethod});}
 await api('/api/runtimes/desktop-default/stop',{});
 const settings=await api('/api/runtimes/desktop-default/configuration');
 await api('/api/runtimes/desktop-default/configuration',{revision:settings.revision,configuration:{iconKey:settings.configuration.iconKey,skillPackageIds:ids,mcpServerIds:[]}});
 const started=await api('/api/runtimes/desktop-default/start',{});report.started=started;
 assert.equal(started.runtime.status,'ready');
 assert.deepEqual(started.runtime.extensionSkillNames.slice().sort(),unique.map(item=>item.name).sort());
 const after=await api('/api/runtimes/desktop-default/configuration');assert.deepEqual(after.configuration.skills.map((item:any)=>item.packageId).sort(),ids.sort());
 report.status='passed';report.configuration=after;
}finally{await writeFile(join(output,'migrated-skills-desktop-acceptance.json'),JSON.stringify(report,null,2)+'\n');await app.close();}
console.log(JSON.stringify({status:report.status,packageCount:report.packages.length,report:join(output,'migrated-skills-desktop-acceptance.json')}));
