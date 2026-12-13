import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCapabilityGrant } from '@zhujun/agentloop'
import { createEngine } from '../src/runtime/engine.ts'
import type { Checkout, Claim } from '../src/hub/client.ts'
import { searchTool, type McpSession } from '../src/mcp/client.ts'
import { mcpRunTools } from '../src/mcp/tools.ts'
import { replyText, replyTool } from './model-fixture.ts'

const claim: Claim = {
  runId: 'a'.repeat(32), snapshotRef: 'b'.repeat(64), expiresAt: Date.now() + 60_000,
  holder: { runtime_instance_id: 'runtime-loop-fixture', runtime_generation: 1, worker_id: 'worker', fencing_token: 2 },
}
const tool = { name: 'mcp_time_service_get_current_datetime', description: 'Time service', inputSchema: { type: 'object' }, readOnly: true }
const alternateTool = { ...tool, name: 'mcp_alternate_get_current_datetime' }
const invocationId = 'mcp-' + 'c'.repeat(64)
const alternateInvocationId = 'mcp-' + 'd'.repeat(64)
const subject = '请告诉我上海今天的具体时间。'

test('Web-selected MCP executes inside a kernel Run and delivers the native receipt', async t => {
  const calls: string[] = []
  const nativeCalls: string[] = []
  let useAlternate = false
  let primaryFailed = false
  let cancelBeforeAnswer: AbortController | undefined
  const model = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    const names: string[] = (input.tools ?? []).map((definition: { function: { name: string } }) => definition.function.name)
    const name = input.tool_choice?.function?.name
    if (name === 'resolve_conversation_turn') {
      calls.push(name)
      return replyTool(response, input, name, {
        mode: 'reply', relation: 'new_goal', inputMode: 'none', effectiveGoal: subject,
        taskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'answer', requiresExecution: false,
          deliverables: [{ targetId: 'answer', purpose: subject, expectedArtifactCount: 1,
            action: 'none', kind: 'none', surface: 'conversation' }] },
        evidenceStrategy: 'none', sourceBinding: { mode: 'none', visibleDirectoryIds: [] },
        userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
      })
    }
    if (name === 'submit_outcome_plan') {
      calls.push(name)
      return replyTool(response, input, name, {
        schema: 'agentloop.outcomePlan/v2', goal: subject, shape: 'single_leaf', roundScope: null,
        selectedSkillRoles: [], leaves: [{ id: 'query', objective: subject, role: 'produce', dependsOn: [],
          requiredFacts: [], skillIds: [], requiredCapabilities: ['xagent.mcp.invoke'],
          sourceConstraint: null, evidenceContract: { requiredKinds: ['source_summary'], caveatPolicy: 'strict_fail_on_missing_source' },
          targetIds: ['answer'], resultRequirements: [] }],
      })
    }
    if (name === 'submit_assessment' || names.includes('submit_assessment')) {
      return replyTool(response, input, 'submit_assessment', { criteria: ['query-core-result', 'requested_goal', 'delivery_target:answer'].map(criterionId => ({
        criterionId, satisfied: true, rationale: '使用工具取得实际时间。',
        evidenceRefs: ['candidateOutput'], contractCheck: { status: 'valid', rationale: '时间来自所选服务。' },
      })), skills: [], claimDependencies: [], concernResolutions: [], feedback: '', failedBoundary: null })
    }
    if (names.includes(tool.name) && !JSON.stringify(input.messages).includes('2026-12-01T12:30:00')) {
      const selected = primaryFailed ? alternateTool.name : tool.name
      calls.push(selected)
      return replyTool(response, input, selected, { timezone: 'Asia/Shanghai' })
    }
    cancelBeforeAnswer?.abort()
    return replyText(response, input, '上海当前时间是 12:30。')
  })
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
  const root = await mkdtemp(join(tmpdir(), 'agentloop-mcp-kernel-'))
  t.after(async () => { model.closeAllConnections(); model.close(); await rm(root, { recursive: true, force: true }) })
  const address = model.address()
  assert.ok(address && typeof address === 'object')
  const skills = { schema_version: 2, active_skill_ids: [], skills: [], mcp_dependencies_by_skill: {} }
  const mcpScope = { mode: 'selected', policy_version: 2, server_ids: ['managed-time-service'], revision: 7 }
  const checkout: Checkout = {
    claim,
    grant: { input: { model_id: 'model', message: subject, attachments: [] },
      skills, skill_packages: [], mcp_scope: mcpScope },
    run: { id: claim.runId, status: 'running', attempt: 1, user_id: 'actor', conversation_id: 'conversation',
      input_snapshot: { message: subject, model_id: 'model', files: [], context: {
        conversation_id: 'conversation', conversation_history: [],
      } },
      trusted_runtime_context: { scope_hash: claim.snapshotRef, frozen_skill_selection: skills, admission_scope: {
        scope_hash: claim.snapshotRef, scope_contract_version: 2, scope_source: 'mcp', policy_version: 1,
        settings_revision: mcpScope.revision, frozen_skill_selection: skills,
        evidence: { mcp_catalog: { capabilities: [] }, mcp_scope: mcpScope },
      } } },
  }
  let closed = false
  const execute = createEngine({
    workspaceRoot: root, resolveKey: async () => 'fixture-key',
    models: { providers: { fixture: { kind: 'openai-compatible', protocol: 'chat-completions',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'XAGENT_RUN_MODEL_KEY',
      defaultModel: 'model', contextWindowTokens: 131072, maxOutputTokens: 2048, maxAttempts: 1 } },
      defaultProvider: 'fixture', defaultModelKey: 'model', models: { model: { providerKey: 'fixture', providerModel: 'model' } } },
    files: { readInput: async () => assert.fail('no input'), publishArtifact: async () => assert.fail('no upload') },
    mcp: { async open(run) {
      assert.equal(run, claim)
      const tools = useAlternate ? [tool, alternateTool] : [tool]
      return {
        tools,
        async invoke(name, args, callId) {
          assert.ok(tools.some(candidate => candidate.name === name))
          assert.deepEqual(args, { timezone: 'Asia/Shanghai' })
          assert.match(callId, /^agentloop-mcp-[a-f0-9]{64}$/)
          nativeCalls.push(name)
          if (useAlternate && name === tool.name) {
            primaryFailed = true
            return { status: 'failed', tools, value: {
              invocation_id: invocationId, outcome: 'failed', receipt_status: 'recorded', side_effect_state: 'none',
            } }
          }
          return { status: 'succeeded', tools, value: {
            invocation_id: name === tool.name ? invocationId : alternateInvocationId, outcome: 'succeeded', receipt_status: 'recorded',
            mcp_result: { structuredContent: { datetime: '2026-12-01T12:30:00+08:00' } },
          } }
        },
        close() { closed = true },
      }
    } },
  })
  const outcome = await execute(checkout, new AbortController().signal)
  assert.equal(outcome.status, 'succeeded', JSON.stringify({ calls, outcome }))
  assert.deepEqual(calls, ['resolve_conversation_turn', 'submit_outcome_plan', tool.name])
  assert.match(outcome.result!.response, /12:30/)
  assert.deepEqual(outcome.result?.mcpReceipts, [{ invocationId, toolName: tool.name, outcome: 'succeeded', receiptStatus: 'recorded' }])
  assert.equal(closed, true)

  cancelBeforeAnswer = new AbortController()
  const cancelled = await execute(checkout, cancelBeforeAnswer.signal)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.result?.response, '')
  assert.deepEqual(cancelled.result?.mcpReceipts, outcome.result?.mcpReceipts)

  cancelBeforeAnswer = undefined
  useAlternate = true
  nativeCalls.length = 0
  const recovered = await execute(checkout, new AbortController().signal)
  assert.equal(recovered.status, 'succeeded', JSON.stringify({ calls, nativeCalls, recovered }))
  assert.deepEqual(nativeCalls, [tool.name, alternateTool.name])
  assert.match(recovered.result!.response, /12:30/)
  assert.deepEqual(recovered.result?.mcpReceipts, [
    { invocationId, toolName: tool.name, outcome: 'failed', receiptStatus: 'recorded' },
    { invocationId: alternateInvocationId, toolName: alternateTool.name, outcome: 'succeeded', receiptStatus: 'recorded' },
  ])
})

