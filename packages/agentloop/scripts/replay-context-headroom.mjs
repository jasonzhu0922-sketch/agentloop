/** Offline archive replay. Never executes business tools. Private bodies are
 * read in place; output contains counts/hashes only. Full provider input was
 * not retained, so fixed/schema accounting is calibrated from diagnostics. */
import fs from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { ContextAssembler } from '../src/runtime/context-assembler.ts';
import { reconstructRecoveryTranscript } from '../src/runtime/recovery-transcript.ts';
import { estimateModelInputTokens } from '../src/runtime/context-compression/index.ts';
import { pathToFileURL } from 'node:url';
const [archive, output] = process.argv.slice(2);
if (!archive || !output) throw Error('Usage: replay-context-headroom.mjs archive-directory output.json');
const events = (await Promise.all((await fs.readdir(join(archive,'events'))).map(async name => JSON.parse(await fs.readFile(join(archive,'events',name),'utf8'))))).flat().sort((a,b)=>a.seq-b.seq)
  .map(e=>({...e,data:JSON.parse(e.payload_json)}));
const snapshot=JSON.parse(await fs.readFile(join(archive,'snapshots',(await fs.readdir(join(archive,'snapshots')))[0]),'utf8'));
const run=snapshot.summary.run;
const { ContextAssembler: Installed } = await import(pathToFileURL('/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/runtime/context-assembler.js'));
const { ContextAssembler: Frozen } = await import(pathToFileURL('/private/tmp/agentloop-context-budget-before/src/runtime/context-assembler.ts'));
const rows=[];
let finalReadCalibration = 0;
const summary='## Goal\nContinue original goal.\n## Constraints & Preferences\n- Preserve scope and user constraints.\n## Progress\n- Prior tool history consumed.\n## Evidence\n- Exact original Results remain durable.\n## Next Steps\n1. Consume latest selected results.\n## Critical Context\n- Current evidence has exact identity, hashes and coverage.';
for(const request of events.filter(e=>e.type==='step.started' && e.data.step<=10)){
 const prefix=events.filter(e=>e.seq<request.seq);
 const future=events.find(e=>e.seq>request.seq && e.type==='model.request.started'&&e.data.step===request.data.step&&e.data.purpose!=='failure_report');
 const previous=[...events].reverse().find(e=>e.seq<request.seq&&e.type==='model.request.started'&&e.data.phase==='execution');
 const composition=(future??previous)?.data.contextComposition;
 const stepId=prefix.filter(e=>e.type==='plan.step.started').at(-1).data.stepId;
 const recovery=reconstructRecoveryTranscript({events:prefix,stepId,userInput:run.input});
 const messages=recovery.messages;
 const tools=[{name:'read_result',description:'authorized history reader',inputSchema:{producer_exchange:{},step_history:{}}}];
 let summaries=0;
 // Isolate the retained message/working-set boundary. Runtime authority and
 // schemas are an aggregate estimate because archive has no full request body.
 const fixed=(composition?.componentEstimatedTokens.systemPrompt??0)+(composition?.componentEstimatedTokens.toolSchemas??0)
   + ((composition?.componentEstimatedTokens.runtimeContext??0)-(composition?.decisionContextDiagnostics?.exactCurrentEvidence?.estimatedTokens??0)
      -(composition?.decisionContextDiagnostics?.currentWorkingSetAndHistoryIndex?.estimatedTokens??0));
 const calibration = request.data.step === 10 ? finalReadCalibration : 0;
 const baseModel={completedExchangePolicy:'releasable',reasoningHistoryPolicy:'releasable',limits:{contextWindowTokens:128000,maxOutputTokens:16384},
  estimateInputTokens: invocation=> fixed + calibration + estimateModelInputTokens({}, {...invocation,tools:[]}),
  complete:async()=>{summaries++;return {content:summary,toolCalls:[],finishReason:'stop'};}};
 const row={step:request.data.step, canonicalMessageCount:messages.length, fixedCalibrationTokens:fixed,
   archivedInputTokens:request.data.step===10 ? null : events.find(e=>e.seq>request.seq&&e.type==='context.assembled')?.data.estimatedInputTokens,
   providerFramingCalibrationTokens:calibration,
   nativeResultCharacters:messages.filter(m=>m.role==='tool').reduce((n,m)=>n+m.content.length,0)};
 for(const [label,Constructor,strategy] of [['installed',Installed,'legacy'],['frozen',Frozen,'legacy'],['headroom',ContextAssembler,'headroom-v1']]){
  const emitted=[];summaries=0;
  const assembler=new Constructor({runId:run.id,systemPrompt:'aggregate authority accounted by calibrated estimator',runtimeContext:{phase:'execution',content:'archive component replay'},
    model:baseModel,policy:{budgetStrategy:strategy},decisionEvents:()=>recovery.workProductEvents,emit:e=>emitted.push(e)});
  try{
   const result=await assembler.assemble(messages,tools);
   const latest=messages.slice(messages.findLastIndex(m=>m.role==='assistant')+1).filter(m=>m.role==='tool');
   let exactValues=0,requiredValues=0;
   for(const tool of latest){let value;try{value=JSON.parse(tool.content);}catch{continue;}
    for(const [i,q] of (value.queries??[]).entries())if(Object.hasOwn(q,'value')){
     requiredValues++;
     const projected=result.messages.find(m=>m.role==='tool'&&m.toolCallId===tool.toolCallId);
     if(projected){try{if(JSON.stringify(JSON.parse(projected.content).queries?.[i]?.value)===JSON.stringify(q.value))exactValues++;}catch{}}
    }
   }
   row[label]={status:'assembled',tokens:result.estimatedInputTokens,epoch:result.contextEpoch,summaries,requiredValues,exactValues,
    budget:emitted.findLast(e=>e.type==='context.assembled')?.data.budget};
  }catch(e){row[label]={status:'rejected',message:e.message,details:e.details,summaries};}
 }
 if(request.data.step===9 && row.installed.status==='assembled') finalReadCalibration=row.archivedInputTokens-row.installed.tokens;
 rows.push(row);
}
const completed=events.filter(e=>e.type==='model.request.completed');
const report={schema:'agentloop.contextHeadroomReplay/v1',runId:run.id,mode:'offline_calibrated_component_replay',
 limitations:['No archived full system/schema/provider request; fixed cost calibrated from mutually exclusive composition components. Last boundary additionally uses the preceding known assembled-token delta (unchanged schemas/Skill). This approximation does not reproduce the archived 107670 protected cost exactly and must not be reported as an exact failure reproduction.','Synthetic structured summary is a test fixture, not model quality evidence.','No tools/database/model executed. Separate real-model Run required.'],
 installedAssemblerSha256:createHash('sha256').update(await fs.readFile('/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/runtime/context-assembler.js')).digest('hex'),
 baseline:{status:run.status,durationMs:run.finished_at-run.created_at,modelRequests:completed.length,tools:events.filter(e=>e.type==='tool.completed').length,
  inputTokens:completed.reduce((n,e)=>n+(e.data.usage?.inputTokens??0),0),outputTokens:completed.reduce((n,e)=>n+(e.data.usage?.outputTokens??0),0),
  compactionRequests:completed.filter(e=>e.data.phase==='compaction').length},rows};
await fs.writeFile(resolve(output),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report));
