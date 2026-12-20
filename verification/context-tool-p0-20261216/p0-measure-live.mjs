import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import { AppDatabase } from '../../packages/agentloop/src/storage/database.ts';
import { RunService } from '../../packages/agentloop/src/runtime/run-service.ts';
import { SkillService } from '../../packages/agentloop/src/skills/skill-service.ts';
import { LlmProviderRegistry } from '../../packages/agentloop/src/runtime/provider-registry.ts';
const option=key=>process.argv.includes(key)?process.argv[process.argv.indexOf(key)+1]:undefined;
const output=resolve(option('--output'));await mkdir(output,{recursive:true});
const config=JSON.parse(await readFile(resolve(option('--config')),'utf8'));
const env={...parseEnv(await readFile(resolve(option('--env')),'utf8')),...process.env};
const key='deepseek-v4-flash',selected=config.models[key];
config.providers[selected.providerKey]={...config.providers[selected.providerKey],timeoutMs:60000,maxAttempts:1};
const registry=LlmProviderRegistry.fromConfigObject(config,env),database=new AppDatabase(join(output,'runtime.sqlite'));
const owner='tool-contract-verification',conversationId='literal-search';
await mkdir(join(output,'conversations',conversationId),{recursive:true});
const line='invoice=0 active=false memo=null';
await writeFile(join(output,'conversations',conversationId,'reference.txt'),['header','before-2','before-1',line,'after-1','after-2','tail'].join('\n'));
let requests=0;const searchCalls=[];const requestComposition=[];
const digest=value=>createHash('sha256').update(value).digest('hex');
const sectionRows=sections=>(sections??[]).map(section=>({key:section.key,stability:section.stability,characters:section.content.length,sha256:digest(section.content)}));
const modelFactory=()=>{const adapter=registry.create(key);return new Proxy(adapter,{get(target,name){const value=Reflect.get(target,name,target);if(typeof value!=='function')return value;if(name!=='complete'&&name!=='streamComplete')return value.bind(target);return async(...args)=>{if(++requests>18)throw Error('Synthetic verification request budget exhausted');const invocation=args[0];requestComposition.push({phase:invocation.phase,systemCharacters:invocation.systemPrompt.length,systemSections:sectionRows(invocation.systemPromptSections?.sections),toolCharacters:JSON.stringify(invocation.tools).length,tools:invocation.tools.map(tool=>({name:tool.name,descriptionCharacters:tool.description.length,schemaCharacters:JSON.stringify(tool.inputSchema).length,schemaSha256:digest(JSON.stringify(tool.inputSchema))})),runtimeCharacters:invocation.runtimeContext?.content.length??0,runtimeSections:sectionRows(invocation.runtimeContext?.promptSections?.sections),messages:invocation.messages.map(message=>({role:message.role,characters:typeof message.content==='string'?message.content.length:JSON.stringify(message.content).length,hasToolCalls:Boolean(message.toolCalls?.length)}))});console.log(JSON.stringify({request:requests,phase:invocation.phase}));const response=await Reflect.apply(value,target,args);for(const call of response.toolCalls??[])if(call.name==='computer_search_text')searchCalls.push(Object.fromEntries(['path','query','contextBefore','contextAfter','maxMatches'].filter(k=>Object.hasOwn(call.arguments??{},k)).map(k=>[k,call.arguments[k]])));return response;};}});};
const runs=new RunService({database,skills:new SkillService(database),workspaceRoot:output,modelFactory,planningDraftProtocol:'v2',stepCandidateControl:true,assessmentMode:'model',assessmentProtocol:'result-context-v1',promptLayout:'history-prefix-v1',maxSteps:8});
const report={boundary:'Isolated synthetic workspace. Real resolver/planDraft-v2/execution/Assessment/publication; no deployment or production data.',variant:option('--variant')??'after',modelKey:key,startedAt:new Date().toISOString()};
try{
 await runs.ensureConversation(owner,conversationId,'Literal search');
 const goal='请用 computer_search_text 在工作区的 reference.txt 中查找字面文本 invoice=0，读取每个命中前后各2行。生成并交付唯一文件 matches.json，包含 matchedLine（完整命中行）、before（前2行字符串数组）、after（后2行字符串数组）。按实际读取内容填写，不添加其他文件或说明字段。';
 const started=await runs.startConversation(owner,goal,{conversationId,modelKey:key,allowDangerousTools:true});report.runId=started.id;const deadline=Date.now()+300000;
 for(;;){const run=await runs.get(owner,started.id),hil=await runs.currentHumanLoop(owner,started.id);if(run.status!=='running'||run.assessment||hil){report.status=run.status;report.hil=hil?{title:hil.title,prompt:hil.prompt}:undefined;break;}if(Date.now()>deadline){report.timedOut=true;await runs.cancel(owner,started.id);break;}await new Promise(resolve=>setTimeout(resolve,250));}
 await runs.whenRunIdle(started.id);
 const events=await runs.events(owner,started.id);
 report.rejections=events.filter(e=>/resolution_rejected|planning.contract_failed|candidate.control_rejected|assessment.validation.rejected/.test(e.type)).map(e=>({type:e.type,feedback:e.data.feedback??e.data.validationError??e.data.reason}));
 report.toolSurfaceShadows=events.filter(e=>e.type==='step_execution.policy_applied'&&e.data.modelToolSurfaceShadow).map(e=>({step:e.data.currentDecision?.stepId,nextAction:e.data.currentDecision?.nextAction,...e.data.modelToolSurfaceShadow}));
 report.failures=events.filter(e=>e.type==='run.failed'||e.type==='model.request.failed').map(e=>({type:e.type,code:e.data.code,message:e.data.message}));
 report.assessments=events.filter(e=>e.type==='skill.compliance.assessed').map(e=>({approved:e.data.approved,digest:e.data.publicationIdentityDigest}));
 report.usage=events.filter(e=>e.type==='model.request.completed').map(e=>({phase:e.data.phase,usage:e.data.usage}));report.artifacts=[];
 for(const a of await runs.processArtifacts(owner,started.id)){const row={path:a.path,registered:a.registration?.status==='registered'};if(a.path.endsWith('matches.json')){const {content}=await runs.readProcessArtifact(owner,started.id,a.id);await writeFile(join(output,'delivered-matches.json'),content);try{const parsed=JSON.parse(content.toString('utf8'));row.jsonShape=Array.isArray(parsed)?'array':'object';const items=Array.isArray(parsed)?parsed:[parsed],v=items[0];row.matches=items.length===1&&Object.keys(v).sort().join(',')==='after,before,matchedLine'&&v.matchedLine===line&&JSON.stringify(v.before)===JSON.stringify(['before-2','before-1'])&&JSON.stringify(v.after)===JSON.stringify(['after-1','after-2']);}catch{row.matches=false;}}report.artifacts.push(row);}
 report.passed=report.status==='completed'&&!report.hil&&searchCalls.length>0&&searchCalls[0].contextBefore===2&&searchCalls[0].contextAfter===2&&report.artifacts.length===1&&report.artifacts[0].registered&&report.artifacts[0].matches&&report.assessments.some(a=>a.approved&&a.digest);
 report.firstDecisionPassed=report.passed&&report.rejections.length===0;
}catch(error){report.error={code:error.code??error.name,message:String(error.message).slice(0,400)};report.passed=false;}
finally{report.requests=requests;report.searchCalls=searchCalls;report.requestComposition=requestComposition;report.finishedAt=new Date().toISOString();await runs.closeRunEvents();await database.close();await writeFile(join(output,'summary.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({passed:report.passed,status:report.status,requests,searchCalls,rejections:report.rejections?.length,error:report.error,hil:report.hil}));}
