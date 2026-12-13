import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HubRuntime, type Checkout } from '../src/hub/client.ts'
import { createEngine } from '../src/runtime/engine.ts'
import { bindPresentationSkill, parsePresentationSource, PresentationSandbox } from '../src/skills/presentation.ts'
import { ArtifactAcceptanceService, ComputerExecutor } from '@zhujun/agentloop'
import { readFrozenSkills } from '../src/skills/scope.ts'
import { replyText, replyTool } from './model-fixture.ts'

const sha256 = 'a'.repeat(64)
const runId = 'test-run'
const row = {
  skill_id: 'pptx', version: '1.9.0', package_hash: sha256, policy_revision: 3,
  source_kind: 'market', package_format: 'plain-zip-v1', encrypted: false,
  market_skill_id: 'skill-id', market_version_id: 'version-id', manual_selection: true,
}
const selection = { schema_version: 2, active_skill_ids: ['pptx'], skills: [row], mcp_dependencies_by_skill: { pptx: [] } }
const entry = {
  skill_id: 'skill-id', version_id: 'version-id', sha256,
  content_path: `/internal/v1/runs/${runId}/skill-packages/skill-id/version-id/${sha256}/content`,
}
const qualification = {
  skillEname: 'pptx', versionName: '1.9.0', skillId: 'skill-id', versionId: 'version-id', packageSha256: sha256,
  authorized: true, installable: true, packageFormat: 'plain-zip-v1', encrypted: false,
  policyRevision: 3, scriptExecutionAllowed: true, memberPolicies: [],
  manifest: { connectors: [], scripts: [{ path: 'scripts/render_pptx.py', entrypoint: true, writes_artifacts: true }] },
}

