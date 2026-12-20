/** Read-only anatomy of historical evidence and saved provider requests.
 * Character accounting is exact JS string length, not tokens or billing.
 */
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {projectMcpTransportAliases,projectToolReceipt} from '/Users/zhujun/coding/data-agent/node_modules/@zhujun/agentloop/dist/runtime/tool-output-protocol.js';
const root=new URL('.',import.meta.url);await mkdir(root,{recursive:true});
const source=new URL('../data-agent-context-trace-20261210/fbeb3491-d201-4083-84d3-38eda4323b48/',root);
const practice=new URL('../context-attention-practice-20261210/artifacts/',root);
const read=async url=>JSON.parse(await readFile(url,'utf8'));
const snapshot=await read(new URL('persisted.json',source));
const events=snapshot.tables.run_events.map(e=>({...e,data:JSON.parse(e.payload_json)}));
const event=n=>events.find(e=>e.seq===n).data;
const full=event(153),canonical=JSON.parse(full.result),payload=canonical.raw.structuredContent;
const args=event(140).arguments;
const J=JSON.stringify,size=v=>J(v).length;
const hash=v=>createHash('sha256').update(typeof v==='string'||Buffer.isBuffer(v)?v:J(v)).digest('hex');
assert.equal(canonical.text,canonical.content[0].text);
assert.equal(canonical.text,canonical.raw.content[0].text);
assert.equal(canonical.text,J(payload));
const nativeText=projectMcpTransportAliases(projectToolReceipt(J({...canonical,resultRef:full.resultRef}),full.toolReceipt));
const native=JSON.parse(nativeText);assert.equal(nativeText.length,6929);
// Actual alias projection hoists toolOutput out of the inner receipt text.
const {toolOutput:innerOutput,...nativeInnerExpected}=payload;
assert.deepEqual(JSON.parse(native.text),nativeInnerExpected);
assert.deepEqual(native.toolOutput,innerOutput);
assert.deepEqual(native.toolOutput,native.toolReceipt.output);
function contributions(object){
  const result=Object.entries(object).map(([key,value],i)=>({key,valueCharacters:size(value),
    entryCharacters:size(key)+1+size(value)+(i?1:0)}));
  assert.equal(2+result.reduce((n,r)=>n+r.entryCharacters,0),size(object));return result;
}
const groups={
  diagnostic:['status','error','execution_state','plan_verification'],
  identity:['schema','scenario_id','query_id','catalog_revision','execution_path','context_id','execution_context_id'],
  navigation:['error_ref','path','bytes','sha256','workspace_ref','read_contract','plan_verification_ref'],
  workingSet:['working_set'],
  coverage:['domain_outcome','content_complete'],
  protocol:['toolOutput'],
};
const fieldRows=contributions(payload).map(row=>({...row,group:Object.entries(groups).find(([,keys])=>keys.includes(row.key))?.[0]}));
assert.ok(fieldRows.every(r=>r.group));
const grouped=Object.keys(groups).map(group=>({group,characters:fieldRows.filter(r=>r.group===group).reduce((n,r)=>n+r.entryCharacters,0),keys:groups[group]}));
assert.equal(2+grouped.reduce((n,r)=>n+r.characters,0),size(payload));
const nativeRows=contributions(native);
const failedSql=args.sql,diagnostic=payload.error.diagnostic;
const representation={
  original:{sql:failedSql,sqlValueCharacters:size(failedSql),params:args.params,paramsValueCharacters:size(args.params)},
  compilerDiagnostic:{source_scan:diagnostic.source_scan,characters:size(diagnostic.source_scan)},
  exactSameSqlBytes:failedSql===diagnostic.source_scan.query_scope_sql,
  sameBoundParameterValues:[...args.params].sort().join('\0')===Object.values(diagnostic.source_scan.parameters).sort().join('\0'),
  warning:'Original and compiler SQL differ in placeholder encoding and NULL syntax. Do not merge as byte-identical or infer general semantic equivalence.'};
