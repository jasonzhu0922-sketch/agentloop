import { builtinToolCapabilities } from "../src/planning/capability-catalog.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeResult, parseRuntimeResult } from '../src/runtime/runtime-result.ts';
import { prepareAssessmentResultSet, captureResultAssessment, assessmentResultSources } from '../src/runtime/result-assessment.ts';
import { assessmentResultContext, resultContextAssessmentTool, bindResultContextAssessment } from '../src/planning/result-context-assessment.ts';
import { ModelStepAssessor } from '../src/planning/assessor.ts';
import { OpenAICompatibleModel, ResponsesModel } from '../src/runtime/models.ts';
import { createCanonicalRunState } from '../src/runtime/canonical-run-state.ts';
import { understandTask } from '../src/runtime/task-intent.ts';
import type { StepAssessmentInput } from '../src/planning/contracts.ts';
import { tableExtractionAssessment } from '../src/tools/visible-directory-tools.ts';

const scope = { runId: 'run', planId: 'plan', stepId: 'step', actorUserId: 'owner' };
const result = (value: unknown, assessment?: any) => createRuntimeResult({ kind: 'tool', producer: { runId: 'run', planId: 'plan', stepId: 'step', actionId: 'action', toolCallId: 'call', toolName: 'query' }, value, assessment, publication: { status: 'committed' } });
function fixture(): StepAssessmentInput {
 const canonicalState = createCanonicalRunState({ runId: 'run', userInput: 'Return the observed amount and period.',
   executionProtocol: { planningDraft: 'v2', stepCandidateControl: false, assessment: 'result-context-v1' },
   understanding: understandTask({ objective: 'Return the observed amount and period.' }) });
 return { runId: 'run', planId: 'plan', attempt: 1, skills: [], canonicalState: { ...canonicalState, plan: { id: 'plan', version: 1 },
   steps: { step: { stepId: 'step', status: 'running', targetIds: [], evidenceRefs: [], updatedAt: 1 } } },
   step: { id: 'step', objective: 'Return the result', role: 'deliver', executionBinding: { targetIds: [] }, successCriteria: [
     { id: 'answer', description: 'Address the user request', verification: 'model_judged', source: 'task' },
     { id: 'method', description: 'Use a particular execution workflow', source: 'planner', basis: { kind: 'execution_method' } },
   ] }, evidence: { candidateOutput: 'Amount is 0 for 2025.', modelSteps: 2, toolCalls: [] } } as unknown as StepAssessmentInput;
}

test('producer selections preserve exact lexical values, scope and empty/null distinctions without query history', async () => {
 const source = result({ values: { zero: 0, flag: false, empty: null, rows: [], large: '9007199254740993' },
   scope: { period: '2025', grain: 'orders' }, history: 'DISCOVERY_PROCESS'.repeat(10000) }, { kind: 'result', selections: [
     { role: 'value', pointer: '/values' }, { role: 'scope', pointer: '/scope' },
   ] });
 assert.ok(parseRuntimeResult(source));
 let reads = 0;
 const set = await prepareAssessmentResultSet({ scope, repository: { readAuthorized: async input => { reads++; assert.equal(input.actorUserId, 'owner'); return source; } }, evidence: [
   { toolCallId: 'call', toolName: 'query', resultRef: source.ref, result: 'untrusted projection', isError: false },
 ], boundResults: [source.ref] });
 assert.equal(reads, 1); assert.equal(set.entries[0]!.version, source.payload.sha256);
 assert.equal(set.entries[0]!.availability, 'provided');
 assert.deepEqual(JSON.parse(set.entries[0]!.values[0]!.content), { zero: 0, flag: false, empty: null, rows: [], large: '9007199254740993' });
 assert.ok(!JSON.stringify(set).includes('DISCOVERY_PROCESS'));
 assert.equal(assessmentResultSources(set, scope)[0]!.sourceId, source.ref.resultId);
 assert.equal(assessmentResultSources(set, scope)[0]!.version, source.payload.sha256);
});

