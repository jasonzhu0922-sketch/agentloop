import { createHash } from 'node:crypto'
import { AppError, markActionFailedBeforeEffect, type RuntimeTool, type ToolExecutionContext } from '@zhujun/agentloop'
import { object, type Claim, type McpReceipt, type Outcome, type Payload } from '../hub/client.ts'
import { searchTool, type McpSession, type McpTool } from './client.ts'
import { RunBlocked } from '../runtime/contracts.ts'

export const mcpSourceId = 'xagent.mcp'
const discoveredTool = 'mcp_invoke_discovered'

export function mcpRunTools(session: McpSession, claim: Claim, signal: AbortSignal) {
  let visible = session.tools
  let calls = 0
  let failure: Outcome['error']
  const receipts = new Map<string, McpReceipt>()

  async function invoke(name: string, args: Payload, context: ToolExecutionContext): Promise<unknown> {
    const target = visible.find(tool => tool.name === name)
    if (!target) throw markActionFailedBeforeEffect(new AppError('BAD_REQUEST', 'MCP tool is no longer visible for this Run', 422))
    if (failure) throw markActionFailedBeforeEffect(new AppError('BAD_REQUEST', failure.message, 422))
    if (!context.toolCallId || ++calls > 12) {
      throw markActionFailedBeforeEffect(new RunBlocked('RUN_MCP_TOOL_DENIED', 'MCP 调用超出本次 Run 的执行范围。'))
    }
    signal.throwIfAborted()
    context.signal?.throwIfAborted()
    const digest = createHash('sha256').update(JSON.stringify([
      claim.runId, context.grant.stepId ?? '', context.toolCallId, name,
    ])).digest('hex')
    const isSearch = name === searchTool
    try {
      const reply = await session.invoke(name, args, 'agentloop-mcp-' + digest, context.signal)
      visible = reply.tools
      if (isSearch) {
        if (reply.status !== 'succeeded') throw new AppError('BAD_REQUEST', 'MCP 工具搜索失败。', 422)
        return { tools: visible.filter(tool => tool.name !== searchTool).map(({ name, description, inputSchema }) =>
          ({ name, description, inputSchema })) }
      }
      const receipt = nativeReceipt(name, reply.value)
      const result = reply.value.mcp_result
      if (receipt) receipts.set(receipt.invocationId, receipt)
      if (receipt?.outcome === 'unknown') {
        failure = { code: 'RUN_MCP_EXECUTION_UNKNOWN', message: 'MCP 调用结果未知，请先核对调用回执。' }
      } else if (receipt?.outcome === 'awaiting_approval' || receipt?.outcome === 'awaiting_input') {
        failure = { code: 'RUN_MCP_INTERACTION_REQUIRED', message: 'MCP 工具需要审批或补充输入，当前 Runtime 无法继续。' }
      } else if (reply.status !== 'succeeded' || receipt?.outcome !== 'succeeded') {
        failure = { code: 'RUN_MCP_EXECUTION_FAILED', message: 'MCP 工具调用未成功。' }
      } else if (receipt.receiptStatus !== 'recorded') {
        failure = { code: 'RUN_MCP_RECEIPT_UNCONFIRMED', message: 'MCP 执行已返回，调用回执尚未确认。' }
      } else if (!result || typeof result !== 'object' || Array.isArray(result)) {
        failure = { code: 'RUN_MCP_RESULT_INCOMPLETE', message: '已收到 MCP 调用回执，但缺少工具结果。' }
      }
      if (failure) throw new AppError('BAD_REQUEST', failure.message, 422)
      return { result, invocationId: receipt!.invocationId }
    } catch (error) {
      signal.throwIfAborted()
      if (isSearch) throw markActionFailedBeforeEffect(error)
      failure ??= { code: 'RUN_MCP_EXECUTION_UNKNOWN', message: 'MCP 调用未取得确定结果，请核对 Ops 调用记录。' }
      // A transport failure after dispatch may conceal an external effect. Keep the Run's unsafe action unresolved.
      throw new AppError('BAD_REQUEST', failure.message, 422)
    }
  }

  function tool(definition: McpTool, execute: RuntimeTool<Payload>['execute']) {
    const discovery = definition.name === searchTool
    return {
      name: definition.name, description: definition.description, inputSchema: definition.inputSchema,
      source: { id: mcpSourceId, toolName: definition.name, transport: 'mcp', capabilities: [{
        id: discovery ? 'xagent.mcp.search' : 'xagent.mcp.invoke', category: 'mcp',
        ...(discovery ? {} : { sourceKinds: ['api'], producesEvidenceKinds: ['source_summary'] }),
      }] },
      effect: definition.readOnly ? 'read' : 'write',
      executionMode: 'exclusive', replaySafe: discovery, parse: object, execute,
    } satisfies RuntimeTool<Payload>
  }

  const initial = visible.map(definition => tool(definition, (context, args) => invoke(definition.name, args, context)))
  if (initial.some(definition => definition.name === searchTool)) {
    initial.push(tool({
      name: discoveredTool, description: 'Invoke an MCP tool loaded by mcp_tools_search, using its returned input schema.',
      inputSchema: { type: 'object', required: ['name', 'arguments'], additionalProperties: false,
        properties: { name: { type: 'string' }, arguments: { type: 'object' } } },
    }, (context, args) => {
      if (typeof args.name !== 'string' || args.name === searchTool) {
        throw markActionFailedBeforeEffect(new AppError('BAD_REQUEST', 'Use a business tool name from the MCP search result', 422))
      }
      return invoke(args.name, object(args.arguments), context)
    }))
  }

  return {
    tools: initial,
    get receipts(): readonly McpReceipt[] { return [...receipts.values()] },
    get failure() { return failure },
  }
}

function nativeReceipt(toolName: string, value: Payload): McpReceipt | undefined {
  const { invocation_id, outcome, receipt_status } = value
  if (typeof invocation_id !== 'string' || !/^mcp-[a-f0-9]{64}$/.test(invocation_id) || typeof outcome !== 'string'
    || !['succeeded', 'failed', 'unknown', 'cancelled', 'awaiting_input', 'awaiting_approval'].includes(outcome)
    || (receipt_status !== 'recorded' && receipt_status !== 'failed' && receipt_status !== 'not_required')) return
  return { invocationId: invocation_id, toolName, outcome, receiptStatus: receipt_status }
}