test('accepts only discovered tools and never redispatches an uncertain effect', async () => {
  const search = { name: searchTool, description: 'Search for MCP tools', inputSchema: { type: 'object' } }
  const calls: string[] = []
  const session: McpSession = { tools: [search], close() {}, async invoke(name, _args) {
    calls.push(name)
    return name === searchTool
      ? { status: 'succeeded', tools: [search, tool], value: {} }
      : { status: 'failed', tools: [tool], value: { invocation_id: invocationId, outcome: 'unknown', receipt_status: 'recorded' } }
  } }
  const mcp = mcpRunTools(session, claim, new AbortController().signal)
  const grant = createCapabilityGrant({ runId: 'kernel-run', actorUserId: 'actor', depth: 0,
    allowedToolNames: mcp.tools.map(item => item.name), allowedSkillIds: [] })
  const discovery = mcp.tools.find(item => item.name === searchTool)!
  const invoke = mcp.tools.find(item => item.name === 'mcp_invoke_discovered')!
  const input = { name: tool.name, arguments: {} }
  await assert.rejects(invoke.execute({ grant, toolCallId: 'early' }, input), /no longer visible/)
  await discovery.execute({ grant, toolCallId: 'search' }, { query: 'time' })
  await assert.rejects(invoke.execute({ grant, toolCallId: 'invoke' }, input), /结果未知/)
  await assert.rejects(invoke.execute({ grant, toolCallId: 'retry' }, input), /结果未知/)
  assert.deepEqual(calls, [searchTool, tool.name])
  assert.equal(mcp.failure?.code, 'RUN_MCP_EXECUTION_UNKNOWN')
  assert.equal(mcp.receipts[0]?.invocationId, invocationId)
})

