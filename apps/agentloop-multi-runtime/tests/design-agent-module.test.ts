import { RouterIntegrations } from '../src/runtime-host/service/router-integrations.ts';
import type { RuntimeDispatchEnvelope } from '../src/shared/contracts.ts';
import { RouterModelCatalog } from "../src/runtime-host/service/router-model-catalog.ts";
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { bitmap, fixture } from '../../../agents/design-agent/tests/fixture.ts';
import test from 'node:test';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { AppDatabase, runtimePersistence } from '@zhujun/agentloop';
import { bundledSkillDirectories } from '@zhujun/agentloop-skills';
import { packageDesignAgent } from '../../../agents/design-agent/package.ts';
import { verifyExternalModule } from '@zhujun/agentloop-agent';
import { createAgentRuntime } from '../src/platform/runtime-factory.ts';
import { bindDesignService, catalogGeneration } from '../src/runtime-host/design/services.ts';
import { loadAgentServices } from '../src/runtime-host/runtime-services.ts';

test('isolated packaged Host loads only its selected skills and applies current access', async t => {
  const { module, root, dir, pkg, context } = await fixture(t);
  await assert.rejects(packageDesignAgent(dir), /EEXIST/);
  assert.equal((await module.prepare({})).tools, undefined);
  let enabled = true;
  const prepared = await module.prepare({ ...context, imageGeneration: { enabled: () => enabled, request: async () => { throw Error('unexpected'); } } });
  const image = prepared.tools!.find(tool => tool.name === 'design_generate_image')!;
  assert.equal(image.isAvailableInGrant!({} as any), true);
  enabled = false;
  assert.equal(image.isAvailableInGrant!({} as any), false);
  for (const name of ['canvas-design', 'ui-ux-pro-max', 'vector-illustration']) {
    const { workflow } = JSON.parse(await readFile(join(dir, 'skills', name, 'agentloop.skill.json'), 'utf8'));
    assert.ok(!workflow.optionalToolCapabilities?.includes('design.generate_image'));
  }
  const managed = await module.prepare({ ...context, preparedSkills: [] });
  assert.equal(managed.skillOptions, undefined);
  assert.deepEqual(managed.skillSelection, []);
  let skillNames = ['*'];
  const db = new AppDatabase(':memory:');
  const host = await createAgentRuntime({ ...context, module, runtimeId: context.deployment.runtimeId, state: runtimePersistence(db), catalogue: db,
    namespace: 'design', workspaceRoot: join(root, 'work'), archiveRoot: join(root, 'archive'),
    skillOptions: { skillDirectories: bundledSkillDirectories(), packageStoreRoot: join(root, 'store') },
    runOptions: { modelFactory: () => { throw Error('unexpected_model'); }, modelKeys: ['test'] },
    maxConcurrentRuns: 1, attachmentToken: 'test',
    moduleAccess: async () => ({ skillNames }), authorize: async () => {} });
  t.after(async () => { await host.close(); await db.close(); });
  const actor = await host.ledger.actorFor({ schema: 'agentloop.runtimeDispatch/v2', subject: { tenantId: 't', userId: 'designer' }, binding: context.deployment } as any);
  const visible = async () => (await host.skills.resolveForConversation(actor)).map(s => s.name).sort();
  assert.deepEqual(await visible(), ['canvas-design', 'design-export', 'frontend-design', 'ui-ux-pro-max', 'vector-illustration']);
  assert.ok((await host.skills.discoveredActions()).some(a => a.skillName === 'design-export' && a.actionId === 'png'));
  skillNames = ['vector-illustration'];
  assert.deepEqual(await visible(), skillNames);
  skillNames = [];
  assert.deepEqual(await visible(), []);
  await writeFile(join(dir, 'image-tool.mjs'), '// changed');
  await assert.rejects(verifyExternalModule(pkg.inventoryPath, pkg.inventorySha256), /integrity_mismatch/);
});

