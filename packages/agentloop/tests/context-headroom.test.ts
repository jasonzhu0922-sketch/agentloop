import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextAssembler } from '../src/runtime/context-assembler.ts';
import { estimateModelInputTokens } from '../src/runtime/context-compression/index.ts';
import { ComputerExecutor } from '../src/computer/computer-executor.ts';
import { createComputerTools } from '../src/tools/computer-tools.ts';
import { createCapabilityGrant } from '../src/runtime/capability-grant.ts';
import type { ModelAdapter, ModelMessage, RuntimeEvent } from '../src/runtime/contracts.ts';

const summary = '## Goal\nContinue.\n## Constraints & Preferences\n- Preserve user constraints.\n## Progress\n- Old work consumed.\n## Evidence\n- Exact Results remain durable.\n## Next Steps\n1. Consume current rows.\n## Critical Context\n- Preserve identities and coverage.';
const read = (id: string, size = 1500): ModelMessage[] => [
  { role: 'assistant', content: '', toolCalls: [{ id, name: 'computer_read_file', arguments: { path: id + '.json' } }] },
  { role: 'tool', name: 'computer_read_file', toolCallId: id, content: JSON.stringify({ schema: 'agentloop.jsonRead/v1',
    path: id + '.json', sha256: id, resultRef: { schema: 'agentloop.resultRef/v1', resultId: 'rr_11111111-1111-4111-8111-111111111111' },
    queries: [{ sourcePointer: '/rows', resultPointer: '/queries/0/value', value: [{ id, data: 'x'.repeat(size) }], returned: 1, totalItems: 1, complete: true }] }), isError: false },
];

test("a smaller valid summary fits when the normal summary target would reject the protected result", async () => {
  const events: RuntimeEvent[] = [];
  let calls = 0;
  const assembler = new ContextAssembler({
    runId: "tight", systemPrompt: "rules", runtimeContext: {phase:"execution",content:"authority"},
    policy: {outputReserveTokens:2000, safetyMarginTokens:1000},
    model: {limits:{contextWindowTokens:16000,maxOutputTokens:2000},
      estimateInputTokens: request => 1000 + (request.messages.some(m=>m.role==="tool") ? 11000 : 0)
        + (request.messages.some(m=>m.content.includes("past notes")) ? 3000 : 0)
        + (request.runtimeContext?.content.includes("## Goal") ? 200 : 0),
      complete: async () => { calls++; return {content:summary,toolCalls:[],finishReason:"stop"}; }},
    emit: event => {events.push(event);},
  });
  const messages:ModelMessage[] = [{role:"assistant",content:"past notes ".repeat(400)}, ...read("current")];
  const assembled = await assembler.assemble(messages, []);
  assert.equal(assembled.contextEpoch, 1);
  assert.equal(assembled.estimatedInputTokens, 12200);
  assert.equal(calls, 1);
  assert.deepEqual(assembled.messages.slice(-2), messages.slice(-2));
  assert.equal(events.find(e=>e.type==="context.compacted")?.data.remainingInputTokens, 800);
});

test("a correction during optional compaction rejects the stale view before assembly", async () => {
  const events: RuntimeEvent[] = [];
  const assembler = new ContextAssembler({runId:"changed",systemPrompt:"rules",runtimeContext:{phase:"execution",content:"goal"},
    policy:{proactiveCompactionTokens:2000,outputReserveTokens:2000},
    model:{limits:{contextWindowTokens:32000,maxOutputTokens:2000},complete:async () => {
      assembler.setRuntimeDirective("New scope");
      return {content:summary,toolCalls:[],finishReason:"stop"};
    }}, emit:event=>{events.push(event);}});
  const messages:ModelMessage[] = [{role:"assistant",content:"old history ".repeat(2000)}];
  await assert.rejects(assembler.assemble(messages, []), {code:"CONFLICT"});
  assert.equal(assembler.contextSummary, undefined);
  assert.ok(!events.some(e=>e.type==="context.assembled" || e.type==="context.compacted"));
  const next = await assembler.assemble(messages, []);
  assert.match(next.runtimeContext.content,/New scope/);
  assert.equal(next.contextEpoch,1);
});

