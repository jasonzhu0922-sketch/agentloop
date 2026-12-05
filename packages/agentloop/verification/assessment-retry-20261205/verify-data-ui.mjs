import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
const root=process.env.ASSESSMENT_CONSUMER_ROOT ?? '/private/tmp/assessment-consumer-20261205';
const require=createRequire(join(root,'package.json'));
const {chromium}=require('playwright-core');
const out=resolve(import.meta.dirname);
const run={id:'assessment-fixture',conversationId:'assessment',input:'最近一年各生产线的计划产量和合格产量趋势',status:'running',createdAt:Date.now()-600000,modelKey:'fixture',
 assessment:{status:'incomplete',label:'评估未完成',checkpointId:'checkpoint',candidateOutput:'已保存的候选答案：\n\n| 生产线 | 计划产量 | 合格产量 |\n|---|---:|---:|\n| 生产线1 | 2400 | 2320 |\n| 生产线2 | 1800 | 1750 |',retryable:true,retrying:false}};
const artifact={id:'fixture.csv',name:'趋势.csv',path:'趋势.csv',title:'生产线趋势明细',role:'stage',mimeType:'text/csv',bytes:128,previewable:true};
let retries=0,messages=0;
const errors=[];
const browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
try {
 const page=await browser.newPage({viewport:{width:1440,height:1000}});
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async route=>{
  const url=new URL(route.request().url()),path=url.pathname;
  if(url.origin!=='https://data-agent.test')return route.abort();
  let json;
  if(path==='/api/auth/me')json={user:{displayName:'评估恢复验证',roles:['analyst']}};
  else if(path==='/api/scenarios')json={default_scenario_id:'group',scenarios:[{id:'group',name:'集团'}]};
  else if(path==='/api/config')json={defaultModelKey:'fixture',models:[{key:'fixture',displayName:'隔离验证模型'}]};
  else if(path==='/api/sample-questions')json={questions:[]};
  else if(path==='/api/conversations')json={conversations:[{id:'assessment',title:run.input}],hasMore:false};
  else if(path==='/api/conversations/assessment')json={conversation:{id:'assessment'},runs:[run]};
  else if(path==='/api/runs/assessment-fixture/events')return route.fulfill({contentType:'text/event-stream',body:`event: snapshot\nid: 1\ndata: ${JSON.stringify({run,events:[],humanLoop:null,artifacts:[artifact]})}\n\n`});
  else if(path==='/api/runs/assessment-fixture/assessment-retry'){
   retries++;run.status='completed';run.output=run.assessment.candidateOutput;delete run.assessment;run.finishedAt=Date.now();json={run};
  } else if(path==='/api/runs/assessment-fixture')json={run,events:[],humanLoop:null,artifacts:[artifact]};
  else if(path==='/api/messages'){messages++;json={};}
  else {
   const file=path==='/'?'index.html':path.slice(1);
   try {return await route.fulfill({body:await readFile(join(root,'web',file)),contentType:file.endsWith('.css')?'text/css':file.endsWith('.js')?'text/javascript':file.endsWith('.png')?'image/png':'text/html'});}
   catch {return route.fulfill({status:404,body:''});}
  }
  return route.fulfill({json});
 });
 await page.goto('https://data-agent.test/');
 await page.locator('.history-open').click();
 await page.getByRole('button',{name:'只重试评估',exact:true}).waitFor();
 assert.match(await page.locator('.assessment-draft').innerText(),/尚未通过评估/);
 assert.equal(await page.locator('.assessment-draft tbody tr').count(),2);
 assert.match(await page.locator('.answer-artifacts-title').innerText(),/评估未完成/);
 assert.equal(await page.locator('.assistant-title strong').textContent(),'评估未完成');
 await page.screenshot({path:join(out,'data-agent-incomplete.png'),fullPage:true});
 await page.getByRole('button',{name:'只重试评估',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('.assistant-title strong')?.textContent==='已完成');
 assert.equal(await page.locator('.assessment-draft').count(),0);
 assert.equal(retries,1);assert.equal(messages,0);assert.deepEqual(errors,[]);
 await page.screenshot({path:join(out,'data-agent-retried.png'),fullPage:true});
 await writeFile(join(out,'ui-result.json'),JSON.stringify({retries,messages,errors,draftTableRows:2,statusBefore:'评估未完成',statusAfter:'已完成'},null,2));
 console.log('Assessment draft and retry UI passed; no message/query request was issued.');
} finally {await browser.close();}
