import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { ComputerExecutor, prepareRuntimeExecutor, runtimeExecutorOptions } from '@zhujun/agentloop';
import { bitmap, fixture } from './fixture.ts';

test('packaged prototype validates the actual offline flow, not just markup or a reported pass', async t => {
  const { module } = await fixture(t);
  const check = (await module.prepare({})).runOptions!.checkArtifact!;
  const html = `<!doctype html><meta charset="utf-8">
    <main><button id="product" onclick="show('detail')">咖啡</button></main>
    <section id="detail" hidden><button id="choose" onclick="show('sizes')">规格</button></section>
    <section id="sizes" hidden><button id="large" onclick="show('cart')">大杯</button></section>
    <section id="cart" hidden><span id="quantity">1</span><span id="amount">¥18</span>
      <button id="add" onclick="quantity.textContent=2;amount.textContent='¥36'">+</button>
      <button id="order" onclick="show('confirmOrder')">确认</button></section>
    <section id="confirmOrder" hidden><button id="pay" onclick="show('done')">支付</button></section>
    <section id="done" hidden>支付成功</section>
    <script>function show(id){document.querySelectorAll('section,main').forEach(el=>el.hidden=el.id!==id)}</script>`;
  const steps = [
    {click:'#product',expect:'#detail'}, {click:'#choose',expect:'#sizes'},
    {click:'#large',expect:'#amount',text:'¥18'}, {click:'#add',expect:'#quantity',text:'2'},
    {expect:'#amount',text:'¥36'}, {click:'#order',expect:'#confirmOrder'}, {click:'#pay',expect:'#done',text:'支付成功'},
  ];
  const verify = (source: string, plan?: unknown) => {
    const content = Buffer.from(source);
    return check({ path:'coffee.html', content, sha256:createHash('sha256').update(content).digest('hex'), bytes: content.length,
      readCompanion:async suffix => { assert.equal(suffix, '.check.json'); return plan ? Buffer.from(JSON.stringify(plan)) : undefined; } });
  };
  await verify(html, {steps});
  // A designer can describe the action and the resulting state on separate lines.
  const split = steps.flatMap(({click, ...assertion}) => click ? [{click}, assertion] : [assertion]);
  await verify(html, {steps:split});
  const quantity = '<button id="plus" onclick="this.textContent=+this.textContent+1">0</button>';
  const sequence = Array.from({length:17}, (_,i) => [{click:'#plus'},{expect:'#plus',text:String(i+1)}]).flat();
  await verify(quantity, {steps:sequence});
  await assert.rejects(verify(quantity, {steps:sequence.slice(0,-1).concat({expect:'#plus',text:'99'})}), /第 34 步.*显示值/);
  await assert.rejects(verify(quantity, {steps:Array(33).fill({click:'#plus',expect:'#plus'})}), /第 33 步.*click.*32/);
  await assert.rejects(verify(quantity, {steps:Array(33).fill({expect:'#plus'})}), /第 33 步.*expect.*32/);
  await assert.rejects(verify(quantity, {steps:[{fill:'#plus',expect:'#plus'}]}), /第 1 步.*value/);
  await assert.rejects(verify(quantity, {steps:[{click:'#plus',text:'1'}]}), /第 1 步.*expect/);
  await verify(html, {steps:[{click:'#product'}, {click:'#choose'}, {expect:'#sizes'}]});
  await assert.rejects(verify(html, {steps:[{click:'#product'}, {click:'#missing'}, {expect:'#sizes'}]}), /第 2 步.*控件/);
  await assert.rejects(verify(html, {steps:[{click:'#product'}, {expect:'#detail',text:'错误'}]}), /第 2 步.*显示值/);
  await assert.rejects(verify(html, {steps:[...steps, {click:'#done'}]}), /check.json.*第 8 步.*expect/);
  await assert.rejects(verify('<button id="dead">无响应</button>', {steps:[{click:'#dead'},{expect:'#dead'}]}), /未验证到变化/);
  await assert.rejects(verify(html + '<span id="amount"></span>', {steps}), /重复 id #amount/);
  await verify('<h1>静态视觉稿</h1>');
  await assert.rejects(verify(html), /check.json/);
  await assert.rejects(verify('<button id="dead">无响应</button>', {steps:[{click:'#dead',expect:'#dead'}]}), /未验证到变化/);
  await assert.rejects(verify(html.replace('¥36','¥34'), {steps}), /第 5 步.*显示值/);
  await assert.rejects(verify(html.replace('function show', '</script>const source="${photo}";function show'), {steps}), /模板变量/);
  await assert.rejects(verify(html.replace("show('detail')", "missing()"), {steps}), /第 1 步.*脚本异常/);
  await assert.rejects(verify('<main>页面</main><script>document.getElementById("missing").onclick = () => {}</script>'),
    /初始页.*TypeError.*设置 null 的属性.*行列 1:\d+$/);
  await assert.rejects(verify('<main>页面</main><script>throw new TypeError("private-page-text")</script>'),
    (error: Error) => /脚本异常 TypeError/.test(error.message) && !error.message.includes('private-page-text'));
  await assert.rejects(verify(html, {steps:[{click:'button',expect:'#detail'}]}), /click 匹配 [2-9] 个元素/);
  await assert.rejects(verify(html, {steps:[{click:'#product',expect:'#absent'}]}), /expect 匹配 0 个元素/);
  await assert.rejects(verify('<button id="next">Next</button><dialog id="mask">Still open</dialog><script>mask.showModal()</script>',
    {steps:[{click:'#next',expect:'#next'}]}), /弹窗仍挡住目标/);
  await assert.rejects(verify(quantity, {steps:[{click:'#plus',expect:'#plus',text:'private-value'}]}),
    (error: Error) => /预期 13 字符，实际 1 字符/.test(error.message) && !error.message.includes('private-value'));
  await assert.rejects(verify('<img src="data:image/png;base64,AAAA">'), /损坏的图片/);
  await assert.rejects(verify('<h1>标题</h1><script src="https://untrusted.invalid/x.js"></script>'), /控制台报错/);
  await assert.rejects(verify(html, {steps:[{click:'#product',expect:'#detail',evaluate:'evil()'}]}), /check.json/);
});

test('prototype build preserves sources, embeds assets once per reference and rejects unsafe revisions', async t => {
  const {root,dir,module} = await fixture(t);
  const cwd = '@skills/ui-ux-pro-max';
  const workspace = join(root, 'workspace');
  const src = join(workspace, 'src');
  await mkdir(src, {recursive:true});
  const config = await prepareRuntimeExecutor({ id:'prototype-check', commands:['node'], sandbox:{mode:'required'} });
  const executor = new ComputerExecutor(workspace, { ...runtimeExecutorOptions(config),
    commandRoots:[{id:cwd,path:join(dir,'skills/ui-ux-pro-max')}] });
  const build = (out='demo.html') => executor.runCommand({command:'node', cwd, timeoutMs:15000,
    args:['scripts/build.cjs','@workspace/src',out]});
  const plan = JSON.stringify({steps:[{click:'#add'},{expect:'#add',text:'¥36'}]});
  const body = '<img src="{{asset:咖啡.png}}"><button id="add">¥18</button>';
  const js = "document.querySelector('#add').onclick=e=>e.target.textContent='¥36'";
  const png = await bitmap();
  const files = new Map<string,string|Buffer>([['check.json',plan],['app.js',js],['body.html',body],
    ['style.css','button{padding:10px}'],['咖啡.png',png]]);
  for (const [name,value] of files) await writeFile(join(src,name),value);
  const result = await build('@workspace/demo.html');
  assert.equal(result.exitCode,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).steps,2);
  const path = JSON.parse(result.stdout).path;
  assert.equal(path,'demo.html');
  const content = await readFile(join(workspace,path));
  assert.ok(content.toString().includes('data:image/png;base64,'+png.toString('base64')));
  const check = (await module.prepare({})).runOptions!.checkArtifact!;
  await check({ path, content, bytes:content.length, sha256:createHash('sha256').update(content).digest('hex'),
    readCompanion:suffix=>readFile(join(workspace,path+suffix)) });
  for (const [name,value] of files) assert.deepEqual(await readFile(join(src,name)),Buffer.from(value));
  assert.notEqual((await build()).exitCode,0);
  assert.deepEqual(await readFile(join(workspace,path)),content);
  await writeFile(join(src,'body.html'),body+'\n<img src="{{asset:icons/a.png}}">');
  await writeFile(join(src,'style.css'),'main{background:url({{asset:icons/b.webp}})}');
  await writeFile(join(src,'app.js'),"// images\nconst images = ['{{asset:icons/a.png}}','{{asset:icons/c.jpg}}'];");
  const missing = await build('missing.html');
  assert.notEqual(missing.exitCode,0);
  assert.match(missing.stderr,/缺少 3 个素材/);
  assert.match(missing.stderr,/body.html:2 "icons\/a.png"/);
  assert.match(missing.stderr,/style.css:1 "icons\/b.webp"/);
  assert.match(missing.stderr,/app.js:2 "icons\/c.jpg"/);
  assert.equal(missing.stderr.includes(workspace),false);
  for (const suffix of ['','.check.json']) await assert.rejects(readFile(join(workspace,'missing.html'+suffix)),{code:'ENOENT'});
  for (const [name,value] of files) await writeFile(join(src,name),value);
  await symlink(join(src,'咖啡.png'),join(src,'link.png'));
  for (const [name,value] of [
    ['app.js','const x = ;'], ['app.js','// </script>'], ['body.html',body+'<script>'],
    ['style.css','</style>'], ['check.json','{"steps":[]}'], ['body.html','损坏�'],
    ['body.html','<img src="{{asset:../outside.png}}">'], ['body.html','<img src="{{asset:link.png}}">'],
  ] as const) {
    await writeFile(join(src,name),value);
    const bad = await build('revision.html');
    assert.notEqual(bad.exitCode,0,value);
    if (name === 'check.json') assert.match(bad.stderr,/check.json.*steps/);
    for (const suffix of ['','.check.json']) await assert.rejects(readFile(join(workspace,'revision.html'+suffix)),{code:'ENOENT'});
    await writeFile(join(src,name),files.get(name)!);
  }
  assert.equal((await build('revision.html')).exitCode,0);
  assert.deepEqual(await readFile(join(workspace,'revision.html')),content);
  const exercise = async (out: string, body: string, js: string, steps: object[]) => {
    await writeFile(join(src,'body.html'), body);
    await writeFile(join(src,'app.js'), js);
    await writeFile(join(src,'check.json'), JSON.stringify({steps}));
    const result = await build(out);
    assert.equal(result.exitCode,0,result.stderr);
    const content = await readFile(join(workspace,out));
    await check({ path:out, content, bytes:content.length, sha256:createHash('sha256').update(content).digest('hex'),
      readCompanion:suffix=>readFile(join(workspace,out+suffix)) });
  };
  await assert.rejects(exercise('bad.html',body,'// first\r\nconst values = {};\r\nvalues.missing[0]',JSON.parse(plan).steps),
    /TypeError.*读取 undefined.*行列 \d+:\d+，源稿 app.js:3:\d+/);
  // Execute the exact starter shown to the model, including cancellation,
  // back navigation, retained quantities and final confirmation.
  const guide = await readFile(join(dir,'skills/ui-ux-pro-max/SKILL.md'),'utf8');
  const example = (language: string) => guide.split('```' + language + '\n')[1]!.split('```')[0]!;
  await writeFile(join(src,'style.css'),'[data-screen]{display:none}[data-screen].active{display:flex}');
  await exercise('starter.html',example('html'),example('js'),JSON.parse(example('json')).steps);
  await exercise('instance.html','<button id="more">+</button><span id="count"></span>',
    `const app = PrototypeUI({n:1}, s => document.getElementById('count').textContent = s.n);
    document.getElementById('more').onclick = () => app.update({n:app.state.n+1});`,
    [{click:'#more',expect:'#count',text:'2'},{click:'#more',expect:'#count',text:'3'}]);
  await exercise('flow.html', `<main class="safe-area">
    <section data-screen="list"><button data-action="add">+</button><button data-action="next">Next</button></section>
    <section data-screen="review"><span id="total"></span><button data-action="back">Back</button><button data-action="show">Show</button></section>
    <dialog id="dialog"><div id="items"></div><button data-action="close">Close</button></dialog></main>`,
    `PrototypeUI({n:1}, (s, page, ui) => {
      document.querySelector('#total').textContent=s.n*18;
      ui.list(document.querySelector('#items'),[s.n],n=>document.createTextNode(n));
    }, {add:(s,u)=>u.adjust('n',1,1,2), next:(s,u)=>u.go('review'), back:(s,u)=>u.back(),
        show:(s,u)=>u.dialog('dialog'),close:(s,u)=>u.dialog('dialog',false)});`,
    [{click:'[data-action=add]'},{click:'[data-action=add]'},{click:'[data-action=next]',expect:'#total',text:'36'},
      {click:'[data-action=back]',expect:'[data-action=next]'},{click:'[data-action=next]',expect:'#total',text:'36'},
      {click:'[data-action=show]',expect:'#items',text:'2'},{click:'[data-action=close]',expect:'#total',text:'36'}]);
});

