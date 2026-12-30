// Read-only, offline. Only counts, ordinals and sizes leave the archive.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [archive, dist] = process.argv.slice(2);
const runtime = name => import(dist ? pathToFileURL(resolve(dist, "runtime", name + ".js")).href
  : new URL("../src/runtime/" + name + ".ts", import.meta.url).href);
const { committedDecisionRecords } = await runtime("committed-decision-records");
const { reconstructRecoveryTranscript, failureReportEvidence } = await runtime("recovery-transcript");
const { deriveDecisionWorkingSet } = await runtime("decision-working-set");
const { ContextAssembler } = await runtime("context-assembler");
const { deriveCurrentDecisionView } = await runtime("current-decision-view");
const { ExecutionFailureGuard, operationFingerprint } = await runtime("execution-failure-guard");
const { validateDomainContextProjection } = await runtime("domain-context");
const hash = text => createHash("sha256").update(text).digest("hex");
const archiveBytes={};
function files(dir) {
  const base = resolve(archive, dir);
  return readdirSync(base).filter(f => f.endsWith(".json")).sort((a,b) => parseInt(a)-parseInt(b)).map(name => {
    const bytes = readFileSync(resolve(base, name));
    archiveBytes[dir]=(archiveBytes[dir]??0)+bytes.length;
    assert.ok(name.endsWith(hash(bytes) + ".json"));
    return JSON.parse(bytes);
  });
}
const snapshot = files("snapshots").at(-1);
const run = snapshot.summary.run;
const events = files("events").flat().map(({ type, seq, run_id, payload_json }, i) => {
  assert.equal(run_id, run.id);
  assert.equal(seq, i+1);
  return { type, seq, data: JSON.parse(payload_json) };
});
assert.equal(events.length, snapshot.summary.lastEventSeq);
const of = type => events.filter(x => x.type === type);
const stepId = of("plan.step.started")[0].data.stepId;
assert.equal(of("plan.step.started").length, 1);
const commits = of("tool.result_committed");
const results = new Map();
for (const {data:c} of commits) {
  const completed = of("tool.completed").find(x => x.data.toolCallId === c.toolCallId).data;
  assert.ok(hash(completed.result) === c.resultSha256);
  if (!c.resultRef) continue;
  const action = snapshot.tables.runtime_actions.find(a => a.result_ref === c.resultRef.resultId);
  const result = JSON.parse(action.metadata_json).runtimeResult;
  assert.ok(result.publication.status === "committed" && result.producer.actionId === action.id &&
    result.producer.runId === run.id && result.producer.stepId === stepId && result.producer.toolCallId === c.toolCallId &&
    result.payload.sha256 === c.resultSha256 && hash(result.payload.content) === c.resultSha256);
  results.set(c.resultRef.resultId, result);
}
const rows = of("model.request.completed").map(({seq,data},i) => {
  const start = of("model.request.started")[i];
  const assembly = of("context.assembled").findLast(x => x.seq < start.seq)?.data;
  const attempt = data.promptDiagnostics?.attempts.at(-1);
  const parts = attempt?.components;
  const recorded = assembly?.decisionWorkingSet?.transport;
  return { seq, phase: data.purpose ?? data.phase, chars:start.data.contextComposition.componentCharacters,
    bytes: Object.fromEntries(["history","runtimeState","tools","instructions"].map(k=>[k,parts?.[k]?.bytes])),
    sections: attempt?.runtimeSectionSizes?.sections.map(s=>s.bytes), recorded, estimate:assembly?.estimatedInputTokens,
    usage:data.usage, projectionMs:assembly?.decisionWorkingSet?.projectionMs };
});
// The original base prompt/schema aren't persisted. Freeze the last recorded base+tools
// for the projection allowance, use a real assembler for the variable part only.
const capacity = events.at(-1).data.details;
const base = capacity.fixedBreakdown.authorityAndBaseRuntimeTokens + capacity.fixedBreakdown.toolSchemaTokens;
const allowance = Math.floor((capacity.usableInputTokens - base)/2);
const bytes = v => Buffer.byteLength(JSON.stringify(v));
// Sensitivity only, holding each original request and usage fixed. Later
// rows are not a forecast of steps after the first capacity crossing.
let scale=1;
for (const row of rows) if (row.phase==="execution") {
  row.calibrated=Math.ceil(row.estimate*scale);
  row.remaining=capacity.usableInputTokens-row.calibrated;
  scale=Math.max(1,row.usage.inputTokens/row.estimate);
}
const replay = [];
for (const {seq,data} of of("context.assembled")) {
  const prefix = events.slice(0,seq-1);
  const { messages } = reconstructRecoveryTranscript({userInput:run.input,stepId,events:prefix});
  const records = committedDecisionRecords(prefix);
  const report = prefix.at(-1)?.type === "failure_report.started" || prefix.some(x=>x.type==="failure_report.started");
  const args = { messages, records, runId:run.id, releaseNativeExchanges:!report, materializeObservations:!report,
    retainUnconsumedEffects:true, evidenceEntryCharacters:16000, evidenceBudgetCharacters:allowance };
  const view = deriveDecisionWorkingSet(args);
  if (dist) assert.deepEqual(view.transportDiagnostics, data.decisionWorkingSet.transport);
  const row = { seq, native:view.transportDiagnostics.nativeToolResultCharacters,
    nativeCommits:view.messages.filter(m=>m.role==="tool").map(m=>commits.find(c=>c.data.toolCallId===m.toolCallId).seq),
    nativeBytes:view.messages.filter(m=>m.role==="tool").reduce((n,m)=>n+Buffer.byteLength(m.content),0),
    selected:view.view.currentEvidence?.map(entry=>[commits.find(c=>c.data.toolCallId===entry.toolCallId).seq,entry.result.length]),
    reasons:view.transportDiagnostics.retainedReasons, detail:view.transportDiagnostics.retainedMembers };
  if (report && failureReportEvidence) {
    const projected = failureReportEvidence(messages,[...results.values()]);
    row.report = { observations:projected.observations.length, selectedBytes:bytes(projected.observations),
      before:bytes(messages.map(m=>[m.role,m.content,m.toolCalls])),
      after:bytes(projected.messages.map(m=>[m.role,m.content,m.toolCalls]))+bytes(projected.observations) };
    for (const m of messages.filter(m=>m.role==="tool" && (m.isError || !m.toolReceipt?.result)))
      assert.ok(projected.messages.includes(m));
  }
  if (!report) {
    const create = () => new ContextAssembler({runId:run.id,systemPrompt:"offline",runtimeContext:{phase:"execution",content:"offline"},
      verifyDomainResultRead:async ({resultId,version,toolCallId})=>{
        const r=results.get(resultId);
        return r?.producer.toolCallId===toolCallId && r.payload.sha256===version && r.producer.stepId===stepId;
      },
      decisionEvents:()=>prefix,model:{completedExchangePolicy:"releasable",limits:{contextWindowTokens:128000,maxOutputTokens:16384},
        estimateInputTokens: inv => base + Math.ceil((bytes(inv.messages.map(m=>m.content))+Buffer.byteLength(inv.runtimeContext.content))/4),
        complete:()=>{throw Error("offline replay cannot call a model")}}});
    const tools = [{name:"read_result",inputSchema:{enum:["producer_exchange","step_history"]},description:""}];
    const assembler = create();
    const out = await assembler.assemble(messages,tools);
    row.projectedToolChars = out.messages.filter(m=>m.role==="tool" && m.name!=="load_skill").reduce((n,m)=>n+m.content.length,0);
    row.runtimeBytes = Buffer.byteLength(out.runtimeContext.content);
    row.variableBytes = row.runtimeBytes + bytes(out.messages.map(m=>[m.role,m.content,m.toolCalls]));
    // Counterfactual host fixture only. No selection policy in the kernel.
    // Retain the latest discovery batch natively. The example decision needs
    // exact coverage from older pages and two specific candidate records.
    const identity = records.checkpoints.at(-1)?.basis?.identity;
    if (!dist && identity) {
      const scope = {runId:run.id,stepId,planId:identity.planId,planVersion:identity.planVersion,
        canonicalRevision:identity.canonicalState.revision,intentId:identity.canonicalState.intentId};
      const sources=[], values={}, pointers={};
      for (const checkpoint of records.checkpoints.slice(0,-1)) for (const call of checkpoint.toolCalls) {
        const event = commits.find(c=>c.data.toolCallId===call.id);
        if(event.data.toolReceipt?.output?.content?.completeness!=="partial") continue;
        const result = results.get(event.data.resultRef.resultId);
        const page = JSON.parse(result.payload.content).raw.structuredContent;
        for(const [name,value] of [["coverage",page.coverage],...([58,268].includes(event.seq)?[["candidates/0",page.candidates[0]]]:[])]) {
          const id="s"+sources.length;
          sources.push({ id, sourceId:result.ref.resultId,kind:"result_body",precision:"exact",
            scope:JSON.stringify({runId:run.id,intentId:scope.intentId}),version:result.payload.sha256,
            selection:"/raw/structuredContent/"+name });
          values[id]=value; pointers[id]="/"+id;
        }
      }
      const projection = validateDomainContextProjection({schema:"agentloop.domainContextProjection/v1",extensionId:"replay",
        scope,revision:String(seq),content:JSON.stringify(values),needs:[],sources,
        coveredResultSourceIds:Object.keys(values),coveredResultPointers:pointers},{extensionId:"replay",scope});
      const host=create();
      host.setCurrentDecisionView({...deriveCurrentDecisionView({runId:run.id}),identity});
      host.setDomainContextProjection(projection,{status:"current"});
      const projected=await host.assemble(messages,tools);
      assert.ok(projected.runtimeContext.content.includes(projection.content.replaceAll("<","\\u003c").replaceAll(">","\\u003e").replaceAll("&","\\u0026")));
      const retired=host.decisionWorkingSet.evidenceInventory.filter(x=>x.transportResidency==="durable_history");
      assert.equal(retired.length,new Set(sources.map(s=>s.sourceId)).size);
      assert.ok(retired.every(x=>x.toolReceipt.output.content.completeness==="partial"));
      assert.equal(projected.messages.filter(m=>m.role==="tool"&&m.name==="read_result").length,
        messages.filter(m=>m.role==="tool"&&m.name==="read_result").length);
      assert.equal(retired.flatMap(entry=>entry.domainSelections??[]).length,sources.length);
      row.host={ transferred:retired.length,
        sourceCommits:retired.map(entry=>commits.find(c=>c.data.toolCallId===entry.toolCallId).seq),
        nativeBytes:projected.messages.filter(m=>m.role==="tool").reduce((n,m)=>n+Buffer.byteLength(m.content),0),sourceSelections:sources.length,content:projection.content.length,
        toolChars:projected.messages.filter(m=>m.role==="tool"&&m.name!=="load_skill").reduce((n,m)=>n+m.content.length,0),
        runtimeBytes:Buffer.byteLength(projected.runtimeContext.content),
        variableBytes:Buffer.byteLength(projected.runtimeContext.content)+bytes(projected.messages.map(m=>[m.role,m.content,m.toolCalls])) };
    }
  }
  replay.push(row);
}
const failures = of("execution.failure_observed").map(({seq,data:d})=>({seq,decision:d.decision,operation:d.operationFingerprint.slice(0,10),
  family:d.failureFamilyFingerprint.slice(0,10),progress:d.materialProgress,retry:commits.find(x=>x.data.toolCallId===d.toolCallId).data.toolReceipt.output.error.retry}));
const guard=new ExecutionFailureGuard();
for(const [i,{data:d}] of of("execution.failure_observed").entries()) {
  const c=commits.find(x=>x.data.toolCallId===d.toolCallId).data;
  const call={toolCallId:c.toolCallId,toolName:c.toolName,gapId:d.gapId,args:{observationRequestKey:c.runtimeObservation.requestKey}};
  assert.ok(operationFingerprint(call)===d.operationFingerprint);
  failures[i].before=guard.beforeExecute(call).decision;
  if(failures[i].before==="continue") failures[i].after=guard.observe({...call,toolReceipt:c.toolReceipt,
    invocationStatus:c.invocationStatus,operationStatus:c.operationStatus,failurePhase:c.failurePhase}).decision;
}
console.log(JSON.stringify({archiveBytes,projection:dist?"installed-baseline":"source",events:events.length,elapsedMs:run.finished_at-run.created_at,toolCalls:commits.length,results:results.size,
  reads:of("context.history.read").map(x=>x.data.characters),total:rows.reduce((n,r)=>n+r.usage.inputTokens+r.usage.outputTokens,0),
  allowance,rows,capacity,failures,replay},null,2));
