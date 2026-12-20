// Read-only local Redis diagnosis. No model call, record mutation or effect replay.
import { RuntimeRedisClient } from '../../packages/agentloop/src/storage/runtime-redis-client.ts';
import { unchangedInvocationReceiptIdentity } from '../../packages/agentloop/src/runtime/execution-progress.ts';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const requested=process.argv[2];
if(!/^[a-f0-9]{8}$/.test(requested??''))throw Error('Expected an eight-character Run prefix');
const redis=new RuntimeRedisClient('redis://127.0.0.1:6379');
const hash=value=>createHash('sha256').update(value).digest('hex');
try{
  const encoded=Buffer.from('"'+requested).toString('base64url');
  let cursor='0',matches=[];
  do{const page=await redis.sendCommand(['SCAN',cursor,'MATCH',`*native-v2:i:runs:id:${encoded}*`,'COUNT','10000']);
    cursor=page[0];matches.push(...page[1].filter(key=>key.endsWith(':members')));}while(cursor!=='0');
  if(matches.length!==1)throw Error(`Expected one Run index, found ${matches.length}`);
  const index=matches[0],prefix=index.split(':i:runs:id:')[0];
  const runId=JSON.parse(Buffer.from(index.split(':i:runs:id:')[1].slice(0,-8),'base64url').toString());
  const row=async key=>JSON.parse(await redis.sendCommand(['HGET',key,'data']));
  const run=await row(`${prefix}:r:runs:${hash(JSON.stringify([runId]))}`);
  const keys=await redis.sendCommand(['ZRANGE',`${prefix}:events:${Buffer.from(runId).toString('base64url')}`,'0','-1']);
  const events=[];
  for(let i=0;i<keys.length;i+=200)events.push(...await Promise.all(keys.slice(i,i+200).map(row)));
  const result={run,eventCount:events.length,tools:[],contexts:[],models:[],failures:[],reviews:[]};
  for(const event of events){const data=JSON.parse(event.payload_json);
    if(event.type==='tool.planned'){
      const args=data.arguments;
      result.tools.push({seq:event.seq,id:data.toolCallId,step:data.step,tool:data.toolName,argumentKeys:Object.keys(args??{}),
        command:args?.command,argumentHash:hash(JSON.stringify([data.toolName,args])),argumentCharacters:JSON.stringify(args).length,
        call:{id:data.toolCallId,name:data.toolName,arguments:args}});
    }
    if(['tool.completed','tool.failed','tool.rejected'].includes(event.type)){
      const selected=result.tools.find(item=>item.id===data.toolCallId);
      if(selected){let value;try{value=JSON.parse(data.result);}catch{}
        const evidence={...data,toolCallId:data.toolCallId,toolName:data.toolName,result:data.result??'',
          invocationStatus:data.invocationStatus??data.toolReceipt?.invocation?.status,
          operationStatus:data.operationStatus??data.toolReceipt?.operation?.status,resultRef:data.resultRef??data.toolReceipt?.result?.ref};
        Object.assign(selected,{resultSeq:event.seq,exitCode:value?.exitCode,code:data.code,
          resultHash:typeof data.result==='string'?hash(data.result):undefined,
          stdoutHash:value?.stdoutRef?.sha256??(typeof value?.stdout==='string'?hash(value.stdout):undefined),
          receipt:value?.executionReceipt,fileChanges:value?.fileChanges?.length,
          observation:data.runtimeObservation,repeatDiagnosticIdentity:unchangedInvocationReceiptIdentity(evidence,selected.call)});
        delete selected.call;
      }
    }
    if(event.type==='context.assembled')result.contexts.push({seq:event.seq,...data.decisionWorkingSet,projectedMessages:data.projectedMessageCount});
    if(event.type==='model.request.completed')result.models.push({seq:event.seq,phase:data.phase,step:data.step,durationMs:data.durationMs,usage:data.usage});
    if(event.type==='recovery.proposal_rejected')result.failures.push({seq:event.seq,code:data.code,feedback:data.feedback,
      executions:data.proposal?.plan?.leaves?.map(leaf=>leaf.execution),diagnostics:data.correction?.diagnostics});
    if(['runtime.observation_synthesis_requested','runtime.review_snapshot.created','loop.provisional_output_observed'].includes(event.type))
      result.reviews.push({seq:event.seq,type:event.type,step:data.step,reason:data.reason??data.snapshot?.reason,basis:data.basis});
  }
  for(const tool of result.tools)delete tool.call;
  result.boundary='Local read-only committed-event diagnosis. Hashes compare transport content only; no source-equivalence, execution replay or business acceptance is implied.';
  await writeFile(resolve(import.meta.dirname,`${requested}-summary.json`),JSON.stringify(result,null,2));
  console.log(JSON.stringify({runId:run.id,status:run.status,goal:run.input,errorCode:run.error_code,eventCount:events.length,tools:result.tools.length,
    models:result.models.length,inputTokens:result.models.reduce((n,event)=>n+(event.usage?.inputTokens??0),0),failures:result.failures}));
  for(const tool of result.tools)console.log(JSON.stringify({step:tool.step,tool:tool.tool,command:tool.command,exitCode:tool.exitCode,code:tool.code,
    arguments:tool.argumentHash.slice(0,12),output:tool.resultHash?.slice(0,12),repeatEligible:!!tool.repeatDiagnosticIdentity}));
  console.log(JSON.stringify({lastContext:result.contexts.at(-1),reviews:result.reviews.slice(-8)}));
}finally{await redis.close();}
