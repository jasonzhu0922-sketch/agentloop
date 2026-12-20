import{spawn}from'node:child_process';import{mkdir,writeFile,readFile}from'node:fs/promises';import{fileURLToPath}from'node:url';
const base=fileURLToPath(new URL('./',import.meta.url)),app='/Users/zhujun/coding/data-agent';
const kind=process.argv[2]??'pilot',rows=[];
let tasks=[];
if(kind==='pilot')for(const arm of['baseline','candidate'])tasks.push({id:'annual',arm,input:'今年营收、销售额、合同金额分别是多少?',resolverOnly:true});
if(kind==='full'||kind==='full-verified'||kind==='v3-A')for(let pair=1;pair<=(kind==='v3-A'?1:3);pair++)for(const arm of['baseline','candidate'])tasks.push({id:'annual-'+pair,pair,arm,input:'今年营收、销售额、合同金额分别是多少?',resolverOnly:true});
if(kind==='fixed-full')for(const arm of['baseline','candidate'])tasks.push({id:'fixed',arm,input:'2025年1月2日，乐从镇那边采集了多少厂家产品的价格？',scenario:'group'});
if(kind==='correction'||kind==='v3-B')for(let pair=1;pair<=3;pair++)for(const arm of['baseline','candidate'])tasks.push({id:'synthetic-'+pair,pair,arm,input:'今年营收、销售额、合同金额分别是多少?',resolverOnly:true,synthetic:true});
if(kind==='v3-counter')for(const[id,input]of[['through-now','今年截至目前的营收是多少？'],['yesterday','昨天的营收是多少？']])for(const arm of['baseline','candidate'])tasks.push({id,arm,input,resolverOnly:true});
if(kind==='countercases')for(const[id,input]of[['fixed','2025年1月2日，乐从镇那边采集了多少厂家产品的价格？'],['yesterday','昨天的营收是多少？'],['month','上月的销售额是多少？'],['recurrence','统计今年每月2日的销售额，按月列出。'],['roles','列出今年签订、上月开票的合同金额，并区分签订日期和开票日期。']])for(const arm of['baseline','candidate'])tasks.push({id,arm,input,resolverOnly:true});
for(const task of tasks){const dir=base+'live-'+kind+'/'+task.id+'-'+task.arm;await mkdir(dir,{recursive:true,mode:0o700});
 const result=await new Promise(resolve=>{const p=spawn(process.execPath,['--env-file-if-exists='+app+'/.env','--import',base+'live-loader.mjs',base+'live-one.mts'],{cwd:base,env:{...process.env,TEMPORAL_KERNEL_ENTRY:base+(task.arm==='candidate'?'candidate-v3':'baseline')+'/package/dist/index.js',TEMPORAL_OUTPUT:dir,TEMPORAL_INPUT:task.input,TEMPORAL_SCENARIO:task.scenario??'demo',TEMPORAL_RESOLVER_ONLY:task.resolverOnly?'1':'0',TEMPORAL_INJECT:task.synthetic?'1':'0'},stdio:['ignore','pipe','pipe']});let stdout='',stderr='';p.stdout.on('data',b=>{stdout+=b;process.stdout.write(b)});p.stderr.on('data',b=>stderr+=b);p.on('exit',(code,signal)=>resolve({code,signal,stdout,stderr}));});
 await writeFile(dir+'/process.json',JSON.stringify(result,null,2));let metrics;try{metrics=JSON.parse(await readFile(dir+'/metrics.json','utf8'))}catch{}
 rows.push({...task,metrics,process:result});await writeFile(base+'live-'+kind+'/summary.json',JSON.stringify(rows,null,2));console.log(JSON.stringify({kind,...task,status:metrics?.status??'harness-failed',code:result.code}));
}
