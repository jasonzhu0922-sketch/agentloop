import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { AppDatabase, LlmProviderRegistry, RunService, SkillService, type RuntimeTool } from '@zhujun/agentloop'
import { createFileSkillTool } from '../skills/file-tool.ts'
import { MAX_RUN_FILE_BYTES, object, type Checkout, type HubRuntime, type Outcome, type Payload, type PublishedArtifact } from '../hub/client.ts'
import type { McpConnection, McpSession } from '../mcp/client.ts'
import { mcpRunTools, mcpSourceId } from '../mcp/tools.ts'
import { parsePresentationSource, presentationSourceTool, type PresentationSandbox } from '../skills/presentation.ts'
import { openSkillResources } from '../skills/resources.ts'
import { readRun } from './checkout.ts'
import { cancelledOutcome, RunBlocked, type Execute } from './contracts.ts'

type ModelCredential = (checkout: Checkout, signal: AbortSignal) => Promise<string>

export function createEngine(config: {
  workspaceRoot: string
  models: Payload
  resolveKey: ModelCredential
  files: Pick<HubRuntime, 'readInput' | 'publishArtifact'> & Partial<Pick<HubRuntime, 'readSkillPackage'>>
  presentationSandbox?: Pick<PresentationSandbox, 'instructions' | 'render'>
  skillResourceSocket?: string
  mcp?: McpConnection
}): Execute {
  // Only the per-Run credential is made available to the model registry.
  // Reject literal keys throughout the model configuration.
  const providers = object(config.models.providers)
  for (const provider of Object.values(providers).map(object)) {
    if (provider.apiKey !== undefined || provider.apiKeyEnv !== 'XAGENT_RUN_MODEL_KEY') {
      throw new Error('All model providers must use the XAGENT_RUN_MODEL_KEY reference')
    }
  }
  for (const model of Object.values(object(config.models.models ?? {})).map(object)) {
    if (model.apiKey !== undefined || model.apiKeyEnv !== undefined) throw new Error('Model credential override is unavailable')
  }
  const available = LlmProviderRegistry.fromConfigObject(config.models, {})
  const modelCatalog = available.modelCatalog()
  return async (checkout, signal): Promise<Outcome> => {
    const { actor, conversationId, modelId, message, history, files, presentation, resourceSkill, useMcp } = readRun(checkout)
    if (useMcp && !config.mcp) throw new RunBlocked('RUN_MCP_ADAPTER_REQUIRED', '本次任务需要 XAgent MCP 执行适配。')
    const providerMatches = modelCatalog.filter(model => model.providerModel === modelId)
    const modelKey = modelCatalog.find(model => model.key === modelId)?.key
      ?? (providerMatches.length === 1 ? providerMatches[0]!.key : undefined)
    if (!modelKey) throw new RunBlocked('RUN_MODEL_UNAVAILABLE', '当前 Runtime 未配置此模型。')
    const key = await config.resolveKey(checkout, signal)
    signal.throwIfAborted()
    const models = LlmProviderRegistry.fromConfigObject(config.models, { XAGENT_RUN_MODEL_KEY: key })
    const root = await mkdtemp(join(config.workspaceRoot, 'run-'))
    let database: AppDatabase | undefined
    let mcpSession: McpSession | undefined
    try {
      const workspaceRoot = join(root, 'workspace')
      await mkdir(workspaceRoot, { mode: 0o700 })
      database = new AppDatabase(join(root, 'engine.sqlite'))
      const skills = new SkillService(database)
      const skillTools: RuntimeTool[] = []
      let resourceActivation: NonNullable<RuntimeTool['requiresSkillActivation']> | undefined
      let fileSkill: ReturnType<typeof createFileSkillTool<ReturnType<typeof parsePresentationSource>>> | undefined
      if (presentation) {
        const sandbox = config.presentationSandbox
        if (!sandbox || !config.files.readSkillPackage) throw new RunBlocked('RUN_SKILL_SANDBOX_UNAVAILABLE', 'PPT Skill 脚本执行服务未配置。')
        const content = await config.files.readSkillPackage(checkout.claim, presentation, signal)
        const packageInput = { content, binding: presentation }
        const instructions = await sandbox.instructions(packageInput, signal).catch(() => {
          signal.throwIfAborted()
          throw new RunBlocked('RUN_SKILL_SANDBOX_UNAVAILABLE', 'PPT Skill 手册暂时无法读取。')
        })
        const skill = await skills.create(actor, {
          name: 'pptx', description: 'Create an editable PowerPoint presentation through the approved rendering tool.',
          instructions,
        })
        fileSkill = createFileSkillTool({
          definition: presentationSourceTool,
          skill: { skillId: skill.id, contentHash: skill.contentHash },
          parse: parsePresentationSource,
          render: (submission, executionSignal) => sandbox.render(packageInput, submission, executionSignal),
          signal,
        })
        skillTools.push(fileSkill.tool)
      }
      if (resourceSkill) {
        if (!config.skillResourceSocket || !config.files.readSkillPackage) {
          throw new RunBlocked('RUN_SKILL_SANDBOX_UNAVAILABLE', 'Skill 手册和资源读取服务未配置。')
        }
        const content = await config.files.readSkillPackage(checkout.claim, resourceSkill.ref, signal)
        const prepared = await openSkillResources(config.skillResourceSocket, resourceSkill, { content, binding: resourceSkill.ref }, signal)
        const skill = await skills.create(actor, { name: resourceSkill.name, description: resourceSkill.description,
          instructions: prepared.instructions })
        resourceActivation = { skillId: skill.id, contentHash: skill.contentHash }
        skillTools.push(...prepared.tools(resourceActivation))
      }
      if (useMcp && config.mcp) mcpSession = await config.mcp.open(checkout.claim, signal)
      const mcp = mcpSession ? mcpRunTools(mcpSession, checkout.claim, signal) : undefined
      const runs = new RunService({
        database,
        skills,
        assessmentMode: 'model',
        modelHumanLoopTool: false,
        modelFactory: (retry) => models.create(modelKey, retry),
        modelKeys: [modelKey], requireExplicitModel: true, workspaceRoot,
        ownerScopedWorkspace: true,
        computerCommandEnvironment: {},
        computerCommandRunner: async () => { throw new Error('This Runtime has no command executor') },
        tools: skillTools,
        ...(mcp ? { runToolProvider: { resolve: async () => mcp.tools } } : {}),
        systemPrompt: '你是通过 XAgent Web 提供服务的 AgentLoop。根据本轮用户消息和对话历史回答。历史消息用于理解当前请求。读取历史提及的文件或结果时，仍须依据本轮授权。',
      })
      await runs.ensureConversation(actor, conversationId, message)
      const sourceIds: string[] = []
      let inputBytes = 0
      for (const file of files) {
        signal.throwIfAborted()
        const content = await config.files.readInput(checkout.claim, file.id, signal)
        inputBytes += content.length
        if (inputBytes > MAX_RUN_FILE_BYTES) throw new RunBlocked('RUN_INPUT_TOO_LARGE', '本次任务的附件总量超过上限。')
        if (file.sha256 && createHash('sha256').update(content).digest('hex') !== file.sha256) {
          throw new RunBlocked('RUN_INPUT_MISMATCH', '附件内容摘要与 Hub 授权不一致。')
        }
        const source = await runs.uploadSource(actor, { originalName: file.name, mimeType: file.mimeType, content, conversationId })
        sourceIds.push(source.id)
      }
      signal.throwIfAborted()
      const started = await runs.startConversation(actor, message, {
        conversationId, modelKey, allowDangerousTools: false, sourceIds,
        ...(mcp ? { connectorConnectionIds: [mcpSourceId] } : {}),
      }, {
        priorConversationMessages: history,
        requiredCapabilities: [
          ...(fileSkill ? [{ kind: 'skill' as const, reference: 'pptx' },
            { kind: 'tool' as const, reference: presentationSourceTool.name }] : []),
          ...(resourceSkill ? [{ kind: 'skill' as const, reference: resourceSkill.name }] : []),
          ...(mcp ? [{ kind: 'tool_source' as const, reference: mcpSourceId }] : []),
        ],
        persist: async ({ id }) => {
          signal.throwIfAborted()
          await writeFile(join(root, 'assignment.json'), JSON.stringify({
            runId: checkout.claim.runId, kernelRunId: id, snapshotRef: checkout.claim.snapshotRef,
            fencingToken: checkout.claim.holder.fencing_token,
          }), { flag: 'wx', mode: 0o600 })
        },
      })
      let cancellation: Promise<unknown> | undefined
      const onAbort = () => { cancellation ??= runs.cancel(actor, started.id).catch(() => undefined) }
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      try {
        await runs.whenRunIdle(started.id)
        await cancellation
        const receipts = mcp?.receipts ?? []
        if (signal.aborted) return cancelledOutcome(receipts)
        const finished = await runs.get(actor, started.id)
        if (finished.status === 'cancelled') return cancelledOutcome(receipts)
        const partial = receipts.length ? { result: { response: '', mcpReceipts: receipts } } : {}
        if (fileSkill?.failure) return { status: 'blocked', error: {
          code: fileSkill.failure.code, message: fileSkill.failure.message,
        }, ...partial }
        if (mcp?.failure) return { status: 'failed', error: mcp.failure,
          ...partial }
        if (finished.status === 'completed' && finished.output?.trim()) {
          if (mcp && !receipts.length) throw new RunBlocked('RUN_MCP_RESULT_INCOMPLETE', '未完成所选 MCP 的调用。')
          if (resourceActivation) {
            const { skillId, contentHash } = resourceActivation
            const events = await runs.events(actor, started.id)
            const loaded = events.some(event => {
              const activation = event.data.skillActivation
              return event.type === 'tool.completed' && event.data.toolName === 'load_skill' && activation !== undefined
                && object(activation).skillId === skillId && object(activation).contentHash === contentHash
            })
            if (!loaded) throw new RunBlocked('RUN_SKILL_NOT_LOADED', '内核未加载本轮选定的 Skill。')
          }
          const artifacts = await runs.processArtifacts(actor, started.id)
          const outputs = artifacts.filter(item => item.role === 'final' && item.verification?.delivery === 'committed')
          const published: PublishedArtifact[] = []
          const selectedArtifact = fileSkill?.artifact
          if (fileSkill && (!selectedArtifact || !outputs.some(item =>
            item.path === selectedArtifact.path && item.sha256 === selectedArtifact.sha256 && item.bytes === selectedArtifact.bytes))) {
            throw new RunBlocked('RUN_SKILL_ARTIFACT_INVALID', '所选 Skill 的文件未与内核交付记录绑定。')
          }
          for (const artifact of outputs) {
            if (artifact.bytes > MAX_RUN_FILE_BYTES) throw new RunBlocked('RUN_ARTIFACT_TOO_LARGE', '本次任务的产物超过上传上限。')
            signal.throwIfAborted()
            const { content } = await runs.readProcessArtifact(actor, started.id, artifact.id)
            if (createHash('sha256').update(content).digest('hex') !== artifact.sha256) {
              throw new RunBlocked('RUN_ARTIFACT_CHANGED', '产物内容与内核交付记录不一致。')
            }
            published.push(await config.files.publishArtifact(checkout.claim, artifact.name, content, signal))
          }
          const names = new Set([
            ...outputs.flatMap(artifact => [artifact.path, `./${artifact.path}`, artifact.name]),
            ...published.flatMap(artifact => [artifact.name, `./${artifact.name}`]),
          ])
          // Download actions come from Hub receipts. A model's local workspace links cannot reach the browser.
          const answer = finished.output.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (link, label: string, path: string) =>
            names.has(path) ? label : link)
          const response = receipts.length ? answer + '\n\nMCP 调用回执 ' + receipts.map(item => '`' + item.invocationId + '`').join('、') : answer
          return { status: 'succeeded', result: { response, ...(published.length ? { artifacts: published } : {}),
            ...(receipts.length ? { mcpReceipts: receipts } : {}) } }
        }
        if (finished.errorCode === 'HUMAN_LOOP_UNAVAILABLE' ||
          (finished.status === 'running' && await runs.currentHumanLoop(actor, started.id))) {
          throw new RunBlocked('RUN_INTERACTION_ADAPTER_REQUIRED', '此任务需要 XAgent Web 的人工交互适配。')
        }
        const code = /^[A-Z][A-Z0-9_]{1,100}$/.test(finished.errorCode ?? '') ? finished.errorCode! : 'AGENTLOOP_EXECUTION_FAILED'
        return { status: 'failed', error: { code, message: 'AgentLoop 未生成可提交的回复。' }, ...partial }
      } catch (error) {
        const receipts = mcp?.receipts ?? []
        if (signal.aborted) return cancelledOutcome(receipts)
        if (error instanceof RunBlocked && receipts.length) {
          return { status: 'blocked', error: { code: error.code, message: error.message },
            result: { response: '', mcpReceipts: receipts } }
        }
        throw error
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    } finally {
      mcpSession?.close()
      await database?.close()
      await rm(root, { recursive: true, force: true })
    }
  }
}
