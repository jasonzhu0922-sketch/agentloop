/** Definition inventory and SDK encoding probes only. No tools/network executed. */
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {ComputerExecutor} from '../../packages/agentloop/src/computer/computer-executor.ts';
import {createCoreTools} from '../../packages/agentloop/src/tools/compose.ts';
import {createArtifactRegistrationTool} from '../../packages/agentloop/src/tools/artifact-registration-tool.ts';
import {createSkillLoader} from '../../packages/agentloop/src/tools/skill-loader.ts';
import {createVisibleDirectoryTools} from '../../packages/agentloop/src/tools/visible-directory-tools.ts';
import {createSourceTools} from '../../packages/agentloop/src/tools/source-tools.ts';
import {createWebTools} from '../../packages/agentloop/src/tools/web-tools.ts';
import {ToolRegistry} from '../../packages/agentloop/src/tools/tool-registry.ts';
import {RuntimeResultRepository} from '../../packages/agentloop/src/runtime/runtime-result-repository.ts';
import {decisionContextToolDefinitions,decisionContextSchema} from '../../packages/agentloop/src/runtime/decision-context-transport.ts';
import {boundedAuthoringContext} from '../../packages/agentloop/src/runtime/tool-content-budget.ts';
import {OpenAICompatibleModel,ResponsesModel} from '../../packages/agentloop/src/runtime/models.ts';
import {PLAN_DRAFT_TOOL,PLAN_DRAFT_V2_TOOL} from '../../packages/agentloop/src/planning/plan-draft.ts';
const root=new URL('.',import.meta.url);await mkdir(root,{recursive:true});
const J=JSON.stringify,size=x=>J(x).length,hash=x=>createHash('sha256').update(typeof x==='string'?x:J(x)).digest('hex');
const save=(n,v)=>writeFile(new URL(n,root),J(v)+'\n',{mode:0o600});
const database={records:{async find(){throw Error('Inventory must never query persistence');}}};
const results=new RuntimeResultRepository(database);
const executor=new ComputerExecutor(process.cwd());
const groups={core:createCoreTools({executor,results,executionInsights:true}),
  registration:[createArtifactRegistrationTool({},async()=>{throw Error('No execution');})],
  skill:[createSkillLoader([])],visible:createVisibleDirectoryTools(),source:createSourceTools({}),web:createWebTools()};
const tools=Object.values(groups).flat();assert.equal(new Set(tools.map(t=>t.name)).size,tools.length);
const grant={actorUserId:'audit',runId:'audit',depth:0,workspaceRoot:process.cwd(),visibleDirectories:[],uploadedSources:[],
  skillExecutionRoots:[],resolvedOperationBindings:[],allowedToolNames:new Set(tools.map(t=>t.name)),allowedSkillIds:new Set()};
const registry=new ToolRegistry(tools);
const budget={maxOutputTokens:4096,maxContentCharacters:16384,maxArgumentsTokens:4096};
const budget2={maxOutputTokens:4096,maxContentCharacters:8192,maxArgumentsTokens:2048};
const base=registry.materialize(grant),bounded=registry.materialize(grant,{contentBudget:budget}),bounded2=registry.materialize(grant,{contentBudget:budget2});
const row=(tool,index)=>({name:tool.name,group:Object.entries(groups).find(([,ts])=>ts.some(t=>t.name===tool.name))[0],
  definitionCharacters:size(tool),descriptionCharacters:tool.description.length,schemaCharacters:size(tool.inputSchema),
  nativeWithProgressCharacters:size(decisionContextToolDefinitions([tool],true).definitions[0]),
  boundedDescriptionExtraCharacters:bounded.definitions[index].description.length-tool.description.length});
const rows=base.definitions.map(row).sort((a,b)=>b.definitionCharacters-a.definitionCharacters);
const transportFirst=decisionContextToolDefinitions(bounded.definitions,false),transportLater=decisionContextToolDefinitions(bounded.definitions,true);
const budgetChanged=bounded.definitions.filter((t,i)=>J(t)!==J(bounded2.definitions[i])).map(t=>t.name);
const ds=new Map();function walk(x,path='#'){
  if(!x||typeof x!=='object')return;
  if(!Array.isArray(x)&&size(x)>=300){const key=J(x),paths=ds.get(key)??[];paths.push(path);ds.set(key,paths);}
  for(const[k,v]of Object.entries(x))walk(v,path+'/'+k);
}
walk(base.definitions);
const repeated=[...ds].filter(([,p])=>p.length>1).map(([s,paths])=>({characters:s.length,count:paths.length,paths})).sort((a,b)=>b.characters*(b.count-1)-a.characters*(a.count-1));
const originalSchema=base.definitions.find(t=>t.name==='computer_read_file').inputSchema;
const duplicatedQuery=originalSchema.properties.select.oneOf.find(s=>s.properties.kind.const==='json').properties;
const refCandidate=structuredClone(originalSchema),queryProperties=refCandidate.properties.select.oneOf.find(s=>s.properties.kind.const==='json').properties;
const alreadyRef=queryProperties.queries.items?.$ref==='#/$defs/jsonReadQuery'
  &&queryProperties.resume.items?.$ref==='#/$defs/jsonReadQuery';
