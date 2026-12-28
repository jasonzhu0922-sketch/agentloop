import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startDesktop } from '../../apps/agentloop-desktop/src/application.ts';
import { fixtureAuth } from '../../apps/agentloop-desktop/tests/fixtures/auth.ts';
import { modelPort } from '../../packages/agentloop-local-runtime/tests/fixtures/models.ts';
const root=await mkdtemp(join(tmpdir(),'browser-ui-probe-'));await mkdir(join(root,'skills'));
let app,browser;
try {
 app=await startDesktop({mode:'development',dataDirectory:join(root,'data'),bundledSkillDirectories:[join(root,'skills')],models:modelPort(),cloudAuth:fixtureAuth(),openBrowser:false,browserUse:{python:process.env.BROWSER_USE_TEST_PYTHON,chrome:process.env.BROWSER_USE_TEST_CHROME,headless:true}});
 browser=await chromium.launch({executablePath:process.env.BROWSER_USE_TEST_CHROME,headless:true});const page=await browser.newPage({viewport:{width:1280,height:960}});const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.goto(app.origin+'/login');await page.locator('#auth-email').fill('test@example.test');await page.locator('#auth-password').fill('fixture-password-12345');await page.locator('#auth-submit').click();await page.waitForURL(app.origin+'/');
 await page.locator('#model-settings-open').click();await page.locator('[data-settings-tab=browser]').click();await page.locator('[data-browser-settings]').waitFor();
 await page.getByRole('checkbox',{name:'启用浏览器控制'}).check();await page.getByRole('textbox',{name:'允许操作的网站'}).fill('http://127.0.0.1:41999');await page.getByRole('button',{name:'保存浏览器设置'}).click();
 await page.getByRole('button',{name:'启动并连接专用 Chrome'}).click();await page.getByText('已连接专用 Chrome',{exact:false}).waitFor();
 await page.screenshot({path:new URL('./desktop-browser-settings.png',import.meta.url).pathname,fullPage:true});
 await page.getByRole('checkbox',{name:'启用浏览器控制'}).uncheck();await page.getByRole('button',{name:'保存浏览器设置'}).click();await page.getByText('当前未连接浏览器。',{exact:true}).waitFor();
 await page.locator('[data-settings-tab=general]').click();await page.locator('[data-settings-tab=browser]').click();await page.getByText('当前未连接浏览器。',{exact:true}).waitFor();assert.equal(await page.getByRole('checkbox',{name:'启用浏览器控制'}).isChecked(),false);assert.deepEqual(errors,[]);
 await writeFile(new URL('./ui-probe.json',import.meta.url),JSON.stringify({realDesktopServer:true,fixtureAccountOnly:true,realBrowserUI:true,saveConnectDisable:true,navigationAfterSave:true,pageErrors:errors,realModel:false},null,2));
 console.log('Desktop browser UI: save, connect, disable and navigate passed');
} finally {await browser?.close();if(app&&!app.existing)await app.close();await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