test("cancellation during summary generation leaves the history boundary untouched", async () => {
  const controller = new AbortController();
  const {assembler, model, events} = setup();
  model.complete = async () => {
    controller.abort();
    return {content:summary,toolCalls:[],finishReason:"stop"};
  };
  await assert.rejects(assembler.assemble([{role:"assistant",content:"old history ".repeat(5200)}], [], controller.signal),
    {code:"CANCELLED"});
  assert.equal(assembler.contextSummary, undefined);
  assert.equal(events.some(e=>e.type==="context.compacted"), false);
});

test("one pressure event leaves room for two ordinary turns and preserves the retained suffix", async () => {
  const {assembler, events, calls} = setup();
  const messages: ModelMessage[] = [{role:"user",content:"Keep every amount."},
    ...Array.from({length:8}, (_,i) => ({role:"assistant" as const,content:String(i)+" past ".repeat(1600)}))];
  let previous = await assembler.assemble(messages, []);
  assert.equal(previous.contextEpoch, 1);
  const priorCalls = calls();
  for (const id of ["first","second"]) {
    messages.push(...read(id, 200));
    const next = await assembler.assemble(messages, []);
    assert.deepEqual(next.messages.slice(0,previous.messages.length), previous.messages);
    assert.equal(next.contextEpoch, 1);
    previous = next;
  }
  assert.equal(calls(), priorCalls);
  assert.equal(events.filter(e=>e.type==="context.compacted").length, 1);
});

function setup(window = 24000, runtime = 'authority') {
  const events: RuntimeEvent[] = []; let calls = 0;
  const model: ModelAdapter = { limits: { contextWindowTokens: window, maxOutputTokens: 2000 },
    complete: async () => { calls++; return { content: summary, toolCalls: [], finishReason: 'stop' }; } };
  const assembler = new ContextAssembler({ runId: 'headroom', model, systemPrompt: 'fixed rules', runtimeContext: { phase: 'execution', content: runtime },
    policy: { budgetStrategy: 'headroom-v1', outputReserveTokens: 2000, preserveRecentTokens: 1000, pruneProtectTokens: 1000 },
    emit: e => { events.push(e); } });
  return { assembler, events, model, calls: () => calls };
}

test('headroom compacts before capacity and consumes parallel results with identities and complete values', async () => {
  const { assembler, events, calls } = setup();
  const messages: ModelMessage[] = [{ role: 'user', content: 'A only. No publication; include all rows.' },
    { role: 'assistant', content: 'old history '.repeat(5200) }];
  const original = JSON.stringify(messages);
  const before = await assembler.assemble(messages, []);
  assert.ok(before.contextEpoch > 0);
  assert.ok(events.some(e => e.type === 'context.compaction.started' && Number(e.data.estimatedTokensBefore) < before.usableInputTokens));
  messages.push(...read('one'), ...read('two'));
  // Same decision batch has both results after one native call message.
  const first = messages.length - 4;
  const a = messages[first] as Extract<ModelMessage, {role:'assistant'}>;
  const b = messages[first + 2] as Extract<ModelMessage, {role:'assistant'}>;
  messages.splice(first, 4, { ...a, toolCalls: [...a.toolCalls!, ...b.toolCalls!] }, messages[first + 1], messages[first + 3]);
  const after = await assembler.assemble(messages, []);
  assert.equal(after.messages.filter(m => m.role === 'tool').length, 2);
  assert.match(after.messages.find(m => m.role === 'user')!.content, /No publication/);
  for (const id of ['one','two']) {
    const tool = after.messages.find(m => m.role === 'tool' && m.toolCallId === id)!;
    assert.deepEqual(JSON.parse(tool.content).queries[0].value, [{ id, data: 'x'.repeat(1500) }]);
    assert.equal(JSON.parse(tool.content).queries[0].complete, true);
  }
  await assembler.assemble(messages, []);
  assert.equal(calls(), 1, 'unchanged assembly must not compact repeatedly');
  assert.equal(JSON.stringify(messages.slice(0, 2)), original);
});

