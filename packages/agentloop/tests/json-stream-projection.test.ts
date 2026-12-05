import assert from "node:assert/strict";
import test from "node:test";
import { projectCommandResult } from "../src/runtime/command-result-projection.ts";
import { projectJsonStream } from "../src/runtime/json-stream-projection.ts";
import { ContextAssembler } from "../src/runtime/context-assembler.ts";
import { OpenAICompatibleModel, ResponsesModel } from "../src/runtime/models.ts";
import { buildDynamicSystemPromptRepresentation } from "../src/runtime/dynamic-prompt.ts";
import { renderPromptBlocks } from "../src/runtime/prompt-sections.ts";
import type { ModelMessage } from "../src/runtime/contracts.ts";
import { createResultTool } from "../src/tools/result-tool.ts";
import { createRuntimeResult } from "../src/runtime/runtime-result.ts";
import { createCapabilityGrant } from "../src/runtime/capability-grant.ts";

const resultRef = { schema: "agentloop.resultRef/v1", resultId: "rr_11111111-1111-4111-8111-111111111111" };
const body = (size: number) => `{"arbitrary":{"measurements":[{"value":9007199254740993.01,"empty":null}],"complete":false},"caveats":["Unverified units"],"diagnostics":"${"x".repeat(size)}"}`;
test("small streams stay byte-exact and scalar metadata cannot displace an independently readable container", () => {
  const stdout = '{"values":[1,null,3]}';
  const small: any = projectCommandResult({exitCode:0,stdout,stderr:'diagnostic',resultRef});
  assert.equal(small.stdout, stdout);
  assert.equal(small.stderr, 'diagnostic');
  assert.equal(small.structuredStreams, undefined);
  assert.ok(small.streams.every((stream: any) => stream.complete));
  const lexical = '{' + Array.from({length:40},(_,i)=>`"metadata${i}":${i}`).join(',')
    + ',"payload":{"rows":[{"value":9007199254740993.01}],"complete":false},"bulk":"' + 'x'.repeat(24000) + '"}';
  const projected: any = projectJsonStream(lexical, '/stdout', 10000);
  assert.match(projected.entries.find((entry: any) => entry.select === '/payload').text, /9007199254740993\.01/);
  assert.ok(JSON.stringify(projected).length <= 10000);
});
test("small arbitrary values survive long siblings without promoting completeness or numeric rounding", () => {
  for (const size of [11904, 12282, 60000]) {
    const stdout = body(size), source = { exitCode: 0, stdout, stderr: "", resultRef, runtimeObservation: { integrity: "unknown" } };
    const view: any = projectCommandResult(source);
    const stream = view.structuredStreams[0];
    assert.ok(JSON.stringify(stream).length <= 10000);
    assert.equal(stream.complete, false);
    assert.deepEqual(view.resultRef, resultRef);
    assert.equal(view.runtimeObservation.integrity, "unknown");
    assert.match(stream.entries.find((e: any) => e.select === "/arbitrary").text, /9007199254740993\.01/);
    assert.match(stream.entries.find((e: any) => e.select === "/arbitrary").text, /"complete":false/);
    assert.equal(stream.entries.find((e: any) => e.select === "/caveats").text, '["Unverified units"]');
    const omitted = stream.omitted.find((e: any) => e.select === "/diagnostics");
    assert.equal(stdout.slice(omitted.characterOffset, omitted.characterOffset + omitted.characterLimit).length, omitted.characterLimit);
    assert.equal(source.stdout, stdout);
    assert.equal(view.streams[0].complete, false);
  }
});
test("lexical selection respects escaped keys, duplicate-key ambiguity and bounded collection navigation", () => {
  const view: any = projectJsonStream('{"a/b~":{"text":"escaped \\" value"},"bulk":[' + Array(4000).fill('"record"').join(',') + ']}', '/stdout');
  assert.equal(view.entries[0].select, '/a~1b~0');
  assert.equal(view.omitted[0].select, '/bulk');
  assert.equal(view.entries.some((e: any) => e.select.startsWith('/bulk/')), false);
  assert.equal(projectJsonStream('{"same":0,"same":1}', '/stdout'), undefined);
  assert.equal(projectJsonStream('plain text', '/stdout'), undefined);
  assert.equal(projectJsonStream('['.repeat(80) + '0' + ']'.repeat(80), '/stdout'), undefined);
  assert.ok(JSON.stringify(projectJsonStream('{"huge-key' + 'x'.repeat(20000) + '":1}', '/stdout') ?? {}).length < 12000);
});

