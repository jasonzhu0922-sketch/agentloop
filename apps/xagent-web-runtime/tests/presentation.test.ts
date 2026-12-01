import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HubRuntime, type Checkout } from '../src/hub.ts'
import { createEngine } from '../src/engine.ts'
import { bindPresentationSkill, parsePresentationSource, PresentationSandbox } from '../src/presentation.ts'
import { ArtifactAcceptanceService, ComputerExecutor } from '@zhujun/agentloop'
import { readFrozenSkills } from '../src/skill-scope.ts'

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
  const message = '请用 PPT制作 做一页介绍办公节能的演示文稿。'
  const calls: string[] = []
  let renderDigest = fileHash
  let rejectNextSource = false
  let sawRepairFeedback = false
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
    const names = input.tools.map((tool: { function: { name: string } }) => tool.function.name)
    calls.push(...names)
    const name = names[0]
    const feedback = input.messages.find((entry: { role: string }) => entry.role === 'tool')
    if (feedback) {
      assert.match(JSON.stringify(feedback), /INVALID_SOURCE_FORMAT/)
      assert.match(JSON.stringify(feedback), /\/pages\/0\/slots/)
      sawRepairFeedback = true
    }
    const args = { output: 'office.pptx', mode: 'general', source: {
      title: '办公节能', expectedPages: 1, pages: [{ layout: 'cover', slots: { title: '办公节能' } }],
    } }
    const toolCalls = [{ id: 'call-author', type: 'function', function: { name, arguments: JSON.stringify(args) } }]
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ id: 'model-1', model: 'model', created: 1, object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: toolCalls }, finish_reason: 'tool_calls' }] }))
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
  const checkout: Checkout = {
    claim: { runId, snapshotRef: sha256, expiresAt: Date.now() + 30_000,
      holder: { runtime_instance_id: 'runtime-loop-test', runtime_generation: 1, worker_id: 'worker', fencing_token: 2 } },
    grant: { input: { model_id: 'model', message, attachments: [] }, skills: frozen,
      skill_packages: [{ ...entry, sha256: packageHash, content_path: entry.content_path.replace(sha256, packageHash) }],
      mcp_scope: { mode: 'auto', policy_version: 2, server_ids: [] } },
    run: { id: runId, status: 'running', attempt: 1, user_id: 'actor', conversation_id: 'conversation',
      input_snapshot: { message, model_id: 'model', files: [],
        context: { conversation_id: 'conversation', conversation_history: [], selected_tool_type: 'skill', selected_tool_id: 'pptx' } },
      trusted_runtime_context: { connector_scope: { frozen_skill_selection: frozen, evidence: {
        mcp_catalog: { capabilities: [] }, retained_skill_packages: [{ qualification: { ...qualification, packageSha256: packageHash } }],
      } } } },
  }
  const receipt = { object_id: 'e'.repeat(32), name: 'office.pptx', version: '1',
    url: '/artifact', size: file.length, zone: 'final_product' as const }
  let publications = 0
  const engine = createEngine({
    workspaceRoot: root, presentationSandbox: new PresentationSandbox(sock),
    models: { providers: { fixture: { kind: 'openai-compatible', protocol: 'chat-completions',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'XAGENT_RUN_MODEL_KEY',
      defaultModel: 'model', contextWindowTokens: 32768, maxOutputTokens: 2048, maxAttempts: 1 } },
      defaultProvider: 'fixture', defaultModelKey: 'model', models: { model: { providerKey: 'fixture', providerModel: 'model' } } },
    resolveKey: async () => 'fixture-key',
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
  const outcome = await engine(checkout, signal)
  assert.equal(outcome.status, 'succeeded', JSON.stringify({ calls, outcome }))
  assert.deepEqual(outcome.result?.artifacts, [receipt])
  assert.deepEqual(calls, ['/instructions', 'submit_presentation_source', '/render'])

  const snapshot = checkout.run.input_snapshot as { context: Record<string, unknown> }
  snapshot.context.selected_tool_id = 'unknown-skill'
  await assert.rejects(engine(checkout, signal), { code: 'RUN_SKILL_SCOPE_MISMATCH' })
  assert.equal(calls.length, 3)

  snapshot.context.selected_tool_id = 'pptx'
  renderDigest = '0'.repeat(64)
  await assert.rejects(engine(checkout, signal), { code: 'RUN_SKILL_ARTIFACT_INVALID' })
  assert.equal(publications, 1)

  renderDigest = fileHash
  rejectNextSource = true
  calls.length = 0
  const corrected = await engine(checkout, signal)
  assert.equal(corrected.status, 'succeeded')
  assert.deepEqual(calls, ['/instructions', 'submit_presentation_source', '/render', 'submit_presentation_source', '/render'])
  assert.equal(sawRepairFeedback, true)
  assert.equal(publications, 2)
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