test('a protected necessary result with no feasible tail fails once before calling summarizer', async () => {
  const { assembler, calls } = setup(16000);
  const messages: ModelMessage[] = [{ role: 'assistant', content: 'old '.repeat(5000) }, ...read('huge', 90000)];
  for (let i=0;i<2;i++) await assert.rejects(assembler.assemble(messages, []), (e:any) => {
    assert.equal(e.details.reason, 'no_feasible_retention_boundary');
    assert.ok(e.details.necessaryEvidenceTokens > 0); assert.ok(e.details.growthReserveTokens > 0);
    assert.equal(e.details.retainedMessageCount, 2);
    assert.equal(e.details.retainedTokens,e.details.fixedTokens+e.details.necessaryEvidenceTokens);
    assert.doesNotMatch(JSON.stringify(e.details), /huge.json|x{40}/);
    return true;
  });
  assert.equal(calls(), 0);
  assert.equal(JSON.parse((messages.at(-1) as any).content).queries[0].value[0].data.length, 90000);
});

test('large fixed Runtime authority cannot be solved by message compression', async () => {
  const { assembler, calls } = setup(16000, '不可压缩'.repeat(5000));
  await assert.rejects(assembler.assemble([{ role:'user',content:'keep' }], []), (e:any) => {
    assert.ok(e.details.fixedTokens > e.details.usableInputTokens); return true;
  });
  assert.equal(calls(),0);
});

test('schemas, Skill-sized dynamic authority and changed model limits recalculate admission', async () => {
  const { assembler, model } = setup(32000);
  const first = await assembler.assemble([{ role:'user', content:'goal' }], []);
  const tools = [{ name:'inspect', description:'schema '.repeat(3000), inputSchema:{type:'object'} }];
  const next = await assembler.assemble([{ role:'user', content:'goal' }], tools);
  assert.ok(next.estimatedInputTokens > first.estimatedInputTokens);
  assert.equal(next.estimatedInputTokens, estimateModelInputTokens({}, { runId:'headroom', phase:'execution', systemPrompt:'fixed rules', runtimeContext:next.runtimeContext, messages:next.messages, tools }));
  (model.limits as any).contextWindowTokens = 10000;
  assembler.setRuntimeDirective('current exact authority '.repeat(1500));
  await assert.rejects(assembler.assemble([{role:'user',content:'goal'}], tools), /budget|boundary/);
});

test('parallel read admission shares capacity and preserves source pagination and raw bytes', async t => {
  const root = await mkdtemp(join(tmpdir(),'headroom-read-')); t.after(() => rm(root,{recursive:true,force:true}));
  const raw = JSON.stringify({ rows: Array.from({length:80},(_,i)=>({id:i,text:'row'.repeat(30)})) });
  await writeFile(join(root,'rows.json'), raw);
  const tool = createComputerTools(new ComputerExecutor(root)).find(t=>t.name==='computer_read_file')!;
  let remaining=7000;
  const context = { grant:createCapabilityGrant({runId:'test',actorUserId:'owner',workspaceRoot:root,allowedToolNames:['computer_read_file'],allowedSkillIds:[]}),
    readAdmission: {take(n:number){const take=Math.min(n,remaining);remaining-=take;return take;}} };
  const input=tool.parse({path:'rows.json',select:{kind:'json',queries:[{pointer:'/rows',itemCount:80}]}});
  const result:any=await tool.execute(context,input);
  assert.ok(result.queries[0].returned < 80);assert.equal(result.queries[0].complete,false);
  assert.equal(result.queries[0].nextRead.arguments.select.queries[0].itemOffset,result.queries[0].returned);
  assert.equal(result.sha256.length,64);
  await assert.rejects(tool.execute(context,input),/capacity/);
  assert.equal(await (await import('node:fs/promises')).readFile(join(root,'rows.json'),'utf8'),raw);
});