test("omitted lexical windows are exact authorized Result reads and never cross a JSON string pointer", async () => {
  const stdout = body(25000), raw = { exitCode: 1, stdout, stderr: 'execution diagnostic', truncated: true };
  const result = createRuntimeResult({kind:'tool',producer:{runId:'run',planId:'plan',stepId:'step',toolCallId:'call',toolName:'inspect'},
    value:raw,publication:{status:'committed'}});
  const projection: any = projectCommandResult({...raw,resultRef:result.ref});
  assert.equal(projection.exitCode,1); assert.equal(projection.truncated,true);
  const omitted = projection.structuredStreams[0].omitted.find((e:any)=>e.select==='/diagnostics');
  const tool = createResultTool({readAuthorized:async()=>result} as any);
  const grant = createCapabilityGrant({actorUserId:'user',runId:'run',planId:'plan',stepId:'step',depth:0,workspaceRoot:'/tmp',allowedToolNames:['read_result'],allowedSkillIds:[]});
  assert.deepEqual(omitted.readArguments, {pointer:'/stdout',characterOffset:omitted.characterOffset,characterLimit:omitted.characterLimit});
  assert.match(projection.structuredStreams[0].instruction, /projection .* is not stored in the Result/);
  const read: any = await tool.execute({grant},tool.parse({resultId:result.ref.resultId,...omitted.readArguments}));
  assert.equal(read.content,stdout.slice(omitted.characterOffset,omitted.characterOffset+omitted.characterLimit));
  assert.equal(read.sourceResultRef.resultId,result.ref.resultId);
});

for (const Model of [OpenAICompatibleModel, ResponsesModel]) test(`${Model.name}: actual wire keeps projected values, pairing, stable head and appended history`, async t => {
  const sent: any[] = [], responses = Model === ResponsesModel;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(responses ? {status:'completed', output_text:'OK'} : {choices:[{finish_reason:'stop',message:{content:'OK'}}]}), {headers:{'content-type':'application/json'}});
  });
  const system = buildDynamicSystemPromptRepresentation({phase:'execution',baseInstructions:['Static rules'],contractLines:[],extraLines:[]});
  const model = new Model({baseUrl:'https://projection.test/v1',apiKey:'fixture',model:'fixture',contextWindowTokens:128000,maxOutputTokens:4096,maxAttempts:1});
  const make = (revision: number) => new ContextAssembler({runId:'projection',systemPrompt:system.content,systemPromptSections:system.promptSections,
    runtimeContext:{phase:'execution',...renderPromptBlocks([{key:'runtime.skills',stability:'stable',content:'Exact Skill body'},{key:'runtime.base',content:'Current state '+revision}])}, model});
  const history: ModelMessage[] = [{role:'user',content:'Inspect values'}, {role:'assistant',content:'',toolCalls:[{id:'call',name:'inspect',arguments:{}}]},
    {role:'tool',toolCallId:'call',name:'inspect',content:JSON.stringify({exitCode:0,stdout:body(18000),stderr:'',resultRef}),isError:false}];
  const original = JSON.stringify(history);
  const a = await make(1).assemble(history, []);
  const b = await make(2).assemble([...history,{role:'user',content:'Now explain the same value'}], []);
  await model.complete({runId:'projection',phase:'execution',systemPrompt:system.content,systemPromptSections:system.promptSections,runtimeContext:a.runtimeContext,messages:a.messages,tools:[],promptLayout:'history-prefix-v1'});
  await model.complete({runId:'projection',phase:'execution',systemPrompt:system.content,systemPromptSections:system.promptSections,runtimeContext:b.runtimeContext,messages:b.messages,tools:[],promptLayout:'history-prefix-v1'});
  const before = responses ? sent[0].input : sent[0].messages, after = responses ? sent[1].input : sent[1].messages;
  assert.deepEqual(before.slice(0,-1), after.slice(0,before.length-1));
  if(responses) assert.equal(sent[0].instructions,sent[1].instructions);
  assert.ok(['system','developer'].includes(after.at(-1).role));
  assert.match(JSON.stringify(after),/9007199254740993/);
  assert.match(JSON.stringify(after),/jsonStreamProjection/);
  assert.equal(JSON.stringify(history),original);
});
