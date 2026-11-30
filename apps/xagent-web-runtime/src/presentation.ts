import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { join } from 'node:path'
import { ArtifactAcceptanceService, ComputerExecutor, type ArtifactAcceptanceProvider, type RuntimeTool } from '@zhujun/agentloop'
import { MAX_RUN_FILE_BYTES, object, positiveInteger, text, type Payload } from './hub.ts'
import type { FrozenSkills, SkillPackageRef } from './skill-scope.ts'
import { RunBlocked } from './worker.ts'

type SandboxInput = { content: Buffer; binding: SkillPackageRef }
const renderPath = 'scripts/render_pptx.py'

export function bindPresentationSkill(scope: FrozenSkills): SkillPackageRef | undefined {
  if (!scope.skills.length && !scope.members.length) return
  const unsupported = () => new RunBlocked('RUN_SKILL_ADAPTER_REQUIRED', '本次任务需要其他 XAgent Skill 执行适配。')
  const skill = scope.skills[0]
  if (scope.skills.length !== 1 || scope.members.length || skill?.id !== 'pptx' || !skill.retained
    || Object.values(scope.mcpDependencies).some(value => !emptyList(value))) throw unsupported()
  const { ref, qualification } = skill.retained
  const manifest = object(qualification.manifest)
  const entries = Array.isArray(manifest.scripts) ? manifest.scripts.map(object).filter(entry => entry.path === renderPath) : []
  if (qualification.packageFormat !== 'plain-zip-v1' || qualification.encrypted !== false) throw unsupported()
  if (qualification.scriptExecutionAllowed !== true || !emptyList(qualification.memberPolicies) || !emptyList(manifest.connectors)
    || entries.length !== 1 || entries[0]!.entrypoint !== true || entries[0]!.writes_artifacts !== true) {
    throw new RunBlocked('RUN_SKILL_SCOPE_MISMATCH', '冻结 Skill 未授权执行 PPTX 渲染脚本。')
  }
  return ref
}

function emptyList(value: unknown): boolean { return Array.isArray(value) && value.length === 0 }

export function presentationAcceptanceProvider(rendered: ReadonlySet<string>): ArtifactAcceptanceProvider {
  const id = 'xagent.pptx-render-validation'
  const checks = ['artifact_openable', 'format_matches_request']
  return {
    id,
    capabilities: [{ id, version: '1', profiles: ['pptx'], checks, readiness: 'ready' }],
    supports: query => query.profileId === 'pptx' && rendered.has(query.artifact.sha256),
    verify: async ({ artifact }) => ({
      providerId: id,
      checks: rendered.has(artifact.sha256) ? checks.map(check => ({ id: check, status: 'passed',
        evidence: { sha256: artifact.sha256, source: 'validated_pptx_ready' } })) : [],
    }),
  }
}

type RenderInput = { output: string; mode: 'general' | 'baowu'; source: Payload }

export class PresentationSandbox {
  readonly #socketPath: string

  constructor(socketPath: string) { this.#socketPath = socketPath }

  async #send(path: string, input: SandboxInput, extra: Payload, signal: AbortSignal): Promise<Payload> {
    const body = JSON.stringify({ ...extra, archive: input.content.toString('base64'), sha256: input.binding.sha256 })
    return await new Promise((resolve, reject) => {
      const req = request({ socketPath: this.#socketPath, path, method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
        const chunks: Buffer[] = []
        let bytes = 0
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > Math.ceil(MAX_RUN_FILE_BYTES * 4 / 3) + 8192) req.destroy(new Error('Skill sandbox result is too large'))
          else chunks.push(chunk)
        })
        res.on('error', reject)
        res.on('end', () => {
          try {
            const result = object(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            if (res.statusCode === 200 || res.statusCode === 422) resolve(result)
            else reject(new Error('Skill sandbox request failed'))
          } catch (error) { reject(error) }
        })
      })
      req.on('error', reject)
      req.end(body)
    })
  }

  async instructions(input: SandboxInput, signal: AbortSignal): Promise<string> {
    const result = await this.#send('/instructions', input, {}, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
    return text(result.instructions)
  }

  tool(input: SandboxInput, executionSignal: AbortSignal, recordRendered: (sha256: string) => void): RuntimeTool<RenderInput> {
    const name = 'render_xagent_presentation'
    return {
      name,
      description: 'Execute the authorized XAgent PPT制作 Skill render_pptx.py. Pass the complete source object directly (title, pages, expectedPages). In the default template, use cover with slots.title, and contents with slots.title and a string items array for a simple list. On success call verify_artifact_acceptance on the returned .pptx path and use the verified file for delivery.',
      effect: 'write', executionMode: 'exclusive', replaySafe: false, timeoutMs: 135_000,
      inputSchema: { type: 'object', additionalProperties: false, required: ['source', 'output', 'mode'], properties: {
        source: { type: 'object', required: ['title', 'pages'], properties: {
          title: { type: 'string' }, expectedPages: { type: 'integer' }, template: { type: 'string' },
          pages: { type: 'array', items: { type: 'object', additionalProperties: true } },
        }, additionalProperties: true },
        output: { type: 'string', description: 'A single .pptx filename with no path' },
        mode: { type: 'string', enum: ['general', 'baowu'] },
      } },
      parse: value => {
        const { output, source, mode } = object(value)
        if (mode !== 'general' && mode !== 'baowu') throw new TypeError('Unsupported presentation mode')
        const filename = text(output)
        if (!/^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,94}\.pptx$/u.test(filename)) throw new TypeError('Expected a single .pptx filename')
        return { output: filename, mode, source: object(source) }
      },
      execute: async (context, request) => {
        const root = text(context.grant.workspaceRoot)
        const executor = new ComputerExecutor(root)
        const destination = await executor.prepareWritableFile(request.output, 'create')
        const signal = AbortSignal.any([executionSignal, ...(context.signal ? [context.signal] : [])])
        const result = await this.#send('/render', input, request, signal)
        if (result.success !== true) return { success: false, error: result.error }
        const artifact = Buffer.from(text(result.artifact), 'base64')
        const sha256 = createHash('sha256').update(artifact).digest('hex')
        const slideCount = positiveInteger(result.slide_count)
        if (!artifact.length || artifact.length > MAX_RUN_FILE_BYTES || result.sha256 !== sha256) throw new Error('Skill sandbox returned an invalid artifact')
        signal.throwIfAborted()
        await writeFile(join(root, destination.path), artifact, { flag: 'wx', mode: 0o600 })
        const acceptance = await new ArtifactAcceptanceService().verify(executor, {
          artifactPath: destination.path, artifactKind: 'pptx',
        }, { signal })
        if (acceptance.artifact.sha256 !== sha256 || !acceptance.checks.some(check => check.id === 'artifact_integrity' && check.status === 'passed')) {
          throw new Error('Generated presentation was changed')
        }
        recordRendered(sha256)
        return { success: true, path: acceptance.artifact.path, slideCount, structuralValidated: true, contentValidated: true,
          artifactReceipt: acceptance,
          deliverables: [{ path: acceptance.artifact.path }],
        }
      },
    }
  }
}
