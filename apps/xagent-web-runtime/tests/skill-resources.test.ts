import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Checkout } from '../src/hub/client.ts'
import { createEngine } from '../src/runtime/engine.ts'
import { replyText, replyTool } from './model-fixture.ts'

const id = 'office-guide'
const path = 'references/office.md'
const canonical = `skill://${id}/${path}`
const instructions = '使用随包发布的办公节能制度，必要时查阅参考文件。'
const task = '本周能做哪几项节能工作？'
const content = Buffer.from('frozen plain archive')
const sha256 = createHash('sha256').update(content).digest('hex')
const ref = { skillId: 'office-market', versionId: 'office-version', version: '1.2.0', sha256 }

function checkoutFor(manifest: Record<string, unknown>): Checkout {
  const runId = 'run-manual'
  const selection = { schema_version: 2, active_skill_ids: [id], mcp_dependencies_by_skill: { [id]: [] },
    skills: [{ skill_id: id, source_kind: 'market', market_skill_id: ref.skillId, market_version_id: ref.versionId,
      package_hash: sha256, version: ref.version, package_format: 'plain-zip-v1', encrypted: false, policy_revision: 2 }] }
  return {
    claim: { runId, snapshotRef: sha256, expiresAt: Date.now() + 60_000,
      holder: { runtime_instance_id: 'runtime-loop-fixture', runtime_generation: 1, worker_id: 'worker', fencing_token: 2 } },
    run: { id: runId, status: 'running', attempt: 1, user_id: 'actor', conversation_id: 'conversation',
      input_snapshot: { message: task, model_id: 'model', files: [], context: {
        conversation_id: 'conversation', conversation_history: [], selected_tool_type: 'skill', selected_tool_id: id,
      } },
      trusted_runtime_context: { connector_scope: { frozen_skill_selection: selection, evidence: {
        mcp_catalog: { capabilities: [{ name: 'an-auto-available-connector' }] },
        retained_skill_packages: [{ qualification: { skillEname: id, skillId: ref.skillId, versionId: ref.versionId,
          versionName: ref.version, packageSha256: sha256, packageFormat: 'plain-zip-v1', encrypted: false,
          policyRevision: 2, memberPolicies: [], scriptExecutionAllowed: false, authorized: true, installable: true, manifest } }],
      } } } },
    grant: { input: { message: task, model_id: 'model', attachments: [] }, skills: selection,
      mcp_scope: { mode: 'auto', policy_version: 2, server_ids: [] },
      skill_packages: [{ skill_id: ref.skillId, version_id: ref.versionId, sha256,
        content_path: `/internal/v1/runs/${runId}/skill-packages/${ref.skillId}/${ref.versionId}/${sha256}/content` }] },
  }
}

