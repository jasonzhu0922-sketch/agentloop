import type { Checkout, McpReceipt, Outcome } from '../hub/client.ts'

export type Execute = (checkout: Checkout, signal: AbortSignal) => Promise<Outcome>

export function cancelledOutcome(mcpReceipts?: readonly McpReceipt[]): Outcome {
  return mcpReceipts?.length
    ? { status: 'cancelled', result: { response: '', mcpReceipts } }
    : { status: 'cancelled' }
}

export class RunBlocked extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}
