import {DatabaseSync} from 'node:sqlite';
import {readFile,readdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const root=new URL('.',import.meta.url).pathname;
for(const file of (await readdir(root)).filter(f=>/^(plan|goal)-.*\.json$/.test(f))){
 const report=JSON.parse(await readFile(join(root,file),'utf8'));if(!report.runId||!report.toolActions)continue;
 const dir=join(root,'private',file.slice(0,-5)),calls=new Map();
 for(const response of (await readdir(dir)).filter(f=>/^response-\d+\.json$/.test(f))){
  const r=JSON.parse(await readFile(join(dir,response),'utf8'));for(const c of r.toolCalls??[])calls.set(c.id,c.arguments);
 }
 const db=new DatabaseSync(join(dir,'runtime.sqlite'),{readOnly:true});
 try{
 const rows=db.prepare('SELECT id,step_id,state,metadata_json FROM runtime_actions WHERE run_id=? AND kind=?').all(report.runId,'tool_call');
 report.toolActions=rows.map(r=>{const m=JSON.parse(r.metadata_json),raw=calls.get(m.toolCallId)??m.arguments,args=raw&&typeof raw==='object'?{...raw}:undefined;
  if(args)delete args._agentloopContext;
  return{actionId:r.id,stepId:r.step_id,state:r.state,tool:m.toolName,argumentKeys:args?Object.keys(args):undefined,
   argumentSha256:args?createHash('sha256').update(JSON.stringify(args,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort()):v)).digest('hex'):undefined};});
 const count={};for(const a of report.toolActions){if(a.state!=='succeeded'||!a.argumentSha256)continue;const k=JSON.stringify([a.tool,a.argumentSha256]);count[k]=(count[k]??0)+1;}
 report.duplicates=Object.entries(count).filter(([,n])=>n>1);report.argumentIdentity='reconciled_model_call_arguments_excluding_runtime_context';
 await writeFile(join(root,file),JSON.stringify(report,null,2));
 }finally{db.close();}
}
