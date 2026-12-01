import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ModelAdapter, ModelInvocation } from '@zhujun/agentloop'
import type { Claim } from '../src/hub.ts'
import { executeMcpRun, type McpConnection } from '../src/mcp.ts'

const claim: Claim = {
  runId: 'a'.repeat(32), snapshotRef: 'b'.repeat(64), expiresAt: Date.now() + 60_000,
  holder: { runtime_instance_id: 'runtime-loop-fixture', runtime_generation: 1, worker_id: 'worker', fencing_token: 2 },
}
const tool = { name: 'mcp_time_service_get_current_datetime', description: 'Time service', inputSchema: { type: 'object' } }
const invocationId = 'mcp-' + 'c'.repeat(64)

test('publishes the authorized MCP result and the native receipt together', async () => {
  const requests: ModelInvocation[] = []
  const signal = new AbortController().signal
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 10000, maxOutputTokens: 1000 },
    async complete(request) {
      requests.push(request)
      if (requests.length === 1) return { content: '', finishReason: 'tool_calls', toolCalls: [
        { id: 'native-model-call', name: tool.name, arguments: { timezone: 'Asia/Shanghai' } },
      ] }
      assert.match(JSON.stringify(request.messages), /2026-12-01T12:30:00/)
      return { content: '上海时间 12:30。', toolCalls: [], finishReason: 'stop' }
    },
  }
  let closed = false
  const mcp: McpConnection = {
    async open(run, executionSignal) {
      assert.equal(run, claim)
      assert.equal(executionSignal, signal)
      return {
        tools: [tool],
        async invoke(name, args, callId) {
          assert.equal(name, tool.name)
          assert.deepEqual(args, { timezone: 'Asia/Shanghai' })
          assert.equal(callId, 'agentloop-mcp-1-1')
          return { status: 'succeeded', tools: [tool], value: {
            invocation_id: invocationId, outcome: 'succeeded', receipt_status: 'recorded',
            mcp_result: { structuredContent: { datetime: '2026-12-01T12:30:00+08:00' } },
          } }
        },
        close() { closed = true },
      }
    },
  }
  const reply = await executeMcpRun(mcp, claim, model, '查询上海时间', signal)
  assert.equal(reply.status, 'succeeded')
  assert.match(reply.result!.response, new RegExp(invocationId))
  assert.deepEqual(reply.result?.mcpReceipts, [{
    invocationId, toolName: tool.name, outcome: 'succeeded', receiptStatus: 'recorded',
  }])
  assert.equal(closed, true)
})

test('halts after an uncertain MCP result and preserves the invocation acknowledgement state', async () => {
  let calls = 0
  const model: ModelAdapter = {
    limits: { contextWindowTokens: 10000, maxOutputTokens: 1000 },
    async complete() {
      ++calls
      return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'first', name: tool.name, arguments: {} }] }
    },
  }
  const mcp: McpConnection = { async open() {
    return {
      tools: [tool],
      async invoke() {
        return { status: 'failed', tools: [tool], value: {
          invocation_id: invocationId, outcome: 'unknown', receipt_status: 'recorded',
        } }
      },
      close() {},
    }
  } }
  const reply = await executeMcpRun(mcp, claim, model, '查询上海时间', new AbortController().signal)
  assert.equal(reply.status, 'failed')
  assert.equal(reply.error?.code, 'RUN_MCP_EXECUTION_UNKNOWN')
  assert.equal(reply.result?.mcpReceipts?.[0]?.invocationId, invocationId)
  assert.equal(calls, 1)
})
