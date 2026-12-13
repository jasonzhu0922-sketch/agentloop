import { deriveSkillLifecycle } from '../src/runtime/skill-activation.ts';
import { createResultTool } from '../src/tools/result-tool.ts';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { reconstructRecoveryTranscript } from '../src/runtime/recovery-transcript.ts';
import { ContextAssembler } from '../src/runtime/context-assembler.ts';
import { OpenAICompatibleModel, ResponsesModel } from '../src/runtime/models.ts';
// Offline only: pass an event archive, last sequence and same-leaf Step id.
// No credentials, original private reasoning or source values enter output.
const [file, sequence, stepId, userInput = "Use the authorized saved evidence"] = process.argv.slice(2);
if (!file || !Number.isSafeInteger(Number(sequence)) || !stepId) throw Error("Usage: node replay-json-read-consumption.mjs <events.json> <through-seq> <step-id> [user-input]");
const archive = JSON.parse(await fs.readFile(file));
const events = Array.isArray(archive) ? archive : archive.events;
const runId=events.find(e=>e.type==='run.started').data.runId;
const transcript=reconstructRecoveryTranscript({userInput,stepId,events:events.filter(e=>e.seq<=Number(sequence))});
const scope = transcript.messages.find(m=>m.role==='assistant' && m.executionHistoryBasis)?.executionHistoryBasis?.identity;
const activations = events.filter(e=>e.seq<=Number(sequence) && e.type==='skill.activated' && e.data.stepId===stepId).map(e=>e.data);
const identities = activations.map(a=>({id:a.skillId,name:a.name,contentHash:a.contentHash,package:{packageHash:a.packageHash}}));
const lifecycle = activations.length ? deriveSkillLifecycle(events.filter(e=>e.seq<=Number(sequence)), identities, {
 actorUserId:activations[0].actorUserId,runId,planId:scope.planId,stepId,allowedSkillIds:new Set(identities.map(s=>s.id))
}) : {instructions:[],reloadRequired:[]};
const sha=s=>createHash('sha256').update(s).digest('hex');
const latest=transcript.messages.at(-1);
if (latest?.role !== "tool") throw Error("Archive must end after a committed Tool exchange");
const original=JSON.parse(latest.content);
if (original.schema !== "agentloop.jsonRead/v1" || !Array.isArray(original.queries)) throw Error("Last exchange must be a JSON source read");
const settings={baseUrl:'https://isolated.example.test/v1',apiKey:'fixture-only',model:'fixture',contextWindowTokens:128000,maxOutputTokens:16384,maxAttempts:1,promptLayout:'stable-prefix-v1'};
const output=[];
for(const Model of [OpenAICompatibleModel,ResponsesModel]) {
 const model=new Model(settings);
 const assembler=new ContextAssembler({runId,model,systemPrompt:'Use only exact authorized evidence. Invoke the declared action when its prerequisites are available.',runtimeContext:{phase:'execution',content:'Saved same-leaf replay; no new permissions.'},currentSkillInstructions:()=>lifecycle.instructions,currentSkillReloads:()=>lifecycle.reloadRequired,decisionEvents:()=>transcript.workProductEvents??[]});
 const reader=createResultTool({});
 const tools=[{name:reader.name,description:reader.description,inputSchema:reader.inputSchema}];
 const assembly=await assembler.assemble(transcript.messages,tools);
 let wire;
 const priorFetch=globalThis.fetch;
 globalThis.fetch=async(_url,init)=>{wire=JSON.parse(String(init.body));return new Response(JSON.stringify(Model===ResponsesModel?{status:'completed',output_text:'fixture'}:{choices:[{finish_reason:'stop',message:{content:'fixture'}}]}),{headers:{'content-type':'application/json'}})};
 try{await model.complete({runId,phase:'execution',systemPrompt:'Use only exact authorized evidence.',runtimeContext:assembly.runtimeContext,messages:assembly.messages,tools});}finally{globalThis.fetch=priorFetch}
 const items=wire.messages??wire.input;
 const item=items.find(x=>x.tool_call_id===latest.toolCallId||x.call_id===latest.toolCallId&&x.type==='function_call_output');
 const decoded=JSON.parse(item.content??item.output);
 output.push({protocol:Model===ResponsesModel?'responses':'chat-completions',boundary:'saved events → reconstruction → current ContextAssembler → real SDK transport (intercepted before network)',notOriginalWire:true,sourceToolCallId:latest.toolCallId,nativeReceiptCharacters:latest.content.length,protectedSkillInstructions:lifecycle.instructions.map(s=>({characters:s.body.length,bodySha256:s.bodySha256})),canonicalMessages:transcript.messages.length,projectedMessages:assembly.messages.length,windowCount:decoded.queries.length,windows:decoded.queries.map((q,i)=>({pointerSha256:sha(q.pointer),found:q.found,complete:q.complete,valuesOmitted:q.valueOmitted??!Object.hasOwn(q,'value'),valueSha256:Object.hasOwn(q,'value')?sha(JSON.stringify(q.value)):undefined,equalOriginal:JSON.stringify(q.value)===JSON.stringify(original.queries[i].value)})),runtimeHasActionHistory:assembly.runtimeContext.content.includes('actionHistory'),materializedObservationCount:assembler.decisionWorkingSet?.materializedObservationCount,currentEvidenceCount:assembler.decisionWorkingSet?.currentEvidence?.length,materializedViews:(assembler.decisionWorkingSet?.currentEvidence??[]).map(e=>{let r;try{r=JSON.parse(e.result)}catch{};return {toolCallId:e.toolCallId,resultSchema:r?.schema,viewComplete:r?.viewComplete,characters:e.result.length,valueCount:r?.values?.length}}),pendingCount:assembler.decisionWorkingSet?.pendingToolCallIds.length});
}
console.log(JSON.stringify(output,null,2));
