import test from 'node:test';
import assert from 'node:assert/strict';
import {parseBrowserCommand} from '../src/command-contract.ts';
import {OriginGuard} from '../src/origin-guard.ts';
test('model command contract excludes host binding, credentials, local file operations and provider changes',()=>{
 assert.throws(()=>parseBrowserCommand({command:'open',args:['https://example.test','--wait-until','load']}),/browser_flag_not_available/);
 for(const command of ['connect','auth','cookies','storage','network','chat','eval','download','upload','screenshot'])assert.throws(()=>parseBrowserCommand({command,args:[]}));
 for(const args of [['--session','other'],['--cdp','9222'],['--profile','Default'],['--executable-path','/bin/sh'],['--allowed-domains','*'],['--filename','/tmp/out']])assert.throws(()=>parseBrowserCommand({command:'snapshot',args}));
 assert.throws(()=>parseBrowserCommand({command:'get',args:['cdp-url']}));assert.throws(()=>parseBrowserCommand({command:'skills',args:['get','core','--ref','../../x']}));
 assert.doesNotThrow(()=>parseBrowserCommand({command:'wait',args:['--fn','/receipt/.test(document.body.innerText)']}));
});
test('empty site list is unrestricted HTTP(S), populated list matches protocol and port exactly',()=>{
 const open=new OriginGuard([],()=>{}),scoped=new OriginGuard(['https://example.test'],()=>{});
 assert.ok(open.permitted('http://another.test:8080/x'));assert.ok(scoped.permitted('https://example.test/x'));
 for(const url of ['http://example.test','https://example.test:8443','https://other.test','file:///tmp/a','chrome://settings'])assert.equal(scoped.permitted(url),false);
});

test('malformed observed commands fail before dispatch with usable syntax',()=>{
 for(const [command,args] of [['find',['text','钢铁价格指数']],['find',['role','button','text','下载']],['find',['text','铁矿石','nth','2']],['get',['text']],['get',['html']],['fill',['@e1']],['wait',[]],['snapshot',['--selector']]] as const){
   assert.throws(()=>parseBrowserCommand({command,args}),e=>e instanceof Error&&e.message.includes('use '));
 }
 for(const [command,args] of [['find',['text','钢铁价格指数','text']],['find',['role','button','click','--name','下载']],['get',['text','body']],['snapshot',['--selector','main']],['fill',['@e1','-3.33']],['wait',['--fn','/ready/.test(document.body.innerText)']]] as const)assert.doesNotThrow(()=>parseBrowserCommand({command,args}));
});

test('Desktop Skill and served guide use the bound tool and the same argument contract',async()=>{
 const {agentBrowserInstallation}=await import('../src/installation.ts');
 const {desktopBrowserGuide}=await import('../src/host-guide.ts');
 const {readFile}=await import('node:fs/promises');
 const installed=await agentBrowserInstallation();
 const skill=await readFile(installed.skillDirectory+'/SKILL.md','utf8'),guide=desktopBrowserGuide(installed.version);
 assert.match(skill,/browser_command/);assert.match(skill,/separate workspace environment/);
 assert.doesNotMatch(skill,/Bash\(|npm i|skills get electron/);
 assert.match(guide,/get text <selector>/);assert.match(guide,/find needs a locator AND an action/);
 assert.match(guide,/snapshot without -i includes visible text/);assert.match(guide,/not screenshot pixels/);
 assert.doesNotMatch(guide,/agent-browser --session|agent-browser eval|agent-browser install/);
});
