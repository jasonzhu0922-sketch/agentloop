import { createConnection, type Socket } from 'node:net'
import type { ModelToolDefinition } from '@zhujun/agentloop'
import { object, type Claim, type Payload } from '../hub/client.ts'
import { RunBlocked } from '../runtime/contracts.ts'

export const searchTool = 'mcp_tools_search'
const frameLimit = 1024 * 1024

export type McpTool = ModelToolDefinition & { serverId?: string; readOnly?: boolean }

export type ToolResult = { status: string; tools: readonly McpTool[]; value: Payload; code?: string }
export type McpSession = {
  tools: readonly McpTool[]
  invoke(name: string, parameters: Payload, callId: string, signal?: AbortSignal): Promise<ToolResult>
  close(): void
}

export type McpConnection = {
  open(claim: Claim, signal: AbortSignal): Promise<McpSession>
}

export class XAgentMcp implements McpConnection {
  readonly #path: string

  constructor(path: string) { this.#path = path }

  async open(claim: Claim, signal: AbortSignal): Promise<McpSession> {
    signal.throwIfAborted()
    const socket = createConnection({ path: this.#path, signal })
    socket.setTimeout(180_000, () => socket.destroy(new Error('MCP adapter timed out')))
    const incoming = frames(socket)
    const exchange = async (request: Payload) => {
      const wire = JSON.stringify(request) + '\n'
      if (Buffer.byteLength(wire) > frameLimit) throw unavailable()
      signal.throwIfAborted()
      socket.write(wire)
      try {
        const result = await incoming.next()
        if (result.done) throw unavailable()
        return result.value
      } catch {
        signal.throwIfAborted()
        throw unavailable()
      }
    }
    try {
      const opened = await exchange({ op: 'open', run_id: claim.runId, snapshot_ref: claim.snapshotRef, holder: claim.holder })
      if (opened.status !== 'opened') {
        throw new RunBlocked('RUN_MCP_AUTHORIZATION_UNAVAILABLE', 'MCP 授权或工具目录暂不可用。')
      }
      return {
        tools: toolsFrom(opened.tools),
        invoke: async (name, parameters, callId, operationSignal) => {
          operationSignal?.throwIfAborted()
          const cancel = () => { socket.destroy() }
          operationSignal?.addEventListener('abort', cancel, { once: true })
          try {
            const reply = await exchange({ op: 'invoke', name, parameters, call_id: callId })
            return { status: String(reply.status), tools: toolsFrom(reply.tools), value: object(reply.value ?? {}),
              ...(typeof reply.code === 'string' ? { code: reply.code } : {}) }
          } finally {
            operationSignal?.removeEventListener('abort', cancel)
          }
        },
        close: () => { socket.destroy() },
      }
    } catch (error) {
      socket.destroy()
      throw error
    }
  }
}

async function* frames(socket: Socket): AsyncGenerator<Payload> {
  let pending = Buffer.alloc(0)
  for await (const chunk of socket) {
    pending = Buffer.concat([pending, chunk])
    let end = pending.indexOf(10)
    while (end !== -1) {
      if (end > frameLimit) throw unavailable()
      yield object(JSON.parse(pending.subarray(0, end).toString('utf8')))
      pending = pending.subarray(end + 1)
      end = pending.indexOf(10)
    }
    if (pending.length > frameLimit) throw unavailable()
  }
}

function toolsFrom(value: unknown): McpTool[] {
  if (!Array.isArray(value) || value.length > 256) throw unavailable()
  const names = new Set<string>()
  return value.map(item => {
    const tool = object(item)
    if (typeof tool.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) || names.has(tool.name)
      || typeof tool.description !== 'string' || tool.description.length > 8000) throw unavailable()
    names.add(tool.name)
    return { name: tool.name, description: tool.description, inputSchema: object(tool.input_schema),
      ...(typeof tool.server_id === 'string' ? { serverId: tool.server_id } : {}),
      readOnly: tool.read_only === true }
  })
}

function unavailable() {
  return new RunBlocked('RUN_MCP_ADAPTER_UNAVAILABLE', '本机 MCP 执行适配暂不可用。')
}
