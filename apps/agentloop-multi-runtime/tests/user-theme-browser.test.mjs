import assert from 'node:assert/strict';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {createWebServer} from '../web/server.mjs';
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const evidence=fileURLToPath(new URL('../../../docs/verification/multi-agent-platform-20261205/user-blue-theme/',import.meta.url));
test('login/register and user workspace render blue and white; legacy purple preferences migrate and fresh green selection persists',{skip:!existsSync(chrome)},async()=>{
 const server=createWebServer();server.listen(0,'127.0.0.1');await once(server,'listening');
 const browser=await chromium.launch({executablePath:chrome,headless:true});
 try{
 await mkdir(evidence,{recursive:true});const origin='http://127.0.0.1:'+server.address().port;
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await page.goto(origin+'/login');await page.locator('#auth-submit').waitFor();
 await page.getByText('玄武',{exact:false}).first().waitFor();
 assert.equal(await page.locator('#auth-submit').evaluate(node=>getComputedStyle(node).backgroundColor),'rgb(36, 116, 232)');
 await page.screenshot({path:evidence+'login-desktop.png',fullPage:true});
 await page.locator('#auth-mode-toggle').click();await page.getByRole('heading',{name:'创建账号',exact:true}).waitFor();
 await page.screenshot({path:evidence+'register-desktop.png',fullPage:true});
 await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 await page.screenshot({path:evidence+'register-mobile.png',fullPage:true});
 await page.goto(origin+'/login');await page.screenshot({path:evidence+'login-mobile.png',fullPage:true});
 await page.setViewportSize({width:1440,height:1000});
 await page.addInitScript(()=>{sessionStorage.setItem('agentloop.multi-runtime.auth-token.v1','synthetic-theme');if(!localStorage.getItem('theme-test-initialized')){localStorage.setItem('agentloop.multi-runtime.theme.v1','purple');localStorage.setItem('theme-test-initialized','1');}});
 await page.route(url=>url.pathname.startsWith('/api/'),async route=>{
 const path=new URL(route.request().url()).pathname;
 const body=path.endsWith('/auth/me')?{user:{id:'theme-user',email:'theme@example.test'},tenant:{id:'theme-tenant'}}:
 path.endsWith('/agents')?{agents:[{agentId:'general-agent',displayName:'通用助手',description:'写作、整理资料与日常工作'},{agentId:'hr-agent',displayName:'HR Agent',description:'按授权处理人事资料与员工服务'},{agentId:'report-agent',displayName:'Report Agent',description:'按授权生成经营分析报告'}]}:
 path.endsWith('/models')?{models:[{key:'synthetic',displayName:'合成验证模型'}]}:path.endsWith('/conversations')?{conversations:[{id:'monthly',agentId:'general-agent',title:'月度经营分析与业务进度汇总',runCount:4,createdAt:Date.now()-86400000,updatedAt:Date.now()-600000},{id:'meeting',agentId:'general-agent',title:'产品会议纪要整理',runCount:2,createdAt:Date.now()-86400000,updatedAt:Date.now()-86400000},{id:'notes',agentId:'general-agent',title:'一些想法，慢慢展开',runCount:1,createdAt:Date.now()-172800000,updatedAt:Date.now()-172800000}],hasMore:false}:path.includes('/conversations/')?{turns:[]}:{};
 await route.fulfill({json:body});});
 await page.goto(origin+'/app');await page.waitForFunction(()=>document.querySelector('#model-select')?.options.length>1);
 assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
 assert.equal(await page.evaluate(()=>localStorage.getItem('agentloop.multi-runtime.theme.v1')),'light');
 assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--brand').trim()),'#2474e8');
 await page.getByRole('button',{name:'月度经营分析与业务进度汇总',exact:false}).waitFor();
 const cards=await page.locator('.session-wrap').evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().width));assert.ok(Math.max(...cards)-Math.min(...cards)<1);
 assert.equal(await page.getByText('空会话',{exact:true}).count(),0);
 await page.getByRole('button',{name:'月度经营分析与业务进度汇总',exact:false}).click();
 await page.waitForFunction(()=>document.querySelector('[data-session="monthly"]')?.getAttribute('aria-current')==='true');
 const remove=page.locator('[data-delete-session="meeting"]');await remove.focus();await page.waitForFunction(()=>getComputedStyle(document.querySelector('[data-delete-session="meeting"]')).opacity==='1');
 await page.locator('#input').focus();await page.mouse.move(900,400);
 await page.screenshot({path:evidence+'workspace-blue.png',fullPage:true});
 await page.locator('.sidebar').screenshot({path:evidence+'history-cards.png'});
 await page.locator('#agent-picker-trigger').click();await page.locator('#agent-picker').waitFor();await page.screenshot({path:evidence+'agent-picker-blue.png',fullPage:true});
 await page.getByRole('button',{name:'关闭助手选择',exact:true}).click();
 await page.locator('#theme-toggle').click();assert.equal(await page.locator('html').getAttribute('data-theme'),'green');
 await page.reload();await page.locator('#agent-picker-trigger').waitFor();assert.equal(await page.locator('html').getAttribute('data-theme'),'green');
 await page.screenshot({path:evidence+'workspace-green.png',fullPage:true});
 await page.locator('#theme-toggle').click();assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
 await page.locator('#theme-toggle').click();assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
 await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
 await page.screenshot({path:evidence+'workspace-mobile.png',fullPage:true});
 assert.deepEqual(errors,[]);
 }finally{await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