test('image generation accepts only final pixels, respects the grant and never returns provider bytes or secrets', async t => {
  const { module, root, context } = await fixture(t);
  const catalog = new RouterModelCatalog({ routerUrl: "https://router.invalid", runtimeId: "test", token: "token",
    state: {} as any, fetchImpl: async () => Response.json({ baseUrl: 'https://fixture.invalid/v1', model: 'test', apiKey: 'test-key' }) });
  const imageGeneration = catalogGeneration(catalog, { runtimeId:'test', state:{} as any, executionForRun:async () => ({} as any) });
  const tool = (await module.prepare({ ...context, imageGeneration })).tools![0]!;
  const grant = { workspaceRoot: root, allowedToolNames: new Set<string>() } as any;
  const input = tool.parse({ prompt: 'ocean' });
  assert.throws(() => tool.parse({ prompt: 'x', path: '../something' }));
  await assert.rejects(tool.execute({ grant }, input), /grant_required/);
  grant.allowedToolNames.add(tool.name);
  const png = await sharp({ create: { width: 45, height: 12, channels: 3, background: 'blue' } }).png().toBuffer();
  const events: unknown[] = [{ type: 'response.image_generation_call.completed' }];
  const mock = t.mock.method(globalThis, 'fetch', async (_url: URL, opts: RequestInit) => {
    assert.equal(JSON.parse(opts.body as string).stream, true);
    const text = events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join('');
    return new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < text.length; i += 9) controller.enqueue(Buffer.from(text.slice(i, i + 9)));
      controller.close();
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  await assert.rejects(tool.execute({ grant }, input), /no_image/);
  events.push({ type: 'response.output_item.done', item: { type: 'image_generation_call', status: 'completed', result: png.toString('base64') } });
  const receipt = await tool.execute({ grant }, input) as any;
  assert.equal(mock.mock.callCount(), 2);
  assert.doesNotMatch(JSON.stringify(receipt), /test-key|iVBOR/);
  assert.equal((await sharp(await readFile(join(root, receipt.artifact.path))).metadata()).width, 45);
});

async function mockImageTool(t: test.TestContext) {
  const { module, root, context } = await fixture(t);
  const file = join(root, 'state.sqlite');
  let db = new AppDatabase(file);
  t.after(() => db.close());
  const connection = { protocol:'seektoken-jobs', baseUrl:'https://art.invalid/v1/', apiKey:'test-only-credential', model:'fixture' };
  const subject = { tenantId:'tenant', userId:'owner' };
  const dispatch = { subject, conversationId:'conversation', assignmentId:'assignment' };
  const tool = async () => {
    const catalog = new RouterModelCatalog({ routerUrl:'https://router.invalid', runtimeId:'studio', token:'test',
      state:runtimePersistence(db), fetchImpl:async () => Response.json(connection) });
    const imageGeneration = catalogGeneration(catalog,{runtimeId:'studio',state:runtimePersistence(db),executionForRun:async () => dispatch as any});
    return (await module.prepare({ ...context, imageGeneration })).tools![0]!;
  };
  async function execute(actionId='action', prompt='synthetic drawing', runId='run') {
    const current = await tool();
    const grant = { runId, actorUserId:'artist', workspaceRoot:root, allowedToolNames:new Set([current.name]) };
    return await current.execute({ grant, execution:{ actionId, attempt:1, fence:1 } } as any, current.parse({ prompt })) as any;
  }
  return { root, subject, dispatch, execute, connection, state:()=>runtimePersistence(db),
    reopen:async () => { await db.close(); db = new AppDatabase(file); } };
}

const receipt = (id:string, png:Buffer) => ({ id, service:'image', request_id:'req_0123456789abcdef', status:'completed',
  content_url:'/v1/jobs/'+id+'/content', mime_type:'image/png', size:png.length, sha256:createHash('sha256').update(png).digest('hex') });
const content = (png:Buffer) => new Response(new Uint8Array(png), { headers:{'content-type':'image/png'} });

test('lost acknowledgement and host reopen retain the same scoped job and recheck the gateway', async t => {
  const f = await mockImageTool(t);
  const png = await bitmap();
  let id='', posts=0, lookups=0, downloads=0, deny=false;
  const calls:string[]=[];
  t.mock.method(globalThis, 'fetch', async (url:string, init:RequestInit) => {
    const headers = new Headers(init.headers);
    calls.push([url,init.method,headers.get('authorization'),init.redirect].join(' '));
    if (init.method === 'POST') {
      posts++;
      id = headers.get('idempotency-key')!;
      const rows = await f.state().records.find('runtime_observations',{});
      calls.push(String(rows.some(r=>r.payload_json.includes(id))), String(/test-only-credential|synthetic drawing/.test(JSON.stringify(rows))));
      calls.push(String(init.body));
      throw Error('lost ack');
    }
    if (deny) return new Response('secret upstream error',{status:403});
    if (url.endsWith('/content')) { downloads++; return content(png); }
    lookups++;
    return Response.json({...receipt(id,png),status:'partial',warning:'stream_incomplete_check_usage'});
  });
  const result=await f.execute();
  assert.match(id,/^[a-f0-9-]{36}$/);
  assert.deepEqual(calls, ['https://art.invalid/v1/services/image POST Bearer test-only-credential error','true','false',
    JSON.stringify({ model:'fixture',prompt:'synthetic drawing' }),
    'https://art.invalid/v1/jobs/'+id+' GET Bearer test-only-credential error',
    'https://art.invalid/v1/jobs/'+id+'/content GET Bearer test-only-credential error']);
  assert.deepEqual(result.job,{id,status:'partial',request_id:'req_0123456789abcdef',warning:'stream_incomplete_check_usage'});
  assert.deepEqual(await readFile(join(f.root,result.artifact.path)),png);
  assert.equal(result.artifact.sha256,receipt(id,png).sha256);
  await f.reopen();
  assert.equal((await f.execute()).job.id,id);
  assert.deepEqual([posts,lookups,downloads],[1,2,2]);
  deny=true;
  await assert.rejects(f.execute(),/design_job_unauthorized.*403/);
  await assert.rejects(f.execute('another'),/design_job_duplicate/);
  await assert.rejects(f.execute('action','changed'),/design_job_conflict/);
  f.subject.userId='stranger';
  await assert.rejects(f.execute(),/design_job_identity/);
  f.subject.userId='owner';
  f.dispatch.conversationId='different';
  await assert.rejects(f.execute(),/design_job_identity/);
  f.dispatch.conversationId='conversation';
  f.connection.apiKey='rotated';
  await assert.rejects(f.execute(),/design_job_conflict/);
  f.connection.protocol='responses';
  await assert.rejects(f.execute(),/design_job_conflict/);
  assert.equal(posts,1);
  assert.equal(downloads,2);
});

for (const resume of ['range','reset','wrong-range']) test('interrupted PNG download '+resume, async t=>{
  const f=await mockImageTool(t);
  f.connection.baseUrl='https://art.invalid';
  const png=await bitmap();
  let posts=0, downloads=0, image:any;
  const requests:string[]=[];
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    const h=new Headers(init.headers);
    if (init.method==='POST') {
      posts++;
      image=receipt(h.get('idempotency-key')!,png);
      requests.push(url);
      return Response.json(image);
    }
    if (++downloads===1) {
      let sent=false;
      return new Response(new ReadableStream({pull(c){
        if (sent) c.error(Error('connection reset'));
        else { sent=true; c.enqueue(png.subarray(0,20)); }
      }}),{headers:{'content-type':'image/png'}});
    }
    requests.push(url,h.get('range')!,h.get('if-range')!);
    if (resume==='reset') return content(png);
    return new Response(new Uint8Array(png.subarray(20)),{status:206,headers:{'content-type':'image/png',etag:'"'+image.sha256+'"',
      'content-range':'bytes '+(resume==='range'?20:21)+'-'+(png.length-1)+'/'+png.length}});
  });
  if (resume==='wrong-range') await assert.rejects(f.execute(),/design_job_corrupt/);
  else assert.deepEqual(await readFile(join(f.root,(await f.execute()).artifact.path)),png);
  assert.deepEqual(requests,['https://art.invalid/v1/services/image','https://art.invalid'+image.content_url,'bytes=20-','"'+image.sha256+'"']);
  assert.deepEqual([posts,downloads],[1,2]);
});

