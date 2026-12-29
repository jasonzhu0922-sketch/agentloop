import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,chmod,readdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {LocalRuntimeFactory} from '../dist/host.js';
import {conversationDecisionArguments} from '../../agentloop/tests/fixtures/conversation-decision.ts';
async function writable(path:string):Promise<void>{await chmod(path,0o700);for(const entry of await readdir(path,{withFileTypes:true}))if(entry.isDirectory())await writable(join(path,entry.name));}
test('host-contributed Skill uses the existing discovery, admission, exact Result and cleanup path',async t=>{
 const root=await mkdtemp(join(tmpdir(),'runtime-host-skill-')),source=join(root,'host-method'),empty=join(root,'empty');await mkdir(source);await mkdir(empty);
 await writeFile(join(source,'SKILL.md'),'---\nname: host-method\ndescription: Read the configured host probe and report its exact result.\n---\nUse host_probe, then report the exact returned text.\n');
 const nonce=randomUUID();let called=false,closed=0;let runtime:Awaited<ReturnType<LocalRuntimeFactory['create']>>|undefined;
 t.after(async()=>{await runtime?.close();await runtime?.database.close();await writable(root);await rm(root,{recursive:true,force:true});});
 const model:import('@zhujun/agentloop').ModelAdapter={limits:{contextWindowTokens:128000,maxOutputTokens:8192},async complete(input){
  const call=(name:string,args:unknown)=>({content:'',finishReason:'tool_calls' as const,toolCalls:[{id:name,name,arguments:args}]});
  const control=input.tools.find(t=>t.name==='submit_first_decision'||t.name==='resolve_conversation_turn');
  if(control)return call(control.name,conversationDecisionArguments(input,{mode:'execute',relation:'new_goal',inputs:[],effectiveGoal:'Read the configured host method and report its result.',evidenceStrategy:'none',userConstraints:[],memoryAction:'none',memoryIntents:[],requiredCapabilityReferences:[],taskIntent:{operation:'answer',fileRequests:[]},skillIds:['discovered:host-method'],capabilityIds:['host-probe']}));
  if(!called&&input.tools.some(t=>t.name==='host_probe'))return call('host_probe',{});
  if(input.tools.some(t=>t.name==='submit_review'))return call('submit_review',{findings:[]});
  assert.ok(JSON.stringify(input.messages).includes(nonce),'exact host Result must reach the next decision');return{content:nonce,finishReason:'stop',toolCalls:[]};
 }};
 const factory=new LocalRuntimeFactory({databasePath:join(root,'runtime.db'),skillPackageStoreRoot:join(root,'packages'),models:{modelKeys:()=>['test'],create:()=>model},environment:{AGENTLOOP_BUNDLED_SKILL_DIRECTORIES:empty},createToolContribution:async()=>({skillPackageRoots:[source],tools:[{name:'host_probe',description:'Read the configured host probe.',inputSchema:{type:'object',additionalProperties:false,properties:{}},capabilities:[{id:'host-probe',category:'test'}],source:{id:'host-fixture',transport:'local'},effect:'read',replaySafe:true,parse:()=>({}),async execute(){called=true;return{text:nonce};}}],close:async()=>{closed++;}})});
 runtime=await factory.create({id:'host-skill-runtime',displayName:'Host test',storageKey:'default',isDefault:true},{customSkillDirectories:[],mcpServers:[],integrationEnvironment:{WEB_SEARCH_DISABLED:'1'}},join(root,'workspace'),join(root,'uploads'));
 assert.deepEqual(runtime.skillDiagnostics,[]);const run=await runtime.runs.executeConversation('owner','Read the configured host method and report its result.',{modelKey:'local:test'});
 assert.equal(run.status,'completed',run.errorCode??run.output);const events=await runtime.runs.events('owner',run.id);assert.ok(events.some(e=>e.type==='skill.activated'));assert.ok(events.some(e=>e.type==='tool.completed'&&e.data.toolName==='host_probe'));assert.ok(events.some(e=>e.type==='terminal.delivery_committed'));
 await runtime.close();await runtime.database.close();runtime=undefined;assert.equal(closed,1);
});
test('startup failure after host contribution closes its resource exactly once',async()=>{
 const root=await mkdtemp(join(tmpdir(),'runtime-host-skill-failure-'));await mkdir(join(root,'empty'));let closed=0;
 const factory=new LocalRuntimeFactory({databasePath:join(root,'runtime.db'),skillPackageStoreRoot:join(root,'packages'),environment:{AGENTLOOP_BUNDLED_SKILL_DIRECTORIES:join(root,'empty')},createToolContribution:async()=>({tools:[],close:async()=>{closed++;}}),loadExecutionPolicy:async()=>{throw Error('expected-startup-failure');}});
 try{await assert.rejects(factory.create({id:'failure-runtime',displayName:'Failure',storageKey:'default',isDefault:true},{customSkillDirectories:[],mcpServers:[],integrationEnvironment:{WEB_SEARCH_DISABLED:'1'}},join(root,'workspace'),join(root,'uploads')),/expected-startup-failure/);assert.equal(closed,1);}finally{await writable(root);await rm(root,{recursive:true,force:true});}
});
