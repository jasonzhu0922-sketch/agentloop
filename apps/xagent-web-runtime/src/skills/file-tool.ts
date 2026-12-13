import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  AppError, ArtifactAcceptanceService, ComputerExecutor, markActionFailedBeforeEffect,
  type ArtifactAcceptanceKind, type ArtifactAcceptanceProvider, type ModelToolDefinition, type RuntimeTool,
} from '@zhujun/agentloop'
import { MAX_RUN_FILE_BYTES } from '../hub/client.ts'
import { RunBlocked } from '../runtime/contracts.ts'

export type SkillFile = {
  name: string
  content: Buffer
  sha256: string
  kind: ArtifactAcceptanceKind
  checks: readonly string[]
  verifier: ArtifactAcceptanceProvider
}

export class SkillSourceRejected extends Error {
  readonly issues: readonly { code: string; path: string }[]

  constructor(issues: readonly { code: string; path: string }[]) {
    super('The renderer rejected the source')
    this.issues = issues
  }
}

export function createFileSkillTool<Input>(options: {
  definition: ModelToolDefinition
  skill: NonNullable<RuntimeTool['requiresSkillActivation']>
  parse: (value: unknown) => Input
  render: (input: Input, signal: AbortSignal) => Promise<SkillFile>
  signal: AbortSignal
}) {
  let failure: RunBlocked | undefined
  let accepted: Awaited<ReturnType<ArtifactAcceptanceService['verify']>> | undefined
  let sourceRejections = 0

  const tool = {
    ...options.definition,
    effect: 'write',
    source: { id: 'xagent.skill.file', capabilities: [{
      id: 'xagent.skill.render', category: 'file', sourceKinds: ['workspace_file'],
      producesEvidenceKinds: ['artifact_path', 'artifact_non_empty', 'artifact_acceptance'],
    }] },
    executionMode: 'exclusive',
    replaySafe: false,
    publishesWorkspaceArtifact: true,
    requiresSkillActivation: options.skill,
    parse: options.parse,
    async execute(context, input) {
      if (failure) throw markActionFailedBeforeEffect(failure)
      if (accepted) return accepted
      if (!context.grant.workspaceRoot) throw markActionFailedBeforeEffect(invalidArtifact())
      const signal = context.signal ? AbortSignal.any([options.signal, context.signal]) : options.signal
      signal.throwIfAborted()
      try {
        const file = await options.render(input, signal)
        if (!file.content.length || file.content.length > MAX_RUN_FILE_BYTES
          || createHash('sha256').update(file.content).digest('hex') !== file.sha256) throw invalidArtifact()
        const executor = new ComputerExecutor(context.grant.workspaceRoot)
        const destination = await executor.prepareWritableFile(file.name, 'create')
        signal.throwIfAborted()
        await writeFile(join(executor.workspaceRoot, destination.path), file.content, { flag: 'wx', mode: 0o600 })
        const verification = await new ArtifactAcceptanceService({ providers: [file.verifier] }).verify(executor, {
          artifactPath: destination.path, artifactKind: file.kind,
        }, { signal, requiredChecks: ['artifact_readable', ...file.checks], requireDeclaredCapabilities: true })
        if (verification.verdict !== 'accepted' || verification.artifact.sha256 !== file.sha256
          || verification.artifact.bytes !== file.content.length) throw invalidArtifact()
        accepted = verification
        return verification
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof SkillSourceRejected && ++sourceRejections < 2) {
          const issues = error.issues.map(issue => `${issue.code} ${issue.path}`).join(', ')
          throw markActionFailedBeforeEffect(new AppError('BAD_REQUEST', `Skill source failed validation. Correct the source and resubmit: ${issues}`, 422))
        }
        failure = error instanceof RunBlocked ? error
          : new RunBlocked('RUN_SKILL_SCRIPT_FAILED', 'Skill 内容未通过脚本校验或脚本执行失败。')
        throw error instanceof SkillSourceRejected ? markActionFailedBeforeEffect(failure) : failure
      }
    },
  } satisfies RuntimeTool<Input>
  return {
    tool,
    get artifact() { return accepted?.artifact },
    get failure() { return failure },
  }
}

function invalidArtifact() {
  return new RunBlocked('RUN_SKILL_ARTIFACT_INVALID', 'Skill 产物与已校验的文件版本不一致。')
}
