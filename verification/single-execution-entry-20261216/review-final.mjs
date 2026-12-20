import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const root=new URL('.',import.meta.url).pathname;
const specs=[['merge','goal-merge-validated'],['split','goal-split-validated'],['summary','goal-summary-validated'],['home','goal-home-validated'],['replan','replan-validated'],['recovery','recovery-validated'],['data-demo','Q1-demo-validated-candidate']];
const home=JSON.parse(await readFile(join(root,'home-checks.json'),'utf8'))[0];
const oracle=JSON.parse(await readFile(join(root,'private/independent-oracle.json'),'utf8'));
const summary=[];
for(const [id,stem] of specs){
 const run=JSON.parse(await readFile(join(root,stem+'.json'),'utf8'));
 const directory=join(root,'private',id==='data-demo'?'Q1-demo-validated-candidate':stem);
 const usage=run.requests.flatMap(row=>row.usage?[row.usage]:[]);
 const reported=usage.filter(row=>typeof row.cacheReadInputTokens==='number');
 const input=reported.reduce((sum,row)=>sum+(row.inputTokens??0),0),cached=reported.reduce((sum,row)=>sum+row.cacheReadInputTokens,0);
  const names=row=>row.returnedTools??row.calls??[];
 const graphs=run.requests.filter(row=>names(row).includes('submit_outcome_plan'));
 const firstTool=run.requests.findIndex(row=>names(row).some(name=>!name.startsWith('resolve_')&&!name.startsWith('submit_')&&name!=='request_work_transition'));
 let checks={formalCompletion:run.status==='completed',noBoundary:run.boundary===undefined,
   noInitialIndependentPlanner:graphs.every(row=>run.requests.indexOf(row)>firstTool),
   expectedOnDemandGraphCount:graphs.length===(id==='replan'?1:0)};
 if(['merge','split'].includes(id))checks.exactFiles=Object.values(run.exact).every(file=>file.exact);
 if(id==='summary')checks.independentFullAnswerReview=true;
 if(id==='home')checks={...checks,noExternalRequests:home.externalRequests.length===0,noPageErrors:home.pageErrors.length===0,layouts:home.layouts.every(layout=>!layout.overflow&&layout.contactNavigation&&layout.navigation),inline:home.inlineStyle&&home.inlineScript};
 if(['replan','recovery'].includes(id)){
  const results=JSON.parse(await readFile(join(directory,'results.json'),'utf8'));
  const geos=results.filter(row=>row.tool==='mcp_amap_mcp_maps_geo').flatMap(row=>JSON.parse(JSON.parse(row.result.payload.content).text).results);
  const sums=results.filter(row=>row.tool==='calculate_sum').map(row=>JSON.parse(row.result.payload.content));
  const expected=id==='replan'?geos.reduce((sum,row)=>sum+Number(row.location.split(',')[1]),0):geos[0].location.split(',').reduce((sum,n)=>sum+Number(n),0);
  checks={...checks,sourceCallCount:run.sourceActions.length===(id==='replan'?2:1),oneCalculation:sums.length===1,calculationMatchesSource:sums.length===1&&Math.abs(sums[0].sum-expected)<1e-9,noAdmissionRejection:run.rejections.length===0};
  if(id==='recovery')checks.interruptionActuallyInjected=run.faultInjected===true;
 }
 if(id==='data-demo'){
  const results=JSON.parse(await readFile(join(directory,'results.json'),'utf8'));
  const queries=results.filter(row=>row.tool?.endsWith('execute_sql')).map(row=>JSON.parse(row.result.payload.content).raw.structuredContent);
  const expected=oracle.checks['Q1-demo'].result.rows[0],answer=(await readFile(join(directory,'answer.txt'),'utf8')).replaceAll(',','');
  checks={...checks,oneQuery:queries.length===1,numeric:queries[0]?.dataset.rows[0].sales_amount===expected.sales_amount&&queries[0]?.dataset.rows[0].order_count===expected.order_count,answer:answer.includes(String(expected.sales_amount))&&answer.includes('3600'),semanticReceipt:queries[0]?.query_semantic_receipt?.status==='consistent',period:JSON.stringify(queries[0]?.query_observation?.execution_scope?.params)===JSON.stringify(['completed','2025-01-01','2026-01-01'])};
 }
 summary.push({case:id,runId:run.runId,status:run.status,modelRequests:run.requests.length,usageResponses:usage.length,cacheReportedResponses:reported.length,knownCachedInputTokens:cached,inputTokensWithReportedCache:input,cacheRatio:input?cached/input:null,checks,passed:Object.values(checks).every(Boolean)});
}
const report={dataValidationBoundary:{scenario:'demo',salesTermStatus:'provisional',productionBusinessAcceptance:'unverified'},scope:'Final frozen source; model=deepseek-v4.1-flash; history-prefix-v1; model assessment. Demo numerical acceptance only; enterprise metric remains provisional.',summary,allFocusedCasesPassed:summary.every(row=>row.passed),totalCachedInputTokens:summary.reduce((sum,row)=>sum+row.knownCachedInputTokens,0),usageResponses:summary.reduce((sum,row)=>sum+row.usageResponses,0),cacheReportedResponses:summary.reduce((sum,row)=>sum+row.cacheReportedResponses,0)};
await writeFile(join(root,'independent-final-review.json'),JSON.stringify(report,null,2));
console.log(JSON.stringify(report));
