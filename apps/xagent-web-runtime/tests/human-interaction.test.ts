import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Checkout } from '../src/hub/client.ts'
import { RunBlocked } from '../src/runtime/contracts.ts'
import { createEngine } from '../src/runtime/engine.ts'
import { replyText, replyTool } from './model-fixture.ts'

const interactionTool = 'request_human_loop'
const confirmation = {
  kind: 'confirmation', title: '确认操作', prompt: '是否批准执行？', rationale: '需要明确授权', evidenceRefs: [],
  responseSchema: { type: 'confirm', acceptLabel: '批准', rejectLabel: '停止' }, resume: { mode: 'continue_step' },
}

for (const clarify of [true, false]) {
  test(clarify ? 'delivers an ordinary clarification as conversation text' :
    'does not offer structured interaction and blocks an unsolicited interaction call', async t => {
    const message = clarify ? '请分析数据' : '执行操作前需要我的明确批准'
    const answer = '你希望分析哪一组数据？请提供名称。'
    const runId = 'run-interaction-fixture'
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'loop-interaction-'))
    const requests: string[][] = []
    const model = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      const input = JSON.parse(body)
      const tools = (input.tools ?? []) as { function: { name: string, parameters?: {
        properties?: { criteria?: { items?: { properties?: { criterionId?: { enum?: string[] } } } } },
      } } }[]
      const names = tools.map(tool => tool.function.name)
      requests.push(names)
      if (names.includes('resolve_conversation_turn')) {
        return replyTool(response, input, 'resolve_conversation_turn', {
          mode: clarify ? 'clarify' : 'reply', relation: 'new_goal', inputMode: 'none', effectiveGoal: message,
          taskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'answer', requiresExecution: false,
            deliverables: [{ targetId: 'answer', purpose: message, expectedArtifactCount: 1, action: 'none', kind: 'none', surface: 'conversation' }] },
          evidenceStrategy: 'none', sourceBinding: { mode: 'none', visibleDirectoryIds: [] },
          userConstraints: clarify ? ['请询问用户需要分析的数据名称。'] : [],
          memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
        })
      }
      const assessment = tools.find(tool => tool.function.name === 'submit_assessment')
      if (assessment) {
        const criterionIds = assessment.function.parameters?.properties?.criteria?.items?.properties?.criterionId?.enum ?? []
        return replyTool(response, input, 'submit_assessment', {
          criteria: criterionIds.map(criterionId => ({
            criterionId, satisfied: true, rationale: '询问本轮缺少的数据名称。',
            evidenceRefs: ['candidateOutput'], contractCheck: { status: 'valid', rationale: '澄清符合任务目标。' },
          })),
          skills: [], claimDependencies: [], concernResolutions: [], feedback: '', failedBoundary: null,
        })
      }
      return clarify ? replyText(response, input, answer) : replyTool(response, input, interactionTool, confirmation)
    })
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
    t.after(async () => { model.closeAllConnections(); model.close(); await rm(workspaceRoot, { recursive: true, force: true }) })
    const address = model.address()
    assert.ok(address && typeof address === 'object')

    const checkout: Checkout = {
      claim: { runId, snapshotRef: 'a'.repeat(64), expiresAt: Date.now() + 60_000,
        holder: { runtime_instance_id: 'runtime-loop-fixture', runtime_generation: 1, worker_id: 'worker', fencing_token: 2 } },
      run: { id: runId, status: 'running', attempt: 1, user_id: 'actor', conversation_id: 'conversation',
        input_snapshot: { message, model_id: 'model', files: [], context: { conversation_id: 'conversation', conversation_history: [] } },
        trusted_runtime_context: { connector_scope: { evidence: { mcp_catalog: { capabilities: [] } } } } },
      grant: { input: { message, model_id: 'model', attachments: [] },
        skills: { schema_version: 2, active_skill_ids: [], skills: [] }, skill_packages: [],
        mcp_scope: { mode: 'auto', policy_version: 2, server_ids: [] } },
    }
    const execute = createEngine({
      workspaceRoot,
      files: {
        readInput: async () => assert.fail('the fixture has no attachments'),
        publishArtifact: async () => assert.fail('the interaction must produce no artifact'),
      },
      resolveKey: async () => 'fixture-model-key',
      models: { defaultProvider: 'default', defaultModelKey: 'model', providers: { default: {
        kind: 'openai-compatible', protocol: 'chat-completions', baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKeyEnv: 'XAGENT_RUN_MODEL_KEY', defaultModel: 'model', contextWindowTokens: 131072, maxOutputTokens: 2048,
      } } },
    })

    const signal = new AbortController().signal
    if (clarify) {
      const outcome = await execute(checkout, signal)
      assert.deepEqual(outcome, { status: 'succeeded', result: { response: answer } }, JSON.stringify(requests))
      assert.deepEqual(requests.slice(0, 2), [['resolve_conversation_turn'], []])
    } else {
      await assert.rejects(() => execute(checkout, signal),
        error => error instanceof RunBlocked && error.code === 'RUN_INTERACTION_ADAPTER_REQUIRED')
      assert.equal(requests.length, 2)
      assert.ok(requests[1]?.length, JSON.stringify(requests))
      assert.equal(requests[1]?.includes(interactionTool), false)
    }
  })
}