test('a Web-selected file Skill publishes a verified file from an ordinary task request', async t => {
  const root = await mkdtemp(join(tmpdir(), 'web-selected-skill-'))
  const sock = join(root, 'sandbox.sock')
  const archive = Buffer.from('authorized package')
  const packageHash = createHash('sha256').update(archive).digest('hex')
  const file = Buffer.from('sandbox-verified presentation')
  const fileHash = createHash('sha256').update(file).digest('hex')
  const message = '做一页介绍办公节能的演示文稿。'
  const clockTool = { name: 'clock_now', description: 'Read the current time', readOnly: true,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } }
  const clockValue = '2026-12-01T14:00:00+08:00'
  const invocationId = 'mcp-' + 'a'.repeat(64)
  const calls: string[] = []
  let renderDigest = fileHash
  let rejectNextSource = false
  let sawRepairFeedback = false
  let assessmentAcceptsGoal = true
  let planSkillId = ''
  const sandbox = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    assert.equal(input.sha256, packageHash)
    calls.push(request.url!)
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/instructions') {
      response.end(JSON.stringify({ instructions: '使用封面版式。' }))
      return
    }
    assert.equal(request.url, '/render')
    assert.equal(input.source.pages.length, 1)
    if (rejectNextSource) {
      rejectNextSource = false
      response.statusCode = 422
      response.end(JSON.stringify({ success: false, error: { issues: [
        { code: 'INVALID_SOURCE_FORMAT', stage: 'source_validate', path: '/pages/0/slots' },
      ] } }))
      return
    }
    response.end(JSON.stringify({ success: true, slide_count: 1, sha256: renderDigest, artifact: file.toString('base64') }))
  })
  const model = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    const names: string[] = (input.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)
    const name = input.tool_choice?.function?.name as string | undefined
    const messages = JSON.stringify(input.messages)
    if (messages.includes('INVALID_SOURCE_FORMAT') && messages.includes('/pages/0/slots')) sawRepairFeedback = true
    const args = { output: 'office.pptx', mode: 'general', source: {
      title: '办公节能', expectedPages: 1, pages: [{ layout: 'cover', slots: { title: '办公节能' } }],
    } }
    if (name === 'resolve_conversation_turn') {
      calls.push(name)
      return replyTool(response, input, name, {
        mode: 'execute', relation: 'new_goal', inputMode: 'none', effectiveGoal: message,
        taskIntent: { schema: 'agentloop.conversationTaskIntent/v1', operation: 'create_artifact', requiresExecution: true,
          deliverables: [{ targetId: 'deck', purpose: '办公节能演示文稿', expectedArtifactCount: 1,
            action: 'create', kind: 'presentation', format: 'pptx', surface: 'workspace_artifact' }] },
        evidenceStrategy: 'none', sourceBinding: { mode: 'none', visibleDirectoryIds: [] },
        userConstraints: [], memoryAction: 'none', memoryIntents: [], requiredCapabilityReferences: [],
      })
    }
    if (name === 'submit_outcome_plan') {
      calls.push(name)
      const text = input.messages.map((entry: { content?: string }) => entry.content ?? '').join('\n').replaceAll('\\"', '"')
      const skillId = /"skillId"\s*:\s*"([0-9a-f-]{36})"/.exec(text)?.[1]
      assert.ok(skillId, text.slice(-9000))
      planSkillId = skillId
      return replyTool(response, input, name, {
        schema: 'agentloop.outcomePlan/v2', goal: message, shape: 'single_leaf', roundScope: null,
        selectedSkillRoles: [{ skillId, role: 'primary_builder', reason: 'The user selected the PPT Skill.' }],
        leaves: [{ id: 'create', objective: message, role: 'produce', dependsOn: [], requiredFacts: [],
          skillIds: [skillId], requiredCapabilities: ['xagent.skill.render', ...(messages.includes(clockTool.name) ? ['xagent.mcp.invoke'] : [])], sourceConstraint: null,
          evidenceContract: null, targetIds: ['deck'], resultRequirements: [] }],
      })
    }
    if (name === 'submit_assessment' || names.includes('submit_assessment')) {
      calls.push('submit_assessment')
      // The Runtime checks the committed file evidence independently of this fixture judgment.
      return replyTool(response, input, 'submit_assessment', { criteria: [
        'requested_goal', 'delivery_target:deck', 'delivered', 'artifact_path', 'artifact_non_empty',
      ].map(criterionId => {
        const satisfied = criterionId !== 'requested_goal' || assessmentAcceptsGoal
        return { criterionId, satisfied, rationale: satisfied ? '文件已生成。' : '文件已生成，但正文不符合目标。',
          evidenceRefs: ['candidateOutput'], contractCheck: { status: 'valid', rationale: '该条件属于本轮任务。' } }
      }), skills: [{ skillId: planSkillId, status: 'followed', followed: true, violations: [], evidenceRefs: ['candidateOutput'], rationale: '按选择执行。' }],
      claimDependencies: [], concernResolutions: [], feedback: '', failedBoundary: null })
    }
    if (names.includes('load_skill') && !messages.includes('使用封面版式')) {
      calls.push('load_skill')
      return replyTool(response, input, 'load_skill', { name: 'pptx' })
    }
    if (names.includes(clockTool.name) && !messages.includes(clockValue)) {
      calls.push(clockTool.name)
      return replyTool(response, input, clockTool.name, {})
    }
    if (names.includes('submit_presentation_source') && !messages.includes('artifactAcceptance')) {
      calls.push('submit_presentation_source')
      return replyTool(response, input, 'submit_presentation_source', args)
    }
    return replyText(response, input, '已制作办公节能演示文稿。')
  })
  await Promise.all([
    new Promise<void>(resolve => sandbox.listen(sock, resolve)),
    new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve)),
  ])
  t.after(async () => {
    model.closeAllConnections()
    await Promise.all([new Promise<void>(resolve => model.close(() => resolve())),
      new Promise<void>(resolve => sandbox.close(() => resolve()))])
    await rm(root, { recursive: true, force: true })
  })
  const address = model.address()
  assert.ok(address && typeof address === 'object')
  const frozen = { ...selection, skills: [{ ...row, package_hash: packageHash }] }
  const autoMcpScope = { mode: 'auto', policy_version: 2, server_ids: [] as string[], revision: 7 }
  const admissionContext = (mcpScope: typeof autoMcpScope) => ({
    scope_hash: sha256, frozen_skill_selection: frozen, admission_scope: {
      scope_hash: sha256, scope_contract_version: 2, scope_source: 'mcp', policy_version: 1,
      settings_revision: mcpScope.revision, frozen_skill_selection: frozen,
      evidence: { mcp_scope: mcpScope, mcp_catalog: { capabilities: [] },
        retained_skill_packages: [{ qualification: { ...qualification, packageSha256: packageHash } }] },
    },
  })
  const checkout: Checkout = {
    claim: { runId, snapshotRef: sha256, expiresAt: Date.now() + 30_000,
      holder: { runtime_instance_id: 'runtime-loop-test', runtime_generation: 1, worker_id: 'worker', fencing_token: 2 } },
    grant: { input: { model_id: 'model', message, attachments: [] }, skills: frozen,
      skill_packages: [{ ...entry, sha256: packageHash, content_path: entry.content_path.replace(sha256, packageHash) }],
      mcp_scope: autoMcpScope },
    run: { id: runId, status: 'running', attempt: 1, user_id: 'actor', conversation_id: 'conversation',
      input_snapshot: { message, model_id: 'model', files: [],
        context: { conversation_id: 'conversation', conversation_history: [], selected_tool_type: 'skill', selected_tool_id: 'pptx' } },
      trusted_runtime_context: admissionContext(autoMcpScope) },
  }
  const receipt = { object_id: 'e'.repeat(32), name: 'office.pptx', version: '1',
    url: '/artifact', size: file.length, zone: 'final_product' as const }
  let publications = 0
  const engine = createEngine({
    workspaceRoot: root, presentationSandbox: new PresentationSandbox(sock),
    models: { providers: { fixture: { kind: 'openai-compatible', protocol: 'chat-completions',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'XAGENT_RUN_MODEL_KEY',
      defaultModel: 'model', contextWindowTokens: 131072, maxOutputTokens: 2048, maxAttempts: 1 } },
      defaultProvider: 'fixture', defaultModelKey: 'model', models: { model: { providerKey: 'fixture', providerModel: 'model' } } },
    resolveKey: async () => 'fixture-key',
    mcp: { open: async (claim) => {
      assert.equal(claim, checkout.claim)
      return { tools: [clockTool], close() {}, invoke: async (name, args, callId) => {
        assert.equal(name, clockTool.name)
        assert.deepEqual(args, {})
        assert.match(callId, /^agentloop-mcp-[a-f0-9]{64}$/)
        return { status: 'succeeded', tools: [clockTool], value: {
          invocation_id: invocationId, outcome: 'succeeded', receipt_status: 'recorded', mcp_result: { now: clockValue },
        } }
      } }
    } },
    files: {
      readInput: async () => assert.fail('no input file expected'),
      readSkillPackage: async () => archive,
      publishArtifact: async (claim, name, bytes) => {
        publications++
        assert.equal(claim, checkout.claim)
        assert.equal(name, 'office.pptx')
        assert.deepEqual(bytes, file)
        return receipt
      },
    },
  })
  const signal = new AbortController().signal
  assessmentAcceptsGoal = false
  const rejected = await engine(checkout, signal)
  assert.equal(rejected.status, 'failed', 'independent assessment must reject the rendered file that misses the user goal')
  assert.ok(calls.includes('/render') && calls.includes('submit_assessment'))
  assert.equal(publications, 0)

  assessmentAcceptsGoal = true
  calls.length = 0
  const outcome = await engine(checkout, signal)
  assert.equal(outcome.status, 'succeeded', JSON.stringify({ calls, outcome }))
  assert.deepEqual(outcome.result?.artifacts, [receipt])
  assert.ok(calls.includes('resolve_conversation_turn'), 'Web-selected Skills must enter the same kernel Run as text')
  assert.ok(calls.includes('submit_assessment'))
  assert.equal(calls.filter(call => call === '/render').length, 1)

  const snapshot = checkout.run.input_snapshot as { context: Record<string, unknown> }
  const countBeforeMismatch = calls.length
  snapshot.context.selected_tool_id = 'unknown-skill'
  await assert.rejects(engine(checkout, signal), { code: 'RUN_SKILL_SCOPE_MISMATCH' })
  assert.equal(calls.length, countBeforeMismatch)

  snapshot.context.selected_tool_id = 'pptx'
  renderDigest = '0'.repeat(64)
  const invalid = await engine(checkout, signal)
  assert.equal(invalid.status, 'blocked')
  assert.equal(invalid.error?.code, 'RUN_SKILL_ARTIFACT_INVALID')
  assert.equal(publications, 1)

  renderDigest = fileHash
  rejectNextSource = true
  calls.length = 0
  const corrected = await engine(checkout, signal)
  assert.equal(corrected.status, 'succeeded')
  assert.equal(calls.filter(call => call === '/render').length, 2)
  assert.equal(sawRepairFeedback, true)
  assert.equal(publications, 2)

  calls.length = 0
  const selectedMcpScope = { ...autoMcpScope, mode: 'selected', server_ids: ['clock'] }
  const combinedCheckout = { ...checkout, grant: { ...checkout.grant, mcp_scope: selectedMcpScope },
    run: { ...checkout.run, trusted_runtime_context: admissionContext(selectedMcpScope) } }
  const combined = await engine(combinedCheckout, signal)
  assert.equal(combined.status, 'succeeded', JSON.stringify({ calls, outcome: combined }))
  assert.equal(calls.filter(call => call === 'resolve_conversation_turn').length, 1)
  assert.equal(calls.filter(call => call === clockTool.name).length, 1)
  assert.equal(calls.filter(call => call === '/render').length, 1)
  assert.deepEqual(combined.result?.artifacts, [receipt])
  const mcpReceipts = [{ invocationId, toolName: clockTool.name, outcome: 'succeeded', receiptStatus: 'recorded' }]
  assert.deepEqual(combined.result?.mcpReceipts, mcpReceipts)

  renderDigest = '0'.repeat(64)
  const blockedCombined = await engine(combinedCheckout, signal)
  assert.equal(blockedCombined.status, 'blocked')
  assert.equal(blockedCombined.error?.code, 'RUN_SKILL_ARTIFACT_INVALID')
  assert.deepEqual(blockedCombined.result?.mcpReceipts, mcpReceipts)
  assert.equal(publications, 3)
})

