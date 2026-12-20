import { readFile, writeFile, mkdir, cp, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
const dir=resolve('verification/prompt-tool-followup-20261215');
const clean=(value, location='schema')=>Array.isArray(value)?value.map(v=>clean(v,location)):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([key])=>location!=='schema'||key!=='description').sort(([a],[b])=>a.localeCompare(b)).map(([key,v])=>[key,clean(v,location==='raw'?'raw':location==='property-map'?'schema':['properties','patternProperties','$defs','definitions','dependentSchemas','dependencies'].includes(key)?'property-map':['const','enum','default','examples'].includes(key)?'raw':'schema')])):value;
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const rows=[];
for(const variant of ['prior','before','after']) {
 const root=variant==='prior'?resolve('verification/prompt-tool-optimization-20261215/candidate/package/dist'):join(dir,variant==='before'?'candidate/package/dist':'candidate-phase4/package/dist');
 const load=file=>import(pathToFileURL(join(root,file+'.js')));
 const [{RunService},{AppDatabase},{SkillService},{OpenAICompatibleModel,ResponsesModel}]=await Promise.all([load('runtime/run-service'),load('storage/database'),load('skills/skill-service'),load('runtime/models')]);
 for(const [protocol,Model] of [['chat',OpenAICompatibleModel],['responses',ResponsesModel]]) for(const layout of ['legacy','stable-prefix-v1','history-prefix-v1']) {
  const workspace=await mkdtemp(join(tmpdir(),'resolver-wire-followup-'));const database=new AppDatabase(':memory:');let body;
  const previous=globalThis.fetch;globalThis.fetch=async(url,init)=>{body=JSON.parse(String(init?.body));throw Error('synthetic transport capture boundary');};
  const adapter=new Model({baseUrl:'https://resolver-wire.example.test/v1',apiKey:'synthetic',model:'wire-probe',contextWindowTokens:128000,maxOutputTokens:4096,maxAttempts:1});
  const runs=new RunService({database,workspaceRoot:workspace,skills:new SkillService(database),modelFactory:()=>adapter,promptLayout:layout,planningDraftProtocol:'v2',assessmentProtocol:'result-context-v1'});
  try{await runs.executeConversation('synthetic-user','Explain this year and remember that I prefer concise explanations.');}catch{}
  finally{globalThis.fetch=previous;await runs.closeRunEvents();await database.close();await rm(workspace,{recursive:true,force:true});}
  if(!body)throw Error('No final encoded body');
  const schema=body.tools.find(tool=>(tool.function?.name??tool.name)==='resolve_conversation_turn');
  const parameters=schema.function?.parameters??schema.parameters;
  const roles=(body.messages??body.input??[]).map(message=>message.role??message.type);
  const row={variant,protocol,layout,boundary:'synthetic SDK/transport body intercepted before network; no provider response or intent acceptance',requestCharacters:JSON.stringify(body).length,requestBytes:Buffer.byteLength(JSON.stringify(body)),toolCharacters:JSON.stringify(body.tools).length,toolShapeHash:hash(clean(body.tools)),roles,
   memoryShape:hash(clean(parameters.properties.memoryIntents)),timeShape:hash(clean(parameters.properties.temporalScope))};
  rows.push(row);
 }
}
const comparisons=['prior','before'].flatMap(baseline=>rows.filter(r=>r.variant==='after').map(after=>{const before=rows.find(r=>r.variant===baseline&&r.protocol===after.protocol&&r.layout===after.layout);return {baseline,protocol:after.protocol,layout:after.layout,toolShapePreserved:before.toolShapeHash===after.toolShapeHash,rolesPreserved:JSON.stringify(before.roles)===JSON.stringify(after.roles),requestCharacterDelta:after.requestCharacters-before.requestCharacters,toolCharacterDelta:after.toolCharacters-before.toolCharacters};}));
await writeFile(join(dir,'resolver-wire.json'),JSON.stringify({rows,comparisons},null,2));console.log(JSON.stringify(comparisons));
if(comparisons.some(r=>!r.toolShapePreserved||!r.rolesPreserved))process.exitCode=1;