test('Web-selected plain Skill loads and reads the authorized resource inside the kernel Run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'loop-manual-'))
  const calls: string[] = []
  const readOffsets: number[] = []
  let requestedSkillId = ''
  const model = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    const names: string[] = (input.tools ?? []).map((entry: { function: { name: string } }) => entry.function.name)
    const name = input.tool_choice?.function?.name
    const transcript = input.messages.map((entry: { content?: string }) => entry.content ?? '').join('\n').replaceAll('\\"', '"')
    if (name === 'resolve_conversation_turn') {
      calls.push(name)
      return replyTool(response, input, name, {
        mode: 'reply', relation: 'new_goal', inputMode: 'none', effectiveGoal: task,
        taskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'answer', requiresExecution: false,
          deliverables: [{ targetId: 'answer', purpose: task, expectedArtifactCount: 1, action: 'none', kind: 'none', surface: 'conversation' }] },
        evidenceStrategy: 'none', sourceBinding: { mode: 'none', visibleDirectoryIds: [] },
        userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
      })
    }
    if (name === 'submit_outcome_plan') {
      calls.push(name)
      requestedSkillId = /private-skill:([0-9a-f-]{36})/.exec(transcript)?.[1] ?? ''
      assert.ok(requestedSkillId, transcript.slice(-4000))
      return replyTool(response, input, name, {
        schema: 'agentloop.outcomePlan/v2', goal: task, shape: 'single_leaf', roundScope: null,
        selectedSkillRoles: [{ skillId: requestedSkillId, role: 'support', reason: 'Use the selected guide.' }],
        leaves: [{ id: 'use-manual', objective: task, role: 'deliver', dependsOn: [], requiredFacts: [],
          skillIds: [requestedSkillId], requiredCapabilities: ['xagent.skill.resources'],
          sourceConstraint: null, evidenceContract: null, targetIds: ['answer'], resultRequirements: [] }],
      })
    }
    if (name === 'submit_assessment' || names.includes('submit_assessment')) {
      calls.push('submit_assessment')
      return replyTool(response, input, 'submit_assessment', {
        criteria: ['delivered', 'requested_goal', 'delivery_target:answer'].map(criterionId => ({
          criterionId, satisfied: true, rationale: '已使用本轮授权的制度。', evidenceRefs: ['candidateOutput'],
          contractCheck: { status: 'valid', rationale: '回复符合制度。' },
        })), skills: [{ skillId: requestedSkillId, status: 'followed', followed: true, violations: [],
          evidenceRefs: ['candidateOutput'], rationale: '已查阅随包参考。' }],
        claimDependencies: [], concernResolutions: [], feedback: '', failedBoundary: null,
      })
    }
    if (!transcript.includes(instructions)) {
      assert.ok(names.includes('load_skill'))
      assert.ok(!names.includes('skill_resource_list') && !names.includes('skill_resource_read'))
      calls.push('load_skill')
      return replyTool(response, input, 'load_skill', { name: id })
    }
    if (!calls.includes('skill_resource_list')) {
      assert.ok(names.includes('skill_resource_list'))
      calls.push('skill_resource_list')
      return replyTool(response, input, 'skill_resource_list', { skill_id: id })
    }
    if (!calls.includes('reject-cross-skill-resource')) {
      calls.push('reject-cross-skill-resource')
      return replyTool(response, input, 'skill_resource_read', { skill_id: id, path: `skill://another-skill/${path}` })
    }
    if (!transcript.includes('ZJ01')) {
      assert.ok(names.includes('skill_resource_read'))
      calls.push('skill_resource_read')
      return replyTool(response, input, 'skill_resource_read', { skill_id: id, path: canonical, max_chars: 4 })
    }
    if (!transcript.includes('关灯')) {
      assert.ok(names.includes('skill_resource_read'))
      calls.push('skill_resource_read')
      return replyTool(response, input, 'skill_resource_read', { skill_id: id, path, start_char: 4 })
    }
    return replyText(response, input, '本周优先执行 ZJ01，下班关闭照明。')
  })
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
  t.after(async () => { model.closeAllConnections(); model.close(); await rm(root, { recursive: true, force: true }) })
  const address = model.address()
  assert.ok(address && typeof address === 'object')
  const checkout = checkoutFor({ id, scripts: [], connectors: [], members: [] })
  let downloads = 0
  const engine = createEngine({
    workspaceRoot: root, resolveKey: async () => 'fixture-key',
    models: { providers: { fixture: { kind: 'openai-compatible', protocol: 'chat-completions',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'XAGENT_RUN_MODEL_KEY',
      defaultModel: 'model', contextWindowTokens: 131072, maxOutputTokens: 2048, maxAttempts: 1 } },
      defaultProvider: 'fixture', defaultModelKey: 'model', models: { model: { providerKey: 'fixture', providerModel: 'model' } } },
    files: {
      readInput: async () => assert.fail('no input'), publishArtifact: async () => assert.fail('no upload'),
      readSkillPackage: async (claim, binding) => {
        assert.equal(claim, checkout.claim)
        assert.deepEqual(binding, ref)
        downloads++
        return content
      },
    },
    skillResourceSocket: join(root, 'sandbox.sock'),
  })
  const sandbox = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const value = JSON.parse(body)
    assert.equal(value.skill_ename, id)
    assert.equal(value.sha256, sha256)
    assert.deepEqual(Buffer.from(value.archive, 'base64'), content)
    if (request.url === '/manual') {
      response.end(JSON.stringify({ instructions, resources: [{ path, size: 10, kind: 'reference' }] }))
      return
    }
    assert.equal(request.url, '/resource')
    assert.equal(value.path, path)
    readOffsets.push(value.start_char)
    const first = value.start_char === 0
    response.end(JSON.stringify({ path, size: 10, content: first ? 'ZJ01' : '关灯',
      start_char: value.start_char, end_char: first ? 4 : 6, next_start_char: first ? 4 : null,
      truncated: first, eof: !first }))
  })
  await new Promise<void>(resolve => sandbox.listen(join(root, 'sandbox.sock'), resolve))
  t.after(() => { sandbox.closeAllConnections(); sandbox.close() })
  const signal = new AbortController().signal
  const outcome = await engine(checkout, signal)
  assert.equal(outcome.status, 'succeeded', JSON.stringify({ calls, outcome }))
  assert.match(outcome.result?.response ?? '', /ZJ01/)
  assert.deepEqual(calls, ['resolve_conversation_turn', 'submit_outcome_plan', 'load_skill', 'skill_resource_list',
    'reject-cross-skill-resource', 'skill_resource_read', 'skill_resource_read', 'submit_assessment'])
  assert.deepEqual(readOffsets, [0, 4])
  assert.equal(downloads, 1)
  await assert.rejects(engine(checkoutFor({ id, scripts: [{ path: 'scripts/tool.py' }], connectors: [] }), signal),
    { code: 'RUN_SKILL_ADAPTER_REQUIRED' })
  assert.equal(downloads, 1)
})
