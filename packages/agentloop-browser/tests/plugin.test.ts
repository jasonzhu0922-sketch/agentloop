import assert from 'node:assert/strict';
import test from 'node:test';
import { createCapabilityGrant, ToolRegistry } from '@zhujun/agentloop';
import { BrowserPlugin, validateBrowserResource } from '../src/plugin.ts';
import { BrowserError, type BrowserTransport } from '../src/contracts.ts';
const endpoint = 'ws://127.0.0.1:49152/devtools/browser/unit-test';
const resource = { endpoint, mode: 'dedicated' as const, origins: ['http://127.0.0.1:8080'] };
function fake() {
  const calls: string[] = [];
  const transport: BrowserTransport = { async request(op) { calls.push(op); return { product: 'fixture' }; }, async close() { calls.push('close'); } };
  return { calls, transport };
}
const grant = (names: string[], actorUserId = 'owner') => createCapabilityGrant({ actorUserId, runId: 'run', depth: 0, allowedSkillIds: [], allowedToolNames: names });
test('disabled plugin has no schema or worker; connection does not grant another account', async t => {
  const f = fake(), plugin = new BrowserPlugin('owner', () => f.transport); t.after(() => plugin.disable());
  assert.deepEqual(plugin.tools(), []); assert.deepEqual(f.calls, []);
  await assert.rejects(plugin.connect(resource), /browser_disabled/);
  plugin.enable(); await plugin.connect(resource);
  const tools = plugin.tools(), tool = tools.find(t => t.name === 'browser_command')!;
  assert.equal(tool.isAvailableInGrant!(grant([tool.name], 'other')), false);
  await assert.rejects(tool.execute({ grant: grant([tool.name], 'other') }, {}), /browser_resource_revoked/);
  await assert.rejects(tool.execute({ grant: grant([]) }, {}), /browser_tool_not_granted/);
  assert.deepEqual(f.calls, ['connect']);
});
test('disable revokes old materializations at invocation and subsequent projection; reenable cannot revive them', async t => {
  const f = fake(), plugin = new BrowserPlugin('owner', () => f.transport); t.after(() => plugin.disable());
  plugin.enable(); await plugin.connect(resource);
  const tools = plugin.tools(), registry = new ToolRegistry(tools), g = grant(tools.map(t => t.name));
  const projected = registry.materialize(g);
  const pending = projected.prepare({ id: 'call-before-revoke', name: 'browser_command', arguments: { command:'tab', args:['list'] } });
  assert.ok(projected.definitions.length);
  await plugin.disable(); assert.equal(registry.materialize(g).definitions.length, 0);
  await assert.rejects(pending.execute({ grant: g }), /not bound|scope|revoked/);
  plugin.enable(); await plugin.connect(resource);
  assert.equal(registry.materialize(g).definitions.length, 0);
  assert.ok(new ToolRegistry(plugin.tools()).materialize(g).definitions.length);
});
test('a late disconnect from an old invocation cannot close the replacement session', async t => {
  const pending = Promise.withResolvers<Record<string, unknown>>();
  const first: BrowserTransport = { request: async op => op === 'connect' ? {} : pending.promise, async close() {} };
  const replacement = fake();
  let transport = first;
  const plugin = new BrowserPlugin('owner', () => transport);
  t.after(() => plugin.disable());
  plugin.enable(); await plugin.connect(resource);
  const tool = plugin.tools()[0]!;
  const result = assert.rejects(tool.execute({ grant: grant([tool.name]) }, {}), /browser_worker_disconnected/);
  await plugin.disconnect();
  transport = replacement.transport;
  await plugin.connect(resource);
  pending.reject(new BrowserError('browser_worker_disconnected'));
  await result;
  assert.equal(plugin.status().connected, true);
  assert.deepEqual(replacement.calls, ['connect']);
});
test('one connection is claimed by one account; schemas reject endpoint and identity injection', async t => {
  const a = new BrowserPlugin('owner', () => fake().transport), b = new BrowserPlugin('other', () => fake().transport);
  t.after(async () => { await a.disable(); await b.disable(); });
  a.enable(); b.enable(); await a.connect(resource);
  await assert.rejects(b.connect(resource), /browser_instance_in_use/);
  for (const tool of a.tools()) {
    assert.ok(tool.capabilities?.length); assert.equal(tool.source?.id, 'desktop-browser');
    for (const field of ['endpoint', 'runId', 'workspaceRoot', 'actorUserId']) assert.equal(field in (tool.inputSchema.properties as object), false);
  }
  const list = a.tools().find(t => t.name === 'browser_command')!;
  assert.throws(() => list.parse({ endpoint }), /browser_arguments_invalid/);
  await a.disable(); await b.connect(resource);
});
test('connection cancellation closes in-flight transport and does not retain its claim', async t => {
  let unblock!: () => void, closed = false;
  const blocked: BrowserTransport = { async request() { await new Promise<void>(resolve => { unblock = resolve; }); return {}; }, async close() { closed = true; unblock(); } };
  const plugin = new BrowserPlugin('owner', () => blocked); plugin.enable();
  const connected = plugin.connect(resource); const rejection = assert.rejects(connected, /browser_resource_revoked/);
  await plugin.disable(); await rejection; assert.equal(closed, true); assert.equal(plugin.status().connected, false);
  const next = new BrowserPlugin('next', () => fake().transport); t.after(() => next.disable()); next.enable(); await next.connect(resource);
});
test('busy resource rejects rather than duplicating or replaying the dispatched action', async t => {
  let finish!: (value: Record<string, unknown>) => void;
  const transport: BrowserTransport = { async request(op) { if (op === 'connect') return {}; return new Promise(resolve => { finish = resolve; }); }, async close() {} };
  const plugin = new BrowserPlugin('owner', () => transport); t.after(() => plugin.disable()); plugin.enable(); await plugin.connect(resource);
  const tool = plugin.tools().find(t => t.name === 'browser_command')!, g = grant([tool.name]);
  const first = tool.execute({ grant: g }, { tabRef: 't', url: resource.origins[0] });
  await assert.rejects(tool.execute({ grant: g }, { tabRef: 't', url: resource.origins[0] }), /browser_resource_busy/);
  finish({ dispatched: true }); await first;
});
test('resource configuration allows empty site filters but requires local websocket and explicit attached tabs', () => {
  for (const bad of ['ws://example.com:9222/devtools/browser/a', 'http://127.0.0.1:9222', 'ws://127.0.0.1:9222/devtools/browser/a?token=x']) assert.throws(() => validateBrowserResource({ ...resource, endpoint: bad }));
  assert.throws(() => validateBrowserResource({ ...resource, mode: 'attached' }), /browser_explicit_tabs_required/);
  assert.doesNotThrow(() => validateBrowserResource({ ...resource, origins: [] }));
  assert.doesNotThrow(() => validateBrowserResource({ ...resource, mode: 'attached', tabs: ['selected-tab'], origins: [] }));
  for (const origins of [['http://example.test/path'], ['*'], ['file:///tmp'], Array(31).fill('https://example.test')]) {
    assert.throws(() => validateBrowserResource({ ...resource, origins }), /browser_origins_invalid/);
  }
});

