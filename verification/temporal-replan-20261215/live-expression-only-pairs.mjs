import { spawn } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const out=fileURLToPath(new URL('./',import.meta.url)),app='/Users/zhujun/coding/data-agent';
const reports=[];
for(let pair=1;pair<=3;pair++)for(const arm of ['baseline','candidate']){
 const dir=out+`live-expression-only/pair-${pair}-${arm}`;await mkdir(dir,{recursive:true,mode:0o700});
 const entry=arm==='baseline'?app+'/node_modules/@zhujun/agentloop/dist/index.js':out+'candidate-expression-only/package/dist/index.js';
 const result=await new Promise(resolve=>{const p=spawn(process.execPath,['--env-file-if-exists='+app+'/.env','--import',out+'live-kernel-loader.mjs',out+'live-business.mts'],{cwd:app,env:{...process.env,TEMPORAL_KERNEL_ENTRY:entry,TEMPORAL_SAMPLE_OUTPUT:dir},stdio:['ignore','pipe','pipe']});let stdout='',stderr='';p.stdout.on('data',b=>{stdout+=b;process.stdout.write(b)});p.stderr.on('data',b=>{stderr+=b});p.on('exit',(code,signal)=>resolve({code,signal,stdout,stderr}));});
 await writeFile(dir+'/process.json',JSON.stringify(result,null,2));
 let metrics;try{metrics=JSON.parse(await readFile(dir+'/metrics.json'))}catch{}
 reports.push({pair,arm,...result,metrics});await writeFile(out+'live-expression-only/pairs.json',JSON.stringify(reports,null,2));console.log(JSON.stringify({pair,arm,exit:result.code,status:metrics?.status??'harness-failed'}));
}