test('terminal states, bad downloads, foreign URLs and invalid PNGs never publish or retry', async t=>{
  const f=await mockImageTool(t);
  const png=await bitmap();
  let scenario='',id='',posts=0,downloads=0;
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    const bytes=scenario==='decode'?Buffer.from('not-a-png'):png;
    if (init.method==='POST'){
      posts++;
      id=new Headers(init.headers).get('idempotency-key')!;
      if (Number(scenario)) return new Response('private error',{status:Number(scenario)});
      const job=receipt(id,bytes);
      if (scenario==='foreign') job.content_url='https://elsewhere.invalid/file';
      else if (scenario==='digest') job.sha256='0'.repeat(64);
      else if (scenario!=='decode') job.status=scenario;
      return Response.json(job);
    }
    downloads++;
    return content(bytes);
  });
  const cases={'403':'unauthorized','409':'conflict','410':'expired','404':'uncertain',uncertain:'uncertain',
    failed:'failed',expired:'expired',deleted:'expired',foreign:'invalid',digest:'corrupt',decode:'decode_failed'};
  for (const [name,code] of Object.entries(cases)){
    scenario=name;
    await assert.rejects(f.execute('one','synthetic drawing',name),(error:Error)=>{
      assert.match(error.message,new RegExp('design_job_'+code));
      assert.doesNotMatch(error.message,/test-only-credential|private error|synthetic drawing/);
      return true;
    });
  }
  await f.reopen();
  await assert.rejects(f.execute('one','synthetic drawing','409'),/design_job_conflict/);
  assert.equal(posts,Object.keys(cases).length);
  assert.equal(downloads,2);
  assert.ok(!(await readdir(f.root)).some(file=>/\.(png|part)$/.test(file)));
});