test('preserves native receipts when approval is unavailable or the tool returns no result', async () => {
  for (const [outcome, receiptStatus, code] of [
    ['awaiting_approval', 'not_required', 'RUN_MCP_INTERACTION_REQUIRED'],
    ['succeeded', 'recorded', 'RUN_MCP_RESULT_INCOMPLETE'],
  ] as const) {
    const session: McpSession = { tools: [tool], close() {}, async invoke() {
      return { status: outcome === 'succeeded' ? 'succeeded' : 'failed', tools: [tool],
        value: { invocation_id: invocationId, outcome, receipt_status: receiptStatus } }
    } }
    const mcp = mcpRunTools(session, claim, new AbortController().signal)
    const grant = createCapabilityGrant({ runId: 'kernel-run', actorUserId: 'actor', depth: 0,
      allowedToolNames: [tool.name], allowedSkillIds: [] })
    await assert.rejects(mcp.tools[0]!.execute({ grant, toolCallId: 'test' }, {}))
    assert.deepEqual(mcp.receipts, [{ invocationId, toolName: tool.name, outcome, receiptStatus }])
    assert.equal(mcp.failure?.code, code)
  }
})

test('allows recovery only after a recorded read failure with no side effect', async () => {
  const write = { ...tool, name: 'mcp_update_time', readOnly: false }
  for (const [source, sideEffect, receiptStatus, canRecover] of [
    [tool, 'none', 'recorded', true],
    [tool, 'possible', 'recorded', false],
    [tool, undefined, 'recorded', false],
    [tool, 'none', 'failed', false],
    [write, 'none', 'recorded', false],
  ] as const) {
    const tools = [...new Map([source, alternateTool, write].map(item => [item.name, item])).values()]
    const nativeCalls: string[] = []
    const session: McpSession = { tools, close() {}, async invoke(name) {
      nativeCalls.push(name)
      if (name === source.name) return { status: 'failed', tools, value: {
        invocation_id: invocationId, outcome: 'failed', receipt_status: receiptStatus, side_effect_state: sideEffect,
      } }
      return { status: 'succeeded', tools, value: {
        invocation_id: alternateInvocationId, outcome: 'succeeded', receipt_status: 'recorded', mcp_result: { content: [] },
      } }
    } }
    const mcp = mcpRunTools(session, claim, new AbortController().signal)
    const grant = createCapabilityGrant({ runId: 'kernel-run', actorUserId: 'actor', depth: 0,
      allowedToolNames: tools.map(item => item.name), allowedSkillIds: [] })
    const call = (name: string, toolCallId: string) => mcp.tools.find(item => item.name === name)!.execute({ grant, toolCallId }, {})
    await assert.rejects(call(source.name, 'original'))
    await assert.rejects(call(source.name, 'repeat'))
    await assert.rejects(call(write.name, 'write'))
    if (canRecover) {
      await call(alternateTool.name, 'alternate')
      assert.deepEqual(nativeCalls, [source.name, alternateTool.name])
      assert.equal(mcp.failure, undefined)
    } else {
      await assert.rejects(call(alternateTool.name, 'alternate'))
      assert.deepEqual(nativeCalls, [source.name])
      assert.equal(mcp.failure?.code, 'RUN_MCP_EXECUTION_FAILED')
    }
  }
})
