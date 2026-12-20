import{writeFile,readFile}from'node:fs/promises';
import*as old from'./baseline/package/dist/runtime/runtime-clock.js';
import*as next from'../../packages/agentloop/src/runtime/runtime-clock.ts';
import{resolverFieldDiagnostics,resolverCorrectionTool,applyResolverFieldEdits}from'../../packages/agentloop/src/runtime/resolver-repair.ts';
const clock=next.createRuntimeClock(Date.parse('2026-12-15T02:32:03.075Z'),'Asia/Shanghai');
const cases=[{expression:'今年'},{expression:'今年',basis:'runtime_clock'},{expression:'今年',basis:'runtime_clock',alignment:'calendar_year'},
{expression:'今年',basis:'runtime_clock',alignment:'calendar_year',periodShape:'single',startPeriodOffset:0},
{expression:'今年',basis:'runtime_clock',alignment:'calendar_year',startPeriodOffset:0,endAtReferenceInstant:true},
{expression:'本月',basis:'runtime_clock',alignment:'calendar_month',periodShape:'single',startMonthOffset:0},
{expression:'最近一年',basis:'runtime_clock',alignment:'rolling_year'},
{expression:'今年',basis:'runtime_clock',alignment:'calendar_year',periodShape:'single',startPeriodOffset:0,endPeriodOffset:1},
{expression:'2025年1月2日'},
];
const results=[];for(const spec of cases){const row={spec};for(const[k,m]of[['baseline',old],['candidate',next]])try{row[k]={parsed:true,scope:m.resolveTemporalScope(spec,clock,[spec.expression])}}catch(e){row[k]={parsed:false,message:e.message,diagnostics:e.diagnostics}}results.push(row)}
const record=JSON.parse(await readFile(new URL('./evidence.json',import.meta.url),'utf8')).run_events.find(e=>e.seq===12).data.privateResolverDraft;
let diagnostics;try{next.resolveTemporalScope(record.temporalScope,clock,['今年'])}catch(e){diagnostics=resolverFieldDiagnostics(record,e.diagnostics)}
const draft={revision:1,basis:'same-authority',candidate:record,diagnostics};
const {expression:_bound,...controls}=cases[3];
const corrected={expectedRevision:1,edits:[{pointer:'/temporalScope',value:controls}]};
const merged=applyResolverFieldEdits(draft,corrected);
await writeFile(new URL('./schema-probe.json',import.meta.url),JSON.stringify({baselineSchema:old.TEMPORAL_SCOPE_SPEC_SCHEMA,candidateSchema:next.TEMPORAL_SCOPE_SPEC_SCHEMA,results,correctionSchema:resolverCorrectionTool(draft).inputSchema,corrected,nonTimeUnchanged:JSON.stringify({...merged,temporalScope:record.temporalScope})===JSON.stringify(record),characters:{baseline:JSON.stringify(old.TEMPORAL_SCOPE_SPEC_SCHEMA).length,candidate:JSON.stringify(next.TEMPORAL_SCOPE_SPEC_SCHEMA).length}},null,2));
