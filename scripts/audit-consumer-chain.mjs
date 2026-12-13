import {readFile,writeFile} from 'node:fs/promises';
const [source,destination]=process.argv.slice(2);
if(!source||!destination)throw Error('Usage: node scripts/audit-consumer-chain.mjs events.json report.json');
const document=JSON.parse(await readFile(source,'utf8')),events=Array.isArray(document)?document:document.events;
if(!Array.isArray(events))throw Error('Expected persisted Runtime events');
const byType=type=>events.filter(event=>event.type===type),stages={},components={},componentSamples={};
const startById=new Map(byType('model.request.started').map(event=>[event.data.requestId,event.data]));
const usageKeys=['inputTokens','outputTokens','cacheReadInputTokens','inputTokensNoCache'];
const totals=Object.fromEntries(usageKeys.map(key=>[key,0]));let cacheReported=0,usageReported=0;
for(const {data} of byType('model.request.completed')){
 const stage=data.purpose||data.phase||'unknown',entry=stages[stage]??={requests:0,usageSamples:0,durationMs:0,usage:{}};
 entry.requests++;entry.durationMs+=data.durationMs??0;
 if(data.usage&&typeof data.usage.inputTokens==='number'){entry.usageSamples++;usageReported++;}
 if(typeof data.usage?.cacheReadInputTokens==='number'&&data.cacheUsageReporting!=='unreported')cacheReported++;
 for(const key of usageKeys)if(typeof data.usage?.[key]==='number'){entry.usage[key]=(entry.usage[key]??0)+data.usage[key];totals[key]+=data.usage[key];}
 const composition=startById.get(data.requestId)?.contextComposition;
 for(const [key,value] of Object.entries(composition?.componentEstimatedTokens??{})){
  components[key]=(components[key]??0)+value;componentSamples[key]=(componentSamples[key]??0)+1;
 }
}
const tools=byType('tool.planned'),fingerprints=new Map(),repeats=[];
function stable(value){return JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);}
for(const event of tools){const d=event.data,args=d.invocationArguments??d.arguments;const {_agentloopContext,...input}=args??{};const key=stable([d.toolName,input]);
 const previous=fingerprints.get(key);if(previous)repeats.push({toolName:d.toolName,toolCallId:d.toolCallId,previousToolCallId:previous});else fingerprints.set(key,d.toolCallId);
}
const assessments=byType('skill.compliance.assessed').map(({data})=>({approvalPolicy:data.approvalPolicy??'unknown',assessmentMethod:data.assessmentMethod??'unknown',skillQaPerformed:data.skillQaPerformed??null,approved:data.approved}));
const completed=byType('model.request.completed').length;
const report={source,eventCount:events.length,model:{started:byType('model.request.started').length,completed,failed:byType('model.request.failed').length,
 usageReported,cacheReported,cacheReportingCoverage:completed?cacheReported/completed:null,usage:totals,stages,
 accounting:'cacheReadInputTokens is a subset of inputTokens, never added; absent usage is unreported, never zero; component estimates are not provider usage',
 requiredStages:Object.fromEntries(['conversation_turn_resolver','planning','execution','compaction','assessment'].map(stage=>[stage,stages[stage]? 'recorded':'no recorded completion; absent or rule-only, inspect policy']))},
 componentEstimatedTokens:components,componentSamples,toolCalls:tools.length,exactRepeatedCalls:repeats,
 observedFailures:byType('execution.failure_observed').length,noProgressReviews:byType('runtime.review_snapshot.created').map(e=>e.data.reason??e.data.snapshot?.reason),
 compactions:byType('context.compacted').length,assessments};
await writeFile(destination,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({destination,completed,usage:totals,stages:Object.fromEntries(Object.entries(stages).map(([k,v])=>[k,v.requests])),toolCalls:tools.length,exactRepeatedCalls:repeats.length}));