test('standard sandbox renders an editable graphic and refuses overwrite and traversal', async t => {
  const { root, dir } = await fixture(t);
  const script = join(dir, 'skills/design-export/scripts/export.cjs');
  const config = await prepareRuntimeExecutor({ id: 'design-check', commands: ['node'], nodeModules: ['sharp'], sandbox: { mode: 'required' } });
  const executor = new ComputerExecutor(root, runtimeExecutorOptions(config));
  await writeFile(join(root, 'art.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="260"><circle cx="90" cy="130" r="54" fill="#ff5533"/></svg>');
  const exportTo = (out: string) => executor.runCommand({ command: 'node', args: [script, 'art.svg', out], cwd: '.', timeoutMs: 15000 });
  const result = await exportTo('art.png');
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).transparent, true);
  const image = await sharp(join(root, 'art.png')).metadata();
  assert.deepEqual([image.width, image.height], [180, 260]);
  assert.notEqual((await exportTo('art.png')).exitCode, 0);
  await assert.rejects(exportTo('../outside.png'), { code: 'FORBIDDEN' });
});

test('packaged export uses the Run workspace from a read-only Skill cwd, including Runtime-expanded file paths', async t => {
  const { root, dir } = await fixture(t);
  const workspace = join(root, 'conversation');
  const skill = join(dir, 'skills/design-export');
  await mkdir(join(workspace, '图稿'), { recursive: true });
  const config = await prepareRuntimeExecutor({ id: 'design-export-check', commands: ['node'], nodeModules: ['sharp'], sandbox: { mode: 'required' } });
  const cwd = '@skills/design-export';
  const executor = new ComputerExecutor(workspace, { ...runtimeExecutorOptions(config), commandRoots: [{ id: cwd, path: skill }] });
  const render = (source: string, output: string) => executor.runCommand({ command: 'node', args: ['scripts/export.cjs', source, output], cwd, timeoutMs: 15000 });
  const source = '图稿/插画 1.svg';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="80"><path d="M1 1L50 60" stroke="red" fill="none"/></svg>';
  await writeFile(join(workspace, source), svg.replace('fill=', 'stroke='));
  const invalid = await render('@workspace/' + source, '@workspace/图稿/成品.png');
  assert.notEqual(invalid.exitCode, 0);
  assert.match(invalid.stderr, /stroke|XML parse/i);
  await writeFile(join(workspace, source), svg);
  for (const [prefix, target] of [['@workspace/', '图稿/成品.png'], ['', '预览.png']]) {
    const result = await render(prefix + source, prefix + target);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).path, target);
    assert.equal((await sharp(join(workspace, target)).metadata()).height, 80);
    await assert.rejects(readFile(join(skill, target)), { code: 'ENOENT' });
  }
  await symlink(join(workspace, '图稿'), join(workspace, 'alias'));
  assert.notEqual((await render('alias/插画 1.svg', 'forbidden.png')).exitCode, 0);
  assert.notEqual((await render(source, join(skill, 'outside.png'))).exitCode, 0);
});

