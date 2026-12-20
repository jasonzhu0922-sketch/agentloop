import{DatabaseSync}from'node:sqlite';import{readFile,readdir,writeFile}from'node:fs/promises';import{join}from'node:path';import{fileURLToPath}from'node:url';
const out=fileURLToPath(new URL('./',import.meta.url));
async function walk(p,a=[]){for(const e of await readdir(p,{withFileTypes:true})){const n=join(p,e.name);if(e.isDirectory()){if(!e.name.startsWith('.'))await walk(n,a)}else if(n.includes('/semantic-mcp/')&&n.endsWith('.json'))a.push(n)}return a}
for(const kind of['full','full-verified','fixed-full','final-A']){
 const root=out+'live-'+kind;let names;try{names=await readdir(root)}catch{continue}
 for(const name of names){if(name==='summary.json')continue;const dir=join(root,name);let m;try{m=JSON.parse(await readFile(join(dir,'metrics.json'),'utf8'))}catch{continue}
  const files=await walk(join(dir,'workspace'));const queries=[];
  for(const f of files){let v;try{v=JSON.parse(await readFile(f,'utf8'))}catch{continue}if(v.sql)queries.push({path:f,queryId:v.query_id,status:v.status,sql:v.sql,params:v.params,dataset:v.dataset,catalogRevision:v.catalog_revision,metricBindings:v.query_plan?.metric_bindings,timeBindings:v.query_plan?.time_bindings,goalAnchor:v.query_plan?.goal_anchor,verification:v.plan_verification,semanticReceipt:v.query_semantic_receipt})}
  const db=new DatabaseSync(join(dir,'runtime.sqlite'),{readOnly:true});const failures=[];
  for(const r of db.prepare("SELECT id,metadata_json FROM runtime_actions WHERE state='failed' AND result_ref IS NOT NULL").all()){const x=JSON.parse(r.metadata_json);const result=x.runtimeResult;try{const p=JSON.parse(result?.payload?.content??'null');if(p?.toolOutput?.error)failures.push({actionId:r.id,tool:x.toolName,error:p.toolOutput.error})}catch{}}
  const h=db.prepare("SELECT count(*) as n FROM human_loop_requests WHERE status='open'").get();db.close();
  await writeFile(join(dir,'business-evidence.json'),JSON.stringify({queries,toolFailures:failures,waitingForUser:!!h.n,output:m.output,businessAccepted:false},null,2));
  console.log(JSON.stringify({cohort:kind,sample:name,status:m.status,waitingUser:!!h.n,queries:queries.map(q=>({status:q.status,metrics:q.metricBindings,times:q.timeBindings,sql:q.sql,params:q.params,rows:q.dataset?.rows})),toolFailures:failures}).slice(0,4000));
 }
}
