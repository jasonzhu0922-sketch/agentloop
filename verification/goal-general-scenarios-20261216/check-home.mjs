import {chromium} from 'playwright-core';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const root=new URL('.',import.meta.url).pathname;
const browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
const results=[];
try{for(const id of process.argv.slice(2)){
 const dir=join(root,'private',id),file=join(dir,'index.html');const html=await readFile(file,'utf8');
 const page=await browser.newPage();const external=[],errors=[];
 await page.route('**/*',async route=>{if(/^https?:/.test(route.request().url())){external.push(route.request().url().replace(/\?.*/,''));await route.abort();}else await route.continue();});
 page.on('pageerror',error=>errors.push(error.message.slice(0,300)));
 const layouts=[];
 for(const [width,height]of [[1440,1000],[390,844]]){
  await page.setViewportSize({width,height});await page.goto(pathToFileURL(file).href);await page.evaluate(()=>document.fonts.ready);
  const state=await page.evaluate(()=>({title:document.title,h1:document.querySelector('h1')?.textContent,
   headings:[...document.querySelectorAll('h2,h3')].map(e=>e.textContent.trim()),
   overflow:document.documentElement.scrollWidth>innerWidth,bodyWidth:document.documentElement.scrollWidth,
   navigation:!!document.querySelector('nav'),lang:document.documentElement.lang}));
  await page.screenshot({path:join(dir,`home-${width}.png`),fullPage:true});
  const cta=page.getByRole('link',{name:/预约/}).or(page.getByRole('button',{name:/预约/})).first();
  let contactNavigation=false;
  if(await cta.count()){await cta.click();await page.waitForTimeout(800);contactNavigation=await page.evaluate(()=>{
   const e=document.querySelector(location.hash||'#contact');if(!e)return false;const r=e.getBoundingClientRect();return r.top<innerHeight&&r.bottom>0;
  });}
  layouts.push({width,...state,contactNavigation});
 }
 results.push({id,externalRequests:[...new Set(external)],pageErrors:errors,inlineStyle:/<style[\s>]/i.test(html),inlineScript:/<script[\s>]/i.test(html),layouts});await page.close();
}}finally{await browser.close();}
await writeFile(join(root,'home-checks.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results));
