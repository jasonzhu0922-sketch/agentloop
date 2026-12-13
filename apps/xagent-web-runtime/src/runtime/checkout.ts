import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { readAdmissionScope } from '../hub/admission.ts'
import { identifier, object, positiveInteger, text, type Checkout, type Payload } from '../hub/client.ts'
import { bindPresentationSkill } from '../skills/presentation.ts'
import { bindResourceSkill } from '../skills/resources.ts'
import { readFrozenSkills, verifySelectedSkill } from '../skills/scope.ts'
import { RunBlocked } from './contracts.ts'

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

export function readRun({ grant, run, claim }: Checkout) {
  const snapshot = object(run.input_snapshot)
  const input = object(grant.input)
  const context = object(snapshot.context)
  const scope = object(grant.mcp_scope)
  const trusted = object(run.trusted_runtime_context)
  const { current, scope: admission, evidence } = readAdmissionScope(trusted)
  if (current && (admission.scope_hash !== claim.snapshotRef || trusted.scope_hash !== claim.snapshotRef
    || admission.scope_contract_version !== 2 || admission.scope_source !== 'mcp' || admission.policy_version !== 1
    || typeof scope.revision !== 'number' || !Number.isSafeInteger(scope.revision) || scope.revision < 0
    || admission.settings_revision !== scope.revision
    || !isDeepStrictEqual(scope, evidence.mcp_scope)
    || !isDeepStrictEqual(trusted.frozen_skill_selection, admission.frozen_skill_selection)
    || !isDeepStrictEqual(grant.skills, admission.frozen_skill_selection))) {
    throw new RunBlocked('RUN_SCOPE_MISMATCH', 'Hub 冻结的准入范围与本次运行授权不一致。')
  }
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
  const skillScope = readFrozenSkills(identifier(run.id), grant, admission, evidence.retained_skill_packages, current)
  verifySelectedSkill(context, skillScope)
  const presentation = skillScope.skills.some(skill => skill.id === 'pptx') ? bindPresentationSkill(skillScope) : undefined
  const resourceSkill = presentation ? undefined : bindResourceSkill(skillScope)
  const directText = admittedTextReply(evidence, message)
  const capabilities = requireList(catalog.capabilities)
  const serverIds = requireList(scope.server_ids)
  const useMcp = scope.mode === 'selected' || evidence.mcp_result_projection !== undefined
    || (capabilities.length > 0 && !directText && !presentation && !resourceSkill)
  if (scope.policy_version !== 2 || (scope.mode !== 'auto' && scope.mode !== 'selected')
    || (scope.mode === 'auto' ? serverIds.length > 0 : serverIds.length === 0)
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
    modelId, message, history, files, presentation, resourceSkill, useMcp,
    actor: text(run.user_id), conversationId: identifier(run.conversation_id),
  }
}

export function formatInput(message: string, history: readonly Payload[]) {
  if (!history.length) return message
  return JSON.stringify({ conversation_history: history, current_user_message: message })
}
