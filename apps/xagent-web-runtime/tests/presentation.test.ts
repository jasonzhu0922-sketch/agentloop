import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { HubRuntime } from '../src/hub.ts'
import { bindPresentationSkill, presentationAcceptanceProvider, PresentationSandbox } from '../src/presentation.ts'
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
  const generated: string[] = []
  const sandbox = new PresentationSandbox(endpoint)
  const tool = sandbox.tool({ content: Buffer.from('frozen package'), binding: {
    version: '1.9.0', skillId: 'skill-id', versionId: 'version-id', sha256,
  } }, new AbortController().signal, digest => generated.push(digest))
  const context = { grant: { workspaceRoot: root } } as Parameters<typeof tool.execute>[0]
  const result = await tool.execute(context, { output: 'demo.pptx', mode: 'general', source: { title: 'example', pages: [] } })
  assert.deepEqual(generated, [outputSha256])
  assert.deepEqual(await readFile(join(root, 'demo.pptx')), bytes)
  assert.equal((result as { success: boolean }).success, true)
  const check = new ArtifactAcceptanceService({ providers: [presentationAcceptanceProvider(new Set(generated))] })
  const executor = new ComputerExecutor(root)
  const accepted = await check.verify(executor, { artifactPath: 'demo.pptx', checks: ['artifact_openable', 'format_matches_request'] })
  assert.equal(accepted.verdict, 'accepted')
  const absent = new ArtifactAcceptanceService({ providers: [presentationAcceptanceProvider(new Set())] })
  const unverified = await absent.verify(executor, { artifactPath: 'demo.pptx', checks: ['format_matches_request'] })
  assert.equal(unverified.checks.find(item => item.id === 'format_matches_request')?.status, 'skipped_unavailable')
})