test('capacity retirement releases consumed Runtime bodies without changing semantic membership or retiring a first read', async () => {
  const { deriveDecisionWorkingSet } = await import('../src/runtime/decision-working-set.ts');
  const { committedEventsForMessages, fixtureObservation } = await import('./runtime-test-helpers.ts');
  const { committedDecisionRecords } = await import('../src/runtime/committed-decision-records.ts');
  const basis:any={identity:{runId:'capacity-life',planId:'plan',stepId:'leaf',eventWatermark:0,reducerVersion:'v1',viewId:'view',decisionBasisDigest:'basis'},
    toolEffects:{inspect:'read'},contextArgumentTools:[]};
  const messages:ModelMessage[]=[];
  for(let n=1;n<=3;n++){
    const value={schema:'fixture.observation/v1',value:'exact evidence '+n+'x'.repeat(5000)};
    messages.push({role:'assistant',content:'',toolCalls:[{id:'read-'+n,name:'inspect',arguments:{n}}],executionHistoryBasis:basis},
      {role:'tool',name:'inspect',toolCallId:'read-'+n,isError:false,content:JSON.stringify({...value,resultRef:{schema:'agentloop.resultRef/v1',resultId:`rr_0000000${n}-1111-4111-8111-111111111111`}}),
       runtimeObservation:fixtureObservation(value,{n},'inspect'),executionOutcome:{invocationStatus:'completed',operationStatus:'succeeded'}});
  }
  const common={runId:'capacity-life',messages,records:committedDecisionRecords(committedEventsForMessages(messages)),
    releaseNativeExchanges:true,materializeObservations:true,retainUnconsumedEffects:true,retainUnconsumedReads:true};
  const before=deriveDecisionWorkingSet(common), after=deriveDecisionWorkingSet({...common,releaseConsumedReads:true});
  const scoped=deriveDecisionWorkingSet({...common,releaseConsumedReads:new Set(["read-1","read-3"])});
  assert.deepEqual(scoped.view.currentEvidence?.map(entry=>entry.toolCallId),["read-2"]);
  assert.equal(scoped.view.evidenceInventory.find(entry=>entry.toolCallId==="read-3")?.transportResidency, undefined);
  assert.equal(scoped.view.semanticBasisDigest,before.view.semanticBasisDigest);
  assert.equal(before.view.currentEvidence!.length,2);
  assert.equal(after.view.currentEvidence!.length,0);
  assert.equal(after.view.semanticBasisDigest,before.view.semanticBasisDigest);
  assert.equal(after.view.evidenceInventory.length,3);
  assert.ok(after.view.evidenceInventory.filter(e=>e.toolCallId!=='read-3').every(e=>e.transportResidency==='durable_history'));
  assert.ok(after.archived.has('read-1'));assert.ok(!after.archived.has('read-3'));
  assert.ok(after.history?.anchor.resultId);
});

test('unknown large output uses a bounded projection with exact durable Result identity', async () => {
  const {assembler,events}=setup(24000);
  const content=JSON.stringify({schema:'external.unknown/v1',raw:'unknown '.repeat(18000),
    resultRef:{schema:'agentloop.resultRef/v1',resultId:'rr_11111111-1111-4111-8111-111111111111'}});
  const messages:ModelMessage[]=[{role:'user',content:'Use evidence only after reading it.'},
    {role:'assistant',content:'',toolCalls:[{id:'external',name:'external_tool',arguments:{}}]},
    {role:'tool',name:'external_tool',toolCallId:'external',isError:false,content}];
  const result=await assembler.assemble(messages,[]);
  const projected=result.messages.find(m=>m.role==='tool')!;
  assert.ok(projected.content.length<content.length);assert.match(projected.content,/rr_11111111/);
  assert.match(projected.content,/canonical event retained/);
  assert.equal(messages.at(-1)!.content,content);
  assert.ok(result.estimatedInputTokens<result.usableInputTokens);
});

