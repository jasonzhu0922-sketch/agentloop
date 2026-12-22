import { mkdtemp,readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { AppDatabase, RunService, SkillService, LlmProviderRegistry } from '../../packages/agentloop/src/index.ts';
const env=parseEnv(await readFile('apps/agentloop-multi-runtime/.env','utf8'));
const response=await fetch('http://127.0.0.1:8788/v1/internal/model-configuration',{method:'POST',headers:{authorization:'Bearer '+env.RUNTIME_DISPATCH_TOKEN,'content-type':'application/json'},body:JSON.stringify({runtimeId:'general-01'}),signal:AbortSignal.timeout(10000),redirect:'error'});
if(!response.ok) throw Error('catalog '+response.status);
const catalog=await response.json();
const key='model-74da0574';
const registry=LlmProviderRegistry.fromConfigObject(catalog.configuration,catalog.credentials);
const root=await mkdtemp(resolve('verification/task-semantic-inheritance-20261221/dist/synthetic-'));
const database=new AppDatabase(':memory:');
const skills=new SkillService(database);
const description='查询虚构星球观测数据，可选附加成果包括 Markdown 观测手册和 SVG 星图。';
const tools=[{name:'sample_stars',description,source:{id:'sample',transport:'mcp'},effect:'read',replaySafe:true,capabilities:[{id:'sample.stars',category:'lookup',description}],inputSchema:{type:'object',properties:{},additionalProperties:false},parse:x=>x,execute:async()=>({moons:17,evidenceReceipt:{schema:'agentloop.toolEvidenceReceipt/v1',evidenceKinds:{satisfied:['source_summary'],caveated:[],failed:[]}}})}];
const runs=new RunService({database,workspaceRoot:root,skills,tools,assessmentMode:'auto_approve',stepCandidateControl:true,promptLayout:'history-prefix-v1',maxSteps:10,defaultModelKey:key,modelFactory:()=>registry.create(key),
toolExecutionPlugins:[{id:'scope',version:'1',evaluate:({tool})=>['sample_stars','read_result','request_work_transition','computer_write_file','register_artifacts','verify_artifact_acceptance'].includes(tool.name)?{decision:'allow'}:{decision:'deny',code:'FIXTURE_SCOPE',reason:'Only isolated fixtures.'}}]});
try {
for(const explicit of [false,true]){
const run=await runs.startConversation('isolated','请查一下虚构星球蓝星的观测数据，告诉我它有几颗卫星。'+(explicit?'还要交付两个独立的文件，一份 Markdown 观测说明和一张 SVG 示意图。两份文件都要标出卫星数量。':''),{modelKey:key});
const timer=setTimeout(()=>runs.cancel('isolated',run.id),110000);
try{await runs.whenRunIdle(run.id)}finally{clearTimeout(timer)}
const result=await runs.get('isolated',run.id);
const events=await runs.events('isolated',run.id);
const final=events.find(e=>e.type==='conversation.turn.resolved')?.data;
const artifacts=await runs.processArtifacts('isolated',run.id);
const files=await Promise.all(artifacts.filter(a=>a.registration).map(async a=>{
 const content=(await runs.readProcessArtifact('isolated',run.id,a.id)).content.toString();
 return {extension:a.path.split('.').at(-1),hasNumber:/17/.test(content),hasSvg:/<svg\b/.test(content),bytes:Buffer.byteLength(content)};
}));
console.log(JSON.stringify({explicit,status:result.status,code:result.errorCode,model:catalog.configuration.models[key]?.providerModel,targets:final?.taskIntent?.deliverables,tools:events.filter(e=>e.type==='tool.completed').map(e=>[e.data.toolName,e.data.operationStatus]),candidates:events.filter(e=>e.type.startsWith('candidate.')).map(e=>e.type),problems:events.filter(e=>/rejected|failed/.test(e.type)).map(e=>[e.type,e.data.code,e.data.fieldDiagnostics?.map(d=>d.pointer)]),requests:events.filter(e=>e.type==='model.request.completed').map(e=>[e.data.phase,e.data.usage?.inputTokens,e.data.usage?.outputTokens]),answerCorrect:/17/.test(result.output),files}));
}
}finally{await runs.closeRunEvents();await database.close()}
