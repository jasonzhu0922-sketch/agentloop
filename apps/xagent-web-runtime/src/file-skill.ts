import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  ArtifactAcceptanceService, ComputerExecutor,
  type ArtifactAcceptanceKind, type ArtifactAcceptanceProvider, type ModelAdapter, type ModelMessage, type ModelToolDefinition,
} from '@zhujun/agentloop'
import { MAX_RUN_FILE_BYTES, type Claim, type HubRuntime, type Outcome } from './hub.ts'
import { RunBlocked } from './worker.ts'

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

type FileSkillExecution<Input> = {
  claim: Claim
  workspaceRoot: string
  model: ModelAdapter
  input: string
  instructions: string
  tool: ModelToolDefinition
  parse: (value: unknown) => Input
  render: (input: Input, signal: AbortSignal) => Promise<SkillFile>
  files: Pick<HubRuntime, 'publishArtifact'>
  signal: AbortSignal
}

export async function executeFileSkill<Input>(options: FileSkillExecution<Input>): Promise<Outcome> {
  const { claim, signal } = options
  const file = await renderSkillFile(options)
  const executor = new ComputerExecutor(options.workspaceRoot)
  const destination = await executor.prepareWritableFile(file.name, 'create')
  if (!file.content.length || file.content.length > MAX_RUN_FILE_BYTES
    || createHash('sha256').update(file.content).digest('hex') !== file.sha256) throw invalidArtifact()
  signal.throwIfAborted()
  await writeFile(join(executor.workspaceRoot, destination.path), file.content, { flag: 'wx', mode: 0o600 })
  const verification = await new ArtifactAcceptanceService({ providers: [file.verifier] }).verify(executor, {
    artifactPath: destination.path, artifactKind: file.kind,
  }, { signal, requiredChecks: ['artifact_readable', ...file.checks], requireDeclaredCapabilities: true })
  if (verification.verdict !== 'accepted' || verification.artifact.sha256 !== file.sha256
    || verification.artifact.bytes !== file.content.length) throw invalidArtifact()
  // Bind the verified file bytes to this Run through Hub's versioned artifact receipt.
  const { content, truncated } = await executor.readFileBytes(verification.artifact.path, MAX_RUN_FILE_BYTES)
  if (truncated || content.length !== verification.artifact.bytes
    || createHash('sha256').update(content).digest('hex') !== verification.artifact.sha256) throw invalidArtifact()
  signal.throwIfAborted()
  const artifact = await options.files.publishArtifact(claim, file.name, content, signal)
  return { status: 'succeeded', result: { response: '已生成并校验文件，可从本会话下载。', artifacts: [artifact] } }
}

async function renderSkillFile<Input>(options: FileSkillExecution<Input>): Promise<SkillFile> {
  const { claim, model, instructions, tool, input, signal } = options
  const messages: ModelMessage[] = [{ role: 'user', content: input }]
  let sourceRejected = false
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted()
    const answer = await model.complete({
      runId: claim.runId, phase: 'execution',
      systemPrompt: 'Compose the content for the Skill selected and authorized by the host. ' +
        'Use the only tool to submit the complete content and filename for one deliverable. ' +
        'If the tool reports a validation issue, correct those fields and resubmit the complete source. ' +
        'The host executes the Skill and publishes its file after verification.\n\n' + instructions,
      messages, tools: [tool], toolChoice: { name: tool.name },
    }, signal)
    const [call] = answer.toolCalls
    if (answer.finishReason !== 'tool_calls' || answer.toolCalls.length !== 1 || call?.name !== tool.name) continue
    let submission: Input
    try {
      submission = options.parse(call.arguments)
    } catch {
      continue
    }
    signal.throwIfAborted()
    try {
      return await options.render(submission, signal)
    } catch (error) {
      if (!(error instanceof SkillSourceRejected)) throw error
      sourceRejected = true
      messages.push({ role: 'assistant', content: answer.content, toolCalls: answer.toolCalls,
        ...(answer.reasoningContent === undefined ? {} : { reasoningContent: answer.reasoningContent }) },
      { role: 'tool', name: tool.name, toolCallId: call.id, isError: true,
        content: JSON.stringify({ sourceValidationIssues: error.issues }) })
    }
  }
  if (sourceRejected) throw new RunBlocked('RUN_SKILL_SCRIPT_FAILED', 'Skill 内容未通过脚本校验。')
  throw new RunBlocked('RUN_SKILL_INPUT_INVALID', '未能生成此 Skill 所需的文件内容。')
}

function invalidArtifact() {
  return new RunBlocked('RUN_SKILL_ARTIFACT_INVALID', 'Skill 产物与已校验的文件版本不一致。')
}