test('general and Report deployments retain the original module and standard MCP tools', async t => {
  const db=new AppDatabase(':memory:');
  t.after(()=>db.close());
  const { module, context }=await fixture(t);
  for (const agentId of ['general-agent','report-agent']) {
    const deployment={...context.deployment,agentId};
    const original={...module,manifest:{...module.manifest, agentId},prepare:()=>({})};
    const client=new RouterIntegrations({runtimeId:deployment.runtimeId,routerUrl:'https://router.invalid',token:'test',
      fetchImpl: async()=>Response.json({schema:'agentloop.hostIntegrations/v1',revision:1,stamps:{},mcpServers:[]})});
    const host=await loadAgentServices({deployment,module:original},{runtimeId:deployment.runtimeId,
      state:runtimePersistence(db),executionForRun:async()=>undefined},{client,webDisabled:true,webOptions:{},warn(){}});
    assert.equal(host.module, original);
    assert.equal(host.tools.length,0);
    await host.mcp.close?.();
  }
});

async function mcpFixture(t: test.TestContext, f: Awaited<ReturnType<typeof fixture>>, db: AppDatabase, envelope: RuntimeDispatchEnvelope, png: Buffer) {
  const runtimeId = envelope.binding!.runtimeId;
  const key = 'seektoken-image', stamp = 'a'.repeat(64);
  const server = { key, url:'https://art.invalid/v1/mcp', transport:'http', protocolVersion:'2025-06-18',
    auth:{kind:'custom_headers',headers:{Authorization:'Bearer dummy'}},
    toolAllowlist:['generate_image','get_image'],
    operationCapabilities:[{toolName:'generate_image', capabilities:[{id:'design.generate_image', category:'design', label:'AI 生图'}]}] };
  const testState = { revoked:false, missing:false, fail:'', calls:0, id:'', gets:[] as string[], prompts:[] as unknown[] };
  const client = new RouterIntegrations({ runtimeId, routerUrl:'https://router.invalid',token:'test',binding:envelope.binding,
    executionForRun:async()=>envelope,fetchImpl:async (_,init)=>{
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.binding,envelope.binding);
    if (body.accessOnly && body.execution) {
      assert.equal(body.execution.dispatch.assignmentId,envelope.assignmentId);
      assert.equal(body.execution.serverKey,key);
      assert.equal(body.execution.stamp,stamp);
      if (testState.revoked) return new Response(null,{status:403});
    }
    return Response.json({schema:'agentloop.hostIntegrations/v1',revision:1,stamps:{['mcp:'+key]:stamp},
      ...(body.accessOnly ? {executionHeaders:{}} : {mcpServers:[server]})});
  }});
  t.mock.method(globalThis,'fetch',async (url:URL|string,init:RequestInit)=>{
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'),'Bearer dummy');
    assert.equal(String(url),server.url);
    assert.equal(init.method,'POST');
    const {id,method,params} = JSON.parse(String(init.body));
    const rpc = (result:unknown) => Response.json({jsonrpc:'2.0',id,result});
    if (method!=='tools/call') assert.equal(headers.has('idempotency-key'),false);
    if (method==='initialize') return rpc({protocolVersion:server.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}});
    if (method==='notifications/initialized') return new Response(null,{status:202});
    if (method==='tools/list') return rpc({tools:[
      {name:'generate_image',inputSchema:{type:'object',required:['prompt'],properties:{prompt:{type:'string'}}}},
      ...testState.missing ? [] : [{name:'get_image',inputSchema:{type:'object',required:['id'],properties:{id:{type:'string'}}}}],
    ]});
    assert.equal(method,'tools/call');
    function completed() {
      const job={...receipt(testState.id,png),content_url:'https://not-used.invalid/forbidden',warning:'stream_incomplete_check_usage'};
      if(testState.fail==='partial') job.status='partial';
      if(testState.fail==='wrong-id') job.id='foreign';
      if(testState.fail==='wrong-hash') job.sha256='0'.repeat(64);
      if(testState.fail==='wrong-request') job.request_id='req_1123456789abcdef';
      if(testState.fail==='revoke') testState.revoked=true;
      const image={type:'image',mimeType:'image/png',data:png.toString('base64')};
      return rpc({content:[{type:'text',text:JSON.stringify(job)},...testState.fail==='no-image'?[]:[image]],structuredContent:job});
    }
    if (params.name==='get_image') {
      assert.deepEqual(params.arguments,{id:testState.id});
      assert.equal(headers.has('idempotency-key'),false);
      testState.gets.push(params.arguments.id);
      if (testState.fail==='not-found') return rpc({isError:true,structuredContent:{status:'not_found'}});
      if (testState.fail==='reset') { testState.fail=''; throw Error('transfer interrupted'); }
      return completed();
    }
    assert.equal(params.name,'generate_image');
    testState.calls++;
    testState.prompts.push(params);
    testState.id = headers.get('idempotency-key')!;
    if (testState.fail==='lost') throw Error('connection reset');
    if (testState.fail==='denied') return new Response('sensitive gateway text',{status:403});
    if (testState.fail==='conflict') return Response.json({jsonrpc:'2.0',id,error:{code:-32602,message:'sensitive gateway text'}});
    if (['immediate','partial','wrong-id','wrong-hash','no-image','revoke'].includes(testState.fail)) return completed();
    const status=['failed','uncertain','expired'].includes(testState.fail)?testState.fail:'running';
    const job = {id:testState.id, service:'image',status,request_id:'req_0123456789abcdef'};
    return rpc({content:[{type:'text',text:JSON.stringify(job)}],structuredContent:job,isError:status!=='running'});
  });
  const load = async () => {
    const host = await loadAgentServices({module:f.module,deployment:f.context.deployment},
      {runtimeId,state:runtimePersistence(db),executionForRun:async()=>envelope},{client,
      webDisabled:true, webOptions:{},warn(){}});
    t.after(async()=>{await host.mcp.close?.();});
    assert.equal(host.tools.length,0);
    const prepared=await host.module!.prepare({});
    assert.equal(prepared.tools!.length,1);
    assert.equal(prepared.tools![0]!.isAvailableInGrant!({} as any),!testState.missing);
    return host.module!;
  };
  return {load,testState};
}