test('retains the expected output page count when a source page expands', () => {
  const source = { title: '目录', expectedPages: 2, pages: [{ layout: 'contents', items: Array(8).fill('条目') }] }
  assert.equal(parsePresentationSource({ output: 'contents.pptx', mode: 'general', source }).source.expectedPages, 2)
})

test('binds PPT execution to the selected market version and its approved script', () => {
  const grant = { skills: selection, skill_packages: [entry] }
  const retained = [{ qualification }]
  const read = (value = grant, frozen = selection, items = retained) =>
    readFrozenSkills(runId, value, { frozen_skill_selection: frozen }, items)
  assert.deepEqual(bindPresentationSkill(read()), {
    skillId: 'skill-id', versionId: 'version-id', sha256, version: '1.9.0',
  })
  assert.throws(() => read({ ...grant, skill_packages: [{ ...entry, content_path: '/outside' }] }), /冻结的 Skill/)
  assert.throws(() => bindPresentationSkill(read(grant, selection, [{ qualification: { ...qualification, scriptExecutionAllowed: false } }])), /未授权执行/)
  const different = { ...selection, skills: [{ ...row, package_hash: 'b'.repeat(64) }] }
  assert.throws(() => read(grant, different), /冻结的 Skill/)
})

test('validates a multi-Skill grant without promoting unsupported execution modes', () => {
  const second = { ...row, skill_id: 'other-skill', market_skill_id: 'other-market' }
  const otherLocator = { ...entry, skill_id: 'other-market', content_path: entry.content_path.replace('/skill-id/', '/other-market/') }
  const otherQualification = { ...qualification, skillEname: 'other-skill', skillId: 'other-market' }
  const frozen = { ...selection, active_skill_ids: ['pptx', 'other-skill'], skills: [row, second] }
  const grant = { skills: frozen, skill_packages: [entry, otherLocator] }
  const scope = readFrozenSkills(runId, grant, { frozen_skill_selection: frozen }, [{ qualification }, { qualification: otherQualification }])
  assert.deepEqual(scope.skills.map(skill => skill.id), ['pptx', 'other-skill'])
  assert.throws(() => bindPresentationSkill(scope), /其他 XAgent Skill/)
  assert.throws(() => readFrozenSkills(runId, { ...grant, skill_packages: [entry, entry] }, { frozen_skill_selection: frozen }, [{ qualification }, { qualification: otherQualification }]), /冻结的 Skill/)
})

