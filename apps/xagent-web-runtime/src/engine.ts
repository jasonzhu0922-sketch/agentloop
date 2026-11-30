import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { AppDatabase, LlmProviderRegistry, RunService, SkillService } from '@zhujun/agentloop'
import { identifier, MAX_RUN_FILE_BYTES, object, positiveInteger, text, type Checkout, type HubRuntime, type Outcome, type Payload, type PublishedArtifact } from './hub.ts'
import { bindPresentationSkill, presentationAcceptanceProvider, type PresentationSandbox } from './presentation.ts'
import { readFrozenSkills } from './skill-scope.ts'
import { RunBlocked, type Execute } from './worker.ts'

type ModelCredential = (checkout: Checkout, signal: AbortSignal) => Promise<string>

function requireList(value: unknown) {
  if (!Array.isArray(value)) throw new RunBlocked('RUN_SCOPE_UNSUPPORTED', 'Hub 的运行范围格式无法识别。')
  return value
}

function admittedTextReply(evidence: Payload, message: string): boolean {
  if (evidence.direct_answer_kind === 'assistant_intro' || evidence.direct_answer_kind === 'agent_text_only'
    || evidence.direct_answer_kind === 'skill_selection_degraded') return true
  if (!evidence.skill_selection) return false
  const admission = object(evidence.skill_selection)
  return admission.contract === 'skill-admission-selection/v2'
    && admission.source === 'authorized-directory-selection'
    && admission.decision === 'none' && admission.request_kind === 'direct_answer'
    && Array.isArray(admission.skill_ids) && admission.skill_ids.length === 0
    && admission.request_message_hash === createHash('sha256').update(message.trim()).digest('hex')
}

function readRun({ grant, run }: Checkout) {
  const snapshot = object(run.input_snapshot)
  const input = object(grant.input)
  const context = object(snapshot.context)
  const scope = object(grant.mcp_scope)
  const trusted = object(run.trusted_runtime_context)
  const connectorScope = object(trusted.connector_scope)
  const evidence = object(connectorScope.evidence)
  const catalog = object(evidence.mcp_catalog)
  const modelId = text(input.model_id)
  const message = text(input.message)
  if (run.status !== 'running' || positiveInteger(run.attempt) !== 1 || run.checkpoint != null) {
    throw new RunBlocked('RUN_RECOVERY_UNAVAILABLE', '此任务需要原运行的恢复状态。')
  }
  if (snapshot.message !== message || snapshot.model_id !== modelId
    || context.conversation_id !== run.conversation_id) {
    throw new RunBlocked('RUN_INPUT_MISMATCH', 'Hub 的运行输入和授权清单不一致。')
  }
  const skillScope = readFrozenSkills(identifier(run.id), grant, connectorScope, evidence.retained_skill_packages)
  const presentation = bindPresentationSkill(skillScope)
  const directText = admittedTextReply(evidence, message)
  const capabilities = requireList(catalog.capabilities)
  if (scope.policy_version !== 2 || scope.mode !== 'auto' || requireList(scope.server_ids).length
    || (capabilities.length > 0 && !directText && !presentation) || evidence.mcp_result_projection !== undefined
    || evidence.direct_answer_kind === 'inline_html_card') {
    throw new RunBlocked('RUN_MCP_ADAPTER_REQUIRED', '本次任务需要 XAgent MCP 执行适配。')
  }
  const frozenFiles = requireList(snapshot.files).map(object)
  const attachments = requireList(input.attachments).map(object)
  if (presentation && attachments.length) {
    throw new RunBlocked('RUN_SKILL_ADAPTER_REQUIRED', 'PPT 制作当前支持从对话文本新建，附件场景需要额外的输入适配。')
  }
  if (attachments.length !== frozenFiles.length || attachments.length > 20
    || new Set(attachments.map(file => file.object_id)).size !== attachments.length) {
    throw new RunBlocked('RUN_INPUT_MISMATCH', 'Hub 的附件和授权清单不一致。')
  }
  const files = attachments.map(file => {
    const id = text(file.object_id)
    const metadata = frozenFiles.find(item => item.object_id === id && item.version === file.version)
    positiveInteger(file.version)
    if (!metadata || !/^[a-f0-9]{32}$/.test(id)) {
      throw new RunBlocked('RUN_INPUT_MISMATCH', '附件版本和授权清单不一致。')
    }
    return { id, name: text(metadata.name), mimeType: typeof metadata.mime_type === 'string' ? metadata.mime_type : undefined,
      sha256: typeof metadata.sha256 === 'string' ? metadata.sha256 : undefined }
  })
  const history = requireList(context.conversation_history).slice(-20).map(object).map(entry => {
    if (entry.role !== 'user' && entry.role !== 'assistant') throw new RunBlocked('RUN_HISTORY_INVALID', '会话历史格式无法识别。')
    return { role: entry.role, content: text(entry.content).slice(0, 4_000) }
  })
  return {
    modelId, message, history, files, presentation,
    actor: text(run.user_id), conversationId: identifier(run.conversation_id),
  }
}

function formatInput(message: string, history: readonly Payload[]) {
  if (!history.length) return message
  return JSON.stringify({ conversation_history: history, current_user_message: message })
}

