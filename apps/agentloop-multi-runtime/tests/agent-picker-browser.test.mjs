import assert from 'node:assert/strict';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {createWebServer} from '../web/server.mjs';
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const catalog=[{agentId:'general-agent',displayName:'通用助手',description:'从想法和资料开始，完成日常工作。'},{agentId:'hr-agent',displayName:'人事助手',description:'处理人事资料、薪资确认和员工服务。'},{agentId:'report-agent',displayName:'经营报告',description:'基于授权数据生成正式经营分析报告。'}];
for(const count of [0,1,3])test(`Agent workspace with ${count} authorized choices keeps selection explicit and histories isolated`,{skip:!existsSync(chrome)},async()=>{
 const server=createWebServer();server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await chromium.launch({executablePath:chrome,headless:true});
 try{
 const page=await browser.newPage({viewport:{width:1440,height:1000}});const errors=[],tasks=[],models=[];page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(()=>sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1','fixture'));
 await page.route(url=>url.pathname.startsWith('/api/'),async route=>{const r=route.request(),u=new URL(r.url());let body={};
 if(u.pathname.endsWith('/auth/me'))body={user:{id:'owner',email:'synthetic@example.test'},tenant:{id:'tenant'}};
 else if(u.pathname.endsWith('/agents'))body={agents:catalog.slice(0,count)};
 else if(u.pathname.endsWith('/models')){models.push(u.searchParams.get('agentId'));body={models:[{key:'fixture',displayName:'Synthetic model'}]};}
 else if(u.pathname.endsWith('/conversations'))body={conversations:catalog.slice(0,count).map((a,i)=>({id:'c'+i,title:a.displayName+'的历史',agentId:a.agentId,createdAt:Date.now(),updatedAt:Date.now()-i,runCount:1,lastStatus:'completed'})),hasMore:false};
 else if(/\/conversations\/c/.test(u.pathname))body={turns:[]};
 else if(u.pathname==='/api/v3/tasks'){tasks.push(r.postDataJSON());body={assignment:{id:'a',runtimeId:'host',remoteRunId:'run',status:'accepted'}};}
 else if(u.pathname.endsWith('/artifacts'))body={artifacts:[]};else if(u.pathname.endsWith('/rounds'))body={rounds:[]};else if(u.pathname.endsWith('/messages'))body={messages:[]};else if(u.pathname.endsWith('/events'))body={events:[]};else if(u.pathname==='/api/v1/assignments/a')body={assignment:{id:'a',runtimeId:'host',remoteRunId:'run',status:'completed'},run:{status:'completed',remoteRunId:'run',output:'fixture completed'}};
 await route.fulfill({json:body});});
 await page.goto('http://127.0.0.1:'+server.address().port+'/app');await page.waitForFunction(()=>document.querySelector('#model-select')?.options.length>1);
 assert.equal(await page.getByRole('link',{name:'平台管理',exact:true}).count(),0);
 assert.equal(await page.locator('a[href*="admin"]').count(),0);
 if(count>0) await page.getByRole('button',{name:'通用助手的历史',exact:false}).first().waitFor();
 if(count===0){assert.equal(await page.locator('#agent-picker-trigger').isDisabled(),true);assert.equal(await page.locator('#input').isDisabled(),true);assert.equal(await page.locator('#submit').isDisabled(),true);await page.getByRole('heading',{name:'还没有可用的助手'}).waitFor();}
 else if(count===1){assert.equal(await page.locator('#agent-picker-trigger').getAttribute('aria-haspopup'),null);await page.locator('.agent-workspace-card').click();assert.equal(await page.locator('#agent-picker').isVisible(),false);await page.screenshot({path:'/tmp/platform-agent-single-20261205.png',fullPage:true});}
 else{
 await page.locator('#input').fill('General draft remains here');
 const track=page.locator('.agent-workspace-track');
 await page.locator('.agent-workspace-viewport').hover();
 await page.waitForFunction(()=>document.querySelector('.agent-workspace-track').getAnimations().some(a=>a.playState==='running'));
 await page.mouse.move(900,400);
 const paused=await track.evaluate(node=>getComputedStyle(node).transform);
 await page.waitForTimeout(250);assert.equal(await track.evaluate(node=>getComputedStyle(node).transform),paused);
 assert.equal(await page.locator('#agent-select').inputValue(),'general-agent');assert.equal(await page.locator('#input').inputValue(),'General draft remains here');
 await page.locator('.agent-workspace-viewport').hover();
 await page.waitForFunction(()=>document.querySelector('.agent-workspace-track').style.transform==='translateX(-100%)');
 // Reaching the last card reverses direction without selecting any Agent.
 await page.waitForFunction(()=>document.querySelector('.agent-workspace-track').style.transform==='translateX(-200%)');
 await page.waitForFunction(()=>document.querySelector('.agent-workspace-track').style.transform==='translateX(-100%)');
 await page.mouse.move(900,400);
 await page.emulateMedia({reducedMotion:'reduce'});await page.locator('.agent-workspace-viewport').hover();
 const reduced=await track.evaluate(node=>getComputedStyle(node).transform);
 await page.waitForTimeout(1400);assert.equal(await track.evaluate(node=>getComputedStyle(node).transform),reduced);
 await page.mouse.move(900,400);await page.emulateMedia({reducedMotion:'no-preference'});
 await page.screenshot({path:'/tmp/agent-carousel-hover.png'});
 await page.locator('.agent-workspace-card[data-agent-id="hr-agent"]').click();
 await page.getByRole('button',{name:'人事助手的历史',exact:false}).first().waitFor();assert.equal(await page.locator('#agent-select').inputValue(),'hr-agent');
 // Keyboard browsing shares the same explicit selection path and restores the saved draft.
 await page.waitForFunction(()=>document.querySelector('.agent-workspace-viewport').getAttribute('aria-busy')==='false');
 await page.locator('.agent-workspace-viewport').focus();await page.keyboard.press('ArrowLeft');await page.keyboard.press('Enter');
 await page.getByRole('button',{name:'通用助手的历史',exact:false}).first().waitFor();assert.equal(await page.locator('#input').inputValue(),'General draft remains here');
 await page.locator('#agent-picker-trigger').click();await page.locator('#agent-picker').waitFor();assert.equal(await page.locator('.agent-choice').count(),3);
 await page.screenshot({path:'/tmp/platform-agent-picker-20261205.png',fullPage:true});
 await page.locator('#agent-picker').getByRole('button',{name:'切换到人事助手'}).click();await page.getByRole('button',{name:'人事助手的历史',exact:false}).first().waitFor();
 assert.equal(await page.locator('#input').inputValue(),'');
 assert.equal(await page.getByRole('button',{name:'通用助手的历史',exact:false}).count(),0);assert.equal(await page.getByRole('button',{name:'经营报告的历史',exact:false}).count(),0);
 await page.locator('#agent-picker-trigger').click();await page.locator('#agent-search').fill('报告');assert.equal(await page.locator('.agent-choice').count(),1);await page.locator('#agent-picker').getByRole('button',{name:'切换到经营报告'}).click();await page.getByRole('button',{name:'经营报告的历史',exact:false}).first().waitFor();
 assert.equal(await page.locator('#agent-select').inputValue(),'report-agent');assert.ok(models.includes('hr-agent'));assert.ok(models.includes('report-agent'));
 await page.locator('#model-select').selectOption('fixture');await page.locator('#input').fill('Synthetic report task');await page.locator('#submit').click();await page.waitForFunction(()=>document.querySelector('#input').value==='');assert.equal(tasks[0].agentId,'report-agent');
 await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'切换助手',exact:true}).click();await page.locator('#agent-picker').getByRole('button',{name:'切换到通用助手'}).click();assert.equal(await page.locator('#agent-select').inputValue(),'general-agent');assert.equal(await page.locator('#input').inputValue(),'General draft remains here');assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 }
 assert.deepEqual(errors,[]);
 }finally{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