test('read capacity accounts for the final observation identity and Result envelope', async t => {
  const { ToolRegistry } = await import('../src/tools/tool-registry.ts');
  const root=await mkdtemp(join(tmpdir(),'headroom-identity-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'rows.json'),JSON.stringify({rows:Array.from({length:60},(_,n)=>({n,value:'line'.repeat(10)}))}));
  const registry=new ToolRegistry(createComputerTools(new ComputerExecutor(root)));
  const grant=createCapabilityGrant({runId:'identity',actorUserId:'owner',workspaceRoot:root,allowedToolNames:['computer_read_file'],allowedSkillIds:[]});
  const materialized=registry.materialize(grant);
  const encoded:string[]=[];
  const prepared=materialized.prepare({id:'one',name:'computer_read_file',arguments:{path:'rows.json',select:{kind:'json',queries:[{pointer:'/rows',itemCount:60}]}}});
  const value:any=await prepared.execute({grant,readAdmission:{take:()=>{throw Error('actual estimator required');},fits:s=>s.length<11000,commit:s=>{encoded.push(s);return s.length<11000;}}});
  assert.equal(value.runtimeObservation.integrity,'verified');
  assert.equal(encoded.length,1);
  assert.equal(JSON.stringify(value),encoded[0]);
  assert.ok(value.queries[0].returned>0);assert.equal(value.queries[0].returned,value.queries[0].value.length);
});

test('current decision evidence remains exact after a complementary metadata read even when declared carry', async () => {
  const { committedEventsForMessages, fixtureObservation } = await import('./runtime-test-helpers.ts');
  const basis:any={identity:{runId:'carry-rows',planId:'plan',stepId:'leaf',eventWatermark:0,reducerVersion:'v1',viewId:'view',decisionBasisDigest:'basis'},
    toolEffects:{computer_read_file:'read'},contextArgumentTools:['computer_read_file'],contextEvidenceToolCallIds:['rows'],contextEvidenceBindings:{'@e1':'rows'}};
  const messages:ModelMessage[]=[{role:'user',content:'all rows and original scope'}, {role:'assistant',content:'old reasoning '.repeat(4500)},...read('rows',5000)];
  (messages[2] as any).executionHistoryBasis=basis;
  const observed=messages[3] as any;
  observed.runtimeObservation=fixtureObservation(JSON.parse(observed.content),{},'computer_read_file');
  observed.executionOutcome={invocationStatus:'completed',operationStatus:'succeeded'};
  messages.push({role:'assistant',content:'',executionHistoryBasis:basis,toolCalls:[{id:'metadata',name:'computer_read_file',arguments:{path:'meta',_agentloopContext:{decision:{
    target:'analysis',progress:'All rows fully read',remaining:'Synthesize',purpose:'Check status',evidence:['@e1'],disposition:'carry'}}}}]},
    {role:'tool',toolCallId:'metadata',name:'computer_read_file',content:'{"status":"completed"}',isError:false,executionOutcome:{invocationStatus:'completed',operationStatus:'succeeded'}});
  const instance=new ContextAssembler({runId:'carry-rows',systemPrompt:'rules',runtimeContext:{phase:'execution',content:'authority'},
    policy:{budgetStrategy:'headroom-v1',outputReserveTokens:2000,preserveRecentTokens:500,pruneProtectTokens:500},decisionEvents:()=>committedEventsForMessages(messages),
    model:{limits:{contextWindowTokens:24000,maxOutputTokens:2000},complete:async()=>({content:summary,toolCalls:[],finishReason:'stop'})}});
  const result=await instance.assemble(messages,[]);
  assert.deepEqual(JSON.parse(result.messages.find(m=>m.role==='tool'&&m.toolCallId==='rows')!.content).queries[0].value,
    JSON.parse(observed.content).queries[0].value);
  assert.match(result.messages.find(m=>m.role==='user')!.content,/original scope/);
});

test('a deterministic minimum read capacity failure stops before another model turn', async () => {
  const {runAgentLoop}=await import('../src/runtime/agent-loop.ts');
  const {ToolRegistry}=await import('../src/tools/tool-registry.ts');
  const {AppError}=await import('../src/shared/errors.ts');
  let models=0,reads=0;
  await assert.rejects(runAgentLoop({runId:'capacity-stop',input:'Read required source',systemPrompt:'Preserve evidence',maxSteps:4,deferFailureReport:true,
    contextPolicy:{budgetStrategy:'headroom-v1'},
    grant:createCapabilityGrant({runId:'capacity-stop',actorUserId:'owner',allowedToolNames:['read_source'],allowedSkillIds:[]}),
    tools:new ToolRegistry([{ capabilities: builtinToolCapabilities("uploaded_source_read"), name:'read_source',description:'Read required source',effect:'read',inputSchema:{type:'object'},replaySafe:true,parse:v=>v,
      execute:async()=>{reads++;throw new AppError('BAD_REQUEST','Minimum receipt exceeds capacity',400,{reason:'read_capacity_insufficient',sourcePreserved:true});}}]),
    model:{limits:{contextWindowTokens:64000,maxOutputTokens:2000},complete:async()=>{models++;return {content:'',toolCalls:[{id:'read',name:'read_source',arguments:{}}],finishReason:'tool_calls'};}}}),
    (error:any)=>{assert.equal(error.details.reason,'read_capacity_insufficient');assert.equal(error.details.nextAction,'batch_required_input_or_increase_capacity');return true;});
  assert.equal(models,1);assert.equal(reads,1);
});
