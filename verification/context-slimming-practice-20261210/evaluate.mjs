// Re-evaluate saved outputs only. Never re-call the model to erase failures.
import {readFile,writeFile} from 'node:fs/promises';
const root=new URL('artifacts/',import.meta.url);
const read=async name=>JSON.parse(await readFile(new URL(name,root),'utf8'));
const live=await read('live-results.json'), followup=await read('followup-results.json');
const evaluated=[];
for(const row of [...live.results,...followup.results]){
  const checks={...row.checks};
  const a=row.answer??{},sql=String(a.sql??'').toLowerCase();
  if(row.stage===0)checks.time=sql.includes('date_time')&&(sql.includes('desc')||/max\s*\(\s*date_time\s*\)/.test(sql));
  if(row.stage===2)checks.account=String(a.account).includes('1001');
  evaluated.push({stage:row.stage,arm:row.arm,originalAutomatedPassed:row.passed,
    correctedFieldChecks:checks,correctedFieldChecksPassed:Object.values(checks).every(Boolean),
    inputTokens:row.totalInputTokens,wireCharacters:row.totalWireCharacters,
    requests:row.calls.length,reads:row.reads.length,
    semanticAcceptance:'not established; field assertions and manual observations only'});
}
const comparisons=[0,1,2,'audit'].map(stage=>{
  const a=evaluated.find(r=>r.stage===stage&&r.arm==='baseline'),b=evaluated.find(r=>r.stage===stage&&r.arm==='optimized');
  return {stage,baselineInput:a.inputTokens,optimizedInput:b.inputTokens,
    inputReductionPercent:100*(1-b.inputTokens/a.inputTokens),baselineWire:a.wireCharacters,optimizedWire:b.wireCharacters,
    wireReductionPercent:100*(1-b.wireCharacters/a.wireCharacters)};
});
function cumulative(stages){
  const selected=comparisons.filter(r=>stages.includes(r.stage));
  const baselineInput=selected.reduce((n,r)=>n+r.baselineInput,0),optimizedInput=selected.reduce((n,r)=>n+r.optimizedInput,0);
  return {stages,baselineInput,optimizedInput,inputReductionPercent:100*(1-optimizedInput/baselineInput)};
}
const output={evaluated,comparisons,cumulative:[cumulative([0,1,2]),cumulative([0,1,2,'audit'])],
  providerInputCoverage:live.results.flatMap(r=>r.calls).filter(c=>typeof c.usage?.inputTokens==='number').length,
  mainRequests:live.wire.length,diagnosticRequests:followup.wire.length,
  correctiveEvaluation:'MAX(date_time) is a valid latest-period selection, DESC not mandatory. account may contain code and name. Original output/checks retained.',
  observedRisks:[
    'Initial optimized SQL omits adopted index_name predicate although exact project definition survives. No causal attribution from one sample.',
    'Repair proposes DESC LIMIT 1 despite retained warnings on ties/NULL; not a new semantically accepted execution.',
    'Lossless-only diagnostic uses DESC LIMIT 20; preliminary inspection proposal, not proof of all maximum-period rows.',
    'Final optimized narrative extrapolates source scanning coverage to Baoshan; definition scan note refers to Egang. Exact numerical fields agree but all prose is not accepted.',
    'Audit read returns a bounded producer-exchange window. Only required SQL and params verified, not the whole historical result.',
    'Reference recovery retention proven only for immutable saved snapshot; no live future-retention guarantee.'
  ]};
await writeFile(new URL('evaluated-results.json',root),JSON.stringify(output,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify({comparisons,cumulative:output.cumulative,fieldChecks:evaluated.map(({stage,arm,correctedFieldChecksPassed})=>({stage,arm,correctedFieldChecksPassed}))},null,2));
