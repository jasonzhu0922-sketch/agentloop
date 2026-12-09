import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyToolOperationOutcome } from '../src/runtime/tool-operation-outcome.ts';
import { ContextAssembler } from '../src/runtime/context-assembler.ts';
import { runAgentLoop } from '../src/runtime/agent-loop.ts';
import { createCapabilityGrant } from '../src/runtime/capability-grant.ts';
import { ToolRegistry } from '../src/tools/tool-registry.ts';
import { loadMcpToolsFromConfigWithFactory } from '../src/mcp/mcp-loader.ts';

test('MCP operation errors are failures without treating business isError values as protocol errors', () => {
  for (const encode of [(x: unknown) => x, JSON.stringify]) {
    assert.deepEqual(classifyToolOperationOutcome(encode({schema:'agentloop.mcpToolResult/v1', isError:true})),
      {status:'failed', reason:'mcp_tool_error'});
    assert.equal(classifyToolOperationOutcome(encode({schema:'agentloop.mcpToolResult/v1', isError:false,
      raw:{structuredContent:{rows:[{isError:true}]}}})).status, 'succeeded');
    assert.equal(classifyToolOperationOutcome(encode({isError:true})).status, 'succeeded');
  }
  assert.equal(classifyToolOperationOutcome({exitCode:0}).status, 'succeeded');
  assert.equal(classifyToolOperationOutcome({exitCode:2}).status, 'failed');
  assert.equal(classifyToolOperationOutcome({exitCode:null}).status, 'unknown');
});

test('MCP projection retains complete structured payload and additional content without duplicate encodings', async () => {
  const payload = {definition:'context '.repeat(1500), next_call:{tool:'mcp_fixture_execute', arguments:{handle:'opaque'}},
    zero:0, missing:null, empty:[], coverage:{complete:false}};
  const encoded = JSON.stringify(payload);
  const raw = {structuredContent:payload, isError:false, _meta:{revision:'v1'},
    content:[{type:'text', text:encoded}, {type:'text', text:'additional caveat'},
      {type:'resource_link', uri:'https://example.test/evidence', name:'evidence'}]};
  const result = JSON.stringify({schema:'agentloop.mcpToolResult/v1', serverKey:'fixture', toolName:'prepare',
    text:encoded + '\nadditional caveat', content:raw.content, raw, isError:false,
    evidenceReceipt:{schema:'agentloop.toolEvidenceReceipt/v1', sourceType:'mcp', facts:[], sourceRefs:[]}});
  const assembler = new ContextAssembler({runId:'mcp-projection', systemPrompt:'system',
    runtimeContext:{phase:'execution',content:'current state'},
    model:{limits:{contextWindowTokens:64000,maxOutputTokens:4096},
      complete:async () => {throw new Error('No summarizer or extra model turn expected');}}});
  const canonical: any[] = [{role:'assistant',content:'',toolCalls:[{id:'prepare',name:'mcp_fixture_prepare',arguments:{}}]},
    {role:'tool',toolCallId:'prepare',name:'mcp_fixture_prepare',content:result,isError:false}];
  const assembly = await assembler.assemble(canonical, []);
  const text = assembly.messages.find(x=>x.role==='tool')!.content;
  const projected = JSON.parse(text.split('\n\n')[0]);
  assert.deepEqual(projected.structuredContent,payload);
  assert.deepEqual(projected.content,raw.content.slice(1));
  assert.deepEqual(projected.metadata,{_meta:{revision:'v1'}});
  assert.equal(projected.isError,false);
  assert.ok(text.length < result.length / 2);
  assert.equal(canonical[1].content,result,'Raw evidence remains intact');
});

test('real MCP loader errors enter the existing failure circuit before a third identical execution', async () => {
  let executions=0, turns=0;
  const events:any[]=[];
  const loaded = await loadMcpToolsFromConfigWithFactory({servers:[{key:'fixture',transport:'http',url:'https://fixture.test'}]},
    {create:async()=>({request:async method=> {
      if(method==='tools/list') return {tools:[{name:'execute',inputSchema:{type:'object'}}]};
      executions++;
      return {isError:true,structuredContent:{status:'rejected',error:{code:'invalid_handle',retry_same_request:false}},
        content:[{type:'text',text:'invalid_handle; use the returned execution handle'}]};
    },close:async()=>{}})});
  const name=loaded.tools[0].name;
  const grant=createCapabilityGrant({actorUserId:'test-owner',runId:'mcp-failure',depth:0,
    allowedToolNames:[name],allowedSkillIds:[]});
  await assert.rejects(()=>runAgentLoop({runId:grant.runId,systemPrompt:'Execute the query.',input:'Read records.',grant,
    tools:new ToolRegistry(loaded.tools),maxSteps:20,emit:event=>{events.push(event);},
    model:{limits:{contextWindowTokens:1000000,maxOutputTokens:8192},complete:async request=>{
      turns++;
      if(turns===2) {
        const previous=request.messages.find(x=>x.role==='tool');
        assert.equal(previous?.isError,true);
        assert.match(previous!.content,/invalid_handle/);
      }
      return {content:'',finishReason:'tool_calls',toolCalls:[{id:`attempt-${turns}`,name,arguments:{handle:'wrong'}}]};
    }}}), (error:any)=>error.code==='STEP_NOT_COMPLETED' && error.details?.reason==='execution_failure_circuit_open');
  assert.equal(executions,2);
  const completions=events.filter(x=>x.type==='tool.completed');
  assert.equal(completions.length,2);
  for(const event of completions) {
    assert.equal(event.data.invocationStatus,'completed');
    assert.equal(event.data.operationStatus,'failed');
    assert.equal(event.data.isError,true);
  }
  assert.equal(events.filter(x=>x.type==='execution.failure_observed').length,2);
});