if(!alreadyRef){
  assert.deepEqual(queryProperties.queries.items,queryProperties.resume.items);
  refCandidate.$defs={...refCandidate.$defs,jsonReadQuery:queryProperties.queries.items};
  queryProperties.queries.items={$ref:'#/$defs/jsonReadQuery'};queryProperties.resume.items={$ref:'#/$defs/jsonReadQuery'};
}

// Candidate descriptions deliberately unverified for selection/execution quality.
// Keep exact tool names, schemas, required fields and execution/parser unchanged.
const descriptions={
  computer_search_text:'Search literal text recursively in workspace or authorized @skills roots; paths are relative. Use for unknown plain-text locations; use computer_read_file JSON selectors for structured files and read_result for committed evidence. contextBefore/contextAfter count lines (0–20), never characters or tokens; maxMatches is 1–200. Character windows belong to file/Result readers.',
  computer_write_file:'Write UTF-8 workspace files; requires dangerous-tool consent. Relative path only. mode=create (default), overwrite, or append; append requires an existing file and adds no separator or newline. Preserve exact content boundaries. For long content use create once then consecutive append chunks after successful receipts; chunks form ONE final file and may have incomplete syntax. Append only at EOF; use computer_patch_file with the current revisionId for insertion or repair. Keep content within schema bounds and model output capacity, allowing JSON escaping. Do not replay committed chunks or uncertain effects. deliveryTargetId selects an existing admitted final target; omit for support files. Returned revisionId is the baseRevisionId for patches; sha256 is evidence, not that handle. Use returned inspection before rereading. Direct HTML/CSS/JS authoring is supported. File mutation/registration does not establish semantic completion; retain task/Skill checks.',
};
const candidate=transportLater.definitions.map(t=>descriptions[t.name]?{...t,description:descriptions[t.name]}:t);
for(let i=0;i<candidate.length;i++){assert.deepEqual(candidate[i].inputSchema,transportLater.definitions[i].inputSchema);assert.equal(candidate[i].name,transportLater.definitions[i].name);}
const wires=[];const originalFetch=globalThis.fetch;
globalThis.fetch=async(_url,init)=>{
  const body=JSON.parse(String(init.body));wires.push(body);
  return new Response(J(body.input?{id:'audit-res',object:'response',status:'completed',output:[{id:'msg',type:'message',role:'assistant',content:[{type:'output_text',text:'audit',annotations:[]}]}],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}:
    {id:'audit-chat',object:'chat.completion',model:'audit',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'audit'}}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}),{headers:{'content-type':'application/json'}});
};
const encoded=[];
try{
  for(const Model of [OpenAICompatibleModel,ResponsesModel]){
    const model=new Model({baseUrl:'https://no-network.invalid/v1',apiKey:'mock-only',model:'audit-model',contextWindowTokens:128000,maxOutputTokens:4096,maxAttempts:1});
    for(const [label,definitions]of [['current',transportLater.definitions],['short-description-candidate',candidate],['local-ref-candidate',transportLater.definitions.map(t=>t.name==='computer_read_file'?{...t,inputSchema:{...refCandidate,required:t.inputSchema.required,properties:{...refCandidate.properties,_agentloopContext:t.inputSchema.properties._agentloopContext}}}:t)]]){
      await model.complete({runId:'definition-audit',phase:'execution',systemPrompt:'Inventory encoding only.',messages:[{role:'user',content:'Audit'}],tools:definitions,promptLayout:'legacy'});
      const w=wires.at(-1);await save(`wire-${Model.name}-${label}.json`,w);
      const ts=w.tools;encoded.push({protocol:Model.name,label,tools:ts.length,toolCharacters:size(ts),toolHash:hash(ts),
        descriptionCharacters:ts.reduce((n,t)=>n+(t.function??t).description.length,0),
        inputSchemaHash:hash(ts.map(t=>(t.function??t).parameters))});
      assert.deepEqual(ts.map(t=>(t.function??t).name),definitions.map(t=>t.name));
      assert.deepEqual(ts.map(t=>(t.function??t).parameters),definitions.map(t=>t.inputSchema));
    }
  }
}finally{globalThis.fetch=originalFetch;}
const savedPath='../../packages/agentloop/verification/unified-context-full-run-flash-20261210-final/0-initial/requests.jsonl';
const saved=(await readFile(new URL(savedPath,root),'utf8')).trim().split('\n').map(JSON.parse).map(r=>r.invocation);
const historical=saved.map(i=>({phase:i.phase,tools:i.tools.length,toolCharacters:size(i.tools),
  toolDescriptions:i.tools.reduce((n,t)=>n+t.description.length,0),top:i.tools.map(t=>({name:t.name,characters:size(t),descriptionCharacters:t.description.length,schemaCharacters:size(t.inputSchema)})).sort((a,b)=>b.characters-a.characters).slice(0,5)}));