test('MCP image recovery reads only the original job and respects authorization and terminal errors', async t=>{
  const db=new AppDatabase(':memory:');
  t.after(()=>db.close());
  const f=await fixture(t);
  const {root,context}=f;
  const {load,testState}=await mcpFixture(t,f,db,{binding:context.deployment,subject:{tenantId:'t',userId:'u'},
    schema:'agentloop.runtimeDispatch/v2', assignmentId:'assignment',conversationId:'conversation',dispatchKey:'test',
    input:'blue',allowDangerousTools:false,resourceRefs:[]},await bitmap());
  const tool=(await (await load()).prepare({})).tools![0]!;
  assert.equal(tool.source?.toolName,'generate_image');
  const execute=(runId:string)=>tool.execute({grant:{runId,actorUserId:'artist',workspaceRoot:root,allowedToolNames:new Set([tool.name])},
    execution:{actionId:'act'}} as any,tool.parse({prompt:'blue'})) as Promise<any>;
  testState.fail='lost';
  const result=await execute('recover');
  assert.equal(result.job.transport,'mcp');
  assert.equal((await execute('recover')).job.id,result.job.id);
  assert.equal(testState.calls,1);
  assert.equal(testState.gets.length,2);
  testState.revoked=true;
  await assert.rejects(execute('recover'),{code:'CAPABILITY_UNAVAILABLE'});
  assert.equal(testState.gets.length,2);
  testState.revoked=false;
  for (const [error,code] of Object.entries({denied:'unauthorized', conflict:'conflict', failed:'failed', uncertain:'uncertain',expired:'expired'})) {
    testState.fail=error;
    await assert.rejects(execute(error),(e:Error)=>{
      assert.match(e.message,new RegExp('design_job_'+code));
      assert.doesNotMatch(e.message,/dummy|sensitive gateway text/);
      return true;
    });
  }
  assert.equal(testState.calls,6);
  assert.equal(testState.gets.length,2);
  for(const status of ['immediate','partial']){
    testState.fail=status;
    const out=await execute(status);
    assert.equal(out.job.status,status==='partial'?'partial':'completed');
    assert.equal(out.job.warning,'stream_incomplete_check_usage');
    assert.equal(out.job.request_id,'req_0123456789abcdef');
    assert.doesNotMatch(JSON.stringify(out),/iVBOR|https:|dummy/);
  }
  assert.equal(testState.gets.length,2);
  testState.fail='reset';
  const resumed=await execute('retry-read');
  assert.deepEqual(testState.gets.slice(2),[resumed.job.id,resumed.job.id]);
  for (const [scenario,code] of Object.entries({'wrong-id':'invalid','wrong-request':'invalid','no-image':'invalid',
    'wrong-hash':'corrupt','not-found':'uncertain',revoke:'unauthorized'})) {
    testState.fail=scenario;
    await assert.rejects(execute(scenario),new RegExp('design_job_'+code));
  }
  assert.equal(testState.calls,15);
  testState.revoked=false;
  testState.missing=true;
  await load();
});

