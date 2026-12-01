import type { Checkout, Outcome } from '../hub/client.ts'

export type Execute = (checkout: Checkout, signal: AbortSignal) => Promise<Outcome>

export class RunBlocked extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}