const phaseDuplicates=saved.filter(i=>i.phase!=='execution').flatMap(i=>i.tools.map(t=>{
  const map=new Map();const visit=(v,p='#')=>{if(!v||typeof v!=='object')return;
    if(!Array.isArray(v)&&size(v)>=400){const s=J(v),paths=map.get(s)??[];paths.push(p);map.set(s,paths);}
    for(const[k,x]of Object.entries(v))visit(x,p+'/'+k);};visit(t.inputSchema);
  return {phase:i.phase,name:t.name,schemaCharacters:size(t.inputSchema),
    repeatedSubtrees:[...map].filter(([,p])=>p.length>1).map(([s,paths])=>({characters:s.length,count:paths.length,paths})).sort((a,b)=>b.characters*(b.count-1)-a.characters*(a.count-1)).slice(0,5)};
}));
const report={schema:'agentloop.kernelToolDefinitionAudit/v1',mode:'read-only factory inventory and mocked SDK encoding; zero real provider calls/tool executions',
  source:'current dirty working tree, not a packaged installation',totalTools:tools.length,rows,
  totals:{baseDefinitions:size(base.definitions),boundedDefinitions:size(bounded.definitions),withProgressFirst:size(transportFirst.definitions),withProgressLater:size(transportLater.definitions),
    sharedProgressProtocolCharacters:transportLater.protocol.length,sharedProgressSchemaCharacters:size(decisionContextSchema(true)),
    inlineBudgetAuthoringContextCharacters:boundedAuthoringContext(bounded.boundedContentTools,budget,{shrinkCount:0,consecutiveTruncations:0},[])?.length},
  dynamic:{budgetChangedToolNames:budgetChanged,observationsAddSchemaCharacters:size(transportLater.definitions)-size(transportFirst.definitions),
    note:'Progress updates become available only with observations. Do not weaken admission just for stability.'},
  repeatedSchemaSubtrees:repeated.slice(0,16),fileReadLocalRefs:{originalSchemaCharacters:size(originalSchema),candidateSchemaCharacters:size(refCandidate),
    queryItemsCharacters:size(duplicatedQuery.queries.items),alreadyImplemented:alreadyRef,
    limits:'Mock wire retention does not prove supplier acceptance or equivalent provider strict validation.'},
  candidates:{shortenedDescriptions:Object.keys(descriptions),wire:encoded,limits:'No quality, compatibility or cache gain claimed. All parser/schema names retained; descriptive semantics still require model and consumer validation.'},
  savedHistoricalInvocations:historical,savedPhaseSchemaDuplicates:phaseDuplicates,
  currentPlanDraftSchemas:[PLAN_DRAFT_TOOL,PLAN_DRAFT_V2_TOOL].map(t=>({name:t.name,schema:t.inputSchema.properties.schema,
    definitionCharacters:size(t),schemaCharacters:size(t.inputSchema),strict:t.strict})),
  internalFieldsSent:false,internalFieldsExcluded:['effect','executionMode','replaySafe','observation','preflight','execute','parse','source','requiresSkillActivation','executionDelegate','timeoutMs'],
  sourceHashes:await Promise.all(['../../packages/agentloop/src/tools/tool-registry.ts','../../packages/agentloop/src/tools/computer-tools.ts','../../packages/agentloop/src/runtime/tool-content-budget.ts','../../packages/agentloop/src/runtime/decision-context-transport.ts'].map(async p=>({path:p,sha256:hash(await readFile(new URL(p,root),'utf8'))}))) };
await save('analysis.json',report);
console.log(J({tools:report.totalTools,top:rows.slice(0,8),totals:report.totals,dynamic:report.dynamic,refs:report.fileReadLocalRefs,wire:encoded}));
