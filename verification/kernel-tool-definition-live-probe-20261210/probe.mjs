/** Synthetic provider compatibility probe for a locally shared JSON Schema. */
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {LlmProviderRegistry} from '../../packages/agentloop/src/runtime/provider-registry.ts';
import {ComputerExecutor} from '../../packages/agentloop/src/computer/computer-executor.ts';
import {createComputerTools} from '../../packages/agentloop/src/tools/computer-tools.ts';
const root=new URL('.',import.meta.url);await mkdir(root,{recursive:true});
const hash=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const output=new URL('result-parser-checked.json',root);
try{await readFile(output);throw Error('Probe result already exists; use a fresh directory to preserve evidence');}
catch(error){if(error.code!=='ENOENT')throw error;}
const appConfig=JSON.parse(await readFile('/Users/zhujun/coding/data-agent/config/llm-providers.json','utf8'));
const key='deepseek-v4-flash';
assert.equal(appConfig.models[key].providerModel,'deepseek-v4.1-flash');
const config=structuredClone(appConfig);
config.models[key]={...config.models[key],maxAttempts:1,timeoutMs:90000,maxOutputTokens:512};
const model=LlmProviderRegistry.fromConfigObject(config,process.env).create(key);
const tool=createComputerTools(new ComputerExecutor('/tmp')).find(item=>item.name==='computer_read_file');
assert.ok(tool);
const definition={name:tool.name,description:tool.description,inputSchema:tool.inputSchema};
assert.equal(definition.inputSchema.$defs.jsonReadQuery.type,'object');
const requests=[];const originalFetch=globalThis.fetch;
globalThis.fetch=async(url,init)=>{const body=JSON.parse(String(init?.body??''));requests.push({url:String(url),body});return originalFetch(url,init);};
const started=Date.now();let response,error;
try{
  response=await model.complete({runId:'synthetic-tool-schema-probe',phase:'execution',systemPrompt:
      'Call the supplied tool once with a synthetic path and one exact JSON query. Resume is only for continuing an omitted value, so omit it here. Do not execute or claim to read the file. No prose.',
    messages:[{role:'user',content:'Use path "synthetic-fixture.json" and select pointer "/schema".'}],
    tools:[definition],toolChoice:{name:tool.name},promptLayout:'legacy',maxOutputTokens:512},AbortSignal.timeout(95000));
}catch(cause){error={name:cause?.name,code:cause?.code,status:cause?.status,message:String(cause?.message??cause).slice(0,500)};}
finally{globalThis.fetch=originalFetch;}
assert.equal(requests.length,1,'Exactly one HTTP request; retries are disabled');
const wire=requests[0].body;
const wireTools=wire.tools??[];
const emitted=wireTools.find(item=>(item.function??item).name===tool.name);
assert.ok(emitted,'The changed definition must reach the provider');
const schema=(emitted.function??emitted).parameters;
assert.deepEqual(schema.$defs?.jsonReadQuery,definition.inputSchema.$defs.jsonReadQuery);
assert.equal(schema.properties.select.oneOf.find(item=>item.properties.kind.const==='json').properties.queries.items.$ref,'#/$defs/jsonReadQuery');
const call=response?.toolCalls?.find(item=>item.name===tool.name);
let parsedArguments,errorValidation;
try{if(call)parsedArguments=tool.parse(call.arguments);}
catch(cause){errorValidation={name:cause?.name,message:String(cause?.message??cause).slice(0,300)};}
const argumentsSchemaValid=parsedArguments!==undefined;
const requestedSelectionHonored=call?.arguments?.select?.queries?.[0]?.pointer==='/schema';
const report={schema:'agentloop.syntheticToolSchemaProbe/v1',providerModel:'deepseek-v4.1-flash',
  startedAt:new Date(started).toISOString(),durationMs:Date.now()-started,requestId:response?.providerRequestId,
  responseId:response?.providerResponseId,usage:response?.usage,finishReason:response?.finishReason,
  request:{model:wire.model,toolName:(emitted.function??emitted).name,schemaSha256:hash(schema),
    schemaCharacters:JSON.stringify(schema).length,queryRefPreserved:true,retryCount:0},
  generatedArguments:call?.arguments,parsedArguments,argumentsSchemaValid,requestedSelectionHonored,error,errorValidation,
  priorProbes:[{resultFile:'result.json',finding:'Provider accepted and preserved local $ref, but omitted optional resume even though the synthetic prompt asked for it. No tool executed.'},
    {resultFile:'result-corrected.json',finding:'Provider generated pointer / (schema-valid root) instead of requested /schema. This was a semantic selection miss, not schema rejection.'}],
  effects:{toolExecuted:false,fileRead:false,applicationChanged:false},
  wireSha256:hash(wire),boundary:'Synthetic path and task only; provider schema acceptance and tool-call generation tested, never execute returned arguments.'};
await writeFile(output,JSON.stringify(report,null,2)+'\n',{mode:0o600});
if(error)throw Error('Provider request failed; see sanitized synthetic probe result');
if(!argumentsSchemaValid)throw Error('Provider arguments did not pass the actual Tool parser');
console.log(JSON.stringify({providerModel:report.providerModel,requestId:report.requestId,usage:report.usage,
  queryRefPreserved:report.request.queryRefPreserved,argumentsSchemaValid:report.argumentsSchemaValid,
  requestedSelectionHonored:report.requestedSelectionHonored,toolExecuted:false,
  report:fileURLToPath(output)}));