test('packaged image tool rejects ambiguous repeats after a mid-image reset and isolates Runs', async t => {
  const { module, root, context } = await fixture(t);
  const start = 'data: {"type":"response.image_generation_call.completed"}\n\n';
  const partial = 'data: {"type":"response.output_item.done","item":{"result":"iVBOR';
  let calls = 0;
  const imageGeneration = { enabled: () => true, request: async () => {
    calls++;
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(Buffer.from(start + partial)); },
      pull(c) { c.error(Object.assign(new TypeError('private-upstream-text'), {
        cause: Object.assign(new Error('fake-secret'), { code: 'EADDRNOTAVAIL' }),
      })); },
    });
    return { model: 'fixture', response: new Response(body, { headers: {'content-type':'text/event-stream'} }) };
  }};
  const tool = (await module.prepare({ ...context, imageGeneration })).tools![0]!;
  const grant = { runId:'run-a', actorUserId:'artist', workspaceRoot:root, allowedToolNames:new Set([tool.name]) } as any;
  const input = tool.parse({prompt:'private-brief'});
  const first = tool.execute({grant},input);
  await assert.rejects(tool.execute({grant},input), /design_duplicate_blocked/);
  await assert.rejects(first, (e: Error) => {
    assert.match(e.message, /design_stream_failed.*EADDRNOTAVAIL.*HTTP 200/);
    assert.match(e.message, new RegExp('已收 ' + Buffer.byteLength(start+partial) + ' 字节'));
    assert.match(e.message, /response\.image_generation_call\.completed/);
    assert.doesNotMatch(e.message, /fake-secret|private-|iVBOR/);
    return true;
  });
  await assert.rejects(tool.execute({grant},input), /design_duplicate_blocked/);
  assert.equal(calls,1);
  await assert.rejects(tool.execute({grant:{...grant,runId:'run-b'}},input), /design_stream_failed/);
  await assert.rejects(tool.execute({grant:{...grant,actorUserId:'artist-b'}},input), /design_stream_failed/);
  assert.equal(calls,3);
  assert.deepEqual(await readdir(root),['package']);
});