test('downloads only the assigned Skill package and validates its bytes', async () => {
  const content = Buffer.from('frozen archive')
  const binding = { skillId: 'skill-id', versionId: 'version-id', sha256: createHash('sha256').update(content).digest('hex') }
  const holder = { runtime_instance_id: 'runtime-loop-test', runtime_generation: 1, worker_id: 'worker', fencing_token: 2 }
  const claim = { holder, runId, snapshotRef: sha256, expiresAt: Date.now() + 30_000 }
  const signal = new AbortController().signal
  let valid = true
  const hub = new HubRuntime({
    url: 'https://hub.invalid', runtimeName: holder.runtime_instance_id, credential: 'rtv1_' + 'c'.repeat(43),
    fetch: async (url, init) => {
      assert.equal(new URL(String(url)).pathname, `/internal/v1/runs/${runId}/skill-packages/skill-id/version-id/${binding.sha256}/content`)
      assert.equal(init?.method, 'POST')
      assert.deepEqual(JSON.parse(String(init?.body)), { ...holder, snapshot_ref: claim.snapshotRef })
      return new Response(valid ? Uint8Array.from(content) : 'tampered archive')
    },
  })
  assert.deepEqual(await hub.readSkillPackage(claim, binding, signal), content)
  valid = false
  await assert.rejects(hub.readSkillPackage(claim, binding, signal), /RUN_SKILL_PACKAGE_DIGEST_MISMATCH/)
})