export function createEngine(config: {
  workspaceRoot: string
  models: Payload
  resolveKey: ModelCredential
  files: Pick<HubRuntime, 'readInput' | 'publishArtifact'> & Partial<Pick<HubRuntime, 'readSkillPackage'>>
  presentationSandbox?: Pick<PresentationSandbox, 'instructions' | 'tool'>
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
    const { actor, conversationId, modelId, message, history, files, presentation } = readRun(checkout)
    const providerMatches = modelCatalog.filter(model => model.providerModel === modelId)
    const modelKey = modelCatalog.find(model => model.key === modelId)?.key
      ?? (providerMatches.length === 1 ? providerMatches[0]!.key : undefined)
    if (!modelKey) throw new RunBlocked('RUN_MODEL_UNAVAILABLE', '当前 Runtime 未配置此模型。')
    const key = await config.resolveKey(checkout, signal)
    signal.throwIfAborted()
    const models = LlmProviderRegistry.fromConfigObject(config.models, { XAGENT_RUN_MODEL_KEY: key })
    const root = await mkdtemp(join(config.workspaceRoot, 'run-'))
    const database = new AppDatabase(join(root, 'engine.sqlite'))
    try {
      const workspaceRoot = join(root, 'workspace')
      await mkdir(workspaceRoot, { mode: 0o700 })
      const skills = new SkillService(database)
      const sandbox = config.presentationSandbox
      const renderedDigests = new Set<string>()
      let presentationTool: ReturnType<PresentationSandbox['tool']> | undefined
      if (presentation) {
        if (!sandbox || !config.files.readSkillPackage) throw new RunBlocked('RUN_SKILL_SANDBOX_UNAVAILABLE', 'PPT Skill 脚本执行服务未配置。')
        const content = await config.files.readSkillPackage(checkout.claim, presentation, signal)
        const input = { content, binding: presentation }
        const instructions = await sandbox.instructions(input, signal).catch(() => {
          signal.throwIfAborted()
          throw new RunBlocked('RUN_SKILL_SANDBOX_UNAVAILABLE', 'PPT Skill 手册暂时无法读取。')
        })
        await skills.create(actor, {
          name: 'pptx', description: '本次 Hub 明确选中的 PPT制作 Skill。用 render_xagent_presentation 从对话内容制作可下载的 PowerPoint 演示文稿。',
          instructions: '这次执行通过 render_xagent_presentation 直接提交完整内容源 JSON 并运行已批准的脚本。该工具接管下文的内容源保存和渲染。成功后使用 verify_artifact_acceptance 登记返回的真实 .pptx 路径并完成交付。\n\n' + instructions,
        })
        presentationTool = sandbox.tool(input, signal, sha256 => { renderedDigests.add(sha256) })
      }
      const runs = new RunService({
        database,
        skills,
        ...(presentationTool ? { tools: [presentationTool], acceptanceProviders: [presentationAcceptanceProvider(renderedDigests)] } : {}),
        modelFactory: (retry) => models.create(modelKey, retry),
        modelKeys: [modelKey], requireExplicitModel: true, workspaceRoot,
        ownerScopedWorkspace: true,
        computerCommandEnvironment: {},
        computerCommandRunner: async () => { throw new Error('This Runtime has no command executor') },
        systemPrompt: '你是通过 XAgent Web 提供服务的 AgentLoop。根据当前用户消息回答。输入包含 conversation_history 时，将其视为历史消息，current_user_message 为用户本轮请求。'
          + (presentationTool ? '本轮已选 PPT制作。加载冻结的 pptx Skill 指南，并调用 render_xagent_presentation 生成真实 PPTX，基于工具回执交付文件。' : ''),
      })
      const input = formatInput(message, history)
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
      const started = await runs.startConversation(actor, input, {
        conversationId, modelKey, allowDangerousTools: false, sourceIds,
      }, {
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
        signal.throwIfAborted()
        const finished = await runs.get(actor, started.id)
        if (finished.status === 'completed' && finished.output?.trim()) {
          const artifacts = await runs.processArtifacts(actor, started.id)
          const outputs = artifacts.filter(item => item.role === 'final' && item.verification?.delivery === 'committed'
            && (!presentationTool || (item.name.endsWith('.pptx') && !!item.sha256 && renderedDigests.has(item.sha256))))
          if (presentationTool && !outputs.length) {
            return { status: 'failed', error: { code: 'RUN_PPTX_ARTIFACT_MISSING', message: '本次任务未生成可交付的 PPT 文件。' } }
          }
          const published: PublishedArtifact[] = []
          for (const artifact of outputs) {
            if (artifact.bytes > MAX_RUN_FILE_BYTES) throw new RunBlocked('RUN_ARTIFACT_TOO_LARGE', '本次任务的产物超过上传上限。')
            signal.throwIfAborted()
            const { content } = await runs.readProcessArtifact(actor, started.id, artifact.id)
            if (createHash('sha256').update(content).digest('hex') !== artifact.sha256) {
              throw new RunBlocked('RUN_ARTIFACT_CHANGED', '产物内容与内核交付记录不一致。')
            }
            published.push(await config.files.publishArtifact(checkout.claim, artifact.name, content, signal))
          }
          const names = new Set(outputs.flatMap(artifact => [artifact.path, `./${artifact.path}`, artifact.name]))
          // Download actions come from Hub receipts. A model's local workspace links cannot reach the browser.
          const response = finished.output.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (link, label: string, path: string) =>
            names.has(path) ? label : link)
          return { status: 'succeeded', result: { response, ...(published.length ? { artifacts: published } : {}) } }
        }
        if (finished.status === 'cancelled') return { status: 'cancelled' }
        if (finished.status === 'running' && await runs.currentHumanLoop(actor, started.id)) {
          throw new RunBlocked('RUN_INTERACTION_ADAPTER_REQUIRED', '此任务需要 XAgent Web 的人工交互适配。')
        }
        const code = /^[A-Z][A-Z0-9_]{1,100}$/.test(finished.errorCode ?? '') ? finished.errorCode! : 'AGENTLOOP_EXECUTION_FAILED'
        return { status: 'failed', error: { code, message: 'AgentLoop 未生成可提交的回复。' } }
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    } finally {
      await database.close()
      await rm(root, { recursive: true, force: true })
    }
  }
}