test('generic produced results remain exact; explicit preparation contexts are excluded; unavailable grants do not revive content', async () => {
 const legacy = result('unchanged legacy body'); const context = result({ hugeCatalog: 'intermediate' }, { kind: 'context' });
 const refs = [legacy, context, result({ secret: 'revoked' })];
 const set = await prepareAssessmentResultSet({ scope, repository: { readAuthorized: async input => refs.find((r, i) => i !== 2 && r.ref.resultId === input.resultId) },
   evidence: refs.map((r, i) => ({ toolCallId: 'c'+i, toolName: 'tool', resultRef: r.ref, result: 'not authority', isError: false })) });
 assert.equal(set.entries.length, 2); assert.equal(set.entries[0]!.values[0]!.content, 'unchanged legacy body');
 assert.equal(set.entries[1]!.availability, 'unavailable'); assert.ok(!JSON.stringify(set).includes('revoked'));
});

test('a partial selected window is read_required and cannot masquerade as complete source coverage', async () => {
 const source = result({ rows: [0, false, null], scope: { total: 3 } }, { kind: 'result', selections: [{ role: 'value', pointer: '/rows' }] });
 const set = await prepareAssessmentResultSet({ scope, budgetCharacters: 3, repository: { readAuthorized: async () => source }, evidence: [
  { toolCallId: 'call', toolName: 'query', resultRef: source.ref, result: '', isError: false },
 ] });
 assert.equal(set.entries[0]!.availability, 'read_required'); assert.equal(set.entries[0]!.values[0]!.complete, false);
 assert.equal(set.entries[0]!.values[0]!.selection.pointer, '/rows'); assert.equal(set.entries[0]!.values[0]!.characters, 14);
});

test('large earlier raw data leaves exact later results and denominators available with original identities', async () => {
 const raw = result('abcdefghijk'), small = result({n:2});
 const set = await prepareAssessmentResultSet({ scope, budgetCharacters: 10, repository: {
   readAuthorized: async input => input.resultId === raw.ref.resultId ? raw : small,
 }, evidence: [raw,small].map((r,i)=>({toolCallId:'c'+i,toolName:'query',resultRef:r.ref,result:'',isError:false})) });
 assert.deepEqual(set.entries.map(e=>[e.result.resultId,e.availability,e.values[0].content]),
   [[raw.ref.resultId,'read_required','abc'],[small.ref.resultId,'provided','{"n":2}']]);
 assert.equal(set.entries[0].values[0].end,3);
});

test('table review receives the precise records without duplicating cell data', async () => {
 const row = { row: 2, values: { score: 91.8, grade: 'excellent' } };
 const extracted = { artifact: { manifest: { sourceRange: 'A1:B2' }, sha256: 'hash' },
   caveats: [], truncated: false, files: [{ sheets: [{ rows: ['cell data'.repeat(10000)], records: [row] }] }] };
 const source = result(extracted, captureResultAssessment(tableExtractionAssessment, extracted));
 const set = await prepareAssessmentResultSet({ scope, budgetCharacters: 400, repository: { readAuthorized: async () => source },
   evidence: [{ toolCallId: 'extraction', toolName: 'extract_source_tables', resultRef: source.ref, result: '', isError: false }] });
 const entry = set.entries[0]!;
 assert.equal(entry.availability, 'provided');
 const records = entry.values.find(value => value.role === 'value')!;
 assert.equal(records.selection.pointer, '/files/0/sheets/0/records');
 assert.deepEqual(JSON.parse(records.content), [row]);
 assert.ok(!JSON.stringify(set).includes('cell data'));
});