test('accepts a sandbox artifact after the kernel confirms file integrity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'presentation-'))
  const endpoint = join(root, 'presentation.sock')
  const bytes = Buffer.from('renderer output fixture')
  const outputSha256 = createHash('sha256').update(bytes).digest('hex')
  const server = createServer((request, response) => {
    request.resume()
    assert.equal(request.url, '/render')
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ success: true, slide_count: 2, sha256: outputSha256, artifact: bytes.toString('base64') }))
  })
  await new Promise<void>(resolve => server.listen(endpoint, resolve))
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  })
  const sandbox = new PresentationSandbox(endpoint)
  const generated = await sandbox.render({ content: Buffer.from('frozen package'), binding: {
    version: '1.9.0', skillId: 'skill-id', versionId: 'version-id', sha256,
  } }, parsePresentationSource({ output: 'demo.pptx', mode: 'general', source: {
    title: 'example', pages: [{ layout: 'cover' }, { layout: 'contents' }],
  } }), new AbortController().signal)
  assert.equal(generated.sha256, outputSha256)
  assert.deepEqual(generated.content, bytes)
  const path = join(root, generated.name)
  await writeFile(path, generated.content)
  const check = new ArtifactAcceptanceService({ providers: [generated.verifier] })
  const executor = new ComputerExecutor(root)
  const accepted = await check.verify(executor, { artifactPath: 'demo.pptx', checks: ['artifact_openable', 'format_matches_request'] })
  assert.equal(accepted.verdict, 'accepted')
  await writeFile(path, 'different bytes')
  const unverified = await check.verify(executor, { artifactPath: 'demo.pptx', checks: ['format_matches_request'] })
  assert.equal(unverified.checks.find(item => item.id === 'format_matches_request')?.status, 'skipped_unavailable')
})
