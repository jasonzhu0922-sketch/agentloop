import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
const root=new URL('.',import.meta.url).pathname, live=join(root,'live');
const reports=[];
for(const [file,stem,tool,expected] of [
 ['Q1-demo-followup2-candidate.json','Q1-demo-followup2-candidate','mcp_semantic_retrieval_execute_sql',[30222658.56,7099956.8]],
 ['M1-amap-followup-candidate.json','M1-amap-followup-candidate','mcp_amap_mcp_maps_geo',['121.473701','116.414550']],
]) {
 const report=JSON.parse(await readFile(join(live,file),'utf8'));
 assert.equal(report.turns.length,3);
 const db=new DatabaseSync(join(live,'private',stem,'runtime.sqlite'),{readOnly:true});
 const actions=db.prepare('SELECT run_id,state,metadata_json FROM runtime_actions WHERE kind=?').all('tool_call')
  .map(row=>({...row,meta:JSON.parse(row.metadata_json)}));
 db.close();
 const counts=[];let valueIndex=0;
 for(const turn of report.turns){
  assert.equal(turn.status,'completed');
  assert.equal(turn.requests.some(r=>r.tools.includes('submit_outcome_plan')),false);
  const results=actions.filter(a=>a.run_id===turn.runId&&a.state==='succeeded'&&a.meta.toolName===tool);
  counts.push(results.length);
  const answer=await readFile(join(live,'private',stem,`answer-${turn.index}.txt`),'utf8');
  if(turn.index===2){assert.equal(turn.resolution.inputMode,'prior_result');assert.ok(turn.resolution.targetResult);}
  for(const action of results){
   const result=action.meta.runtimeResult;assert.equal(result.producer.runId,turn.runId);
   const body=JSON.parse(result.payload.content);
   if(tool.endsWith('execute_sql')){
    const value=body.raw.structuredContent;assert.equal(value.dataset.rows[0].sales_amount,expected[valueIndex]);
    assert.equal(value.dataset_complete,true);
    const year=turn.index===1?'2025':'2024';assert.ok(value.result_scope.periods.some(p=>p.start===`${year}-01-01`));
    assert.ok(answer.replaceAll(',','').includes(String(expected[valueIndex])));
   }else{assert.ok(JSON.stringify(body.raw).includes(expected[valueIndex]));assert.ok(answer.includes(expected[valueIndex]));}
   valueIndex++;
  }
 }
 assert.deepEqual(counts,[1,0,1]);
 if(tool.endsWith('execute_sql')){
  const answer=await readFile(join(live,'private',stem,'answer-2.txt'),'utf8');
  assert.ok(answer.replaceAll(',','').includes((expected[0]/10000).toFixed(2)));
  assert.equal(report.turns[2].resolution.inputMode,'refresh_sources');
 }
 reports.push({file,formalCompletion:[true,true,true],originalSourceReads:counts,valuesMatched:true,
  independentPlanCalls:0,resolverCorrections:report.turns.map(t=>t.rejections.length)});
}
await writeFile(join(root,'result-verification.json'),JSON.stringify(reports,null,2)+'\n');
console.log(JSON.stringify(reports));
