import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'

export function replyTool(response: ServerResponse, request: { stream?: boolean }, name: string, args: unknown) {
  return reply(response, request, {
    role: 'assistant', content: null, tool_calls: [{ index: 0, id: randomUUID(), type: 'function',
      function: { name, arguments: JSON.stringify(args) } }],
  }, 'tool_calls')
}

export function replyText(response: ServerResponse, request: { stream?: boolean }, content: string) {
  return reply(response, request, { role: 'assistant', content }, 'stop')
}

function reply(response: ServerResponse, request: { stream?: boolean }, message: unknown, finish: string) {
  const base = { id: randomUUID(), model: 'model', created: 1 }
  if (request.stream) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: message, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`)
  } else {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }] }))
  }
}