assert.equal(representation.exactSameSqlBytes,false);assert.equal(representation.sameBoundParameterValues,true);
const focused=await read(new URL('context-1-focused.json',practice));
// App-specific contract preview only, not a Runtime filter or deployed API.
// The full source diagnostic remains in the already saved artifact. Every
// repair guard except source_scan's SQL/parameter expansion stays inline.
const {source_scan:scanDetails,...actionableDiagnostic}=payload.error.diagnostic;
const producerCandidate={schema:payload.schema,status:payload.status,
  execution_state:payload.execution_state,execution_context_id:payload.execution_context_id,
  query_id:payload.query_id,catalog_revision:payload.catalog_revision,
  error:{...payload.error,diagnostic:{...actionableDiagnostic,
    source_scan:{scope_id:scanDetails.scope_id,table_alias:scanDetails.table_alias}}},
  artifact:{workspace_ref:payload.workspace_ref,sha256:payload.sha256,
    error_pointer:'/error',diagnostic_pointer:'/error/diagnostic/source_scan'},
  toolOutput:payload.toolOutput};
const savedArtifactBytes=await readFile(payload.path);
assert.equal(hash(savedArtifactBytes),payload.sha256);
assert.deepEqual(JSON.parse(savedArtifactBytes.toString('utf8')).error,payload.error);
assert.deepEqual(producerCandidate.error.diagnostic.accepted_forms,payload.error.diagnostic.accepted_forms);
assert.equal(producerCandidate.error.diagnostic.instruction,payload.error.diagnostic.instruction);
assert.equal(producerCandidate.error.diagnostic.actual_values,null);
await writeFile(new URL('producer-model-receipt-candidate.json',root),J(producerCandidate)+'\n',{mode:0o600});
const history=focused.evidence.toolCalls.find(e=>e.eventSeq===153);
assert.equal(history.result.error.schema,'agentloop.assessmentEvidenceReference/v1');
assert.equal(history.result.error.ref,'#/currentDecision/currentFailure/error');
assert.equal(history.arguments.ref,'#/currentDecision/currentFailure/originalArguments');
assert.deepEqual(focused.currentDecision.currentFailure.error,payload.error);
assert.deepEqual(focused.currentDecision.currentFailure.originalArguments,args);
function strings(value,path='#',out=[]){
  if(typeof value==='string')out.push({path,text:value,characters:value.length});
  else if(value&&typeof value==='object')for(const[k,v]of Object.entries(value))strings(v,path+'/'+k,out);
  return out;
}
const rawStrings=strings(focused);
const exactGroups=new Map();
for(const s of rawStrings){if(s.characters<100)continue;const rows=exactGroups.get(s.text)??[];rows.push({path:s.path,characters:s.characters});exactGroups.set(s.text,rows);}
const duplicateLeaves=[...exactGroups.values()].filter(rows=>rows.length>1).map(rows=>({characters:rows[0].characters,count:rows.length,paths:rows.map(r=>r.path)})).sort((a,b)=>b.characters*(b.count-1)-a.characters*(a.count-1));
const needles={originalSql:failedSql,normalizedSql:diagnostic.source_scan.query_scope_sql,
  missingField:'index_name',errorCode:'metric_sql_mismatch',errorMessage:payload.error.message};