test('invalid producer view retains observed payload and fails closed as unavailable', () => {
 const assessment = captureResultAssessment(() => { throw Error('bad view'); }, { observed: 42 });
 assert.deepEqual(assessment, { kind: 'unavailable' });
 assert.equal(result({ observed: 42 }, assessment).payload.content, '{"observed":42}');
 assert.equal(parseRuntimeResult({ ...result({ observed: 42 }), assessment: { kind: 'result', selections: [] } }), undefined);
});

test('result assessment sees deliverables but no process/QA obligations, even if complete execution evidence is retained by Runtime', () => {
 const input = fixture();
 input.evidence = { ...input.evidence, toolCalls: [{ toolCallId: 'discover', toolName: 'discover', result: 'HUGE_PROCESS_HISTORY', isError: false }] };
 input.evidenceTimeline = [{ type: 'EXECUTION_TIMELINE' }] as any;
 input.resultSet = { schema: 'agentloop.assessmentResultSet/v1', coverage: 'producer_selected_results', entries: [{
   result: { schema: 'agentloop.resultRef/v1', resultId: 'rr_11111111-1111-4111-8111-111111111111' }, availability: 'provided',
   values: [{ role: 'value', selection: { role: 'value', pointer: '/rows' }, content: '[0,false,null]', contentFormat: 'json', characters: 14, offset: 0, end: 14, complete: true }],
 }] };
 const context = assessmentResultContext(input);
 assert.equal(context.semanticRequirements.length, 1); assert.equal(Object.hasOwn(context.observations, "toolResults"), false);
 assert.ok(!JSON.stringify(context).includes('HUGE_PROCESS_HISTORY')); assert.ok(!JSON.stringify(context).includes('EXECUTION_TIMELINE'));
 const tool: any = resultContextAssessmentTool(input); assert.equal(tool.inputSchema.properties.criteria.maxItems, 1);
 const bound = bindResultContextAssessment(input, { criteria: [{ satisfied: true, rationale: 'Result addresses requested amount.', contractCheck: { status: 'valid', rationale: 'Explicit request.' } }], feedback: '', repairPrerequisite: 'existing_evidence' });
 assert.equal(bound.criteria.length, 2); assert.equal(bound.criteria[1]!.satisfied, true);
 assert.deepEqual(bound.claimDependencies, []);
});


