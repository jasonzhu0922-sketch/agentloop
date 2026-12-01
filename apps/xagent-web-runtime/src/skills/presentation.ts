import { request } from 'node:http'
import type { ArtifactAcceptanceProvider, ModelToolDefinition } from '@zhujun/agentloop'
import { MAX_RUN_FILE_BYTES, object, text, type Payload } from '../hub/client.ts'
import { SkillSourceRejected, type SkillFile } from './file-tool.ts'
import type { FrozenSkills, SkillPackageRef } from './scope.ts'
import { RunBlocked } from '../runtime/contracts.ts'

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

const presentationChecks = ['artifact_openable', 'format_matches_request']

function presentationAcceptanceProvider(sha256: string): ArtifactAcceptanceProvider {
  const id = 'xagent.pptx-render-validation'
  return {
    id,
    capabilities: [{ id, version: '1', profiles: ['pptx'], checks: presentationChecks, readiness: 'ready' }],
    supports: query => query.profileId === 'pptx' && query.artifact.sha256 === sha256,
    verify: async ({ artifact }) => ({
      providerId: id,
      checks: artifact.sha256 === sha256 ? presentationChecks.map(check => ({ id: check, status: 'passed',
        evidence: { sha256: artifact.sha256, source: 'validated_pptx_ready' } })) : [],
    }),
  }
}

type RenderInput = { output: string; mode: 'general' | 'baowu'; source: Payload }

export const presentationSourceTool: ModelToolDefinition = {
  name: 'submit_presentation_source',
  description: 'Submit the complete presentation source. Set layout, not type, on semantic pages. ' +
    'For a simple title and list, use {"layout":"cover","slots":{"title":"…"}} and ' +
    '{"layout":"contents","slots":{"title":"…"},"items":["…","…"]}. items is a top-level page field, never a slot. ' +
    'Omit template for the default theme. expectedPages counts final slides after expansion.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['source', 'output', 'mode'], properties: {
    source: { type: 'object', required: ['title', 'pages'], properties: {
      title: { type: 'string' }, expectedPages: { type: 'integer', minimum: 1 }, template: { type: 'string' },
      pages: { type: 'array', minItems: 1, items: { type: 'object', properties: {
        layout: { type: 'string' }, slots: { type: 'object' }, items: { type: 'array', items: { type: 'string' } },
        elements: { type: 'array', items: { type: 'object' } },
      }, additionalProperties: true } },
    }, additionalProperties: true },
    output: { type: 'string', description: 'A single .pptx filename with no path' },
    mode: { type: 'string', enum: ['general', 'baowu'] },
  } },
}

export function parsePresentationSource(value: unknown): RenderInput {
  const { output, source, mode } = object(value)
  const filename = text(output)
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,94}\.pptx$/u.test(filename)
    || (mode !== 'general' && mode !== 'baowu')) throw new TypeError('Invalid presentation filename or mode')
  const document = object(source)
  text(document.title)
  if (!Array.isArray(document.pages) || !document.pages.length
    || document.pages.some(page => page === null || typeof page !== 'object' || Array.isArray(page))) {
    throw new TypeError('Invalid presentation pages')
  }
  if (document.expectedPages !== undefined && !isPageCount(document.expectedPages)) throw new TypeError('Invalid page count')
  return { output: filename, mode, source: document }
}

function isPageCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function sourceIssues(value: unknown): { code: string; path: string }[] {
  const error = value && typeof value === 'object' ? value as Payload : {}
  if (!Array.isArray(error.issues)) return []
  return error.issues.slice(0, 12).flatMap((issue: unknown) => {
    const entry = issue && typeof issue === 'object' ? issue as Payload : {}
    const { code, path, stage } = entry
    return (stage === 'source_validate' || stage === 'source_load' || stage === 'template_expand')
      && typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) && typeof path === 'string' && /^[\w/~.-]{0,180}$/.test(path)
      ? [{ code, path }] : []
  })
}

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

  async render(input: SandboxInput, request: RenderInput, signal: AbortSignal): Promise<SkillFile> {
    const result = await this.#send('/render', input, request, AbortSignal.any([signal, AbortSignal.timeout(135_000)]))
    if (result.success !== true) {
      const issues = sourceIssues(result.error)
      if (issues.length) throw new SkillSourceRejected(issues)
      throw new RunBlocked('RUN_SKILL_SCRIPT_FAILED', 'PPT 制作脚本未生成通过检查的文件。')
    }
    const sha256 = text(result.sha256)
    if (!isPageCount(result.slide_count) || (request.source.expectedPages !== undefined && result.slide_count !== request.source.expectedPages)
      || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new RunBlocked('RUN_SKILL_ARTIFACT_INVALID', 'PPT 产物页数或摘要与渲染回执不一致。')
    }
    return { name: request.output, content: Buffer.from(text(result.artifact), 'base64'), sha256,
      kind: 'pptx', checks: presentationChecks, verifier: presentationAcceptanceProvider(sha256) }
  }
}
