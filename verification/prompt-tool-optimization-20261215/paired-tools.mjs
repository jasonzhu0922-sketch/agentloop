import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
const dir=resolve('verification/prompt-tool-optimization-20261215');
const config=JSON.parse(await readFile('apps/agentloop-multi-runtime/config/llm-providers.json','utf8'));
const env={...parseEnv(await readFile('apps/agentloop-multi-runtime/.env','utf8')),...process.env};
const key='deepseek-v4-flash'; config.providers[config.models[key].providerKey]={...config.providers[config.models[key].providerKey],timeoutMs:60000,maxAttempts:1};
const load=(root,file)=>import(pathToFileURL(`${root}/${file}.ts`));
const {LlmProviderRegistry}=await load(resolve('packages/agentloop/src'),'runtime/provider-registry');
const registry=LlmProviderRegistry.fromConfigObject(config,env), rows=[];
for(const layout of ['legacy','stable-prefix-v1','history-prefix-v1']) for(const variant of ['before','after']) {
 const root=variant==='before'?`${dir}/before/packages/agentloop/src`:resolve('packages/agentloop/src');
 const [{ComputerExecutor},{createComputerTools},{createCapabilityGrant}]=await Promise.all([load(root,'computer/computer-executor'),load(root,'tools/computer-tools'),load(root,'runtime/capability-grant')]);
 for(const scenario of ['patch-line','patch-unique','append']) {
  const workspace=join(dir,'tool-workspaces-v2',`${variant}-${layout}-${scenario}`); await mkdir(workspace,{recursive:true});
  const executor=new ComputerExecutor(workspace), tools=createComputerTools(executor);
  const before='first\n  old  \nlast\n';
  const grant=createCapabilityGrant({actorUserId:'synthetic-user',runId:'synthetic-tool-run',depth:0,workspaceRoot:workspace,allowedToolNames:['computer_write_file','computer_patch_file','computer_read_file'],allowedSkillIds:[]});
  const writer=tools.find(t=>t.name==='computer_write_file');
  await writer.execute({grant},writer.parse({path:'fixture.txt',content:before,mode:'create'}));
  const reader=tools.find(t=>t.name==='computer_read_file');
  const receipt=await reader.execute({grant},reader.parse({path:'fixture.txt'}));
  const name=scenario==='append'?'computer_write_file':'computer_patch_file', tool=tools.find(t=>t.name===name);
  const row={variant,layout,scenario,descriptionCharacters:tool.description.length,definitionCharacters:JSON.stringify({name,description:tool.description,inputSchema:tool.inputSchema}).length};
  try {
   const prompt=scenario==='append'?'Append exactly TAIL to fixture.txt without a separator or newline. Keep all existing bytes.':`Replace only the second line of fixture.txt, preserving every other byte. The new line is exactly "  new  ". Use ${scenario==='patch-unique'?'match=unique; do not provide startLine':'startLine=2; do not provide match'}.`;
   const started=Date.now(); const response=await registry.create(key).complete({runId:'synthetic-tool-run',phase:'execution',promptLayout:layout,systemPrompt:'Use the available tool once to perform the requested synthetic file edit. Do not add any unrequested operations.',
    messages:[{role:'user',content:prompt},{role:'user',content:JSON.stringify({path:'fixture.txt',revisionId:receipt.revisionId,content:before})}],tools:[{name,description:tool.description,inputSchema:tool.inputSchema}],toolChoice:'auto',maxOutputTokens:2048});
   row.durationMs=Date.now()-started;row.usage=response.usage; row.calls=1; row.submittedArguments=response.toolCalls.map(call=>call.arguments);
   if(response.toolCalls.length!==1 || response.toolCalls[0].name!==name) throw Error('Expected exactly one selected tool call');
   const parsed=tool.parse(response.toolCalls[0].arguments);
   await tool.execute({grant},parsed);
   const output=await readFile(join(workspace,'fixture.txt'),'utf8');
   row.passed=output===(scenario==='append'?before+'TAIL':'first\n  new  \nlast\n');
  }catch(e){row.passed=false;row.error={code:e.code??e.name,message:String(e.message).slice(0,300)};}
  rows.push(row);await writeFile(join(dir,'paired-tools.json'),JSON.stringify({modelKey:key,samplesPerScenarioPerVariant:3,boundary:'Synthetic isolated real file edits with actual tool parse/execute; not business acceptance',rows},null,2));
  console.log(JSON.stringify({variant,layout,scenario,passed:row.passed,error:row.error}));
 }
}
if(rows.some(r=>!r.passed))process.exitCode=1;
