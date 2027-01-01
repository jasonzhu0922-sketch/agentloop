import { ContextAssembler } from '../src/runtime/context-assembler.ts';
import { OpenAICompatibleModel, ResponsesModel } from '../src/runtime/models.ts';
import { renderPromptBlocks } from '../src/runtime/prompt-sections.ts';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { encodeDomainProjection, measureDomainProjection, verifyDomainEncoding } from '../src/runtime/context-compression/index.ts';

// Local, offline structural replay only. Never log statements, query rows,
// prompts or credentials. Never read records for a later request.
const [host, directory] = process.argv.slice(2);
if (!host || !directory) throw Error("Expected data-agent directory and a frozen run directory");
const { projectQuerySelections } = await import(pathToFileURL(resolve(host,'src/domain-context-view.ts')).href);
const { compactDetails } = await import(pathToFileURL(resolve(host,'src/domain-context.ts')).href);
const views = JSON.parse(readFileSync(resolve(directory,'domain-contexts.json'),'utf8'));
const db = new DatabaseSync(resolve(directory,'runtime.sqlite'), {readOnly:true});
const events = db.prepare('SELECT seq,type,payload_json FROM run_events WHERE run_id=? AND seq<=? ORDER BY seq');
const actions = db.prepare('SELECT metadata_json FROM runtime_actions WHERE run_id=? AND id=?');
const frames = db.prepare("SELECT seq FROM run_events WHERE run_id=? AND type='context.assembled' ORDER BY seq").all(views[0].runId);
assert.equal(frames.length,views.length);
const samples = [];
for (const [i,view] of views.entries()) {
  const {runId} = view;
  const {seq} = frames[i];
  const rows = events.all(runId,seq);
  const facts = [], records = new Map(), committed = new Map();
  for (const event of rows) {
    const entry = JSON.parse(event.payload_json);
    if (event.type==='tool.result_committed') committed.set(entry.toolCallId,entry);
    if (event.type!=='tool.completed' || entry.operationStatus!=='succeeded') continue;
    if (!entry.result?.startsWith('{')) continue;
    const data = JSON.parse(entry.result)?.raw?.structuredContent;
    if (data?.schema!=='data-agent.semanticQueryExecution/v1') continue;
    const action = actions.get(runId,entry.toolReceipt.execution.actionId);
    const record = JSON.parse(action.metadata_json).runtimeResult;
    const digest = createHash('sha256').update(record.payload.content).digest('hex');
    assert.ok(record.payload.content===entry.result && entry.resultRef.resultId===record.ref.resultId
      && digest===committed.get(entry.toolCallId)?.resultSha256 && digest===record.payload.sha256);
    records.set(record.ref.resultId,record);
    const scope = {runId, intentId:data.decision.intent_id, planId:record.producer.planId,
      stepId:record.producer.stepId, planVersion:view.state.basis.planVersion, canonicalRevision:view.state.basis.canonicalRevision};
    assert.ok(Object.entries(scope).every(([k,v])=>view.state.basis[k]===v));
    facts.push({...record.producer,scope,revision:event.seq,operationStatus:'succeeded',
      resultRef:record.ref.resultId,resultDigest:digest,details:compactDetails({...data,_envelope:JSON.parse(entry.result)})});
  }
  const {hostPolicy,...body} = view.state;
  const sample = {seq, results:facts.length};
  if (!facts.length) {samples.push(sample);continue;}
  assert.ok(body.results.every(row=>records.has(row.resultId)));
  const initial = {schema:'agentloop.domainContextProjection/v1',scope:facts[0].scope,
    revision:String(view.revision),extensionId:'data-agent',sources:[],needs:[],content:JSON.stringify(body)};
  const project = mode => projectQuerySelections(initial,facts,JSON.parse(records.get(facts[0].resultRef).payload.content).raw.structuredContent.result_scope.scenario_id,
    async id=>records.get(id),[],undefined,mode==='shared'?measureDomainProjection:undefined);
  for (const mode of ['direct','shared']) {
    const start = performance.now(), cpu=process.cpuUsage(), memory=process.memoryUsage().heapUsed;
    const projection = await project(mode);
    const carrier = encodeDomainProjection(projection);
    const decoded = carrier ? verifyDomainEncoding(projection,carrier.content).decoded : JSON.parse(projection.content);
    const get = (root,path)=>path.slice(1).split('/').reduce((x,k)=>x[k.replaceAll('~1','/').replaceAll('~0','~')],root);
    const seen = new Set();
    let checked=0;
    for (const source of projection.sources) {
      const record = records.get(source.sourceId);
      const pointer = projection.coveredResultPointers[source.id];
      assert.ok(record && record.payload.sha256===source.version && pointer);
      const key = JSON.stringify([source.sourceId,source.selection]);
      assert.ok(!seen.has(key) && record.assessment.selections.some(item=>item.pointer===source.selection));
      seen.add(key);
      const actual = get(decoded,pointer), wanted = get(JSON.parse(record.payload.content),source.selection);
      assert.ok(wanted!==undefined && JSON.stringify(actual)===JSON.stringify(wanted));
      if (source.selection.endsWith('/dataset')) assert.ok(JSON.stringify(get(JSON.parse(carrier?.content??projection.content),pointer))===JSON.stringify(wanted));
      checked++;
    }
    const timing=process.cpuUsage(cpu);
    sample[mode]={checked,uncovered:projection.needs.length,raw:projection.content.length,
      ...measureDomainProjection(projection),bytes:Buffer.byteLength(carrier?.content??projection.content),
      ms:+(performance.now()-start).toFixed(2),cpuMicros:timing.user+timing.system,heapDelta:process.memoryUsage().heapUsed-memory};
    if (i === views.length-1 && mode==='shared') {
      assert.equal(records.size,7);
      assert.equal(checked,28);
      assert.ok(sample.shared.contentCharacters <= 40000 && sample.shared.serializedCharacters <= 64000);
      assert.ok([...records.values()].every(r=>r.assessment.selections.length===4));
      // Restore the original outer policy. Use a synthetic system, native pair
      // and tool schema. No adapter invocation or external request.
      const wrapped = {...projection,content:JSON.stringify({...decoded,hostPolicy})};
      const compact = encodeDomainProjection(wrapped);
      assert.ok(compact && compact.locations.size===28);
      assert.ok(JSON.stringify(JSON.parse(compact.content).hostPolicy)===JSON.stringify(hostPolicy));
      const system=renderPromptBlocks([{key:'rules',stability:'stable',content:'Keep all limitations.'}]);
      const tools=[{name:'read',description:'read current evidence',inputSchema:{type:'object',properties:{}}}];
      const messages=[{role:'user',content:'Check evidence.'},
        {role:'assistant',content:'',toolCalls:[{id:'fixture',name:'read',arguments:{}}]},
        {role:'tool',toolCallId:'fixture',name:'read',content:'receipt',isError:false}];
      sample.protocols=[];
      for (const Model of [OpenAICompatibleModel,ResponsesModel]) {
        const model=new Model({baseUrl:'https://fixture.invalid',apiKey:'offline',model:'fixture',
          promptLayout:'history-prefix-v1',contextWindowTokens:128000,maxOutputTokens:4096});
        const assembler=new ContextAssembler({runId,systemPrompt:system.content,systemPromptSections:system.promptSections,
          runtimeContext:{phase:'execution',content:'current'},model});
        assembler.setDomainContextProjection(wrapped);
        const request=await assembler.assemble(messages,tools);
        const escaped=compact.content.replaceAll('<','\\u003c').replaceAll('>','\\u003e').replaceAll('&','\\u0026');
        assert.ok(request.runtimeContext.content.includes(escaped),'the validated projection must appear in the selected request');
        const trial=await model.previewInput({runId,phase:'execution',systemPrompt:system.content,
          systemPromptSections:system.promptSections,messages:request.messages,runtimeContext:request.runtimeContext,tools});
        assert.ok(trial.verified);
        sample.protocols.push({adapter:Model.name,verified:true,mapped:compact.locations.size});
      }
    }
  }
  // Time host selection alone, after a warm pass. Heap deltas include GC.
  if (i === views.length-1 && process.argv.includes('--benchmark')) {
    const timings={direct:[],shared:[]};
    for(let n=0;n<30;n++) for(const mode of n%2 ? ['direct','shared'] : ['shared','direct']) {
      const start=performance.now(), cpu=process.cpuUsage(), heap=process.memoryUsage().heapUsed;
      const view=await project(mode);
      const used=process.cpuUsage(cpu);
      timings[mode].push({ms:performance.now()-start,cpuMs:(used.user+used.system)/1000,heapDelta:process.memoryUsage().heapUsed-heap});
      assert.equal(view.sources.length,sample[mode].checked);
    }
    for(const [mode,data] of Object.entries(timings)) {
      sample[mode].hostSelection={samples:data.length};
      for(const key of ['ms','cpuMs','heapDelta']) {
        const sorted=data.map(row=>row[key]).sort((a,b)=>a-b);
        const quantile=q=>+sorted[Math.ceil(sorted.length*q)-1].toFixed(2);
        sample[mode].hostSelection[key]={p50:quantile(.5),p95:quantile(.95),max:quantile(1)};
      }
    }
  }
  samples.push(sample);
}
assert.equal(samples.at(-1).shared.checked,4*samples.at(-1).results);
db.close();
console.log(JSON.stringify(samples,null,2));