test("a material contradiction remains a repair boundary when the rest of the result is satisfactory", () => {
 const input = fixture();
 const criterion = { id: "analysis_consistency", description: "The headline agrees with the detailed result.", verification: "model_judged", source: "planner", blocking: true } as const;
 const candidate = { ...input, step: { ...input.step, successCriteria: [...input.step.successCriteria, criterion] } };
 const contractCheck = { status: "valid", rationale: "Required for factual delivery." };
 const assessment = bindResultContextAssessment(candidate, { criteria: [
   { contractCheck, satisfied: true, rationale: "The requested comparison and values are present." },
   { contractCheck, satisfied: false, rationale: "The headline reverses the ordering established by the values." },
 ], feedback: "Correct the headline using the existing values.", repairPrerequisite: "existing_evidence" });
 assert.deepEqual(assessment.criteria.map(c => [c.criterionId, c.satisfied]), [
   ["answer", true], ["method", true], ["analysis_consistency", false],
 ]);
 assert.equal(assessment.failedBoundary?.repairPrerequisite, "existing_evidence");
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) for (const layout of ['stable-prefix-v1','history-prefix-v1'] as const)
test(`${Model.name} ${layout}: actual assessment HTTP body contains result values, no execution process or QA interface`, async t => {
 const bodies: any[]=[];
 t.mock.method(globalThis,'fetch',async(_url,init)=>{
  bodies.push(JSON.parse(String(init.body)));
  const args=JSON.stringify({criteria:[{satisfied:true,rationale:'The supplied result matches the requested amount and period.',contractCheck:{status:'valid',rationale:'Explicit requirement.'}}],feedback:'',repairPrerequisite:'existing_evidence'});
  return Response.json(Model===ResponsesModel ? {status:'completed',output:[{type:'function_call',id:'fc1',call_id:'call1',name:'submit_assessment',arguments:args}]}
   :{choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[{id:'call1',type:'function',function:{name:'submit_assessment',arguments:args}}]}}]});
 });
 const input=fixture();
 input.evidence={...input.evidence,toolCalls:[{toolCallId:'process',toolName:'discover_schema',result:'FORBIDDEN_DISCOVERY_HISTORY'.repeat(5000),isError:false}]};
 input.evidenceTimeline=[{type:'FORBIDDEN_EXECUTION_TIMELINE'}] as any;
 input.resultSet={schema:'agentloop.assessmentResultSet/v1',coverage:'producer_selected_results',entries:[{
  result:{schema:'agentloop.resultRef/v1',resultId:'rr_11111111-1111-4111-8111-111111111111'},availability:'provided',
  values:[{role:'value',selection:{role:'value',pointer:'/rows'},content:'[0,false,null]',contentFormat:'json',characters:14,offset:0,end:14,complete:true}],
 }]};
 const model=new Model({baseUrl:'https://result-assessment.example.test/v1',apiKey:'fixture',model:'fixture',contextWindowTokens:128000,maxOutputTokens:4096,maxAttempts:1,promptLayout:layout});
 for(const output of ['Amount is 0 for 2025.','Observed amount is 0 for 2025.'])await new ModelStepAssessor(model).assess({...input,evidence:{...input.evidence,candidateOutput:output}});
 assert.equal(bodies.length,2);
 for(const body of bodies){const text=JSON.stringify(body);assert.ok(text.includes('[0,false,null]'));assert.ok(text.includes('assessmentResultSet/v1'));
  assert.ok(!text.includes('FORBIDDEN_DISCOVERY_HISTORY'));assert.ok(!text.includes('FORBIDDEN_EXECUTION_TIMELINE'));
  assert.equal(body.tools.length,1);assert.equal(body.tools[0].function?.name??body.tools[0].name,'submit_assessment');
  assert.ok(!JSON.stringify(body.tools).includes('"skills"'));assert.equal(body.resultSet,undefined);assert.equal(body.promptLayout,undefined);
 }
 if(Model===ResponsesModel)assert.equal(bodies[0].instructions.split("<runtime_context")[0],bodies[1].instructions.split("<runtime_context")[0]);
 else assert.equal(bodies[0].messages[0].content.split("<runtime_context")[0],bodies[1].messages[0].content.split("<runtime_context")[0]);
 if(layout==='history-prefix-v1')for(const body of bodies){const tail=(Model===ResponsesModel?body.input:body.messages).at(-1);assert.ok(['system','developer'].includes(tail.role));}
});


test('result-only reader definitions and execution share the selected Result boundary',async()=>{
  const {resultContextReadDefinitions,resultContextReadAllowed}=await import('../src/planning/result-context-assessment.ts');
  const resultSet:any={schema:'agentloop.assessmentResultSet/v1',entries:[{result:{schema:'agentloop.resultRef/v1',resultId:'rr_selected'},availability:'read_required',values:[{selection:{pointer:'/dataset'}}]}]};
  const definitions:any=[{name:'read_result',description:'Read',inputSchema:{type:'object',properties:{view:{enum:['result','producer_exchange']}}}},
    { capabilities: builtinToolCapabilities("workspace_command_computation", "skill_local_script_execution", "workspace_artifact_write"), name:'computer_run_command',description:'QA command',inputSchema:{type:'object'}}];
  const readers=resultContextReadDefinitions(resultSet,definitions);
  assert.deepEqual(readers.map(tool=>tool.name),['read_result']);
  assert.deepEqual((readers[0].inputSchema as any).properties.view.enum,['result']);
  assert.ok(resultContextReadAllowed(resultSet,{name:'read_result',arguments:{resultId:'rr_selected',pointer:'/dataset'}}));
  for(const args of [{resultId:'rr_selected',view:'producer_exchange',pointer:'/dataset'},
    {resultId:'rr_other',pointer:'/dataset'},{resultId:'rr_selected',pointer:''}])
    assert.equal(resultContextReadAllowed(resultSet,{name:'read_result',arguments:args}),false);
  assert.deepEqual(resultContextReadDefinitions(undefined,definitions),[]);
  assert.deepEqual(resultContextReadDefinitions({...resultSet,entries:resultSet.entries.map((entry:any)=>({...entry,availability:'provided'}))},definitions),[]);
});