test('packaged image tool saves complete final pixels even if the SSE separator is lost', async t => {
  const { module, root, context } = await fixture(t);
  const png = await sharp({create:{width:19,height:13,channels:3,background:'orange'}}).png().toBuffer();
  const item = {type:'image_generation_call',status:'completed',result:png.toString('base64')};
  let calls=0;
  const imageGeneration = {enabled:()=>true, request:async () => {
    const n=++calls;
    const event = n===1 ? {type:'response.output_item.done',item}
      : n===2 ? {type:'response.completed',response:{output:[item]}}
      : {type:'response.image_generation_call.partial_image',partial_image_b64:item.result};
    const data='data: '+JSON.stringify(event);
    const body=new ReadableStream<Uint8Array>({
      start(c) { for(let i=0;i<data.length;i+=11) c.enqueue(Buffer.from(data.slice(i,i+11))); },
      pull(c) { if(n===2) c.close(); else c.error(new TypeError('terminated')); },
    });
    return {model:'fixture',response:new Response(body,{headers:{'content-type':'text/event-stream'}})};
  }};
  const tool = (await module.prepare({ ...context, imageGeneration })).tools![0]!;
  const grant = {runId:'run',actorUserId:'artist',workspaceRoot:root,allowedToolNames:new Set([tool.name])} as any;
  for(const prompt of ['first','second']) {
    const {artifact} = await tool.execute({grant},tool.parse({prompt})) as any;
    const saved=await readFile(join(root,artifact.path));
    assert.equal((await sharp(saved).metadata()).width,19);
    assert.equal(artifact.bytes,saved.length);
    assert.equal(artifact.height,13);
  }
  await assert.rejects(tool.execute({grant},tool.parse({prompt:'preview'})),/design_stream_failed/);
  assert.equal(calls,3);
  const files=await readdir(root);
  assert.equal(files.filter(f=>f.endsWith('.png')).length,2);
  assert.ok(!files.some(f=>f.endsWith('.part')));
});

test('pre-dispatch denial permits a corrected binding and cancellation never starts a paid action', async t => {
  const { module, root, context } = await fixture(t);
  let calls=0;
  const imageGeneration = {enabled:()=>true, request:async () => {
    if (++calls===1) throw Error('design_provider_not_authorized');
    return {model:'fixture',response:new Response('data: {"type":"response.output_item.done","item":',
      {headers:{'content-type':'text/event-stream'}})};
  }};
  const tool = (await module.prepare({ ...context, imageGeneration })).tools![0]!;
  const grant = {runId:'run',actorUserId:'artist',workspaceRoot:root,allowedToolNames:new Set([tool.name])} as any;
  const input=tool.parse({prompt:'test'});
  await assert.rejects(tool.execute({grant,signal:AbortSignal.abort()},input),{name:'AbortError'});
  assert.equal(calls,0);
  await assert.rejects(tool.execute({grant},input),{code:'CAPABILITY_UNAVAILABLE'});
  await assert.rejects(tool.execute({grant},input),/design_stream_truncated/);
  await assert.rejects(tool.execute({grant},input),/design_duplicate_blocked/);
  assert.equal(calls,2);
});
