import { AppError, type RuntimeTool } from '@zhujun/agentloop'
import { object, text, type Payload } from '../hub/client.ts'
import { RunBlocked } from '../runtime/contracts.ts'
import { requestSkillSandbox, type SandboxInput } from './sandbox.ts'
import type { FrozenSkills, SkillPackageRef } from './scope.ts'

const maxResources = 512
const maxResourceBytes = 2 * 1024 * 1024
const maxPageChars = 16_000
const textExtensions = /\.(?:md|markdown|txt|json|csv|tsv|yaml|yml|xml|html|htm)$/i

type Resource = { path: string; size: number; kind: string; canonical_path: string }
export type ResourceSkill = { id: string; name: string; description: string; ref: SkillPackageRef }

export function bindResourceSkill(scope: FrozenSkills): ResourceSkill | undefined {
  if (!scope.skills.length && !scope.members.length) return
  const skill = scope.skills[0]
  const unsupported = () => new RunBlocked('RUN_SKILL_ADAPTER_REQUIRED', '本次任务需要其他 XAgent Skill 执行适配。')
  if (scope.skills.length !== 1 || scope.members.length || !skill?.retained || skill.id === 'pptx'
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(skill.id)
    || Object.values(scope.mcpDependencies).some(deps => !Array.isArray(deps) || deps.length > 0)) throw unsupported()
  const { qualification, ref } = skill.retained
  const manifest = object(qualification.manifest)
  if (qualification.packageFormat !== 'plain-zip-v1' || qualification.encrypted !== false
    || typeof qualification.scriptExecutionAllowed !== 'boolean'
    || !Array.isArray(qualification.memberPolicies) || qualification.memberPolicies.length
    || ['scripts', 'connectors', 'members'].some(key => {
      const entries = manifest[key] === undefined ? [] : manifest[key]
      return !Array.isArray(entries) || entries.length > 0
    })) throw unsupported()
  if (manifest.id !== skill.id) {
    throw new RunBlocked('RUN_SKILL_SCOPE_MISMATCH', 'Skill 发布清单与冻结身份不一致。')
  }
  const name = skill.id.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 80).replace(/-$/, '')
  const description = typeof qualification.description === 'string' ? qualification.description.trim() : ''
  return { id: skill.id, ref, name, description: description.slice(0, 500) || `Use the approved ${skill.id} Skill instructions and packaged references.` }
}

function validResourcePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && !/[\\:\u0000-\u001F\u007F]/.test(value)
    && value.split('/').every(part => part && !part.startsWith('.') && part !== '__pycache__')
    && !/^(?:skills|scripts)(?:\/|$)/i.test(value) && !/^(?:SKILL\.md|skill\.yaml)$/i.test(value)
    && textExtensions.test(value)
}

function integer(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
}

export async function openSkillResources(socketPath: string, skill: ResourceSkill, input: SandboxInput, runSignal: AbortSignal) {
  const canonicalRoot = `skill://${skill.id}/`
  const invoke = (endpoint: string, fields: Payload, maxBytes: number, signal = runSignal) =>
    requestSkillSandbox(socketPath, endpoint, input, { ...fields, skill_ename: skill.id },
      AbortSignal.any([runSignal, signal, AbortSignal.timeout(15_000)]), maxBytes)
  const resources = new Map<string, Resource>()
  let manual: string
  try {
    const result = await invoke('/manual', {}, 2 * 1024 * 1024)
    manual = text(result.instructions)
    if (manual.length > 65_536 || !Array.isArray(result.resources) || result.resources.length > maxResources) {
      throw new TypeError('Invalid Skill resource list')
    }
    for (const value of result.resources) {
      const { path, size, kind } = object(value)
      if (!validResourcePath(path) || !integer(size, 0, maxResourceBytes) || typeof kind !== 'string'
        || !['reference', 'data', 'asset'].includes(kind) || resources.has(path)) {
        throw new TypeError('Invalid Skill resource declaration')
      }
      resources.set(path, { path, size, kind, canonical_path: canonicalRoot + path })
    }
  } catch {
    runSignal.throwIfAborted()
    throw new RunBlocked('RUN_SKILL_PACKAGE_INVALID', '冻结 Skill 的手册或资源目录无法校验。')
  }
  const instructions = manual + `\n\nSkill resources are scoped to ${canonicalRoot} (release ${skill.ref.version}). `
    + 'Use skill_resource_list or skill_resource_read with the canonical skill_id ' + skill.id + '.'
  return {
    instructions,
    tools: (activation: NonNullable<RuntimeTool['requiresSkillActivation']>): RuntimeTool[] => {
      const skillId = { type: 'string', enum: [skill.id] }
      const common = {
        effect: 'read', executionMode: 'exclusive', replaySafe: true, requiresSkillActivation: activation,
        source: { id: 'xagent.skill.resources', capabilities: [{ id: 'xagent.skill.resources', category: 'skill' }] },
        maxResultCharacters: 120_000,
      } as const
      const verifySkillId = (value: unknown) => {
        const args = object(value)
        if (args.skill_id !== skill.id) throw new AppError('BAD_REQUEST', 'Skill resource belongs to a different Skill', 422)
        return args
      }
      return [{
        ...common,
        name: 'skill_resource_list',
        description: 'List readable text resources for the loaded Skill.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['skill_id'], properties: { skill_id: skillId } },
        parse: verifySkillId,
        execute: async () => ({ resources: [...resources.values()] }),
      }, {
        ...common,
        name: 'skill_resource_read',
        description: 'Read text from a packaged reference using its relative or canonical Skill path. Use next_start_char to read the next page.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['skill_id', 'path'], properties: {
          skill_id: skillId, path: { type: 'string', minLength: 1, maxLength: 650 },
          start_char: { type: 'integer', minimum: 0, maximum: maxResourceBytes },
          max_chars: { type: 'integer', minimum: 1, maximum: maxPageChars },
        } },
        parse: (value: unknown) => {
          const args = verifySkillId(value)
          const rawPath = typeof args.path === 'string' ? args.path : ''
          const path = rawPath.startsWith(canonicalRoot) ? rawPath.slice(canonicalRoot.length)
            : !resources.has(rawPath) && rawPath.startsWith(skill.id + '/') ? rawPath.slice(skill.id.length + 1) : rawPath
          const resource = resources.get(path)
          const start = args.start_char ?? 0
          const limit = args.max_chars ?? maxPageChars
          if (!resource || !integer(start, 0, resource.size) || !integer(limit, 1, maxPageChars)) {
            throw new AppError('BAD_REQUEST', 'Invalid or unavailable Skill resource page', 422)
          }
          return { resource, start, limit }
        },
        execute: async (context, value) => {
          const { resource, start, limit } = value as { resource: Resource; start: number; limit: number }
          const page = await invoke('/resource', { path: resource.path, start_char: start, max_chars: limit }, 128 * 1024, context.signal)
          if (page.path !== resource.path || page.size !== resource.size || page.start_char !== start
            || typeof page.content !== 'string' || !integer(page.end_char, start, Math.min(start + limit, resource.size))
            || [...page.content].length !== page.end_char - start || typeof page.eof !== 'boolean'
            || page.truncated !== !page.eof || page.next_start_char !== (page.eof ? null : page.end_char)
            || (!page.eof && page.end_char === start)) throw new AppError('BAD_REQUEST', 'Invalid Skill resource receipt', 422)
          return { skill_id: skill.id, ...resource, content: page.content, start_char: start, end_char: page.end_char,
            next_start_char: page.next_start_char, truncated: page.truncated, eof: page.eof, warnings: [] }
        },
      }]
    },
  }
}