for (const method of ['export','jobs','mcp','prototype']) test('formal delivery through packaged '+method+', registration and Host artifacts', async t => {
  const prototype = method === 'prototype';
  const jobs = method === 'jobs' || method === 'mcp';
  const { conversationDecisionArguments } = await import('../../../packages/agentloop/tests/fixtures/conversation-decision.ts');
  const f = await fixture(t);
  const { module, root, context } = f;
  const db = new AppDatabase(':memory:');
  const goal = prototype ? '做一个可以点击提交的 HTML 原型。' : jobs ? '生成一张纯蓝色 PNG 插画。' : '用纯矢量路径绘制图标，导出一张 PNG。';
  let path = prototype ? 'demo.html' : '图标.png';
  const corrected = '<button id="send">提交</button>';
  let stage = 0;
  const source = '图稿.svg';
  let turn = 0;
  const call = (name: string, args: unknown) => ({ content: '', finishReason: 'tool_calls' as const,
    toolCalls: [{ id: 'call-' + ++turn, name, arguments: args }] });
  const selection = prototype ? {skillIds:['discovered:ui-ux-pro-max'], capabilityIds:['skill_operation:discovered%3Aui-ux-pro-max:prototype:build']} : jobs ? { skillIds: [], capabilityIds: ['design.generate_image'] } : { skillIds: ['discovered:vector-illustration', 'discovered:design-export'],
    capabilityIds: ['skill_operation:discovered%3Adesign-export:artboard:png'] };
  const knowledge = (await module.prepare({})).planningKnowledge!;
  const policy = (knowledge.forSkills!([]).content as { creativeMethods: string }).creativeMethods;
  assert.ok(knowledge.resolverGuidance?.includes(policy));
  assert.match(policy, /design\.generate_image/);
  let openingPolicySeen = false, generationOffered = false;
  const model: import('@zhujun/agentloop').ModelAdapter = {
    limits: { contextWindowTokens: 128000, maxOutputTokens: 8192 },
    async complete(request) {
      const available = (name: string) => request.tools.some(tool => tool.name === name);
      if (available('submit_first_decision')) {
        const input = JSON.stringify(request);
        openingPolicySeen = policy.split('\n').every(line => input.includes(line));
      } else if (available('design_generate_image')) generationOffered = true;
      if (available('submit_first_decision')) return call('submit_first_decision', conversationDecisionArguments(request, {
        ...selection,
        mode: 'execute', taskIntent: { fileRequests: [{ targetId: 'art', purpose: goal, requestQuote: goal,
          ...(prototype ? { kind: 'html', format: 'html' } : { kind: 'image', format: 'png' }) }] },
        evidenceStrategy: 'none', userConstraints: [], memoryIntents: [], requiredCapabilityReferences: [],
      }));
      const used = (name: string) => request.messages.some(m => m.role === 'tool' && m.name === name);
      if (prototype) {
        switch (++stage) {
          case 1: return call('computer_write_file', {path:'broken.html', content:'<main></main><script></script>const source="${photo}"</script>'});
          case 2: return call('register_artifacts', {files:[{path:'broken.html'}]});
          case 3:
            assert.match(JSON.stringify(request.messages), /HTML 验收失败/);
            return call('computer_write_file', {path:'src/check.json', content:JSON.stringify({steps:[{click:'#send',expect:'#send',text:'已提交'}]})});
          case 4: return call('computer_write_file', {path:'src/body.html', content:corrected});
          case 5: return call('computer_write_file', {path:'src/style.css', content:'button { color: navy }'});
          case 6: return call('computer_write_file', {path:'src/app.js', content:"const art = {blue:[1]}; art.missing[0]"});
          case 7:
          case 10: {
            const build = request.tools.find(tool => tool.name.startsWith('skill_') && JSON.stringify(tool.inputSchema).includes('"source"'));
            assert.ok(build);
            assert.match(JSON.stringify(build.inputSchema), /只读取已存在的 PNG/);
            return call(build.name, {source:'src', output:stage === 7 ? 'draft.html' : path});
          }
          case 8:
            assert.match(JSON.stringify(request.messages), /脚本异常 TypeError.*读取 undefined.*源稿 app.js:1:\d+/);
            assert.ok(request.runtimeContext?.content.includes('repair_failed_check'), 'repair the checked version before registration');
            return call('computer_read_file', {path:'src/app.js'});
          case 9: return call('computer_patch_file', {path:'src/app.js', oldText:'art.missing[0]',
            newText:"document.querySelector('#send').onclick = e => e.target.textContent='已提交'"});
          default: return available('submit_step_candidate') ? call('submit_step_candidate', {output:'已验证提交交互并交付 HTML。'})
            : { content:'已验证提交交互并交付 HTML。', finishReason:'stop', toolCalls:[] };
        }
      }
      if (jobs) {
        if (!used('design_generate_image')) return call('design_generate_image',{prompt:'blue rectangle'});
        const found=JSON.stringify(request.messages).match(/visual-[0-9a-f-]{36}\.png/);
        if (found) path=found[0];
      } else if (!used('computer_write_file')) return call('computer_write_file', { path: source,
        content: '<svg xmlns="http://www.w3.org/2000/svg" width="150" height="90"><path d="M10 70L75 20L140 70Z" fill="#c44030"/></svg>' });
      const render = request.tools.find(tool => tool.name.startsWith('skill_') && JSON.stringify(tool.inputSchema).includes('"source"'));
      if (render && !used(render.name) && !used('computer_run_command') && !used('register_artifacts'))
        return call(render.name, { source: '@workspace/' + source, output: '@workspace/' + path });
      if (!used('register_artifacts')) return call('register_artifacts', { files: [{ path }] });
      if (available('submit_step_candidate')) return call('submit_step_candidate', { output: '已交付图标。' });
      return { content: '已交付图标。', finishReason: 'stop', toolCalls: [] };
    },
  };
  const { agentId, runtimeId, storageDomainId, releaseId, protocolVersion } = context.deployment;
  const envelope = { schema: 'agentloop.runtimeDispatch/v2' as const, binding: { agentId, runtimeId, storageDomainId, releaseId, protocolVersion }, subject: { tenantId: 't', userId: 'designer' },
    assignmentId: 'art', dispatchKey: 'art', conversationId: 'art', input: goal, requestedModelKey: 'test', allowDangerousTools: true, resourceRefs: [] };
  const catalog = new RouterModelCatalog({ routerUrl:'https://router.invalid', runtimeId, token:'test',
    state:runtimePersistence(db), fetchImpl:async () => Response.json({ protocol:'seektoken-jobs', baseUrl:'https://art.invalid', apiKey:'dummy', model:'art' }) });
  const png=await bitmap();
  const requests:string[]=[];
  let jobId='';
  const mcp=method==='mcp'?await mcpFixture(t,f,db,envelope,png):undefined;
  if (method==='jobs') t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    requests.push(url);
    if (init.method==='POST'){
      jobId=new Headers(init.headers).get('idempotency-key')!;
      return Response.json({id:jobId,service:'image',status:'running'},{status:202});
    }
    return url.endsWith('/content') ? content(png) : Response.json(receipt(jobId,png));
  });
  const bound = mcp ? await mcp.load() : bindDesignService(module, { enabled: () => true,
    request: jobs ? catalogGeneration(catalog,{runtimeId,state:runtimePersistence(db),executionForRun:async()=>envelope}).request
      : async () => { throw Error('unselected_generation'); } });
  const runtime = await createAgentRuntime({ ...context, module:bound, runtimeId, state: runtimePersistence(db), catalogue: db,
    namespace: 'design-delivery', workspaceRoot: join(root, 'work'), archiveRoot: join(root, 'archive'),
    skillOptions: { skillDirectories: bundledSkillDirectories(), packageStoreRoot: join(root, 'store') },
    runOptions: { modelFactory: () => model, modelKeys: ['test'], stepCandidateControl: true, assessmentMode: 'auto_approve', maxSteps: prototype ? 12 : 8 },
    maxConcurrentRuns: 1, attachmentToken: 'test',
    moduleAccess: async () => ({ skillNames: ['*'] }), authorize: async () => {},
    resourceImporter: () => ({ importForRun: async () => [] }) });
  t.after(async () => { await runtime.close(); await db.close(); });
  const { remoteRunId } = await runtime.host.dispatch(envelope);
  await runtime.runs.whenRunIdle(remoteRunId);
  const events = await runtime.runs.events(await runtime.ledger.actorFor(envelope), remoteRunId);
  assert.equal((await runtime.host.getRun(remoteRunId)).status, 'completed', JSON.stringify(events.filter(e =>
    /failed|rejected|tool.completed/.test(e.type)).map(e => [e.type, e.data.toolName, e.data.code, String(e.data.message ?? e.data.result ?? e.data.reason).slice(0, 185)])));
  assert.ok(events.some(e => e.type === 'tool.completed' && e.data.toolName === 'register_artifacts' && !e.data.isError));
  assert.ok(openingPolicySeen);
  assert.equal(generationOffered, jobs);
  const plan = events.find(e => e.type === 'plan.admitted')!.data;
  if (mcp) {
    const {id,calls,prompts,gets}=mcp.testState;
    jobId=id;
    assert.match(id,/^[0-9a-f-]{36}$/);
    assert.equal(calls,1);
    assert.deepEqual(prompts,[{name:'generate_image',arguments:{prompt:'blue rectangle'}}]);
    assert.deepEqual(gets,[id]);
    assert.doesNotMatch(JSON.stringify(events),/Bearer dummy|iVBORw0KGgo|not-used.invalid/);
  } else if (jobs) {
    assert.match(jobId,/^[0-9a-f-]{36}$/);
    assert.deepEqual(requests,['https://art.invalid/v1/services/image','https://art.invalid/v1/jobs/'+jobId,'https://art.invalid/v1/jobs/'+jobId+'/content']);
  } else assert.doesNotMatch(JSON.stringify(plan), /design_generate_image/);
  const files = await runtime.host.artifacts(remoteRunId);
  if (prototype) {
    const registrations = events.filter(e => e.type === 'tool.planned' && e.data.toolName === 'register_artifacts');
    assert.deepEqual(registrations.map(e => [e.data.step, !!e.data.runtimeOwned]), [[2,false],[7,true],[10,true]]);
    assert.ok(events.some(e => e.type === 'tool.completed' && e.data.toolName === 'computer_read_file' && e.data.step === 8));
    assert.ok(events.some(e => e.type === 'tool.completed' && e.data.toolName === 'computer_patch_file' && e.data.step === 9 && !e.data.isError));
    assert.ok(!events.some(e => e.type === 'execution.failure_circuit_opened'));
    const final = files.filter(file => file.role === 'final');
    assert.deepEqual(final.map(file => file.path), [path]);
    assert.deepEqual(files.filter(file => file.registration).map(file => file.path), [path]);
    const download = await runtime.host.readArtifact(remoteRunId, final[0]!.id);
    const html = Buffer.from(download.content).toString();
    assert.ok(html.includes(corrected));
    assert.ok(html.endsWith('</body></html>\n'));
    assert.equal(final[0]!.registration?.versionId, createHash('sha256').update(html).digest('hex'));
  }
  assert.ok(files.some(file => file.path === path && file.bytes > 0));
  if (jobs) assert.ok(files.some(file=>file.sha256===receipt(jobId,png).sha256));
});