test('revocation during a dispatched action preserves unknown outcome and fences later calls',async t=>{
 let complete!:()=>void,dispatches=0;
 const transport:BrowserTransport={async request(op){if(op==='connect')return{};dispatches++;return new Promise(resolve=>{complete=()=>resolve({dispatched:true});});},async close(){complete?.();}};
 const plugin=new BrowserPlugin('owner',()=>transport);t.after(()=>plugin.disable());plugin.enable();await plugin.connect(resource);
 const tool=plugin.tools().find(tool=>tool.name==='browser_command')!,g=grant([tool.name]);
 const action=tool.execute({grant:g},{tabRef:'tab',observationRef:'obs',elementRef:'el'});const rejected=assert.rejects(action,(error:any)=>error.message==='browser_resource_revoked'&&error.details?.actionOutcome==='unknown');
 await plugin.disable();await rejected;await assert.rejects(tool.execute({grant:g},{}),/browser_resource_revoked/);assert.equal(dispatches,1);
});

test('browser schemas reach Chat and Responses HTTP requests without host resource identifiers',async t=>{
 const {OpenAICompatibleModel,ResponsesModel}=await import('../../agentloop/src/runtime/models.ts');
 const f=fake(),plugin=new BrowserPlugin('owner',()=>f.transport);plugin.enable();await plugin.connect(resource);t.after(()=>plugin.disable());
 const previous=globalThis.fetch,requests:any[]=[];t.after(()=>{globalThis.fetch=previous;});
 globalThis.fetch=async(url,init)=>{requests.push(JSON.parse(String(init?.body)));return new Response(JSON.stringify(String(url).includes('/responses')?{id:'resp_browser_schema',status:'completed',output:[{id:'msg_browser_schema',type:'message',role:'assistant',content:[{type:'output_text',text:'ok',annotations:[]}]}]}:{choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'ok'}}]}),{headers:{'Content-Type':'application/json'}});};
 const definitions=plugin.tools().map(({name,description,inputSchema})=>({name,description,inputSchema}));
 for(const Model of [OpenAICompatibleModel,ResponsesModel]){
  const model=new Model({baseUrl:'https://browser-schema.invalid/v1',apiKey:'synthetic-fixture',model:'schema-test',contextWindowTokens:32000,maxOutputTokens:1024,maxAttempts:1});
  await model.complete({runId:'browser-schema-wire',phase:'execution',systemPrompt:'Use only the granted tools.',messages:[{role:'user',content:'Observe the authorized page.'}],tools:definitions});
  const wire=requests.at(-1);for(const definition of definitions){const encoded=wire.tools.find((tool:any)=>(tool.function??tool).name===definition.name);assert.deepEqual(encoded.function?.parameters??encoded.parameters,definition.inputSchema);}
  assert.ok(!JSON.stringify(wire).includes(endpoint));assert.ok(!JSON.stringify(wire).includes('imageBase64'));
 }
});