const needleOccurrences=Object.fromEntries(Object.entries(needles).map(([name,text])=>[name,rawStrings.filter(s=>s.text.includes(text)).map(s=>({path:s.path,occurrences:s.text.split(text).length-1,characters:s.characters}))]));
const originalRequest=event(160),component=originalRequest.contextComposition;
const wire=await read(new URL('wire-10-1-focused-0.json',practice));
const invocation=await read(new URL('invocation-1-focused-0-0.json',practice));
const checkpoints=[];
for(const arm of ['full','shared','focused']){
  const c=await read(new URL(`context-1-${arm}.json`,practice));
  const row={arm,contextCharacters:size(c),fields:contributions(c)};
  const f=c.evidence.toolCalls.find(e=>e.eventSeq===153);
  row.failedEvidenceCharacters=size(f);row.failedEvidenceFields=contributions(f);
  if(arm==='focused')row.currentFailureFields=contributions(c.currentDecision.currentFailure);
  checkpoints.push(row);
}
const result={schema:'experiment.sqlRepairContextAnatomy/v1',sourceRunId:snapshot.runId,
  accounting:'Exact JavaScript UTF-16 character lengths; key/separator overhead assigned once. Nested diagnostics are not additive to parent.',
  sourceHashes:{snapshot:hash(snapshot),failedResult:hash(full.result),savedFocusedWire:hash(wire)},
  historical:{requestSeq:160,model:originalRequest.request.model,components:component.componentCharacters,
    totalCharacters:component.totalCharacters,componentEstimatedTokens:component.componentEstimatedTokens,
    providerInputTokens:event(179)?.usage?.inputTokens,
    nativeFailureCharacters:nativeText.length,canonicalFailureCharacters:full.result.length,
    failureStructuredPayloadCharacters:size(payload),rawPackagingHasFourExactPayloadCopies:true,
    rawCopiesNotEqualToActualSentBody:true,nativeToolOutputAndReceiptOutputEqual:true,
    canonicalTopLevel:contributions(canonical),nativeTopLevel:nativeRows,
    assistantArgumentFields:contributions(args),payloadFields:fieldRows,payloadGroups:grouped,
    diagnosticFields:contributions(diagnostic),originalFailedGuardEvent:event(155),successGuardEvent:event(190),
    historicalFullWireAvailable:false},
  sqlRepresentations:representation,
  producerCandidate:{deployed:false,fullErrorPreservedInSavedArtifact:true,savedArtifactSha256Verified:true,
    currentStructuredPayloadCharacters:size(payload),candidateCharacters:size(producerCandidate),
    reductionPercent:100*(1-size(producerCandidate)/size(payload)),
    retainedAllDiagnosticFieldsExceptSqlExpansion:true,
    omittedTopLevelFields:Object.keys(payload).filter(k=>!Object.hasOwn(producerCandidate,k)),
    boundary:'Contract preview only; not model-quality, reader migration or consumer compatibility validation. Keep kernel protocol metadata and original caller history.'},
  simulation:{checkpoints,focusedCurrentFailureCharacters:size(focused.currentDecision.currentFailure),
    focusedErrorExactlyShared:true,focusedArgumentsExactlyShared:true,remainingDuplicateLongStrings:duplicateLeaves,
    focusOccurrences:needleOccurrences,wireMessages:wire.messages.map((m,i)=>({index:i,role:m.role,
      contentCharacters:typeof m.content==='string'?m.content.length:size(m.content)})),
    invocationRuntimeCharacters:invocation.runtimeContext.content.length,
    serializedRuntimeCharacters:size(focused),noSeparateNativeFailureToolMessage:true},
  limits:['Historical full wire unavailable: component counts and reconstructed native body only.',
    'Controlled simulation carries evidence inside Runtime, not the original native tool transcript.',
    'No model hidden reasoning was captured; historical assistantText and assistantReasoning diagnostics are zero.',
    'Guard state=closed on failure 155 denotes circuit state, not proof that SQL is repaired. Use event type, materialProgress and query status.',
    'Kernel tool receipt effectState unknown and replayPolicy unsafe coexist with domain execution_state not_started. Scope matters; do not generalize replay safety.',
    'Anatomy only: no new provider calls, production input changes or lifecycle release.']};
// Locate provider completion after the repair request, without assuming its seq.
result.historical.providerInputTokens=events.find(e=>e.seq>160&&e.type==='model.request.completed').data.usage.inputTokens;
await writeFile(new URL('analysis.json',root),J(result)+'\n',{mode:0o600});
console.log(J({historical:{canonical:full.result.length,native:nativeText.length,payload:size(payload),argumentCharacters:size(args),groups:grouped,diagnosticFields:result.historical.diagnosticFields},
  simulation:{currentFailureCharacters:result.simulation.focusedCurrentFailureCharacters,checkpoints:checkpoints.map(({arm,contextCharacters,failedEvidenceCharacters})=>({arm,contextCharacters,failedEvidenceCharacters})),duplicates:duplicateLeaves.slice(0,6)},providerInput:result.historical.providerInputTokens}));