test("complete Results precede fragments regardless of arrival, tool name or format", async () => {
  const log = result("long-log");
  const text = result("XYZ");
  const json = result({ok: false, n: 0}, {kind: "result", selections: [{role: "value", pointer: "/n"}, {role: "status", pointer: "/ok"}]});
  for (const records of [[log, json, text], [text, log, json], [json, text, log]]) {
    const set = await prepareAssessmentResultSet({scope, budgetCharacters: 10, repository: {
      readAuthorized: async request => records.find(r => r.ref.resultId === request.resultId),
    }, evidence: records.map((r,i) => ({ toolCallId: "c"+i, toolName: "opaque", resultRef: r.ref, result: "", isError: false }))});
    assert.deepEqual(set.entries.map(e=>e.result.resultId), records.map(r=>r.ref.resultId));
    const find = (r: typeof log) => set.entries.find(e=>e.result.resultId === r.ref.resultId)!;
    assert.equal(find(log).availability, "read_required");
    assert.equal(find(log).values[0].content, "l");
    assert.deepEqual(find(json).values.map(v=>v.content), ["0","false"]);
    assert.equal(find(text).availability, "provided");
    const {resultContextReadDefinitions, resultContextReadAllowed} = await import("../src/planning/result-context-assessment.ts");
    const reader = resultContextReadDefinitions(set, [{name:"read_result",description:"read",inputSchema:{type:"object"}}])[0];
    assert.deepEqual((reader.inputSchema as any).properties.resultId.enum,[log.ref.resultId]);
    assert.equal((reader.inputSchema as any).properties.pointer,undefined);
    assert.ok(!resultContextReadAllowed(set,{name:"read_result",arguments:{resultId:json.ref.resultId,pointer:"/n"}}));
    assert.ok(resultContextReadAllowed(set,{name:"read_result",arguments:{resultId:log.ref.resultId,characterOffset:1}}));
  }
});

test("multiple oversized bodies share remaining space with valid Unicode and bounded exact selections", async () => {
  const records = [result("😀".repeat(500)),result("abcdefg".repeat(100)),result("false")];
  const set = await prepareAssessmentResultSet({scope, budgetCharacters: 15,
    repository: { readAuthorized: async input=>records.find(r=>r.ref.resultId===input.resultId) },
    evidence: records.map((r,i)=>({toolCallId:String(i), toolName:"log", resultRef:r.ref, result:"", isError:false}))});
  assert.deepEqual(set.entries.map(e=>e.values[0].content),["😀😀","abcde","false"]);
  assert.deepEqual(set.entries.map(e=>e.values[0].end),[4,5,5]);
  assert.deepEqual(set.entries.map(e=>e.availability),["read_required","read_required","provided"]);
});

test("assessment selects different full payloads first without treating a duplicate as provided", async () => {
  const records = [result("abc"), result("abc"), result("defg")];
  const set = await prepareAssessmentResultSet({ scope, evidence: [], boundResults: records.map(r => r.ref),
    repository: { readAuthorized: async ({ resultId }) => records.find(r => r.ref.resultId === resultId) }, budgetCharacters: 8 });
  assert.deepEqual(set.entries.map(e => e.result), records.map(r => r.ref));
  assert.deepEqual(set.entries.map(e => e.availability), ["provided", "read_required", "provided"]);
  assert.deepEqual(set.entries.map(e => e.values[0].content), ["abc", "a", "defg"]);
});
